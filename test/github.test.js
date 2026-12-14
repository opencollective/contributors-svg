// lib/github: organization and repository contributors through Octokit, with the GitHub API stubbed
// on fetch (Octokit uses the global fetch). Pagination, aggregation, empty repositories, auth, cache.
require('@babel/register');

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');

delete process.env.REDIS_URL;
process.env.CLIENT_ID = 'client-id';
process.env.CLIENT_SECRET = 'client-secret';

const { getOrgData, getRepoData } = require('../src/server/lib/github');

const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

// A fake GitHub: repositories of each org, contributors of each repository
const orgs = {
  babel: [
    ...range(100, (i) => ({ name: `repo-${i}`, owner: { login: 'babel' }, stargazers_count: i })),
    { name: 'babel', owner: { login: 'babel' }, stargazers_count: 1000 },
  ],
  firoorg: [
    { name: 'firo', owner: { login: 'firoorg' }, stargazers_count: 800 },
    { name: 'bitcoin', owner: { login: 'firoorg' }, stargazers_count: 5, fork: true },
    { name: 'zedwallet-ios', owner: { login: 'firoorg' }, stargazers_count: 3 },
    { name: 'huge', owner: { login: 'firoorg' }, stargazers_count: 2 },
  ],
  ratelimited: [{ name: 'limited', owner: { login: 'ratelimited' }, stargazers_count: 1 }],
  secondaryratelimited: [{ name: 'limited', owner: { login: 'secondaryratelimited' }, stargazers_count: 1 }],
  secondarynoretry: [{ name: 'limited', owner: { login: 'secondarynoretry' }, stargazers_count: 1 }],
  // 100 repositories, then a 404 on page 2 (deleted while being scanned)
  vanishing: range(100, (i) => ({ name: `repo-${i}`, owner: { login: 'vanishing' }, stargazers_count: i })),
};
// GitHub users: /orgs/:user/repos is a 404 for them
const users = {
  medz: [{ name: 'app', owner: { login: 'medz' }, stargazers_count: 7 }],
  vanishing: [{ name: 'app', owner: { login: 'vanishing' }, stargazers_count: 1 }],
};
const contributors = {
  'babel/babel': range(150, (i) => ({ login: `user-${i}`, contributions: i + 1, id: i })),
  'babel/repo-0': [{ login: 'user-0', contributions: 10 }],
  'babel/empty': null, // 204 No Content
  'firoorg/firo': [{ login: 'reuben', contributions: 5 }],
  'firoorg/bitcoin': [{ login: 'satoshi', contributions: 100 }],
  'medz/app': [{ login: 'medz', contributions: 42 }],
};

// Repositories answering with an error status, and its headers
const errors = {
  'firoorg/zedwallet-ios': { status: 451 }, // Unavailable For Legal Reasons
  'firoorg/huge': { status: 403 }, // The history or contributor list is too large (torvalds/linux)
  'ratelimited/limited': { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
  'secondaryratelimited/limited': { status: 403, headers: { 'retry-after': '60' } },
  // Secondary rate limit with requests left and no retry-after: only the message says it
  'secondarynoretry/limited': {
    status: 403,
    headers: { 'x-ratelimit-remaining': '4000' },
    message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
  },
};

const requests = [];
const realFetch = globalThis.fetch;

const json = (body, page, perPage) => {
  const items = body.slice((page - 1) * perPage, page * perPage);
  return new Response(JSON.stringify(items), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' },
  });
};

