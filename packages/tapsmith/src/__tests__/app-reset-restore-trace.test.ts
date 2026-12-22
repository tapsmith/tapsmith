import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Device } from '../device.js';
import { executeAppReset, type SessionPreflightContext } from '../session-preflight.js';
import { setActiveTraceCollector, TraceCollector } from '../trace/trace-collector.js';
import type { ActionTraceEvent } from '../trace/types.js';
import type { TapsmithGrpcClient } from '../grpc-client.js';

// The runner's `appState` restore stops the app and relaunches it. A trace
// capture before either call films the previous test's screen or a stopped app,
// and costs over a second per restore on a slow iOS runner (PILOT-1677).

const PKG = 'com.example.app';
const ARCHIVE = '/abs/auth.tar.gz';
const CAPTURES = ['captureTraceState', 'takeScreenshot', 'getUiHierarchy'];

const HIERARCHY = {
  android: `<hierarchy><node package="${PKG}" text="Home" /></hierarchy>`,
  ios: '<hierarchy><XCUIElementTypeApplication label="Example"><XCUIElementTypeStaticText label="Home" /></XCUIElementTypeApplication></hierarchy>',
};

type Platform = 'android' | 'ios';

describe('trace of a runner-owned appState restore', () => {
  const dirs: string[] = [];
  afterEach(() => {
    setActiveTraceCollector(null);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** A real Device recording a trace, over a client that logs the calls it gets. */
  function setup(platform: Platform, failing: Partial<Record<'restoreAppState' | 'restartApp', string>> = {}) {
    const calls: string[] = [];
    const rpc = <T extends object>(name: string, response: T) => vi.fn(async () => {
      calls.push(name);
      return { requestId: '1', errorMessage: '', ...response };
    });
    const action = (name: 'restoreAppState' | 'restartApp') =>
      rpc(name, { success: failing[name] === undefined, errorMessage: failing[name] ?? '' });
    const client = {
      ping: rpc('ping', { version: '0.1.0', agentConnected: true }),
      restoreAppState: action('restoreAppState'),
      restartApp: action('restartApp'),
      captureTraceState: rpc('captureTraceState', {
        success: true, screenshotData: Buffer.from('png'), hierarchyXml: HIERARCHY[platform], elementFound: false,
      }),
      takeScreenshot: rpc('takeScreenshot', { success: true, data: Buffer.from('png') }),
      getUiHierarchy: rpc('getUiHierarchy', { hierarchyXml: HIERARCHY[platform] }),
      waitForIdle: rpc('waitForIdle', { success: true }),
      waitForAppReady: rpc('waitForAppReady', { ready: true, supported: true }),
      takeSystemDialogEvents: rpc('takeSystemDialogEvents', { events: [] }),
      getCurrentPackage: rpc('getCurrentPackage', { packageName: PKG }),
      getAppState: rpc('getAppState', { state: 'foreground' }),
    } as unknown as TapsmithGrpcClient;
    const device = new Device(client, { package: PKG, platform });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-restore-trace-'));
    dirs.push(dir);
    const collector = new TraceCollector({
      mode: 'on', screenshots: true, snapshots: true, sources: false,
      attachments: false, network: false, deviceLogs: false, daemonLogs: false,
    }, dir);
    setActiveTraceCollector(collector);
    const ctx: SessionPreflightContext = {
      label: 'Worker 0', notices: [], relaunches: { count: 0 }, freshInAppReset: { pending: false },
      config: { package: PKG, platform }, device, client,
    };
    const restore = () => executeAppReset(
      ctx, { mode: 'clear', scope: 'file', appState: ARCHIVE }, { phase: 'file reset' },
    );
    const actions = () => collector.events.filter((e): e is ActionTraceEvent => e.type === 'action');
    return { calls, device, restore, actions };
  }

  const PLATFORMS: Platform[] = ['android', 'ios'];

  it.each(PLATFORMS)('captures nothing before the restore or between it and the relaunch (%s)', async (platform) => {
    const { calls, restore, actions } = setup(platform);

    await restore();

    const untilRelaunch = calls.slice(0, calls.indexOf('restartApp') + 1);
    expect(untilRelaunch.filter((c) => c !== 'takeSystemDialogEvents')).toEqual(['restoreAppState', 'restartApp']);
    // Both steps stay in the trace, timed, and claim no screenshot.
    expect(actions()).toMatchObject(['restoreAppState', 'restartApp'].map((name, actionIndex) => ({
      action: name, actionIndex, success: true, duration: expect.any(Number),
      hasScreenshotBefore: false, hasHierarchyBefore: false,
    })));
  });

  it.each(PLATFORMS)('keeps the error of a failed restore on its step (%s)', async (platform) => {
    const { calls, restore, actions } = setup(platform, { restoreAppState: 'tar extract failed: not a gzip file' });

    await expect(restore()).rejects.toThrow('tar extract failed: not a gzip file');

    expect(calls).not.toContain('restartApp');
    expect(actions()).toMatchObject([
      { action: 'restoreAppState', success: false, error: 'tar extract failed: not a gzip file' },
    ]);
  });

  it('keeps the error of a failed relaunch on its step', async () => {
    const { restore, actions } = setup('ios', { restartApp: 'Failed to restart iOS agent' });

    await expect(restore()).rejects.toThrow('Failed to restart iOS agent');

    expect(actions()).toMatchObject([
      { action: 'restoreAppState', success: true },
      { action: 'restartApp', success: false, error: 'Failed to restart iOS agent' },
    ]);
  });

  it.each(PLATFORMS)("still captures before a test's own restoreAppState() and restartApp() (%s)", async (platform) => {
    const { calls, device, actions } = setup(platform);

    await device.restoreAppState(PKG, ARCHIVE);
    await device.restartApp();

    const beforeRestore = calls.slice(0, calls.indexOf('restoreAppState'));
    const beforeRelaunch = calls.slice(calls.indexOf('restoreAppState') + 1, calls.indexOf('restartApp'));
    for (const before of [beforeRestore, beforeRelaunch]) {
      expect(before.some((c) => CAPTURES.includes(c))).toBe(true);
    }
    expect(actions().map((e) => [e.action, e.hasScreenshotBefore, e.hasHierarchyBefore]))
      .toEqual([['restoreAppState', true, true], ['restartApp', true, true]]);
  });
});
