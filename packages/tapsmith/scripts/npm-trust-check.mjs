#!/usr/bin/env node
// Checks, before release.yml publishes anything, that npm will accept this
// workflow as the trusted publisher of every package it publishes (PILOT-1673).
//
//   node packages/tapsmith/scripts/npm-trust-check.mjs   # in GitHub Actions, with id-token: write
//
// release.yml publishes with npm trusted publishing: npm swaps the job's GitHub
// OIDC ID token for a short-lived publish token, so no npm token is stored. When
// that swap fails, npm says nothing and falls back to whatever token is
// configured (setup-node's placeholder), so a package with no trusted publisher
// shows up only as `E404 Not Found - PUT`, after the packages before it have
// already been published. This script makes the same swap npm makes
// (lib/utils/oidc.js in the npm CLI) for every package up front, and fails the
// release with the package and the command that fixes it. The tokens it gets
// are discarded and never printed.
//
// Unit-tested by src/__tests__/npm-trust-check.test.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const ATTEMPTS = 4;

/**
 * The name of every package release.yml publishes: the SDK, the React Native
 * hooks, and each `npm-packages/*` platform package, sorted.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function packagesToPublish(repoRoot) {
  const dirs = [path.join(repoRoot, 'packages/tapsmith'), path.join(repoRoot, 'packages/tapsmith-react-native')];
  const platformRoot = path.join(repoRoot, 'npm-packages');
  for (const entry of fs.readdirSync(platformRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) dirs.push(path.join(platformRoot, entry.name));
  }
  const names = [];
  for (const dir of dirs) {
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    names.push(JSON.parse(fs.readFileSync(manifest, 'utf8')).name);
  }
  return names.sort();
}

/**
 * The running workflow's file name (`release.yml`), which is what an npm
 * trusted publisher names.
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function workflowFile(env) {
  const ref = env.GITHUB_WORKFLOW_REF;
  const match = ref && /\.github\/workflows\/([^@/]+)@/.exec(ref);
  if (!match) throw new Error('GITHUB_WORKFLOW_REF is not set: this check runs only inside a GitHub Actions workflow');
  return match[1];
}

/**
 * The command that makes this repository's workflow a trusted publisher of
 * `name` (needs an npm with `npm trust` and a maintainer logged in with 2FA).
 * @param {string} name
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
export function trustCommand(name, env) {
  return `npm trust github ${name} --file ${workflowFile(env)} --repository ${env.GITHUB_REPOSITORY} --allow-publish`;
}

/** @param {string} name */
function escapedName(name) {
  return name.replace('/', '%2f');
}

/**
 * Fetches with retries for the failures that are npm's or the network's, not
 * ours: a dropped connection, 429 and 5xx.
 * @returns {Promise<{ response?: Response, error?: string }>}
 */
async function fetchWithRetry(fetch, sleep, url, init) {
  let last = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.status !== 429 && response.status < 500) return { response };
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (attempt < ATTEMPTS) await sleep(1000 * 2 ** (attempt - 1));
  }
  return { error: `did not answer after ${ATTEMPTS} attempts (last: ${last})` };
}

