/**
 * The pre-publish trusted-publishing check release.yml runs before anything
 * reaches npm (PILOT-1673). npm's own OIDC exchange fails silently and falls
 * back to whatever token is configured, so a package without a trusted
 * publisher only shows up as a misleading E404 — after the other packages
 * have already published.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkTrustedPublishing,
  packagesToPublish,
  trustCommand,
  workflowFile,
} from '../../scripts/npm-trust-check.mjs';

const REGISTRY = 'https://registry.npmjs.org';
const ID_TOKEN = 'header.payload.signature-of-the-github-id-token';
const NPM_TOKEN = 'npm_short-lived-publish-token';

const env = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example/idtoken?api-version=2.0',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
  GITHUB_REPOSITORY: 'tapsmith/tapsmith',
  GITHUB_WORKFLOW_REF: 'tapsmith/tapsmith/.github/workflows/release.yml@refs/tags/v0.11.0',
};

interface Call {
  method: string;
  url: string;
  authorization: string | null;
}

type Reply = { status: number; body?: unknown } | Error;

/**
 * A fetch that answers from a route table. A route maps to one reply, or to a
 * list consumed one per call (the last one repeats).
 */
function fakeFetch(routes: Record<string, Reply | Reply[]>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({ method, url: input, authorization: headers.get('authorization') });
    const key = `${method} ${input}`;
    const route = routes[key];
    if (route === undefined) throw new Error(`unexpected request: ${key}`);
    const reply = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]) : route;
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
  };
  return { fetch, calls };
}

const idTokenRoute = {
  [`GET ${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=npm%3Aregistry.npmjs.org`]: { status: 200, body: { value: ID_TOKEN } },
};
const exchange = (escaped: string) => `POST ${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${escaped}`;
const packument = (escaped: string) => `GET ${REGISTRY}/${escaped}`;

const noSleep = async () => {};

