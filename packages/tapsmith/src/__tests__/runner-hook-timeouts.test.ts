import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  collectResults,
  runTestFile,
  type RunOptions,
} from '../runner.js';
import type { TapsmithConfig } from '../config.js';
import { STOPPED_BY_USER } from '../abort.js';

// PILOT-583: hooks used to run unbounded, so a beforeAll/beforeEach/afterEach/
// afterAll awaiting something that never settles hung the whole run — no
// failure, no summary. Each hook now gets a budget equal to the test timeout
// (the config `timeout` × 3), like the test body, and a hook that runs out of
// it fails with an error naming the hook.

/** config.timeout 50 → a 150 ms test (and hook) budget. */
const ACTION_TIMEOUT = 50;
const BUDGET = ACTION_TIMEOUT * 3;

function makeConfig(overrides: Partial<TapsmithConfig> = {}): TapsmithConfig {
  return {
    timeout: ACTION_TIMEOUT,
    retries: 0,
    screenshot: 'never',
    testMatch: [],
    daemonAddress: 'localhost:50051',
    rootDir: '/tmp',
    outputDir: 'out',
    workers: 1,
    launchEmulators: false,
    ...overrides,
  };
}

function makeOpts(overrides: Partial<RunOptions> = {}): RunOptions {
  return { config: makeConfig(), devices: [], resetCapabilities: {}, runMode: 'test', networkApisInRun: false, ...overrides };
}

const runnerUrl = pathToFileURL(path.resolve('src/runner.ts')).href;
const fenceUrl = pathToFileURL(path.resolve('src/attempt-fence.ts')).href;
const progressUrl = pathToFileURL(path.resolve('src/action-progress.ts')).href;
let tempDir: string;

function writeFile(name: string, source: string): string {
  const filePath = path.join(tempDir, name);
  fs.writeFileSync(
    filePath,
    `import { test, describe, beforeAll, afterAll, beforeEach, afterEach } from ${JSON.stringify(runnerUrl)};\n`
    + `import { isCurrentAttemptClosed } from ${JSON.stringify(fenceUrl)};\n`
    + `import { withActionProgress } from ${JSON.stringify(progressUrl)};\n`
    + `const never = () => new Promise(() => {});\n`
    + `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n`
    + `const slowDeviceAction = (ms) => withActionProgress('restartApp', undefined, () => sleep(ms));\n`
    + source,
  );
  return filePath;
}

function stderrText(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((c) => String(c[0])).join('');
}

beforeEach(() => {
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-hook-timeouts-')));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).__pilot583;
});

