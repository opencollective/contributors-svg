import { createOAuthAppAuth } from '@octokit/auth-oauth-app';
import { Octokit } from '@octokit/rest';
import { get, has, isArray, pick } from 'lodash';

import { logger } from '../logger';

import cache from './cache';

const compactRepo = (repo) => {
  repo = pick(repo, ['name', 'owner', 'stargazers_count', 'fork']);
  repo.owner = pick(repo.owner, ['login']);
  return repo;
};

function getOctokit() {
  const octokitParams = {};

  octokitParams.authStrategy = createOAuthAppAuth;
  octokitParams.auth = {
    clientId: process.env.CLIENT_ID,
    clientSecret: process.env.CLIENT_SECRET,
  };

  return new Octokit(octokitParams);
}

function getData(res) {
  if (has(res, ['headers', 'x-ratelimit-remaining'])) {
    logger.debug(`RateLimit Remaining: ${get(res, ['headers', 'x-ratelimit-remaining'])}`);
  }
  return res.data;
}

async function getAllOrganizationPublicRepos(org, accessToken) {
  const cacheKey = `org_repos_all_${org}`;
  const fromCache = await cache.get(cacheKey);
  if (fromCache) {
    return fromCache;
  }

  const octokit = getOctokit(accessToken);

  // The GitHub handle of a collective can be a user rather than an organization: GitHub answers 404 on
  // /orgs/:org/repos, then list the user's own public repositories.
  // https://docs.github.com/rest/repos/repos#list-organization-repositories
  // https://docs.github.com/rest/repos/repos#list-repositories-for-a-user
  /* eslint-disable camelcase */
  const listOrgRepos = (page) => octokit.repos.listForOrg({ org, page, per_page: 100, type: 'public' });
  const listUserRepos = (page) => octokit.repos.listForUser({ username: org, page, per_page: 100, type: 'owner' });
  /* eslint-enable camelcase */

  let listRepos = listOrgRepos;
  let repos = [];
  let fetchRepos;
  let page = 1;
  do {
    try {
      fetchRepos = await listRepos(page).then(getData);
    } catch (error) {
      if (error.status !== 404 || listRepos !== listOrgRepos) {
        throw error;
      }
      logger.verbose(`${org} is not a GitHub organization, listing its repositories as a user`);
      listRepos = listUserRepos;
      fetchRepos = await listRepos(page).then(getData);
    }
    repos = [...repos, ...fetchRepos];
    page++;
  } while (fetchRepos.length === 100);

  repos = repos.map(compactRepo);

  cache.set(cacheKey, repos, 5 * 60 /* 5 minutes */);

  return repos;
}

const noContentToArray = (value) => (isArray(value) ? value : []);

// Statuses of a repository that can't be read (gone, empty, blocked for legal reasons): skipped in an
// organization instead of failing its whole banner. Others (rate limit, server errors) still fail it.
const UNAVAILABLE_REPOSITORY_STATUSES = [404, 409, 451];

// A secondary rate limit can come without `retry-after` and with requests left in the primary limit: GitHub
// then only says so in the message ("You have exceeded a secondary rate limit").
// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
const isRateLimit = (error) => {
  const headers = get(error, ['response', 'headers'], {});
  const message = get(error, ['response', 'data', 'message']) || error.message || '';
  return headers['x-ratelimit-remaining'] === '0' || has(headers, 'retry-after') || /rate limit/i.test(message);
};

// A 403 that is not a rate limit is GitHub refusing this repository only: "The history or contributor
// list is too large to list contributors for this repository via the API" (torvalds/linux), or
// "Repository access blocked".
const isUnavailableRepository = (error) =>
  UNAVAILABLE_REPOSITORY_STATUSES.includes(error.status) || (error.status === 403 && !isRateLimit(error));

const getAllContributors = async (repo) => {
  const cacheKey = `repos_contributors_${repo.owner}_${repo.repo}`;
  const fromCache = await cache.get(cacheKey);
  if (fromCache) {
    return fromCache;
  }

  const octokit = getOctokit();

  const fetchParameters = { page: 1, per_page: 100 }; // eslint-disable-line camelcase

  let contributors = [];
  let fetchContributors;
  do {
    // https://octokit.github.io/rest.js/v18#repos-list-contributors
    // https://developer.github.com/v3/repos/#list-contributors
    logger.verbose(`Fetching contributors for ${repo.owner}/${repo.repo}, page ${fetchParameters.page}`);
    fetchContributors = await octokit.repos
      .listContributors({ ...repo, ...fetchParameters })
      .then(getData)
      .then(noContentToArray)
      .then((c) => c.map((repo) => pick(repo, ['login', 'contributions'])));
    contributors = [...contributors, ...fetchContributors];
    fetchParameters.page++;
  } while (fetchContributors.length === fetchParameters.per_page);

  cache.set(cacheKey, contributors, 60 * 60 /* 60 minutes */);

  return contributors;
};

export const getRepoData = (repo) => {
  logger.verbose(`Fetching repo data for ${repo.owner}/${repo.repo}`);
  return getAllContributors(repo).then((contributors) => {
    const contributorData = {};
    for (const contributor of contributors) {
      contributorData[contributor.login] = contributor.contributions;
    }
    return { contributorData };
  });
};

export const getOrgData = (org) => {
  logger.verbose(`Fetching org data for ${org}`);
  return getAllOrganizationPublicRepos(org).then(async (repos) => {
    const contributorData = {};
    const repoData = {};
    for (const repo of repos) {
      if (repo.fork) {
        continue;
      }
      let contributors;
      try {
        contributors = await getAllContributors({ owner: repo.owner.login, repo: repo.name });
      } catch (error) {
        if (!isUnavailableRepository(error)) {
          throw error;
        }
        logger.warn(`Skipping repository ${repo.owner.login}/${repo.name} of ${org}: HTTP ${error.status}`);
        continue;
      }
      for (const contributor of contributors) {
        if (contributorData[contributor.login]) {
          contributorData[contributor.login] += contributor.contributions;
        } else {
          contributorData[contributor.login] = contributor.contributions;
        }
      }
      repoData[repo.name] = { stars: repo.stargazers_count };
    }
    return { contributorData, repoData };
  });
};
