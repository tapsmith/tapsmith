import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConfigReloader, applyPerRunSettings, describeReload } from '../ui-mode/config-reload.js';
import type { SerializedConfig } from '../worker-protocol.js';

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

  it('says when nothing the session uses changed', () => {
    expect(describeReload({ perRun: false, ui: false, restartRequired: [] }))
      .toBe('Config reloaded: nothing the session uses changed.');
  });
});