describe('checkTrustedPublishing', () => {
  it('passes every package npm will issue a publish token for', async () => {
    const { fetch, calls } = fakeFetch({
      [`GET ${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=npm%3Aregistry.npmjs.org`]: [
        { status: 200, body: { value: 'id-token-1' } },
        { status: 200, body: { value: 'id-token-2' } },
      ],
      [exchange('tapsmith')]: { status: 201, body: { token: NPM_TOKEN } },
      [exchange('@tapsmith%2fcore-linux-x64')]: { status: 201, body: { token: NPM_TOKEN } },
    });
    const result = await checkTrustedPublishing({
      packages: ['tapsmith', '@tapsmith/core-linux-x64'],
      env,
      fetch,
      sleep: noSleep,
    });
    expect(result.failures).toEqual([]);
    expect(result.passed).toEqual(['tapsmith', '@tapsmith/core-linux-x64']);
    // Like `npm publish`, which fetches a fresh GitHub ID token for each
    // package, every exchange gets its own token: a registry may refuse an ID
    // token it has already seen, and one token can expire during a slow run.
    expect(calls.map((c) => [c.method, c.authorization])).toEqual([
      ['GET', 'Bearer request-token'],
      ['POST', 'Bearer id-token-1'],
      ['GET', 'Bearer request-token'],
      ['POST', 'Bearer id-token-2'],
    ]);
  });

  it('fails a package with no trusted publisher, naming the fix', async () => {
    const { fetch } = fakeFetch({
      ...idTokenRoute,
      [exchange('tapsmith')]: { status: 201, body: { token: NPM_TOKEN } },
      [exchange('@tapsmith%2freact-native')]: {
        status: 404,
        body: { message: 'No trusted publisher configured for this package' },
      },
      [packument('@tapsmith%2freact-native')]: { status: 200, body: { name: '@tapsmith/react-native' } },
    });
    const result = await checkTrustedPublishing({
      packages: ['tapsmith', '@tapsmith/react-native'],
      env,
      fetch,
      sleep: noSleep,
    });
    expect(result.passed).toEqual(['tapsmith']);
    expect(result.failures).toEqual([
      {
        name: '@tapsmith/react-native',
        reason: 'npm has no trusted publisher for it matching this workflow (HTTP 404: No trusted publisher configured for this package)',
        fix: 'npm trust github @tapsmith/react-native --file release.yml --repository tapsmith/tapsmith --allow-publish',
      },
    ]);
  });

  it('tells a package that is not on npm yet apart from a missing trusted publisher', async () => {
    const { fetch } = fakeFetch({
      ...idTokenRoute,
      [exchange('@tapsmith%2fcore-win32-x64')]: { status: 404, body: { message: 'Not found' } },
      [packument('@tapsmith%2fcore-win32-x64')]: { status: 404, body: { error: 'Not found' } },
    });
    const result = await checkTrustedPublishing({ packages: ['@tapsmith/core-win32-x64'], env, fetch, sleep: noSleep });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].reason).toMatch(/not on npm yet/);
    // The first publish has to be a throwaway version: the package directory
    // holds no binaries (they are release build artifacts), and publishing the
    // release's own version would make the release skip it as "already exists".
    const { fix } = result.failures[0];
    expect(fix).toContain(
      'npm init -y && npm pkg set name=@tapsmith/core-win32-x64 version=0.0.0-placeholder && npm publish --access public --tag placeholder',
    );
    expect(fix).toMatch(/never the release version/);
    expect(fix).toMatch(/then: npm trust github @tapsmith\/core-win32-x64 /);
  });

  it('fails a 2xx exchange that carries no token', async () => {
    const { fetch } = fakeFetch({ ...idTokenRoute, [exchange('tapsmith')]: { status: 200, body: {} } });
    const result = await checkTrustedPublishing({ packages: ['tapsmith'], env, fetch, sleep: noSleep });
    expect(result.failures[0].reason).toMatch(/no token/);
  });

  it('retries a server error or a dropped connection, then succeeds', async () => {
    const { fetch, calls } = fakeFetch({
      ...idTokenRoute,
      [exchange('tapsmith')]: [{ status: 503 }, new TypeError('fetch failed'), { status: 201, body: { token: NPM_TOKEN } }],
    });
    const result = await checkTrustedPublishing({ packages: ['tapsmith'], env, fetch, sleep: noSleep });
    expect(result.failures).toEqual([]);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(3);
  });

  it('gives up on a package npm keeps refusing to answer', async () => {
    const { fetch, calls } = fakeFetch({ ...idTokenRoute, [exchange('tapsmith')]: { status: 502 } });
    const result = await checkTrustedPublishing({ packages: ['tapsmith'], env, fetch, sleep: noSleep });
    expect(result.failures[0].reason).toMatch(/npm did not answer.*HTTP 502/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(4);
  });

  it('refuses to run without id-token: write', async () => {
    const { fetch } = fakeFetch({});
    await expect(
      checkTrustedPublishing({
        packages: ['tapsmith'],
        env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: undefined, ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined },
        fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/id-token: write/);
  });

  it('reports GitHub refusing the ID token', async () => {
    const { fetch } = fakeFetch({
      [`GET ${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=npm%3Aregistry.npmjs.org`]: { status: 403, body: {} },
    });
    await expect(checkTrustedPublishing({ packages: ['tapsmith'], env, fetch, sleep: noSleep })).rejects.toThrow(
      /GitHub ID token.*HTTP 403/,
    );
  });

  it('never puts a token in what it returns', async () => {
    const { fetch } = fakeFetch({
      ...idTokenRoute,
      [exchange('tapsmith')]: { status: 201, body: { token: NPM_TOKEN } },
      [exchange('@tapsmith%2fagent-android')]: { status: 401, body: { message: `bad token ${ID_TOKEN}` } },
      [packument('@tapsmith%2fagent-android')]: { status: 200, body: {} },
    });
    const result = await checkTrustedPublishing({
      packages: ['tapsmith', '@tapsmith/agent-android'],
      env,
      fetch,
      sleep: noSleep,
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(NPM_TOKEN);
    expect(text).not.toContain(ID_TOKEN);
  });
});

describe('workflowFile', () => {
  it('reads the workflow file name from GITHUB_WORKFLOW_REF', () => {
    expect(workflowFile(env)).toBe('release.yml');
    expect(workflowFile({ GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/release.yaml@refs/heads/main' })).toBe('release.yaml');
  });

  it('refuses to guess outside GitHub Actions', () => {
    expect(() => workflowFile({})).toThrow(/GITHUB_WORKFLOW_REF/);
  });
});

describe('trustCommand', () => {
  it('builds the npm trust command for this repository and workflow', () => {
    expect(trustCommand('tapsmith', env)).toBe(
      'npm trust github tapsmith --file release.yml --repository tapsmith/tapsmith --allow-publish',
    );
  });
});

describe('packagesToPublish', () => {
  let root: string;
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function writePackage(dir: string, name: string) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }));
  }

  it('lists the SDK, the React Native hooks and every npm-packages/* package', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-trust-check-'));
    writePackage('packages/tapsmith', 'tapsmith');
    writePackage('packages/tapsmith-react-native', '@tapsmith/react-native');
    writePackage('npm-packages/core-linux-x64', '@tapsmith/core-linux-x64');
    writePackage('npm-packages/agent-android', '@tapsmith/agent-android');
    fs.mkdirSync(path.join(root, 'npm-packages/not-a-package'));
    expect(packagesToPublish(root)).toEqual([
      '@tapsmith/agent-android',
      '@tapsmith/core-linux-x64',
      '@tapsmith/react-native',
      'tapsmith',
    ]);
  });

  it('matches the packages this repository publishes', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-trust-check-'));
    const repo = path.resolve(__dirname, '../../../..');
    expect(packagesToPublish(repo)).toEqual([
      '@tapsmith/agent-android',
      '@tapsmith/agent-ios-simulator-arm64',
      '@tapsmith/agent-ios-simulator-x64',
      '@tapsmith/core-darwin-arm64',
      '@tapsmith/core-darwin-x64',
      '@tapsmith/core-linux-arm64',
      '@tapsmith/core-linux-x64',
      '@tapsmith/react-native',
      'tapsmith',
    ]);
  });
});