describe('runTestFile — hook timeouts (PILOT-583)', () => {
  it('fails every test of the scope when a beforeAll never settles, naming the hook', async () => {
    const filePath = writeFile('before-all.test.mjs', `
      describe('scope', () => {
        beforeAll(async () => { await never(); });
        test('one', async () => {});
        test('two', async () => {});
      });
      test('outside the scope', async () => {});
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    // (A file's own tests are reported before its describes'.)
    expect(results.map((r) => [r.fullName, r.status])).toEqual([
      ['outside the scope', 'passed'],
      ['scope > one', 'failed'],
      ['scope > two', 'failed'],
    ]);
    expect(results[1].error!.message).toBe(
      `"beforeAll" hook at before-all.test.mjs:9 timed out after ${BUDGET}ms`,
    );
    // The stack points at the hook, so reporters show its code frame.
    expect(results[1].error!.stack).toContain(`${filePath}:9`);
  });

  it('fails the test when a beforeEach never settles, and still runs afterEach and the next test', async () => {
    const filePath = writeFile('before-each.test.mjs', `
      globalThis.__pilot583 = [];
      let calls = 0;
      beforeEach(async () => { if (calls++ === 0) await never(); });
      afterEach(async () => { globalThis.__pilot583.push('afterEach'); });
      test('hangs in setup', async () => { globalThis.__pilot583.push('body 1'); });
      test('next', async () => { globalThis.__pilot583.push('body 2'); });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => [r.fullName, r.status])).toEqual([
      ['hangs in setup', 'failed'],
      ['next', 'passed'],
    ]);
    expect(results[0].error!.message).toBe(
      `"beforeEach" hook at before-each.test.mjs:10 timed out after ${BUDGET}ms`,
    );
    expect((globalThis as Record<string, unknown>).__pilot583).toEqual(['afterEach', 'body 2', 'afterEach']);
  });

  it('fails a passing test when an afterEach never settles, and still runs the remaining afterEach hooks', async () => {
    const filePath = writeFile('after-each.test.mjs', `
      globalThis.__pilot583 = [];
      describe('scope', () => {
        afterEach(async () => { await never(); });
        test('passes its body', async () => {});
      });
      afterEach(async () => { globalThis.__pilot583.push('outer afterEach'); });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('failed');
    expect(result.error!.message).toBe(
      `"afterEach" hook at after-each.test.mjs:10 timed out after ${BUDGET}ms`,
    );
    expect((globalThis as Record<string, unknown>).__pilot583).toEqual(['outer afterEach']);
  });

  it('keeps a failed test\'s own error first and adds the afterEach timeout after it', async () => {
    const filePath = writeFile('after-each-failed.test.mjs', `
      afterEach(async () => { await never(); });
      test('fails', async () => { throw new Error('Element not found'); });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('failed');
    expect(result.error!.message).toBe(
      'Element not found\n\n--- Additionally ---\n'
      + `"afterEach" hook at after-each-failed.test.mjs:8 timed out after ${BUDGET}ms`,
    );
  });

  it('reports an afterAll that never settles like a throwing afterAll, and the run finishes', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const filePath = writeFile('after-all.test.mjs', `
      describe('scope', () => {
        afterAll(async () => { await never(); });
        test('one', async () => {});
      });
      test('after the scope', async () => {});
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => [r.fullName, r.status])).toEqual([
      ['after the scope', 'passed'],
      ['scope > one', 'passed'],
    ]);
    expect(stderrText(stderr)).toContain(
      `[tapsmith] afterAll hook error: "afterAll" hook at after-all.test.mjs:9 timed out after ${BUDGET}ms`,
    );
  });

  it('lets a slow hook that finishes within the budget pass', async () => {
    const filePath = writeFile('slow.test.mjs', `
      beforeAll(async () => { await sleep(${BUDGET / 3}); });
      beforeEach(async () => { await sleep(${BUDGET / 3}); });
      afterEach(async () => { await sleep(${BUDGET / 3}); });
      test('passes', async () => {});
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
  });

  it('gives each hook its own budget rather than sharing one across hooks', async () => {
    const filePath = writeFile('each-own-budget.test.mjs', `
      beforeEach(async () => { await sleep(${Math.round(BUDGET * 0.6)}); });
      beforeEach(async () => { await sleep(${Math.round(BUDGET * 0.6)}); });
      test('passes', async () => {});
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
  });

  it('applies a scope\'s larger test.use({ timeout }) to its hooks', async () => {
    const filePath = writeFile('scope-timeout.test.mjs', `
      describe('scope', () => {
        test.use({ timeout: ${BUDGET * 3} });
        beforeEach(async () => { await sleep(${BUDGET * 2}); });
        test('passes', async () => {});
      });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
  });

  it('gives a nested describe that declares no test.use({ timeout }) its parent\'s budget, for tests and hooks', async () => {
    const filePath = writeFile('nested-inherit.test.mjs', `
      describe('outer', () => {
        test.use({ timeout: ${BUDGET * 4} });
        describe('middle', () => {
          describe('inner', () => {
            beforeAll(async () => { await sleep(${BUDGET * 2}); });
            beforeEach(async () => { await sleep(${BUDGET * 2}); });
            afterEach(async () => { await sleep(${BUDGET * 2}); });
            test('inherits', async () => { await sleep(${BUDGET * 2}); });
          });
        });
      });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
  });

  it('lets a nested describe override its parent\'s timeout, and a sibling keeps the parent\'s', async () => {
    const filePath = writeFile('nested-override.test.mjs', `
      describe('outer', () => {
        test.use({ timeout: ${BUDGET * 4} });
        describe('overrides', () => {
          test.use({ timeout: ${BUDGET * 2} });
          test('a test past its own budget fails', async () => { await sleep(${BUDGET * 3}); });
        });
        describe('inherits', () => {
          test('a test inside the parent budget passes', async () => { await sleep(${BUDGET * 3}); });
        });
      });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => [r.fullName, r.status])).toEqual([
      ['outer > overrides > a test past its own budget fails', 'failed'],
      ['outer > inherits > a test inside the parent budget passes', 'passed'],
    ]);
  });

  it('does not count time inside slow device actions against a hook\'s budget, as for a test body', async () => {
    const filePath = writeFile('device-action.test.mjs', `
      beforeEach(async () => { await slowDeviceAction(${BUDGET * 2}); });
      test('passes', async () => {});
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
  });

  it('names the registration line of a hook registered on a test.extend() result', async () => {
    const filePath = writeFile('extended.test.mjs', `
      const extended = test.extend({ answer: async ({}, use) => { await use(42); } });
      extended.beforeEach(async ({ answer }) => { await never(); });
      extended('t', async ({ answer }) => {});
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('failed');
    expect(result.error!.message).toBe(
      `"beforeEach" hook at extended.test.mjs:9 timed out after ${BUDGET}ms`,
    );
  });

  it('still tears down the fixtures of a beforeAll that timed out', async () => {
    const filePath = writeFile('fixture-teardown.test.mjs', `
      globalThis.__pilot583 = [];
      const extended = test.extend({
        resource: async ({}, use) => { await use('r'); globalThis.__pilot583.push('torn down'); },
      });
      describe('scope', () => {
        extended.beforeAll(async ({ resource }) => { await never(); });
        extended('t', async () => {});
      });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('failed');
    expect((globalThis as Record<string, unknown>).__pilot583).toEqual(['torn down']);
  });

  it('fences a timed-out hook: calls it makes afterwards are refused like a timed-out test body\'s', async () => {
    const filePath = writeFile('fence.test.mjs', `
      beforeEach(async () => {
        await sleep(${BUDGET * 2});
        globalThis.__pilot583 = isCurrentAttemptClosed();
      });
      test('hangs in setup', async () => {});
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));
    await new Promise((r) => setTimeout(r, BUDGET * 2));

    expect(result.status).toBe('failed');
    expect((globalThis as Record<string, unknown>).__pilot583).toBe(true);
  });

  it('does not fence a hook that finished: work it started for the test keeps running', async () => {
    const filePath = writeFile('no-fence.test.mjs', `
      let pending;
      beforeEach(async () => {
        pending = sleep(10).then(() => isCurrentAttemptClosed());
      });
      test('awaits what the hook started', async () => {
        globalThis.__pilot583 = await pending;
      });
    `);

    const [result] = collectResults(await runTestFile(filePath, makeOpts()));

    expect(result.status).toBe('passed');
    expect((globalThis as Record<string, unknown>).__pilot583).toBe(false);
  });

  it('keeps a stopped test reported as stopped when its afterEach then times out', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const controller = new AbortController();
    const filePath = writeFile('abort-after-each.test.mjs', `
      afterEach(async () => { await never(); });
      test('stopped mid-body', async () => { await never(); });
    `);

    setTimeout(() => controller.abort(), 20);
    const [result] = collectResults(await runTestFile(filePath, makeOpts({ abortSignal: controller.signal })));

    // UI mode and MCP tell a stopped test from a failed one by this exact message.
    expect(result.error?.message).toBe(STOPPED_BY_USER);
    expect(stderrText(stderr)).toContain(
      `[tapsmith] afterEach hook error: "afterEach" hook at abort-after-each.test.mjs:8 timed out after ${BUDGET}ms`,
    );
  });

  it('stops a hung beforeAll when the run is stopped, without waiting for the timeout', async () => {
    const controller = new AbortController();
    const filePath = writeFile('abort-before-all.test.mjs', `
      beforeAll(async () => { await never(); });
      test('never starts', async () => {});
    `);

    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    await runTestFile(filePath, makeOpts({
      config: makeConfig({ timeout: 10_000 }),
      abortSignal: controller.signal,
    }));

    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('stops a hung beforeEach when the run is stopped, without waiting for the timeout', async () => {
    const controller = new AbortController();
    const filePath = writeFile('abort.test.mjs', `
      beforeEach(async () => { await never(); });
      test('hangs in setup', async () => {});
    `);

    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    const [result] = collectResults(await runTestFile(filePath, makeOpts({
      config: makeConfig({ timeout: 10_000 }),
      abortSignal: controller.signal,
    })));

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.error?.name).toBe('AbortError');
  });
});

