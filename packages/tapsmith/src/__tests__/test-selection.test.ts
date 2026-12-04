import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyCliConfigOverrides, resolveTestSelection } from '../test-selection.js';
import { isExplicitWorkers, type TapsmithConfig } from '../config.js';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-selection-')));
  for (const rel of ['a/one.test.ts', 'a/two.test.ts', 'b/three.test.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '', 'utf-8');
  }
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function config(overrides: Partial<TapsmithConfig> = {}): TapsmithConfig {
  return {
    timeout: 30_000,
    retries: 0,
    screenshot: 'only-on-failure',
    testMatch: ['**/*.test.ts'],
    daemonAddress: 'localhost:50051',
    rootDir: root,
    outputDir: 'tapsmith-results',
    workers: 1,
    launchEmulators: false,
    ...overrides,
  };
}

const rel = (files: string[]) => files.map((f) => path.relative(root, f));

describe('applyCliConfigOverrides', () => {
  it('lets the flags win over the config', () => {
    const c = config({ grep: /@config/, trace: 'off', projects: [{ name: 'p', use: { retries: 3 } }] });
    applyCliConfigOverrides(c, { grep: /@cli/, trace: 'on', retries: 1, workers: 2 });
    expect(c.grep).toEqual(/@cli/);
    expect(c.trace).toBe('on');
    expect(c.retries).toBe(1);
    expect(c.projects?.[0].use?.retries).toBe(1);
    expect(c.workers).toBe(2);
    expect(isExplicitWorkers(c)).toBe(true);
  });

  it('leaves the config alone without flags', () => {
    const c = config({ grep: /@config/ });
    applyCliConfigOverrides(c, {});
    expect(c).toEqual(config({ grep: /@config/ }));
  });
});

describe('resolveTestSelection', () => {
  it('selects every file without projects', async () => {
    const result = await resolveTestSelection(config(), { files: [] });
    expect(rel(result.selection!.testFiles)).toEqual(['a/one.test.ts', 'a/two.test.ts', 'b/three.test.ts']);
    expect(result.selection!.projects[0].synthesized).toBe(true);
  });

  it('selects each project\'s files, and only the --project ones with their dependencies', async () => {
    const c = config({ projects: [
      { name: 'a', testMatch: ['a/**/*.test.ts'] },
      { name: 'b', testMatch: ['b/**/*.test.ts'], dependencies: ['a'] },
      { name: 'other', testMatch: ['b/**/*.test.ts'] },
    ] });
    const result = await resolveTestSelection(c, { files: [], project: ['b'] });
    expect(result.selection!.projects.map((p) => p.name)).toEqual(['a', 'b']);
    expect(result.selection!.projectWaves.map((w) => w.map((p) => p.name))).toEqual([['a'], ['b']]);
    expect(rel(result.selection!.testFiles)).toEqual(['a/one.test.ts', 'a/two.test.ts', 'b/three.test.ts']);
  });

  it('narrows to the file arguments', async () => {
    const result = await resolveTestSelection(config(), { files: ['a/one.test.ts'] });
    expect(rel(result.selection!.testFiles)).toEqual(['a/one.test.ts']);
  });

  it('refuses a --project the config no longer declares', async () => {
    const result = await resolveTestSelection(config({ projects: [{ name: 'a' }] }), { files: [], project: ['gone'] });
    expect(result.refusal).toMatch(/gone/);
  });

  it('refuses --project without projects', async () => {
    const result = await resolveTestSelection(config(), { files: [], project: ['a'] });
    expect(result.refusal).toMatch(/requires a "projects" array/);
  });

  it('refuses a selection with no test file, naming the patterns', async () => {
    const result = await resolveTestSelection(config({ testMatch: ['nothing/**/*.ts'] }), { files: [] });
    expect(result.refusal).toMatch(/^No tests found\.\nNo file under .* matches testMatch nothing\/\*\*\/\*\.ts/);
  });
});
