import { gql } from 'graphql-tag';
import { get } from 'lodash';
import PQueue from 'p-queue';

import { logger } from '../logger';

import cache from './cache';
import { getOrgData, getRepoData } from './github';
import { graphqlRequest } from './graphql';
import { sortObjectByValue } from './utils';

const CONCURRENCY = 5;

const IGNORE_SLUGS = (process.env.IGNORE_SLUGS || '').split(',');

const queue = new PQueue({ concurrency: CONCURRENCY });

// An entry is refreshed in the background once it is older than STALE_AFTER, and served meanwhile.
// It is kept much longer than that, so a banner whose cache is stale never waits for GitHub.
const STALE_AFTER = 24 * 60 * 60 * 1000; // 1 day
const EXPIRES_IN = 7 * 24 * 60 * 60; // 7 days, in seconds

// Updates in progress by slug, so concurrent requests (cold or stale) share one GitHub fetch
const updating = new Map();

// How long a request waits for an update (slow organization scans keep running and fill the cache later)
const WAIT_FOR_UPDATE = 10 * 1000;

const accountQuery = gql /* GraphQL */ `
  query GithubContributors($collectiveSlug: String) {
    account(slug: $collectiveSlug) {
      id
      name
      slug
      githubHandle
      settings
    }
  }
`;

const fetchAccount = async (collectiveSlug) => {
  const result = await graphqlRequest(accountQuery, { collectiveSlug });
  return result.account;
};

// Entries written before `fetchedAt` was introduced are the contributors themselves: served, and stale.
// `notFound` entries remember a permanent failure (GitHub 404, no or invalid GitHub information).
const readEntry = (entry) => {
  if (entry.fetchedAt && (entry.contributors || entry.notFound)) {
    return entry;
  }
  return { contributors: entry, fetchedAt: 0 };
};

const notFoundError = (collectiveSlug) =>
  new Error(`No collective found with GitHub contributors for slug ${collectiveSlug}`);

const startUpdate = (collectiveSlug) => {
  if (!updating.has(collectiveSlug)) {
    logger.info(`Updating contributors for collective '${collectiveSlug}'`);
    const promise = fetchAccount(collectiveSlug)
      .then(updateContributors)
      .catch((e) => {
        logger.warn(`Error while updating contributors for '${collectiveSlug}': ${e.message}`);
        throw e;
      })
      .finally(() => updating.delete(collectiveSlug));
    promise.catch(() => {}); // Avoid an unhandled rejection when nobody waits for it anymore
    updating.set(collectiveSlug, promise);
  }
  return updating.get(collectiveSlug);
};

const waitForUpdate = (collectiveSlug) => {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Not available. Fetching contributors for collective '${collectiveSlug}'`)),
      WAIT_FOR_UPDATE,
    );
  });
  return Promise.race([startUpdate(collectiveSlug), timeout]).finally(() => clearTimeout(timer));
};

export async function fetchContributors({ collectiveSlug }) {
  collectiveSlug = collectiveSlug.toLowerCase();

  if (IGNORE_SLUGS.includes(collectiveSlug)) {
    throw new Error(`No collective found with slug ${collectiveSlug} (ignored)`);
  }

  const cached = await cache.get(`contributors_${collectiveSlug}`);
  if (cached) {
    const { contributors, notFound, fetchedAt } = readEntry(cached);
    if (Date.now() - fetchedAt > STALE_AFTER) {
      startUpdate(collectiveSlug);
    }
    if (notFound) {
      throw notFoundError(collectiveSlug);
    }
    return contributors;
  }

  return waitForUpdate(collectiveSlug);
}

// Resolves with the contributors; rejects with a not found error (remembered) or the transient error (not remembered)
const updateContributors = async (collective) => {
  let org = get(collective, 'settings.githubOrg');
  let repo = get(collective, 'settings.githubRepo');

  if (collective.githubHandle) {
    if (collective.githubHandle.includes('/')) {
      repo = collective.githubHandle;
    } else {
      org = collective.githubHandle;
    }
  }

  let fetchData;
  let what;
  if (org) {
    what = `org '${org}'`;
    fetchData = () => getOrgData(org);
  } else if (repo) {
    const split = repo.split('/');
    if (split.length !== 2) {
      logger.warn(`Invalid GitHub information (githubRepo) for collective '${collective.slug}'`);
      return rememberNotFound(collective);
    }
    what = `repo '${repo}'`;
    fetchData = () => getRepoData({ owner: split[0], repo: split[1] });
  } else {
    logger.warn(`No GitHub information available for collective '${collective.slug}'`);
    return rememberNotFound(collective);
  }

  try {
    return await queue.add(() => fetchData().then((data) => updateCollectiveGithubData(collective, data)));
  } catch (e) {
    logger.error(`Error while fetching ${what} for collective '${collective.slug}': ${e.message}`);
    logger.debug(e);
    if (e.status === 404) {
      return rememberNotFound(collective);
    }
    // Transient (GitHub 5xx, rate limit, network): answered 503 by the banner, and not remembered
    throw new Error(`Not available. Fetching ${what} for collective '${collective.slug}': ${e.message}`, {
      cause: e,
    });
  }
};

const rememberNotFound = async (collective) => {
  await cache.set(`contributors_${collective.slug}`, { notFound: true, fetchedAt: Date.now() }, EXPIRES_IN);
  throw notFoundError(collective.slug);
};

const updateCollectiveGithubData = async (collective, githubData) => {
  const githubContributors = sortObjectByValue(githubData.contributorData);

  await cache.set(
    `contributors_${collective.slug}`,
    { contributors: githubContributors, fetchedAt: Date.now() },
    EXPIRES_IN,
  );

  logger.info(`Successfully updated contributors for '${collective.slug}'`);
  return githubContributors;
};
