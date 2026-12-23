import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import * as os from 'node:os';
import * as path from 'node:path';
import { connectDevClient, devBundleAllowanceMs, connectDevClientForTool, ensureSessionReady, executeAppReset, launchConfiguredApp, reopenStartRoute, startAndroidLaunchEarly, type SessionPreflightContext } from '../session-preflight.js';
import { TestAbortedError } from '../abort.js';
import { onActionProgress, type ActionProgressEvent } from '../action-progress.js';
import type { DevServerFetch } from '../dev-client.js';

// Host-side adb (`adb reverse`) runs through execFile: record it, never run it.
const childProcess = vi.hoisted(() => ({
  adbCalls: [] as string[][],
  adbError: undefined as Error | undefined,
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn((cmd: string, args: string[], _options: unknown, cb: (err: Error | null) => void) => {
      if (cmd !== 'adb') throw new Error(`unexpected execFile ${cmd}`);
      childProcess.adbCalls.push(args);
      cb(childProcess.adbError ?? null);
    }),
  };
});

const fixture = (name: string): string => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');

const LAUNCHER = fixture('android-dev-launcher.xml');
const DEV_MENU = fixture('android-dev-menu-at-launch.xml');
const LOAD_ERROR = fixture('android-dev-launcher-load-error.xml');
const APP = '<hierarchy><node package="dev.tapsmith.devclient" text="Welcome to Expo" /><node package="dev.tapsmith.devclient" text="Explore" /></hierarchy>';
const PKG = 'dev.tapsmith.devclient';
const RED = `<hierarchy><node package="${PKG}" text="Unable to load script. Make sure you're either running Metro or that your bundle is packaged correctly for release." /></hierarchy>`;
const BANNER = `<hierarchy><node package="${PKG}" text="Bundling 12%…" /></hierarchy>`;

/** An APK (not a dev client) holding `files`, in `dir`. */
function buildApk(files: string[], dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-apk-'))): string {
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, zipSync(Object.fromEntries(['AndroidManifest.xml', ...files].map((f) => [f, strToU8('xx')]))));
  return file;
}

/** A project folder whose package.json depends on `deps`. */
function project(deps: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-devclient-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: deps }));
  return dir;
}
const DEV_CLIENT_PROJECT = project({ expo: '~58.0.0', 'react-native': '0.88.1', 'expo-dev-client': '~58.0.0' });
const PLAIN_RN_PROJECT = project({ expo: '~58.0.0', 'react-native': '0.88.1' });

/** Metro on 8081 serving this app's Expo config. */
const metro: DevServerFetch = async (url) => {
  if (!url.startsWith('http://127.0.0.1:8081/')) return undefined;
  if (url.endsWith('/status')) return { status: 200, body: 'packager-status:running' };
  return { status: 200, body: JSON.stringify({ extra: { expoClient: { slug: 'devclient', android: { package: PKG }, ios: { bundleIdentifier: PKG } } } }) };
};
const noMetro: DevServerFetch = async () => undefined;

/** A context whose hierarchy reads return `screens` in turn (the last one repeats). */
function makeContext(screens: string[], overrides: { rootDir?: string; platform?: 'android' | 'ios'; device?: string } = {}) {
  let i = 0;
  const device = {
    _sessionLaunches: undefined as number | undefined,
    startAgent: vi.fn(async () => undefined),
    terminateApp: vi.fn(async () => undefined),
    launchApp: vi.fn(async () => undefined),
    restartApp: vi.fn(async () => undefined),
    _restartApp: vi.fn(async () => undefined),
    openDeepLink: vi.fn(async (_url: string, _options?: { forceColdLaunch?: boolean }) => undefined),
    waitForIdle: vi.fn(async () => undefined),
    currentPackage: vi.fn(async () => PKG),
    getByText: vi.fn(() => ({ tap: vi.fn(async () => undefined) }) as never),
    locator: vi.fn(() => ({ tap: vi.fn(async () => undefined) }) as never),
    pressBack: vi.fn(async () => undefined),
    clearAppData: vi.fn(async () => undefined),
    _restoreAppState: vi.fn(async () => undefined),
    getAppState: vi.fn(async () => 'foreground' as const),
    _resetApp: vi.fn(async () => ({
      modeRequested: 'clear' as const, modeUsed: 'clear' as const, fellBack: false, coldLaunch: true,
      durationMs: 100, hooksDetected: false, targetReached: false, steps: [],
    })),
  };
  const client = {
    ping: vi.fn(async () => ({ version: '0.1.0', agentConnected: true })),
    getUiHierarchy: vi.fn(async () => ({ requestId: '1', hierarchyXml: screens[Math.min(i++, screens.length - 1)]!, errorMessage: '' as string })),
    waitForAppReady: vi.fn(async () => ({ requestId: '1', ready: true, supported: true })),
    takeSystemDialogEvents: vi.fn(async () => ({ requestId: '1', events: [] })),
  };
  const ctx: SessionPreflightContext = {
    label: 'Worker 0',
    notices: [],
    relaunches: { count: 0 },
    freshInAppReset: { pending: false },
    deviceSerial: overrides.device ?? 'emulator-5554',
    config: {
      package: PKG,
      platform: overrides.platform ?? 'android',
      rootDir: overrides.rootDir ?? DEV_CLIENT_PROJECT,
      appReset: 'clear',
    } as SessionPreflightContext['config'],
    device: device as unknown as SessionPreflightContext['device'],
    client: client as unknown as SessionPreflightContext['client'],
    capabilities: {},
  };
  return { ctx, device, client };
}