before(() => {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init.headers);
    requests.push({ path: `${url.pathname}${url.search}`, authorization: headers.get('authorization') });
    const page = Number(url.searchParams.get('page') || 1);
    const perPage = Number(url.searchParams.get('per_page') || 30);
    let match;
    if (url.pathname === '/orgs/vanishing/repos' && page === 2) {
      return new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if ((match = url.pathname.match(/^\/orgs\/([^/]+)\/repos$/)) && orgs[match[1]]) {
      return json(orgs[match[1]], page, perPage);
    }
    if ((match = url.pathname.match(/^\/users\/([^/]+)\/repos$/)) && users[match[1]]) {
      return json(users[match[1]], page, perPage);
    }
    if ((match = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contributors$/))) {
      const error = errors[match[1]];
      if (error) {
        return new Response(JSON.stringify({ message: error.message || 'Error' }), {
          status: error.status,
          headers: { 'content-type': 'application/json', ...error.headers },
        });
      }
      const list = contributors[match[1]];
      if (list === null) {
        return new Response(null, { status: 204 });
      }
      return json(list || [], page, perPage);
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };
});

after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  requests.length = 0;
});

test('repository: all pages of contributors, with the OAuth app credentials', async () => {
  const { contributorData } = await getRepoData({ owner: 'babel', repo: 'babel' });
  assert.equal(Object.keys(contributorData).length, 150);
  assert.equal(contributorData['user-149'], 150);
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/repos/babel/babel/contributors?page=1&per_page=100', '/repos/babel/babel/contributors?page=2&per_page=100'],
  );
  const basic = `basic ${Buffer.from('client-id:client-secret').toString('base64')}`;
  assert.ok(requests.every((r) => r.authorization === basic));
});

test('repository: cached for the next call', async () => {
  await getRepoData({ owner: 'babel', repo: 'babel' });
  assert.equal(requests.length, 0);
});

test('repository without contributors (204 No Content)', async () => {
  const { contributorData } = await getRepoData({ owner: 'babel', repo: 'empty' });
  assert.deepEqual(contributorData, {});
});

test('organization: all pages of public repositories, contributions summed across them', async () => {
  const { contributorData, repoData } = await getOrgData('babel');
  assert.equal(
    requests
      .filter((r) => r.path.startsWith('/orgs/'))
      .map((r) => r.path)
      .join(' '),
    '/orgs/babel/repos?page=1&per_page=100&type=public /orgs/babel/repos?page=2&per_page=100&type=public',
  );
  assert.equal(Object.keys(repoData).length, 101);
  assert.deepEqual(repoData.babel, { stars: 1000 });
  // user-0: 1 in babel/babel, 10 in babel/repo-0
  assert.equal(contributorData['user-0'], 11);
  assert.equal(contributorData['user-149'], 150);
});

test('organization: forks are skipped, and so are repositories that cannot be read', async () => {
  const { contributorData, repoData } = await getOrgData('firoorg');
  assert.deepEqual(contributorData, { reuben: 5 });
  assert.deepEqual(Object.keys(repoData), ['firo']);
  assert.ok(!requests.some((r) => r.path.startsWith('/repos/firoorg/bitcoin/')));
});

test('organization: rate limits still fail it, not to cache partial contributors', async () => {
  await assert.rejects(getOrgData('ratelimited'), { status: 403 });
  await assert.rejects(getOrgData('secondaryratelimited'), { status: 403 });
  await assert.rejects(getOrgData('secondarynoretry'), { status: 403 });
});

test('organization: a GitHub user instead, their own public repositories', async () => {
  const { contributorData, repoData } = await getOrgData('medz');
  assert.deepEqual(contributorData, { medz: 42 });
  assert.deepEqual(repoData, { app: { stars: 7 } });
  assert.deepEqual(
    requests.filter((r) => !r.path.startsWith('/repos/')).map((r) => r.path),
    ['/orgs/medz/repos?page=1&per_page=100&type=public', '/users/medz/repos?page=1&per_page=100&type=owner'],
  );
});

test('organization: neither an organization nor a user still fails', async () => {
  await assert.rejects(getOrgData('nobody'), { status: 404 });
});

test('organization: a 404 after the first page still fails, without listing user repositories', async () => {
  await assert.rejects(getOrgData('vanishing'), { status: 404 });
  assert.ok(!requests.some((r) => r.path.startsWith('/users/vanishing/')));
});
