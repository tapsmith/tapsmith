import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConfigReloader, applyBucketRunSettings, carrySessionTargets, applyPerRunSettings, describeReload, keepRestartKeys, restartRequiredMessage, sessionPreferences } from '../ui-mode/config-reload.js';
import { serializeConfig, type SerializedConfig } from '../worker-protocol.js';
import { deviceSignature, targetSessionConfig, type ResolvedProject } from '../project.js';
import { Device } from '../device.js';
import type { TapsmithConfig } from '../config.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(opts: { busy?: () => boolean; outcome?: () => 'done' | 'busy' } = {}) {
  const reload = vi.fn(async () => (opts.outcome ? opts.outcome() : 'done' as const));
  const onQueued = vi.fn();
  const onError = vi.fn();
  const reloader = new ConfigReloader({
    debounceMs: 100,
    isBusy: opts.busy ?? (() => false),
    reload,
    onError,
    onQueued,
  });
  return { reloader, reload, onQueued, onError };
}

async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('ConfigReloader', () => {
  it('reloads once for a burst of saves, after the debounce', async () => {
    const { reloader, reload } = setup();
    reloader.changed();
    await tick(50);
    reloader.changed();
    await tick(50);
    reloader.changed();
    expect(reload).not.toHaveBeenCalled();
    await tick(100);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('waits for the run in progress, says so once, and reloads when it ends', async () => {
    let busy = true;
    const { reloader, reload, onQueued } = setup({ busy: () => busy });
    reloader.changed();
    await tick(100);
    reloader.changed();
    await tick(100);
    expect(reload).not.toHaveBeenCalled();
    expect(onQueued).toHaveBeenCalledTimes(1);
    expect(reloader.pending).toBe(true);
    reloader.idle();
    expect(reload).not.toHaveBeenCalled();
    busy = false;
    reloader.idle();
    await tick(0);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloader.pending).toBe(false);
  });

  it('tries again at the next idle when a run started while the config loaded', async () => {
    let outcome: 'done' | 'busy' = 'busy';
    const { reloader, reload } = setup({ outcome: () => outcome });
    reloader.changed();
    await tick(100);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloader.pending).toBe(true);
    outcome = 'done';
    reloader.idle();
    await tick(0);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(reloader.pending).toBe(false);
  });

  it('never overlaps reloads, and reloads again for a save made during one', async () => {
    let release!: () => void;
    const reload = vi.fn(() => new Promise<'done'>((resolve) => { release = () => resolve('done'); }));
    const reloader = new ConfigReloader({ debounceMs: 10, isBusy: () => false, reload, onError: vi.fn() });
    reloader.changed();
    await tick(10);
    reloader.changed();
    await tick(10);
    expect(reload).toHaveBeenCalledTimes(1);
    release();
    await tick(0);
    expect(reload).toHaveBeenCalledTimes(2);
    release();
    await reloader.settled();
  });

  it('reports a reload that throws and keeps working', async () => {
    const reload = vi.fn().mockRejectedValueOnce(new Error('bug')).mockResolvedValue('done');
    const onError = vi.fn();
    const reloader = new ConfigReloader({ debounceMs: 10, isBusy: () => false, reload, onError });
    reloader.changed();
    await tick(10);
    expect(onError).toHaveBeenCalledWith(new Error('bug'));
    reloader.changed();
    await tick(10);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does nothing once closed', async () => {
    const { reloader, reload } = setup();
    reloader.changed();
    reloader.close();
    await tick(200);
    reloader.changed();
    await tick(200);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('applyPerRunSettings', () => {
  it('copies the run settings and leaves the device alone', () => {
    const to = { timeout: 1, trace: 'on', platform: 'ios', app: 'Old.app', package: 'a', rootDir: '/r', outputDir: 'o' } as SerializedConfig;
    applyPerRunSettings(to, { timeout: 2, trace: 'retain-on-failure', platform: 'android', app: 'New.app', package: 'b', rootDir: '/x', outputDir: 'y' } as SerializedConfig);
    expect(to).toMatchObject({ timeout: 2, trace: 'retain-on-failure', platform: 'ios', app: 'Old.app', package: 'a', rootDir: '/r', outputDir: 'o' });
  });
});

describe('describeReload', () => {
  it('says what the reload affected', () => {
    expect(describeReload({ rediscovered: { added: 2, removed: 1, files: 7 }, perRun: true, ui: true, restartRequired: [] }))
      .toBe('Config reloaded: re-discovered tests (7 files, 2 added, 1 removed); run settings apply from the next run; UI defaults updated.');
  });

  it('names what needs a restart', () => {
    expect(describeReload({ perRun: true, ui: false, restartRequired: ['workers'] }))
      .toBe('Config reloaded: run settings apply from the next run. Restart UI mode to apply: workers.');
  });

  it('names each path that needs a restart once', () => {
    expect(restartRequiredMessage(['projects.ios', 'projects.ios', 'timeout']))
      .toBe('Restart UI mode to apply: projects.ios, timeout.');
  });

  it('says when nothing the session uses changed', () => {
    expect(describeReload({ perRun: false, ui: false, restartRequired: [] }))
      .toBe('Config reloaded: nothing the session uses changed.');
  });
});

function config(overrides: Partial<TapsmithConfig> = {}): TapsmithConfig {
  return {
    timeout: 30_000, retries: 0, screenshot: 'only-on-failure', testMatch: ['**/*.test.ts'],
    daemonAddress: 'localhost:50051', rootDir: '/p', outputDir: 'out', workers: 1, launchEmulators: false,
    ...overrides,
  };
}

describe('keepRestartKeys', () => {
  it('puts back root keys, project keys and project use keys as the session runs them', () => {
    const running = config({ workers: 2, projects: [{ name: 'a', workers: 1, use: { devices: 1 } }] });
    const next = config({ workers: 4, outputDir: 'new', projects: [{ name: 'a', workers: 3, use: { devices: 2 } }] });
    (next as unknown as Record<string, unknown>).somethingNew = 1;
    keepRestartKeys(next, running, ['workers', 'somethingNew', 'projects.a.workers', 'projects.a.use.devices']);
    expect(next.workers).toBe(2);
    expect('somethingNew' in next).toBe(false);
    expect(next.outputDir).toBe('new');
    expect(next.projects![0].workers).toBe(1);
    expect(next.projects![0].use!.devices).toBe(1);
  });

  it('removes a key the session does not have', () => {
    const next = config({ projects: [{ name: 'a', workers: 3 }] });
    keepRestartKeys(next, config({ projects: [{ name: 'a' }] }), ['projects.a.workers']);
    expect('workers' in next.projects![0]).toBe(false);
  });

  it('finds the project whose name has dots, not the one its name starts with', () => {
    const running = config({ projects: [{ name: 'a' }, { name: 'a.b', workers: 1 }] });
    const next = config({ projects: [{ name: 'a' }, { name: 'a.b', workers: 5 }] });
    keepRestartKeys(next, running, ['projects.a.b.workers']);
    expect(next.projects![1].workers).toBe(1);
    expect(Object.keys(next.projects![0])).toEqual(['name']);
  });
});

describe('sessionPreferences', () => {
  it('takes the config\'s ui defaults, under what people chose', () => {
    expect(sessionPreferences(config({ ui: { prepareBetweenRuns: false, prepareDelayMs: 500 } }), {}))
      .toMatchObject({ prepareBetweenRuns: false, prepareDelayMs: 500 });
    expect(sessionPreferences(config({ ui: { prepareBetweenRuns: false, prepareDelayMs: 500 } }), { prepareBetweenRuns: true }))
      .toMatchObject({ prepareBetweenRuns: true, prepareDelayMs: 500 });
  });
});

describe('applyBucketRunSettings', () => {
  const project = (name: string, effective: TapsmithConfig): ResolvedProject => ({
    name, testMatch: [], dependencies: [], use: {}, testFiles: [], effectiveConfig: effective, deviceSignature: deviceSignature(effective),
  } as unknown as ResolvedProject);

  it('gives each device the run settings of its own target\'s projects', () => {
    const android = project('android', config({ platform: 'android', apk: 'a.apk', timeout: 5_000 }));
    const ios = project('ios', config({ platform: 'ios', app: 'A.app', timeout: 9_000, retries: 2 }));
    const byDevice = new Map<string, SerializedConfig>([
      ['emulator-5554', serializeConfig(config({ platform: 'android', apk: 'a.apk' }))],
      ['SIM-1', serializeConfig(config({ platform: 'ios', app: 'A.app' }))],
      ['other', serializeConfig(config({ timeout: 1 }))],
    ]);
    const buckets = new Map([['emulator-5554', android.deviceSignature], ['SIM-1', ios.deviceSignature], ['other', 'gone']]);
    applyBucketRunSettings(byDevice, buckets, [android, ios]);
    expect(byDevice.get('emulator-5554')).toMatchObject({ timeout: 5_000, retries: 0, apk: 'a.apk' });
    expect(byDevice.get('SIM-1')).toMatchObject({ timeout: 9_000, retries: 2, app: 'A.app' });
    expect(byDevice.get('other')!.timeout).toBe(1);
  });
});

describe('Device._applyConfigSettings', () => {
  it('replaces the waits and typing settings the device copied when it was made', () => {
    const device = new Device({} as never, { timeout: 30_000, appResetColdEvery: 3 });
    device._applyConfigSettings({ timeout: 5_000, appResetColdEvery: 7, typingDelay: 40 });
    expect(device._getDefaultTimeout()).toBe(5_000);
    expect(device._getAppResetColdEvery()).toBe(7);
  });
});

describe('carrySessionTargets', () => {
  const project = (name: string, effective: TapsmithConfig, testFiles: string[] = ['/p/a.test.ts']): ResolvedProject => ({
    name, testMatch: [], dependencies: [], use: {}, testFiles, effectiveConfig: effective, deviceSignature: deviceSignature(effective),
  } as unknown as ResolvedProject);

  it('keeps the session\'s device, daemon and workers on the root, and each project\'s running target', () => {
    // Setup writes the device it picks onto a project after its signature is taken.
    const setUp = (p: ResolvedProject, device: string, daemonAddress: string) => {
      Object.assign(p.effectiveConfig, { device, daemonAddress });
      return p;
    };
    const runningAndroid = setUp(project('android', config({ platform: 'android', apk: 'a.apk' })), 'emulator-5554', 'localhost:50151');
    const runningIos = setUp(project('ios', config({ platform: 'ios', app: 'A.app' })), 'SIM-1', 'localhost:50152');
    const running = config({ device: 'emulator-5554', daemonAddress: 'localhost:50051', workers: 2 });
    const next = config({ workers: 1 });
    const android = project('android', config({ platform: 'android', apk: 'a.apk', timeout: 5 }));
    const ios = project('ios', config({ platform: 'ios', app: 'A.app', timeout: 5 }));
    carrySessionTargets(next, [android, ios], running, [runningAndroid, runningIos], running);
    expect(next).toMatchObject({ device: 'emulator-5554', daemonAddress: 'localhost:50051', workers: 2 });
    expect(android.effectiveConfig).toMatchObject({ device: 'emulator-5554', daemonAddress: 'localhost:50151' });
    expect(ios.effectiveConfig).toMatchObject({ device: 'SIM-1', daemonAddress: 'localhost:50152' });
  });

  it('takes the target keys from the first project with files on a running target, not the root', () => {
    const effective = config({ package: 'com.app', resetAppDeepLink: 'app://reset' });
    const running = project('main', effective);
    const runningTarget = targetSessionConfig(effective, config());
    const empty = project('empty', config({ package: 'com.app', resetAppDeepLink: 'app://empty' }), []);
    const main = project('main', config({ package: 'com.app', resetAppDeepLink: 'app://changed' }));
    const target = carrySessionTargets(config({ timeout: 5 }), [empty, main], config(), [running], runningTarget);
    expect(target.resetAppDeepLink).toBe('app://changed');
    expect(target.timeout).toBe(5);
  });

  it('without projects before, takes the target from the reloaded config itself', () => {
    const next = config({ resetAppDeepLink: 'app://new' });
    const synthesized = { ...project('default', next), effectiveConfig: next } as ResolvedProject;
    const target = carrySessionTargets(next, [synthesized], config(), undefined, config({ resetAppDeepLink: 'app://old' }));
    expect(target.resetAppDeepLink).toBe('app://new');
  });
});