// A hook that throws fails its test(s) under the test's name; the message
// names the hook, since an SDK error's stack may carry no frame of the hook.
describe('runTestFile — hook failures name the hook', () => {
  it('labels a throwing beforeEach with the hook and its location, and runs the next test', async () => {
    const filePath = writeFile('each-throws.test.mjs', `
      let calls = 0;
      beforeEach(async () => { if (calls++ === 0) throw new Error('boom'); });
      test('first', async () => {});
      test('second', async () => {});
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => [r.fullName, r.status])).toEqual([['first', 'failed'], ['second', 'passed']]);
    expect(results[0].error!.message).toBe('"beforeEach" hook at each-throws.test.mjs:9 failed: boom');
    expect(results[0].error!.stack).toContain(`${filePath}:9`);
  });

  it('labels every test a throwing beforeAll fails', async () => {
    const filePath = writeFile('all-throws.test.mjs', `
      describe('scope', () => {
        beforeAll(async () => { throw new Error('no login'); });
        test('one', async () => {});
        test('two', async () => {});
      });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => r.error?.message)).toEqual([
      '"beforeAll" hook at all-throws.test.mjs:9 failed: no login',
      '"beforeAll" hook at all-throws.test.mjs:9 failed: no login',
    ]);
    // Reporters that group by file need it on these too.
    expect(results.map((r) => r.filePath)).toEqual([filePath, filePath]);
  });

  it('labels one error thrown by two hooks with each hook\'s own location, leaving the first test\'s label alone', async () => {
    const filePath = writeFile('shared-error.test.mjs', `
      const shared = new Error('not ready');
      describe('a', () => {
        beforeAll(async () => { throw shared; });
        test('one', async () => {});
      });
      describe('b', () => {
        beforeEach(async () => { throw shared; });
        test('two', async () => {});
      });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));

    expect(results.map((r) => r.error?.message)).toEqual([
      '"beforeAll" hook at shared-error.test.mjs:10 failed: not ready',
      '"beforeEach" hook at shared-error.test.mjs:14 failed: not ready',
    ]);
  });

  it('labels an error whose message is read-only (a DOMException) or that is frozen, without losing it', async () => {
    const filePath = writeFile('readonly.test.mjs', `
      describe('dom', () => {
        beforeEach(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
        test('a', async () => {});
      });
      describe('frozen', () => {
        beforeEach(() => { throw Object.freeze(new Error('frozen one')); });
        test('b', async () => {});
      });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));
    const byName = Object.fromEntries(results.map((r) => [r.fullName, r.error]));

    expect(byName['dom > a']!.message).toBe('"beforeEach" hook at readonly.test.mjs:9 failed: The operation was aborted due to timeout');
    expect(byName['frozen > b']!.message).toBe('"beforeEach" hook at readonly.test.mjs:13 failed: frozen one');
    expect(byName['frozen > b']!.stack).toContain(`${filePath}:13`);
  });

  it('labels a non-Error throw, keeps every line of a multi-line message, and leaves body errors alone', async () => {
    const filePath = writeFile('mixed.test.mjs', `
      describe('string', () => {
        beforeEach(() => { throw 'plain string'; });
        test('a', async () => {});
      });
      describe('multi', () => {
        beforeEach(() => { throw new Error('line one\\nline two'); });
        test('b', async () => {});
      });
      test('body', async () => { throw new Error('from the body'); });
    `);

    const results = collectResults(await runTestFile(filePath, makeOpts()));
    const byName = Object.fromEntries(results.map((r) => [r.fullName, r.error?.message]));

    expect(byName['string > a']).toBe('"beforeEach" hook at mixed.test.mjs:9 failed: plain string');
    expect(byName['multi > b']).toBe('"beforeEach" hook at mixed.test.mjs:13 failed: line one\nline two');
    expect(byName.body).toBe('from the body');
  });
});
