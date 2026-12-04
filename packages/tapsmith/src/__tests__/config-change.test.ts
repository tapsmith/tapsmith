import { describe, it, expect } from 'vitest';
import { classifyConfigChange, cloneDeclaredConfig } from '../config-change.js';
import type { TapsmithConfig, ProjectConfig } from '../config.js';

function config(overrides: Partial<TapsmithConfig> = {}): TapsmithConfig {
  return {
    timeout: 30_000,
    retries: 0,
    screenshot: 'only-on-failure',
    testMatch: ['**/*.test.ts'],
    daemonAddress: 'localhost:50051',
    rootDir: '/project',
    outputDir: 'tapsmith-results',
    workers: 1,
    launchEmulators: false,
    platform: 'android',
    package: 'com.example',
    apk: 'app.apk',
    ...overrides,
  };
}

const android: ProjectConfig = { name: 'android', use: { platform: 'android', package: 'com.example', apk: 'app.apk' } };
const ios: ProjectConfig = { name: 'ios', use: { platform: 'ios', package: 'com.example', app: 'App.app' } };

describe('classifyConfigChange', () => {
  it('reports nothing for an identical config, functions and regular expressions included', () => {
    const make = () => config({ grep: /@smoke/, reporter: [['list', { print: () => 'x' }]] as unknown as TapsmithConfig['reporter'] });
    const plan = classifyConfigChange(make(), make());
    expect(plan.changes).toEqual([]);
    expect(plan.applicable).toBe(false);
  });

  it('classifies test selection: testMatch, grep, grepInvert', () => {
    const plan = classifyConfigChange(config(), config({ testMatch: ['**/*.spec.ts'], grep: /@smoke/, grepInvert: [/@slow/] }));
    expect(plan.changes).toEqual([
      { path: 'grep', kind: 'selection' },
      { path: 'grepInvert', kind: 'selection' },
      { path: 'testMatch', kind: 'selection' },
    ]);
    expect(plan.selection).toBe(true);
    expect(plan.applicable).toBe(true);
  });

  it('treats a regular expression with other flags as a change', () => {
    const plan = classifyConfigChange(config({ grep: /smoke/ }), config({ grep: /smoke/i }));
    expect(plan.changes).toEqual([{ path: 'grep', kind: 'selection' }]);
  });

  it('classifies per-run settings', () => {
    const plan = classifyConfigChange(config(), config({ timeout: 5_000, trace: 'on', video: 'on', screenshot: 'always', retries: 2, appReset: 'clear', baseURL: 'http://x' }));
    expect(plan.changes.map((c) => c.kind)).toEqual(Array(7).fill('per-run'));
    expect(plan.perRun).toBe(true);
    expect(plan.selection).toBe(false);
  });

  it('classifies the ui defaults', () => {
    const plan = classifyConfigChange(config(), config({ ui: { prepareBetweenRuns: false } }));
    expect(plan.changes).toEqual([{ path: 'ui', kind: 'ui' }]);
    expect(plan.ui).toBe(true);
  });

  it('classifies keys that need a new session as restart', () => {
    const plan = classifyConfigChange(config(), config({ workers: 2, daemonAddress: 'localhost:6000', outputDir: 'out', rootDir: '/elsewhere' }));
    expect(plan.restart).toEqual(['daemonAddress', 'outputDir', 'rootDir', 'workers']);
    expect(plan.applicable).toBe(false);
  });

  it('treats a key it does not know as needing a restart', () => {
    const plan = classifyConfigChange(config(), { ...config(), somethingNew: 1 } as unknown as TapsmithConfig);
    expect(plan.restart).toEqual(['somethingNew']);
  });

  it('classifies a device-target change on the root', () => {
    const plan = classifyConfigChange(config(), config({ apk: 'other.apk', timeout: 1 }));
    expect(plan.device).toEqual(['apk']);
    expect(plan.changes).toContainEqual({ path: 'timeout', kind: 'per-run' });
  });

  it('classifies device keys outside the target signature too (activity, devices, agentApk, reducedMotion)', () => {
    const plan = classifyConfigChange(config(), config({ activity: '.Main', devices: 2, agentApk: 'a.apk', reducedMotion: 'reduce' }));
    expect(plan.device).toEqual(['activity', 'agentApk', 'devices', 'reducedMotion']);
  });

  it('ignores a root device key every project overrides', () => {
    const before = config({ projects: [android, ios] });
    const after = config({ projects: [android, ios], apk: 'unused.apk' });
    const plan = classifyConfigChange(before, after);
    expect(plan.device).toEqual([]);
    expect(plan.changes).toEqual([]);
  });

  it('names the project whose own device keys changed', () => {
    const plan = classifyConfigChange(
      config({ projects: [android, ios] }),
      config({ projects: [android, { ...ios, use: { ...ios.use, app: 'Other.app' } }] }),
    );
    expect(plan.device).toEqual(['projects.ios.use.app']);
  });

  it('applies a project added on a device target the session already has', () => {
    const plan = classifyConfigChange(
      config({ projects: [android] }),
      config({ projects: [android, { name: 'android-smoke', grep: /@smoke/, use: android.use }] }),
    );
    expect(plan.changes).toEqual([{ path: 'projects.android-smoke', kind: 'selection' }]);
    expect(plan.device).toEqual([]);
    expect(plan.applicable).toBe(true);
  });

  it('needs a restart for a project added on a device target the session does not have', () => {
    const plan = classifyConfigChange(config({ projects: [android] }), config({ projects: [android, ios] }));
    expect(plan.device).toEqual(['projects.ios']);
    expect(plan.applicable).toBe(false);
  });

  it('applies a removed project as a selection change', () => {
    const plan = classifyConfigChange(config({ projects: [android, ios] }), config({ projects: [android] }));
    expect(plan.changes).toEqual([{ path: 'projects.ios', kind: 'selection' }]);
  });

  it('classifies project keys', () => {
    const before = config({ projects: [android] });
    const after = config({
      projects: [{ ...android, testMatch: ['e2e/**'], dependencies: [], use: { ...android.use, timeout: 9 }, workers: 2 }],
    });
    const plan = classifyConfigChange(before, after);
    expect(plan.changes).toEqual([
      { path: 'projects.android.dependencies', kind: 'selection' },
      { path: 'projects.android.testMatch', kind: 'selection' },
      { path: 'projects.android.use.timeout', kind: 'per-run' },
      { path: 'projects.android.workers', kind: 'restart' },
    ]);
  });

  it('treats a project-less config gaining projects on its own target as a selection change', () => {
    const plan = classifyConfigChange(config(), config({ projects: [{ name: 'all' }] }));
    expect(plan.changes).toEqual([{ path: 'projects', kind: 'selection' }]);
    expect(plan.device).toEqual([]);
  });
});

describe('cloneDeclaredConfig', () => {
  it('copies objects and arrays deeply, so writing to the running config is no change', () => {
    const running = config({ grep: /x/, projects: [{ name: 'a', use: { platform: 'android' } }] });
    const declared = cloneDeclaredConfig(running);
    running.device = 'emulator-5554';
    running.projects![0].use!.device = 'emulator-5554';
    expect(classifyConfigChange(declared, config({ grep: /x/, projects: [{ name: 'a', use: { platform: 'android' } }] })).changes).toEqual([]);
    expect(declared.grep).toBe(running.grep);
  });
});