/** @param {Response} response */
async function bodyOf(response) {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/**
 * Asks npm, for each package, for the publish token release.yml's `npm
 * publish` would get, and reports which packages npm refuses.
 * @param {{
 *   packages: string[],
 *   env: Record<string, string | undefined>,
 *   fetch?: typeof globalThis.fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   registry?: string,
 * }} options
 * @returns {Promise<{ passed: string[], failures: { name: string, reason: string, fix: string }[] }>}
 */
export async function checkTrustedPublishing({
  packages,
  env,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  registry = DEFAULT_REGISTRY,
}) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Error(
      'No GitHub OIDC token available: the job needs `permissions: id-token: write` (and must run in GitHub Actions)',
    );
  }

  const idTokenUrl = new URL(requestUrl);
  idTokenUrl.searchParams.append('audience', `npm:${new URL(registry).hostname}`);
  // A fresh ID token for every package, as `npm publish` gets one per publish:
  // a registry may refuse an ID token it has already seen, and one token can
  // expire while a slow registry is being retried.
  const seenIdTokens = [];
  const getIdToken = async () => {
    const reply = await fetchWithRetry(fetch, sleep, idTokenUrl.href, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${requestToken}` },
    });
    if (!reply.response) throw new Error(`Could not get a GitHub ID token for npm: GitHub ${reply.error}`);
    const body = await bodyOf(reply.response);
    if (!reply.response.ok || typeof body?.value !== 'string') {
      throw new Error(`Could not get a GitHub ID token for npm (HTTP ${reply.response.status})`);
    }
    seenIdTokens.push(body.value);
    return body.value;
  };
  const redact = (/** @type {string} */ text) =>
    seenIdTokens.reduce((redacted, token) => redacted.split(token).join('***'), text);

  const passed = [];
  const failures = [];
  for (const name of packages) {
    const fix = trustCommand(name, env);
    const idToken = await getIdToken();
    const exchange = await fetchWithRetry(
      fetch,
      sleep,
      new URL(`/-/npm/v1/oidc/token/exchange/package/${escapedName(name)}`, registry).href,
      { method: 'POST', headers: { Accept: 'application/json', Authorization: `Bearer ${idToken}` } },
    );
    if (!exchange.response) {
      failures.push({ name, reason: `npm ${exchange.error}`, fix: `re-run the job; if it persists, check https://status.npmjs.org` });
      continue;
    }
    const { response } = exchange;
    const body = await bodyOf(response);
    if (response.ok) {
      if (typeof body?.token === 'string' && body.token) passed.push(name);
      else failures.push({ name, reason: `npm answered HTTP ${response.status} but issued no token`, fix });
      continue;
    }

    // Refused. A package that does not exist yet cannot have a trusted
    // publisher at all: it has to be published once by hand first.
    const packument = await fetchWithRetry(fetch, sleep, new URL(`/${escapedName(name)}`, registry).href, {
      headers: { Accept: 'application/json' },
    });
    if (packument.response?.status === 404) {
      failures.push({
        name,
        reason: 'the package is not on npm yet, so it cannot have a trusted publisher',
        // A throwaway version, never the release's own: the package directory
        // holds no binaries (they are release build artifacts), and a hand
        // published release version would be skipped by the publish job as
        // "already exists", leaving that empty package in the release.
        fix:
          'publish an empty placeholder version first, never the release version: in an empty directory, ' +
          `logged in with 2FA, run \`npm init -y && npm pkg set name=${name} version=0.0.0-placeholder && ` +
          `npm publish --access public --tag placeholder\`, then: ${fix}`,
      });
      continue;
    }
    const message = typeof body?.message === 'string' ? `: ${redact(body.message)}` : '';
    failures.push({
      name,
      reason: `npm has no trusted publisher for it matching this workflow (HTTP ${response.status}${message})`,
      fix,
    });
  }
  return { passed, failures };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  try {
    const packages = packagesToPublish(repoRoot);
    const { passed, failures } = await checkTrustedPublishing({ packages, env: process.env });
    for (const name of passed) console.log(`✓ ${name}`);
    for (const failure of failures) {
      console.log(`::error title=npm trusted publishing::${failure.name}: ${failure.reason}. Fix: ${failure.fix}`);
    }
    if (failures.length) {
      console.log(
        `\n${failures.length} of ${packages.length} packages would fail to publish, so nothing is published. ` +
          'See "Trusted publishing" in .github/releasing.md.',
      );
      process.exit(1);
    }
    console.log(`\nnpm accepts this workflow as the trusted publisher of all ${packages.length} packages.`);
  } catch (error) {
    console.log(`::error title=npm trusted publishing::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