beforeEach(() => {
  childProcess.adbCalls.length = 0;
  childProcess.adbError = undefined;
  // No Metro on this machine unless a test serves one: a Metro the developer
  // has running must not change what these tests see.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Serve `get` as the global fetch (the path the startup launch probes Metro through). */
function serveFetch(get: DevServerFetch): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const r = await get(url, {}, 0);
    if (!r) throw new Error('ECONNREFUSED');
    return { status: r.status, text: async () => r.body };
  }));
}

describe('connectDevClient', () => {
  it('points a dev client on its launcher at Metro and waits for the app', async () => {
    const { ctx, device } = makeContext([LAUNCHER, LAUNCHER, APP]);
    expect(await connectDevClient(ctx, { fetch: metro })).toBe(true);
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    const url = new URL(device.openDeepLink.mock.calls[0]![0]);
    expect(url.protocol).toBe('exp+devclient:');
    expect(url.searchParams.get('url')).toBe('http://10.0.2.2:8081?disableOnboarding=1');
    expect(url.searchParams.get('__expo_disable_auto_launch')).toBe('1');
    expect(ctx.capabilities?.devClientSeen).toBe(true);
  });

  it('reads again while the launch has drawn nothing yet (a test\'s own launchApp() comes straight here)', async () => {
    const blank = `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" text="" content-desc="" /></hierarchy>`;
    const { ctx, device } = makeContext([blank, blank, LAUNCHER, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('takes a first screen with nothing readable on it for the app, after a while', async () => {
    vi.useFakeTimers();
    try {
      const dialog = `<hierarchy><node package="${PKG}" class="android.widget.ImageView" text="" content-desc="" /></hierarchy>`;
      const { ctx, device } = makeContext([LAUNCHER, dialog]);
      const done = connectDevClient(ctx, { fetch: metro });
      await vi.advanceTimersByTimeAsync(35_000);
      await done;
      expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes Android\'s permission prompt for the app being up', async () => {
    const { ctx, client } = makeContext(['<hierarchy><node package="com.google.android.permissioncontroller" text="Allow" /></hierarchy>']);
    expect(await connectDevClient(ctx, { fetch: metro })).toBe(false);
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(1);
  });

  it('does not take Expo\'s splash screen on iOS for the app', async () => {
    const ios = (inner: string): string => `<hierarchy><XCUIElementTypeApplication label="devclient">${inner}</XCUIElementTypeApplication></hierarchy>`;
    const splash = ios('<XCUIElementTypeImage label="" identifier="SplashScreenLogo" />');
    const { ctx, client, device } = makeContext(
      [ios('<XCUIElementTypeOther label="This is the developer menu. It gives you access to useful tools in your development builds." />'), splash, splash, ios('<XCUIElementTypeStaticText label="Welcome" />')],
      { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78' },
    );
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(5);
    // The open menu outlives a warm link on iOS, so the app is started afresh.
    expect(device.openDeepLink).toHaveBeenCalledWith(expect.any(String), { forceColdLaunch: true });
  });

  it('waits out the loading banner before calling the app ready', async () => {
    const banner = `<hierarchy><node package="${PKG}" text="Bundling 12%…" /></hierarchy>`;
    const { ctx, device, client } = makeContext([LAUNCHER, LAUNCHER, banner, banner, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(6);
  });

  it('waits through a relaunch that is still loading the last server, then handles what comes up', async () => {
    const banner = `<hierarchy><node package="${PKG}" text="Loading from 10.0.2.2:8081…" /></hierarchy>`;
    const { ctx, device } = makeContext([banner, banner, DEV_MENU, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('starts the app afresh with the link when the dev menu opened over it (Android has no cold link)', async () => {
    const { ctx, device } = makeContext([DEV_MENU, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    // A reload in the running app can crash it (react-native-screens reads a UI manager that is gone).
    expect(device.terminateApp).toHaveBeenCalledWith(PKG);
    expect(device.terminateApp.mock.invocationCallOrder[0]!).toBeLessThan(device.openDeepLink.mock.invocationCallOrder[0]!);
  });

  it('leaves the app running when the link opens on the dev launcher', async () => {
    const { ctx, device } = makeContext([LAUNCHER, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    expect(device.terminateApp).not.toHaveBeenCalled();
  });

  it('uses localhost for an iOS simulator', async () => {
    const launcher = '<XCUIElementTypeApplication label="devclient"><XCUIElementTypeStaticText label="Development Build"/><XCUIElementTypeStaticText label="DEVELOPMENT SERVERS"/></XCUIElementTypeApplication>';
    const app = '<XCUIElementTypeApplication label="devclient"><XCUIElementTypeStaticText label="Welcome to Expo"/></XCUIElementTypeApplication>';
    const { ctx, device } = makeContext([launcher, app], { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78' });
    await connectDevClient(ctx, { fetch: metro });
    expect(new URL(device.openDeepLink.mock.calls[0]![0]).searchParams.get('url')).toBe('http://localhost:8081?disableOnboarding=1');
  });

  it('leaves an app that is already showing alone', async () => {
    const { ctx, device, client } = makeContext([APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(1);
    expect(device.openDeepLink).not.toHaveBeenCalled();
  });

  it('costs nothing for a project without expo-dev-client', async () => {
    const { ctx, client } = makeContext([LAUNCHER], { rootDir: PLAIN_RN_PROJECT });
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).not.toHaveBeenCalled();
  });

  it('still looks in such a project once this session has seen a dev-client screen', async () => {
    const { ctx, device } = makeContext([LAUNCHER, APP], { rootDir: PLAIN_RN_PROJECT });
    ctx.capabilities = { devClientSeen: true };
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('names the launcher and the missing Metro instead of treating the launcher as the app', async () => {
    const { ctx, device } = makeContext([LAUNCHER]);
    const err = await connectDevClient(ctx, { fetch: noMetro }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(`${PKG} is an Expo development build and opened on Expo's dev launcher`);
    expect((err as Error).message).toContain('no Metro server answered on ports 8081–8090');
    expect((err as Error).message).toContain('npx expo start');
    expect(device.openDeepLink).not.toHaveBeenCalled();
  });

  it('names the load-error screen when the bundle cannot load', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, device } = makeContext([LAUNCHER, LOAD_ERROR]);
      const failed = expect(connectDevClient(ctx, { fetch: metro })).rejects.toThrow(/could not load its JavaScript.*could not load from http:\/\/10\.0\.2\.2:8081/);
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(device.openDeepLink).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the link once more when the device failed to load from a Metro that answers', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, device, client } = makeContext([LAUNCHER]);
      const screens = [LAUNCHER, ...Array.from({ length: 12 }, () => LOAD_ERROR), APP];
      let i = 0;
      client.getUiHierarchy.mockImplementation(async () => ({ requestId: '1', hierarchyXml: screens[Math.min(i++, screens.length - 1)]!, errorMessage: '' }));
      const done = connectDevClient(ctx, { fetch: metro });
      await vi.advanceTimersByTimeAsync(15_000);
      await done;
      expect(device.openDeepLink).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a dev menu that opens over the app after the link (SDK 56)', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, device } = makeContext([LAUNCHER, APP, ...Array.from({ length: 12 }, () => DEV_MENU), APP]);
      const done = connectDevClient(ctx, { fetch: metro });
      await vi.advanceTimersByTimeAsync(20_000);
      await done;
      expect(device.openDeepLink).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('points a dev client on React Native\'s red screen at a Metro that runs, and names it when none does', async () => {
    const { ctx, device } = makeContext([RED, APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
    await expect(connectDevClient(makeContext([RED]).ctx, { fetch: noMetro })).rejects.toThrow(/Unable to load script.*no Metro server answered/);
  });

  it('leaves a screen that is blank after the loading banner to the tests', async () => {
    vi.useFakeTimers();
    try {
      const blank = `<hierarchy><node package="${PKG}" text="" content-desc="" /></hierarchy>`;
      const { ctx, client } = makeContext([BANNER, blank]);
      const done = connectDevClient(ctx, { fetch: metro });
      await vi.advanceTimersByTimeAsync(35_000);
      await done;
      expect(client.getUiHierarchy.mock.calls.length).toBeLessThan(70);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops at once when the run is stopped', async () => {
    const { ctx, client } = makeContext([BANNER]);
    client.getUiHierarchy.mockImplementationOnce(async () => ({ requestId: '1', hierarchyXml: BANNER, errorMessage: '' })).mockRejectedValue(new TestAbortedError());
    await expect(connectDevClient(ctx, { fetch: metro })).rejects.toBeInstanceOf(TestAbortedError);
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(2);
  });

  it('looks again after a read that failed, even past the settle bound', async () => {
    const { ctx, device, client } = makeContext([LAUNCHER, APP]);
    client.getUiHierarchy.mockRejectedValueOnce(new Error('DEADLINE_EXCEEDED'));
    expect(await connectDevClient(ctx, { fetch: metro, settleMs: 0 })).toBe(true);
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('gives up on a device that stopped answering, with its error', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, client } = makeContext([BANNER]);
      client.getUiHierarchy.mockRejectedValue(new Error('agent disconnected'));
      const failed = expect(connectDevClient(ctx, { fetch: metro })).rejects.toThrow('agent disconnected');
      await vi.advanceTimersByTimeAsync(32_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not take the daemon\'s empty answer for a failed dump as a blank app', async () => {
    const { ctx, device, client } = makeContext([LAUNCHER, APP]);
    client.getUiHierarchy.mockResolvedValueOnce({ requestId: '1', hierarchyXml: '', errorMessage: 'Unable to lookup in current state' });
    expect(await connectDevClient(ctx, { fetch: metro, settleMs: 0 })).toBe(true);
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('still closes the menu after a load that needed its retry', async () => {
    vi.useFakeTimers();
    try {
      const many = (screen: string): string[] => Array.from({ length: 12 }, () => screen);
      const { ctx, device } = makeContext([LAUNCHER, ...many(LOAD_ERROR), APP, ...many(DEV_MENU), APP]);
      const done = connectDevClient(ctx, { fetch: metro });
      await vi.advanceTimersByTimeAsync(30_000);
      await done;
      expect(device.openDeepLink).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves another app a link opened alone', async () => {
    const { ctx, client, device } = makeContext([LAUNCHER]);
    device.currentPackage.mockResolvedValueOnce('com.android.chrome');
    expect(await connectDevClient(ctx, { fetch: metro, ifInFront: true })).toBe(false);
    expect(client.getUiHierarchy).not.toHaveBeenCalled();
  });

  it('gives a worker\'s start the bundle\'s time only for a build that loads from Metro', () => {
    const at = (apk: string): number => devBundleAllowanceMs({ platform: 'android', rootDir: PLAIN_RN_PROJECT, apk });
    expect(at(buildApk([], PLAIN_RN_PROJECT))).toBe(180_000);
    expect(at(buildApk(['assets/index.android.bundle']))).toBe(0);
  });

  it('names a build that closed while loading, rather than calling it loaded', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, device } = makeContext([LAUNCHER, '<hierarchy><node package="com.other" text="Other" /></hierarchy>']);
      device.currentPackage.mockResolvedValue('com.other');
      const failed = expect(connectDevClient(ctx, { fetch: metro })).rejects.toThrow(/closed while loading from Metro.*bundling error/);
      await vi.advanceTimersByTimeAsync(35_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not take Expo\'s tools button or the launch icon alone for the app', async () => {
    const only = (text: string): string => `<hierarchy><node package="${PKG}" content-desc="${text}" /></hierarchy>`;
    const { ctx, client } = makeContext([only('Application icon'), only('Tools'), APP]);
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(3);
  });

  it('does not take the iOS tools button alone for the app', async () => {
    const ios = (inner: string): string => `<hierarchy><XCUIElementTypeApplication label="devclient">${inner}</XCUIElementTypeApplication></hierarchy>`;
    const { ctx, client } = makeContext([
      ios('<XCUIElementTypeImage label="" identifier="gearshape.fill" /><XCUIElementTypeStaticText label="Tools" />'),
      ios('<XCUIElementTypeStaticText label="Welcome" />'),
    ], { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78' });
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(2);
  });

  it('leaves Expo Go alone', async () => {
    const { ctx, client } = makeContext([LAUNCHER]);
    ctx.config.package = 'host.exp.Exponent';
    expect(await connectDevClient(ctx, { fetch: metro })).toBe(false);
    expect(client.getUiHierarchy).not.toHaveBeenCalled();
  });

  it('reads nothing for a build that carries its JavaScript, even in an expo-dev-client project', async () => {
    const { ctx, client } = makeContext([LAUNCHER]);
    ctx.config.apk = buildApk(['assets/index.android.bundle']);
    await connectDevClient(ctx, { fetch: metro });
    expect(client.getUiHierarchy).not.toHaveBeenCalled();
  });

  it('waits out the loading banner of a plain Debug build, found from the build\'s folder', async () => {
    const { ctx, client, device } = makeContext([BANNER, BANNER, APP], { rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-e2e-')) });
    ctx.config.apk = buildApk([], PLAIN_RN_PROJECT);
    // Nothing was loaded again, so a link that led here was not dropped.
    expect(await connectDevClient(ctx, { fetch: noMetro })).toBe(false);
    expect(client.getUiHierarchy).toHaveBeenCalledTimes(3);
    expect(device.openDeepLink).not.toHaveBeenCalled();
  });
});

describe('dev clients through the launch and reset paths', () => {
  it('the startup launch connects a dev client before probing for hooks', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = await metro(url, {}, 0);
      if (!r) throw new Error('ECONNREFUSED');
      return { status: r.status, text: async () => r.body };
    }));
    const { ctx, device } = makeContext([LAUNCHER, LAUNCHER, APP]);
    await launchConfiguredApp(ctx, 'startup', { freshInstall: true, hooksProbeMs: 0 });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('names React Native\'s red screen at the startup launch of a plain Debug build', async () => {
    const red = `<hierarchy><node package="${PKG}" text="Unable to load script. Make sure you're either running Metro or that your bundle is packaged correctly for release." /></hierarchy>`;
    const { ctx } = makeContext([red], { rootDir: PLAIN_RN_PROJECT });
    await expect(launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 })).rejects.toThrow(/React Native Debug build and could not load its JavaScript from Metro/);
  });

  it('starts a plain React Native app that rendered with one extra read', async () => {
    const { ctx, client, device } = makeContext([APP], { rootDir: PLAIN_RN_PROJECT });
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(device.openDeepLink).not.toHaveBeenCalled();
    const native = makeContext([APP], { rootDir: project({}) });
    await launchConfiguredApp(native.ctx, 'startup', { hooksProbeMs: 0 });
    expect(client.getUiHierarchy.mock.calls.length).toBe(native.client.getUiHierarchy.mock.calls.length + 1);
  });

  it('an iOS clear reset whose daemon already waited for the render still connects the dev client', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = await metro(url, {}, 0);
      if (!r) throw new Error('ECONNREFUSED');
      return { status: r.status, text: async () => r.body };
    }));
    const launcher = '<XCUIElementTypeApplication label="devclient"><XCUIElementTypeStaticText label="Development Build"/><XCUIElementTypeStaticText label="DEVELOPMENT SERVERS"/></XCUIElementTypeApplication>';
    const app = '<XCUIElementTypeApplication label="devclient"><XCUIElementTypeStaticText label="Welcome to Expo"/></XCUIElementTypeApplication>';
    const { ctx, device } = makeContext([launcher, launcher, app], { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78' });
    ctx.capabilities = { daemonWaitsForRender: true };
    await executeAppReset(ctx, { mode: 'clear', scope: 'file' }, { phase: 'file reset', hooksProbeMs: 0 });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('an acknowledged in-app warm reset does not look for a dev-client screen', async () => {
    const { ctx, device, client } = makeContext([APP]);
    device._resetApp.mockImplementation(async () => ({
      modeRequested: 'warm' as const, modeUsed: 'warm' as const, fellBack: false, coldLaunch: false,
      durationMs: 100, hooksDetected: true, targetReached: false, steps: [],
    }) as never);
    ctx.capabilities = { hooksDetected: true };
    await executeAppReset(ctx, { mode: 'warm', scope: 'file' }, { phase: 'file reset', hooksProbeMs: 0 });
    expect(device.openDeepLink).not.toHaveBeenCalled();
    // The session check reads the hierarchy once; nothing reads it for a dev-client screen.
    expect(client.getUiHierarchy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('the per-test readiness check connects a dev client it had to relaunch', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = await metro(url, {}, 0);
      if (!r) throw new Error('ECONNREFUSED');
      return { status: r.status, text: async () => r.body };
    }));
    // The previous test left another app in front: the check relaunches ours,
    // and the relaunch lands on the dev launcher.
    const home = '<hierarchy><node package="com.google.android.apps.nexuslauncher" text="Phone" /></hierarchy>';
    const { ctx, device } = makeContext([home, LAUNCHER, LAUNCHER, LAUNCHER, APP]);
    device.currentPackage.mockResolvedValueOnce('com.google.android.apps.nexuslauncher');
    await ensureSessionReady(ctx, 'before test');
    expect(device.launchApp).toHaveBeenCalledTimes(1);
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });

  it('the per-test readiness check reads nothing extra when it relaunched nothing', async () => {
    const { ctx, device } = makeContext([APP]);
    await ensureSessionReady(ctx, 'before test');
    expect(device.launchApp).not.toHaveBeenCalled();
    expect(device.openDeepLink).not.toHaveBeenCalled();
  });

  it('marks its own launches so the device\'s after-launch hook (for a test\'s calls) stays out', async () => {
    const { ctx, device } = makeContext([APP]);
    const during: Array<number | undefined> = [];
    device.launchApp.mockImplementation(async () => { during.push(device._sessionLaunches); });
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(during).toEqual([1]);
    expect(device._sessionLaunches).toBe(0);
  });

  it('a clear reset connects the relaunched dev client', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = await metro(url, {}, 0);
      if (!r) throw new Error('ECONNREFUSED');
      return { status: r.status, text: async () => r.body };
    }));
    const { ctx, device } = makeContext([APP, LAUNCHER, LAUNCHER, APP]);
    await executeAppReset(ctx, { mode: 'clear', scope: 'file' }, { phase: 'file reset', hooksProbeMs: 0 });
    expect(device.openDeepLink).toHaveBeenCalledTimes(1);
  });
});

describe('a Debug build that has drawn nothing yet after a launch (PILOT-1547)', () => {
  // Expo's splash: the app's window, nothing readable in it. A Debug build
  // whose request for its bundle hangs (a proxy that never answers, say) stays
  // on it until the request fails, and only then shows the red screen.
  const SPLASH = `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" text="" content-desc="" /></hierarchy>`;

  /** A plain Debug build that shows the splash for `blankMs` after `start()`, then `after` (if any). */
  function splashThen(blankMs: number, after: string | undefined, options: { readyWaitMs?: number } = {}) {
    const made = makeContext([SPLASH], { rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-e2e-')) });
    made.ctx.config.apk = buildApk([], PLAIN_RN_PROJECT);
    let t0 = Date.now();
    const start = (): void => { t0 = Date.now(); };
    made.client.getUiHierarchy.mockImplementation(async () => ({
      requestId: '1', errorMessage: '',
      hierarchyXml: after !== undefined && Date.now() - t0 >= blankMs ? after : SPLASH,
    }));
    // The daemon's wait for first content: it watches the whole budget and answers "not ready".
    made.client.waitForAppReady.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, options.readyWaitMs ?? 10_000));
      return { requestId: '1', ready: after !== undefined && Date.now() - t0 >= blankMs && after !== RED, supported: true };
    });
    return { ...made, start };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a clear reset names the red screen that comes up after the content wait gave up', async () => {
    vi.useFakeTimers();
    const { ctx, start } = splashThen(18_000, RED);
    start();
    const failed = expect(executeAppReset(ctx, { mode: 'clear', scope: 'test' }, { phase: 'test reset', hooksProbeMs: 0 }))
      .rejects.toThrow(/React Native Debug build and could not load its JavaScript from Metro/);
    await vi.advanceTimersByTimeAsync(40_000);
    await failed;
  });

  it('the startup launch names it too', async () => {
    vi.useFakeTimers();
    const { ctx, start } = splashThen(25_000, RED);
    start();
    const failed = expect(launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 }))
      .rejects.toThrow(/React Native Debug build and could not load its JavaScript from Metro/);
    await vi.advanceTimersByTimeAsync(40_000);
    await failed;
  });

  it('the per-test readiness check names it after a relaunch', async () => {
    vi.useFakeTimers();
    const home = '<hierarchy><node package="com.google.android.apps.nexuslauncher" text="Phone" /></hierarchy>';
    const { ctx, client, device, start } = splashThen(15_000, RED);
    client.getUiHierarchy.mockResolvedValueOnce({ requestId: '1', errorMessage: '', hierarchyXml: home });
    device.currentPackage.mockResolvedValueOnce('com.google.android.apps.nexuslauncher');
    device.launchApp.mockImplementation(async () => { start(); });
    const failed = expect(ensureSessionReady(ctx, 'before test'))
      .rejects.toThrow(/React Native Debug build and could not load its JavaScript from Metro/);
    await vi.advanceTimersByTimeAsync(40_000);
    await failed;
  });

  it('leaves a build whose first screen stays blank to the tests, 30 s after the launch', async () => {
    vi.useFakeTimers();
    const { ctx, start } = splashThen(0, undefined);
    start();
    let done = false;
    const reset = executeAppReset(ctx, { mode: 'clear', scope: 'test' }, { phase: 'test reset', hooksProbeMs: 0 }).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await reset;
    expect(done).toBe(true);
  });

  it('does not report a build it let through still blank as loaded from Metro', async () => {
    vi.useFakeTimers();
    const events: ActionProgressEvent[] = [];
    const unsubscribe = onActionProgress((ev) => events.push(ev));
    try {
      const { ctx, start } = splashThen(0, undefined);
      start();
      const reset = executeAppReset(ctx, { mode: 'clear', scope: 'test' }, { phase: 'test reset', hooksProbeMs: 0 });
      await vi.advanceTimersByTimeAsync(35_000);
      await reset;
    } finally {
      unsubscribe();
    }
    expect(events.filter((e) => e.kind === 'end' && e.action === 'loadDevBundle')).toEqual([]);
    expect(events.find((e) => e.kind === 'end' && e.action === 'awaitFirstScreen')?.detail).toMatch(/nothing drawn/);
  });

  it('gives a relaunch by the readiness check one 30 s window, not one per look', async () => {
    vi.useFakeTimers();
    const home = '<hierarchy><node package="com.google.android.apps.nexuslauncher" text="Phone" /></hierarchy>';
    const { ctx, client, device, start } = splashThen(0, undefined);
    client.getUiHierarchy.mockResolvedValueOnce({ requestId: '1', errorMessage: '', hierarchyXml: home });
    device.currentPackage.mockResolvedValueOnce('com.google.android.apps.nexuslauncher');
    device.launchApp.mockImplementation(async () => { start(); });
    let done = false;
    const reset = executeAppReset(ctx, { mode: 'clear', scope: 'test' }, { phase: 'test reset', hooksProbeMs: 0 }).then(() => { done = true; });
    // The readiness check's own look takes the window; the content wait after
    // it (10 s here) and one more short look follow, not a second window.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(done).toBe(true);
    await reset;
  });

  it('gives the start route\'s reopen after a readiness relaunch no second window', async () => {
    vi.useFakeTimers();
    const { ctx, start } = splashThen(0, undefined);
    start();
    // The embedder's readiness check relaunched the app (and looked at it) 30 s ago.
    ctx.relaunches = { count: 1, at: Date.now() };
    await vi.advanceTimersByTimeAsync(30_000);
    let done = false;
    const reopen = reopenStartRoute(ctx, '/home').then(() => { done = true; }, () => { done = true; });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(done).toBe(true);
    await reopen;
  });

  it('measures the window from an iOS readiness relaunch, not the launch before it', async () => {
    vi.useFakeTimers();
    const ios = (inner: string): string => `<hierarchy><XCUIElementTypeApplication label="devclient">${inner}</XCUIElementTypeApplication></hierarchy>`;
    const splash = ios('<XCUIElementTypeImage label="" identifier="SplashScreenLogo" />');
    const red = ios('<XCUIElementTypeStaticText label="Unable to load script. Make sure you\'re either running Metro or that your bundle is packaged correctly for release." />');
    const appDir = path.join(fs.mkdtempSync(path.join(PLAIN_RN_PROJECT, 'ios-build-')), 'App.app');
    fs.mkdirSync(appDir);
    const { ctx, client, device } = makeContext([''], { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78', rootDir: PLAIN_RN_PROJECT });
    ctx.config.app = appDir;
    // Not in front 20 s after the launch: relaunched once. Its splash then
    // gives way to the red screen 25 s after the relaunch.
    let relaunchedAt: number | undefined;
    device.getAppState.mockResolvedValue('background' as never);
    device.launchApp.mockImplementation(async () => { relaunchedAt = Date.now(); });
    client.getUiHierarchy.mockImplementation(async () => ({
      requestId: '1', errorMessage: '',
      hierarchyXml: relaunchedAt === undefined ? '' : Date.now() - relaunchedAt >= 25_000 ? red : splash,
    }));
    client.waitForAppReady.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return { requestId: '1', ready: false, supported: true };
    });
    const failed = expect(reopenStartRoute(ctx, '/home'))
      .rejects.toThrow(/React Native Debug build and could not load its JavaScript from Metro/);
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
    expect(device.launchApp).toHaveBeenCalledTimes(1);
  });

  it('costs a build that carries its JavaScript nothing more', async () => {
    vi.useFakeTimers();
    const { ctx, client, start } = splashThen(0, undefined);
    ctx.config.apk = buildApk(['assets/index.android.bundle'], PLAIN_RN_PROJECT);
    start();
    const reset = executeAppReset(ctx, { mode: 'clear', scope: 'test' }, { phase: 'test reset', hooksProbeMs: 0 });
    await vi.advanceTimersByTimeAsync(12_000);
    await reset;
    expect(client.getUiHierarchy.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('connectDevClientForTool (the MCP server\'s own launches)', () => {
  it('connects a dev client in the project the server runs in', async () => {
    const { ctx, device, client } = makeContext([LAUNCHER, APP]);
    const fetch = vi.fn(async (url: string) => {
      const r = await metro(url, {}, 0);
      if (!r) throw new Error('ECONNREFUSED');
      return { status: r.status, text: async () => r.body };
    });
    vi.stubGlobal('fetch', fetch);
    await connectDevClientForTool({
      client: ctx.client, device, packageName: PKG, platform: 'android', serial: 'emulator-5554', rootDir: DEV_CLIENT_PROJECT,
    });
    expect(client.getUiHierarchy).toHaveBeenCalled();
    expect(new URL(device.openDeepLink.mock.calls[0]![0]).searchParams.get('url')).toBe('http://10.0.2.2:8081?disableOnboarding=1');
  });

  it('leaves other projects alone', async () => {
    const { ctx, device, client } = makeContext([LAUNCHER]);
    await connectDevClientForTool({ client: ctx.client, device, packageName: PKG, platform: 'android', rootDir: PLAIN_RN_PROJECT });
    expect(client.getUiHierarchy).not.toHaveBeenCalled();
    expect(device.openDeepLink).not.toHaveBeenCalled();
  });
});

describe('a plain Debug build and its route to Metro (PILOT-1615)', () => {
  /** A bare React Native Metro on 8081: its `/` is no Expo manifest. */
  const bareMetro: DevServerFetch = async (url) => {
    if (!url.startsWith('http://127.0.0.1:8081/')) return undefined;
    if (url.endsWith('/status')) return { status: 200, body: 'packager-status:running' };
    return { status: 404, body: 'Cannot GET /' };
  };
  /** Metro on 8081 for another Expo app only. */
  const otherMetro: DevServerFetch = async (url) => {
    if (!url.startsWith('http://127.0.0.1:8081/')) return undefined;
    if (url.endsWith('/status')) return { status: 200, body: 'packager-status:running' };
    return { status: 200, body: JSON.stringify({ extra: { expoClient: { slug: 'other', android: { package: 'com.other' } } } }) };
  };
  const reverse = (serial: string, port: number): string[] => ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`];

  /** A plain Debug build (no dev client) on `device`, whose reads return `screens`. */
  function plainDebug(screens: string[], overrides: { platform?: 'android' | 'ios'; device?: string; apk?: boolean } = {}) {
    const made = makeContext(screens, { rootDir: PLAIN_RN_PROJECT, ...overrides });
    if (overrides.apk !== false) made.ctx.config.apk = buildApk([], PLAIN_RN_PROJECT);
    return made;
  }

  /** Records launches and adb calls in one sequence. */
  function order(device: ReturnType<typeof makeContext>['device']): string[] {
    const seen: string[] = [];
    device.launchApp.mockImplementation(async () => { seen.push(`launch (adb calls so far: ${childProcess.adbCalls.length})`); });
    return seen;
  }

  it('reverses the Metro port on an Android emulator before the startup launch, as run-android does', async () => {
    const { ctx, device } = plainDebug([APP]);
    const seen = order(device);
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(childProcess.adbCalls).toEqual([reverse('emulator-5554', 8081)]);
    expect(seen).toEqual(['launch (adb calls so far: 1)']);
  });

  it('and before the launch that overlaps the agent start', async () => {
    const { ctx, device } = plainDebug([APP]);
    const seen = order(device);
    const early = await startAndroidLaunchEarly(ctx, { freshInstall: true });
    await early?.launched;
    expect(childProcess.adbCalls).toEqual([reverse('emulator-5554', 8081)]);
    expect(seen).toEqual(['launch (adb calls so far: 1)']);
  });

  it('on a physical Android device, on the port RCT_METRO_PORT names', async () => {
    vi.stubEnv('RCT_METRO_PORT', '8099');
    const { ctx } = plainDebug([APP], { device: 'R5CT1234ABC' });
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(childProcess.adbCalls).toEqual([reverse('R5CT1234ABC', 8099)]);
  });

  it('not for a dev client, a build that carries its JavaScript, an app that is not React Native, or iOS', async () => {
    await launchConfiguredApp(makeContext([APP]).ctx, 'startup', { hooksProbeMs: 0 });
    const release = plainDebug([APP]);
    release.ctx.config.apk = buildApk(['assets/index.android.bundle'], PLAIN_RN_PROJECT);
    await launchConfiguredApp(release.ctx, 'startup', { hooksProbeMs: 0 });
    const native = makeContext([APP], { rootDir: project({}) });
    native.ctx.config.apk = buildApk([], native.ctx.config.rootDir!);
    await launchConfiguredApp(native.ctx, 'startup', { hooksProbeMs: 0 });
    const ios = plainDebug(['<hierarchy><XCUIElementTypeApplication label="app"><XCUIElementTypeStaticText label="Welcome" /></XCUIElementTypeApplication></hierarchy>'], { platform: 'ios', device: '4178D98F-5543-4DD8-B444-C409CE0EFB78' });
    ios.ctx.config.app = ios.ctx.config.apk;
    await launchConfiguredApp(ios.ctx, 'startup', { freshInstall: true, hooksProbeMs: 0 });
    expect(childProcess.adbCalls).toEqual([]);
  });

  it('launches anyway when the reverse fails', async () => {
    childProcess.adbError = new Error('adb: device offline');
    const { ctx, device } = plainDebug([APP]);
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(device.launchApp).toHaveBeenCalledTimes(1);
  });

  it('relaunches once from React Native\'s red screen when Metro answers this machine', async () => {
    const { ctx, device } = plainDebug([RED, RED, APP]);
    expect(await connectDevClient(ctx, { fetch: bareMetro })).toBe(true);
    expect(device.terminateApp).toHaveBeenCalledTimes(1);
    expect(device.launchApp).toHaveBeenCalledTimes(1);
    expect(device.openDeepLink).not.toHaveBeenCalled();
    expect(childProcess.adbCalls).toEqual([reverse('emulator-5554', 8081)]);
  });

  it('says Metro runs here but the device cannot reach it when the red screen comes back', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, device } = plainDebug([RED]);
      const err = connectDevClient(ctx, { fetch: bareMetro }).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(15_000);
      const message = (await err as Error).message;
      expect(message).toContain(`${PKG} is a React Native Debug build and could not load its JavaScript from Metro`);
      expect(message).toContain('Metro is running on this machine (port 8081), but the app could not reach it from the device');
      expect(message).toContain('10.0.2.2:8081');
      expect(message).toContain('adb reverse tcp:8081 tcp:8081');
      expect(message).toContain('adb -s emulator-5554 shell settings get global http_proxy');
      expect(message).not.toContain('start it in the app\'s folder');
      expect(device.launchApp).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a Metro on another port than the build asks for', async () => {
    vi.useFakeTimers();
    try {
      const on8082: DevServerFetch = async (url) => bareMetro(url.replace(':8082/', ':8081/'), {}, 0).then((r) => (url.includes(':8082/') ? r : undefined));
      const { ctx } = plainDebug([RED]);
      const err = connectDevClient(ctx, { fetch: on8082 }).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await err as Error).message).toContain('The build asks for Metro on port 8081, not 8082: start Metro on port 8081');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the build\'s port came from RCT_METRO_PORT, which a build made without it does not use', async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv('RCT_METRO_PORT', '8088');
      const on8088: DevServerFetch = async (url) => (url.includes(':8088/') ? bareMetro(url.replace(':8088/', ':8081/'), {}, 0) : undefined);
      const { ctx } = plainDebug([RED]);
      const err = connectDevClient(ctx, { fetch: on8088 }).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await err as Error).message).toContain('Tapsmith took the port the build asks for from RCT_METRO_PORT (8088): a build made without it asks for port 8081.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says no Metro answered, without a relaunch, when none does', async () => {
    const { ctx, device } = plainDebug([RED]);
    await expect(connectDevClient(ctx, { fetch: noMetro })).rejects.toThrow(/could not load its JavaScript from Metro.*: no Metro server answered on ports 8081–8090\. A Debug build loads the app from the Metro dev server: start it/);
    expect(device.launchApp).not.toHaveBeenCalled();
  });

  it('says whose app the Metro that runs is for', async () => {
    const { ctx, device } = plainDebug([RED]);
    await expect(connectDevClient(ctx, { fetch: otherMetro })).rejects.toThrow(/are for other apps \(com\.other on 8081\), none for dev\.tapsmith\.devclient/);
    expect(device.launchApp).not.toHaveBeenCalled();
  });

  it('a startup launch of a build it could not read reverses the port at the red screen, then relaunches', async () => {
    serveFetch(bareMetro);
    const { ctx, device } = plainDebug([RED, RED, APP], { apk: false });
    await launchConfiguredApp(ctx, 'startup', { hooksProbeMs: 0 });
    expect(childProcess.adbCalls).toEqual([reverse('emulator-5554', 8081)]);
    // The startup launch, then the relaunch.
    expect(device.launchApp).toHaveBeenCalledTimes(2);
  });

  it('restarts an iOS app once and names the iPhone\'s network for a physical one', async () => {
    vi.useFakeTimers();
    try {
      const ios = (inner: string): string => `<hierarchy><XCUIElementTypeApplication label="app">${inner}</XCUIElementTypeApplication></hierarchy>`;
      const red = ios('<XCUIElementTypeStaticText label="No bundle URL present. Make sure you\'re running a packager server or have included a .jsbundle file in your application bundle." />');
      const { ctx, device } = plainDebug([red], { platform: 'ios', device: '00008110-001A2B3C4D5E801E' });
      ctx.config.app = ctx.config.apk;
      const err = connectDevClient(ctx, { fetch: bareMetro }).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(15_000);
      const message = (await err as Error).message;
      expect(message).toContain('Metro is running on this machine (port 8081), but the app could not reach it from the device');
      expect(message).toContain('same network');
      expect(device.restartApp).toHaveBeenCalledTimes(1);
      expect(childProcess.adbCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
