import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { initArgsFromOptions, resolveInitPlan, executeInitPlan, assertConfigWritable, assertProjectWritable, writeAgentsMdOnly, InitError, type DetectFns } from '../init-noninteractive.js';
import { findApkCandidates, findIosAppCandidates, type ExpoProject } from '../init-detect.js';
import { generateConfig, needsSimulatorAgent } from '../init.js';
import { simulatorChoices, simulatorPickerChoices, type EnvScan } from '../env-scan.js';
import type { InitCommandOptions } from '../cli-program.js';

/** `tapsmith init` flags as the CLI hands them over: every boolean present, value flags (and --[no-]network-capture) only when given. */
function initArgs(over: Partial<InitCommandOptions>) {
  return initArgsFromOptions({
    yes: false, json: false, force: false, exampleTest: true, agentsMd: true, agentsMdOnly: false, ...over,
  });
}

const baseEnv: EnvScan = {
  nodeVersion: '22.12.0',
  rosettaWarning: undefined,
  daemonBin: '/bin/tapsmith-core',
  agentApk: true,
  agentTestApk: true,
  adbVersion: '35.0.1',
  androidHome: '/sdk',
  xcodeVersion: '16.0',
  simulators: [
    { name: 'iPhone 16', udid: 'A', state: 'Shutdown', runtime: 'iOS 18.0' },
    { name: 'iPhone 16', udid: 'B', state: 'Shutdown', runtime: 'iOS 18.2' },
  ],
  avds: ['Pixel_7', 'Pixel_8'],
  avdImages: [
    { name: 'Pixel_7', tagId: 'google_apis', apiLevel: 36 },
    { name: 'Pixel_8', tagId: 'google_apis', apiLevel: 36 },
  ],
  androidDevices: [],
  unusableAndroidDevices: [],
  isMacOS: true,
};

const detectStubs = {
  findApkCandidates: () => ['android/app/build/outputs/apk/debug/app-debug.apk'],
  detectAndroidPackage: () => 'com.example.app',
  findIosAppCandidates: () => ['ios/build/Build/Products/Debug-iphonesimulator/MyApp.app'],
  detectIosBundleId: () => 'com.example.myapp',
  // Never a real simctl lookup from a unit test.
  isAppInstalledOnSimulator: () => false,
};

/** vitest's toThrow() doesn't support objectContaining — capture and assert. */
function expectInitError(fn: () => unknown, code: string): InitError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(InitError);
  expect((caught as InitError).code).toBe(code);
  return caught as InitError;
}

describe('initArgsFromOptions()', () => {
  it('maps every flag', () => {
    expect(initArgs({
      yes: true, json: true, force: true, platform: 'android,ios', apk: './a.apk', package: 'com.x', app: './X.app',
      bundleId: 'com.x.ios', avd: 'Pixel_7', simulator: 'iPhone 16', deviceType: 'both', networkCapture: true,
      exampleTest: false, agentsMd: false,
    })).toMatchObject({
      yes: true, json: true, force: true, platforms: ['android', 'ios'],
      apk: './a.apk', packageName: 'com.x', app: './X.app', bundleId: 'com.x.ios',
      avd: 'Pixel_7', simulator: 'iPhone 16', deviceType: 'both',
      networkCapture: true, exampleTest: false, agentsMd: false, anySetupFlag: true,
    });
  });

  it('throws InitError on invalid platform or device-type', () => {
    expectInitError(() => initArgs({ platform: 'windows' }), 'INVALID_PLATFORM');
    expectInitError(() => initArgs({ platform: '' }), 'INVALID_PLATFORM');
    expectInitError(() => initArgs({ deviceType: 'cloud' }), 'INVALID_DEVICE_TYPE');
  });

  it('detects whether any setup flag was given', () => {
    expect(initArgs({}).anySetupFlag).toBe(false);
    expect(initArgs({ json: true, yes: true }).anySetupFlag).toBe(false);
    expect(initArgs({ apk: './a.apk' }).anySetupFlag).toBe(true);
    expect(initArgs({ force: true }).anySetupFlag).toBe(true);
    expect(initArgs({ exampleTest: false }).anySetupFlag).toBe(true);
    expect(initArgs({ networkCapture: true }).anySetupFlag).toBe(true);
    expect(initArgs({ networkCapture: false }).anySetupFlag).toBe(true);
    expect(initArgs({}).networkCapture).toBeUndefined();
  });
});

describe('resolveInitPlan()', () => {
  it('auto-detects an Android setup with --yes', () => {
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detectStubs);
    expect(plan.android).toMatchObject({
      apkPath: 'android/app/build/outputs/apk/debug/app-debug.apk',
      packageName: 'com.example.app',
      avd: 'Pixel_7',
      useEmulators: true,
      usePhysicalDevices: false,
    });
    expect(plan.ios).toBeUndefined();
  });

  it('resolves APK paths against cwd before package detection', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    let probedApk: string | undefined;
    const detect = {
      ...detectStubs,
      findApkCandidates: () => ['android/app-debug.apk'],
      detectAndroidPackage: (apkPath: string) => {
        probedApk = apkPath;
        return 'com.example.app';
      },
    };
    try {
      resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detect, tmp);
      expect(probedApk).toBe(path.resolve(tmp, 'android/app-debug.apk'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('picks the newest-runtime simulator for iOS', () => {
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, detectStubs);
    expect(plan.ios).toMatchObject({
      appPath: 'ios/build/Build/Products/Debug-iphonesimulator/MyApp.app',
      bundleId: 'com.example.myapp',
      simulator: 'iPhone 16',
      usePhysicalDevice: false,
    });
  });

  it('resolves iOS app paths against cwd before bundle id detection', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    let probedApp: string | undefined;
    const detect = {
      ...detectStubs,
      findIosAppCandidates: () => ['ios/MyApp.app'],
      detectIosBundleId: (appPath: string) => {
        probedApp = appPath;
        return 'com.example.myapp';
      },
    };
    try {
      resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, detect, tmp);
      expect(probedApp).toBe(path.resolve(tmp, 'ios/MyApp.app'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('explicit flags beat detection', () => {
    const plan = resolveInitPlan(
      initArgs({ yes: true, platform: 'android', apk: './custom.apk', package: 'com.custom', avd: 'Pixel_8' }),
      baseEnv,
      detectStubs,
    );
    expect(plan.android).toMatchObject({ apkPath: './custom.apk', packageName: 'com.custom', avd: 'Pixel_8' });
  });

  it('errors with candidates when multiple APKs and no --apk', () => {
    const detect = {
      ...detectStubs,
      findApkCandidates: () => ['android/a/app-debug.apk', 'android/b/app-debug.apk'],
    };
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detect),
      'AMBIGUOUS_APK',
    );
    expect(err.candidates).toHaveLength(2);
    expect(err.fix).toContain('--apk');
  });

  it('errors NO_APK when nothing found, offering --package for an installed app (PILOT-721)', () => {
    const detect = { ...detectStubs, findApkCandidates: () => [] };
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detect),
      'NO_APK',
    );
    expect(err.fix).toContain('--apk <path>');
    expect(err.fix).toContain('--package <id>');
  });

  it('with --package and no APK, plans a package-only config and says the app must be installed (PILOT-721)', () => {
    const detect = { ...detectStubs, findApkCandidates: () => [] };
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android', package: 'com.x' }), baseEnv, detect);
    expect(plan.android).toMatchObject({ packageName: 'com.x', useEmulators: true });
    expect(plan.android?.apkPath).toBeUndefined();
    expect(plan.warnings.join('\n')).toMatch(/No APK found.*com\.x.*install the app on the device/);
    const config = generateConfig(plan.platforms, plan.android, plan.ios, false);
    expect(config).toContain("package: 'com.x'");
    expect(config).not.toContain('apk:');
  });

  it('takes --package without --platform as Android, as --apk is (PILOT-721)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      const detect = { ...detectStubs, findApkCandidates: () => [], detectExpoProject: () => ({ hasAndroidDir: false, hasIosDir: false, usesTapsmithHooks: false, usesDevClient: false } as ExpoProject) };
      const plan = resolveInitPlan(initArgs({ yes: true, package: 'com.x' }), baseEnv, detect, tmp);
      expect(plan.platforms).toEqual(['android']);
      expect(plan.android).toMatchObject({ packageName: 'com.x' });
      // With android/ too, it is simply the Android package.
      fs.mkdirSync(path.join(tmp, 'android'));
      fs.mkdirSync(path.join(tmp, 'ios'));
      const both = resolveInitPlan(initArgs({ yes: true, package: 'com.x' }), baseEnv, detect, tmp);
      expect(both.platforms).toEqual(['android', 'ios']);
      expect(both.android?.packageName).toBe('com.x');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('infers the one platform with a build from a project with android/ and ios/ (PILOT-1510)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      fs.mkdirSync(path.join(tmp, 'android'));
      fs.mkdirSync(path.join(tmp, 'ios'));
      const noDerived = { findDerivedDataApps: () => [] };
      // Only an APK: Android.
      const apkOnly = resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noDerived, findIosAppCandidates: () => [] }, tmp);
      expect(apkOnly.platforms).toEqual(['android']);
      expect(apkOnly.warnings.join('\n')).toContain('iOS left out');
      // Only a simulator .app: iOS.
      const appOnly = resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noDerived, findApkCandidates: () => [] }, tmp);
      expect(appOnly.platforms).toEqual(['ios']);
      // Both built: both. Neither built: both, and iOS names how to go Android only.
      expect(resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noDerived }, tmp).platforms).toEqual(['android', 'ios']);
      const none = { ...detectStubs, ...noDerived, findApkCandidates: () => [], findIosAppCandidates: () => [] };
      const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true, package: 'com.x' }), baseEnv, none, tmp), 'NO_IOS_APP');
      expect(err.fix).toContain('--platform android');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('narrows without the false "no ios/ directory" note, and leaves flags that name a platform alone (PILOT-1510)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.79.0' } }));
      fs.mkdirSync(path.join(tmp, 'android'));
      fs.mkdirSync(path.join(tmp, 'ios'));
      const apkOnly = { ...detectStubs, findIosAppCandidates: () => [], findDerivedDataApps: () => [] };
      const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, apkOnly, tmp);
      expect(plan.platforms).toEqual(['android']);
      expect(plan.warnings.filter((w) => w.includes('iOS left out'))).toHaveLength(1);
      expect(plan.warnings.join('\n')).not.toContain('no ios/ directory');
      // An explicit --apk with no .app narrows the same way.
      const withApk = resolveInitPlan(initArgs({ yes: true, apk: 'dist/my app.apk', package: 'com.x' }), baseEnv, apkOnly, tmp);
      expect(withApk.platforms).toEqual(['android']);
      // The printed re-run repeats the given build, or the re-run would not find it.
      expect(withApk.warnings.join('\n')).toContain(`init --force --platform android,ios --apk 'dist/my app.apk'\``);
      // A flag naming the platform that would be dropped keeps it (and its error).
      expectInitError(() => resolveInitPlan(initArgs({ yes: true, bundleId: 'com.x.ios' }), baseEnv, apkOnly, tmp), 'NO_IOS_APP');
      // Flags naming the platform that would be dropped keep it.
      const iosOnlyBuilt = { ...detectStubs, findApkCandidates: () => [], findDerivedDataApps: () => [] };
      expect(resolveInitPlan(initArgs({ yes: true, package: 'com.x' }), baseEnv, iosOnlyBuilt, tmp).platforms).toEqual(['android', 'ios']);
      expectInitError(() => resolveInitPlan(initArgs({ yes: true, avd: 'Pixel_7' }), baseEnv, iosOnlyBuilt, tmp), 'NO_APK');
      expectInitError(() => resolveInitPlan(initArgs({ yes: true, simulator: 'iPhone 17' }), baseEnv, apkOnly, tmp), 'NO_IOS_APP');
      const iosOnly = resolveInitPlan(initArgs({ yes: true }), baseEnv, iosOnlyBuilt, tmp);
      expect(iosOnly.platforms).toEqual(['ios']);
      expect(iosOnly.warnings.join('\n')).toContain('Android left out');
      // An iOS build only, found in DerivedData.
      const derived = { ...detectStubs, findApkCandidates: () => [], findIosAppCandidates: () => [], findDerivedDataApps: () => ['/dd/MyApp.app'] };
      expect(resolveInitPlan(initArgs({ yes: true }), baseEnv, derived, tmp).platforms).toEqual(['ios']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not add Android for a --package meant as an iOS bundle id, and says so (PILOT-721)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      fs.mkdirSync(path.join(tmp, 'ios'));
      const dirOnly = resolveInitPlan(initArgs({ yes: true, package: 'com.foo' }), baseEnv, detectStubs, tmp);
      expect(dirOnly.platforms).toEqual(['ios']);
      expect(dirOnly.warnings.join('\n')).toContain('--bundle-id');
      // Beside --bundle-id, --package can only be the Android package: both platforms.
      const bothIds = resolveInitPlan(initArgs({ yes: true, package: 'com.a.android', bundleId: 'com.a.ios' }), baseEnv, detectStubs, tmp);
      expect(bothIds.platforms).toEqual(['android', 'ios']);
      expect(bothIds.android?.packageName).toBe('com.a.android');
      expect(bothIds.ios?.bundleId).toBe('com.a.ios');
      // With no iOS in the plan, an unused --bundle-id is said, not dropped silently.
      const noIos = resolveInitPlan(initArgs({ yes: true, package: 'com.a.android', bundleId: 'com.a.ios' }), baseEnv, detectStubs, path.join(tmp, 'nowhere'));
      expect(noIos.platforms).toEqual(['android']);
      expect(noIos.warnings.join('\n')).toContain('--bundle-id names an iOS bundle identifier, so com.a.ios was not used');
      // An unused --package with --bundle-id given is not told to pass --bundle-id again.
      const iosOnly = resolveInitPlan(initArgs({ yes: true, platform: 'ios', package: 'com.x', bundleId: 'com.y' }), baseEnv, detectStubs, tmp);
      const pkgWarning = iosOnly.warnings.find((w) => w.startsWith('--package names'));
      expect(pkgWarning).toBeDefined();
      expect(pkgWarning).not.toContain('pass --bundle-id');
      const withApp = resolveInitPlan(initArgs({ yes: true, package: 'com.foo', app: 'ios/build/X.app' }), baseEnv, detectStubs, path.join(tmp, 'nowhere'));
      expect(withApp.platforms).toEqual(['ios']);
      expect(withApp.warnings.join('\n')).toContain("--package names an Android package");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('with --package on an Expo project with no build, plans a package-only config too (PILOT-721)', () => {
    const detect = { ...detectStubs, findApkCandidates: () => [], detectExpoProject: () => ({ hasAndroidDir: false, hasIosDir: false, androidPackage: 'com.expo' } as ExpoProject) };
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android', package: 'com.x' }), baseEnv, detect);
    expect(plan.android?.packageName).toBe('com.x');
    expect(plan.android?.apkPath).toBeUndefined();
  });

  it('infers platform from project layout when --platform omitted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    fs.mkdirSync(path.join(tmp, 'android'));
    try {
      const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['android']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  describe('infers the platform from --apk and --app (PILOT-626)', () => {
    /** An empty project (no android/ or ios/), as an Expo managed app is before prebuild. */
    function withEmptyProject(fn: (dir: string) => void): void {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
      try {
        fn(tmp);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    it('--apk alone configures Android', () => withEmptyProject((tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, apk: 'build/app.apk' }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['android']);
      expect(plan.android?.apkPath).toBe('build/app.apk');
      expect(plan.ios).toBeUndefined();
    }));

    it('--app alone configures iOS', () => withEmptyProject((tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, app: 'build/App.app' }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['ios']);
      expect(plan.ios?.appPath).toBe('build/App.app');
      expect(plan.android).toBeUndefined();
    }));

    it('--apk and --app configure both', () => withEmptyProject((tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, apk: 'build/app.apk', app: 'build/App.app' }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['android', 'ios']);
    }));

    it('still adds a platform its directory implies, so --apk does not drop iOS', () => withEmptyProject((tmp) => {
      fs.mkdirSync(path.join(tmp, 'ios'));
      const plan = resolveInitPlan(initArgs({ yes: true, apk: 'build/app.apk' }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['android', 'ios']);
    }));

    it('--app off macOS is refused as iOS, not NO_PLATFORM', () => withEmptyProject((tmp) => {
      expectInitError(
        () => resolveInitPlan(initArgs({ yes: true, app: 'build/App.app' }), { ...baseEnv, isMacOS: false }, detectStubs, tmp),
        'IOS_REQUIRES_MACOS',
      );
    }));

    it('an explicit --platform still wins over --app', () => withEmptyProject((tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android', app: 'build/App.app' }), baseEnv, detectStubs, tmp);
      expect(plan.platforms).toEqual(['android']);
    }));
  });

  describe('says when it leaves iOS out of a React Native project on macOS (PILOT-625)', () => {
    const managedExpo: ExpoProject = { hasAndroidDir: true, hasIosDir: false, usesTapsmithHooks: false, usesDevClient: false };
    /** A project with android/ (unless `androidDir` is false) and the given package.json dependencies. */
    function withProject(deps: Record<string, string> | 'unreadable', fn: (dir: string) => void, androidDir = true): void {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
      try {
        if (androidDir) fs.mkdirSync(path.join(tmp, 'android'));
        fs.writeFileSync(path.join(tmp, 'package.json'), deps === 'unreadable' ? '{not json' : JSON.stringify({ dependencies: deps }));
        fn(tmp);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    const iosNote = (warnings: string[]) => warnings.find((w) => w.startsWith('iOS left out'));

    it('notes the missing ios/ and how to add iOS in a bare React Native project', () => withProject({ 'react-native': '0.79.0' }, (tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, detectExpoProject: () => undefined }, tmp);
      expect(plan.platforms).toEqual(['android']);
      const note = iosNote(plan.warnings);
      expect(note).toContain('no ios/ directory');
      expect(note).toContain('re-run `npx tapsmith init --force` with any other flags you passed');
      expect(note).toContain('--app <path>');
      expect(note).not.toContain('expo');
    }));

    it('gives the Expo iOS build in an Expo project', () => withProject({ expo: '54.0.0', 'react-native': '0.81.0' }, (tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, detectExpoProject: () => managedExpo }, tmp);
      const note = iosNote(plan.warnings);
      expect(note).toContain('npx expo prebuild --platform ios');
      expect(note).toContain('npx tapsmith init --force');
    }));

    it('never reads the app config (which runs the Expo CLI) just for the note', () => withProject({ expo: '54.0.0' }, (tmp) => {
      const readers: Array<((cwd: string) => unknown) | undefined> = [];
      const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, {
        ...detectStubs,
        detectExpoProject: (_cwd, readConfig) => { readers.push(readConfig); return managedExpo; },
      }, tmp);
      expect(iosNote(plan.warnings)).toContain('npx expo prebuild --platform ios');
      expect(readers).toHaveLength(1);
      expect(readers[0]).toBeDefined();
      expect(readers[0]?.(tmp)).toBeUndefined();
    }));

    it('notes it when --apk alone configured Android in a managed Expo project', () => withProject({ expo: '54.0.0' }, (tmp) => {
      const plan = resolveInitPlan(
        initArgs({ yes: true, apk: 'build/app.apk' }), baseEnv,
        { ...detectStubs, detectExpoProject: () => ({ ...managedExpo, hasAndroidDir: false }) }, tmp,
      );
      expect(plan.platforms).toEqual(['android']);
      const note = iosNote(plan.warnings);
      expect(note).toContain('npx expo prebuild --platform ios');
      // The re-run it gives keeps Android once ios/ exists: without --apk it would come back iOS-only.
      expect(note).toContain('`npx tapsmith init --force --apk build/app.apk`');
      fs.mkdirSync(path.join(tmp, 'ios'));
      const rerun = resolveInitPlan(initArgs({ yes: true, force: true, apk: 'build/app.apk' }), baseEnv, detectStubs, tmp);
      expect(rerun.platforms).toEqual(['android', 'ios']);
    }, false));

    it('keeps Android in the re-run it gives when --package alone configured it (PILOT-721)', () => withProject({ expo: '54.0.0' }, (tmp) => {
      const detect = { ...detectStubs, findApkCandidates: () => [], detectExpoProject: () => ({ ...managedExpo, hasAndroidDir: false }) };
      const plan = resolveInitPlan(initArgs({ yes: true, package: 'com.x' }), baseEnv, detect, tmp);
      expect(plan.platforms).toEqual(['android']);
      // Once ios/ exists, --package alone would no longer name Android, so the re-run names both platforms.
      expect(iosNote(plan.warnings)).toContain('`npx tapsmith init --force --platform android,ios`');
      fs.mkdirSync(path.join(tmp, 'ios'));
      const rerun = resolveInitPlan(initArgs({ yes: true, force: true, platform: 'android,ios', package: 'com.x' }), baseEnv, detect, tmp);
      expect(rerun.platforms).toEqual(['android', 'ios']);
      expect(rerun.android?.packageName).toBe('com.x');
    }, false));

    it('warns that a React Native Debug build needs Metro, and gives the Release build', () => withProject({ 'react-native': '0.79.0' }, (tmp) => {
      fs.mkdirSync(path.join(tmp, 'ios'));
      const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android,ios' }), baseEnv, { ...detectStubs, detectExpoProject: () => undefined }, tmp);
      const debug = plan.warnings.filter((w) => w.includes('is a Debug build'));
      expect(debug).toHaveLength(2);
      expect(debug[0]).toContain('android/app/build/outputs/apk/debug/app-debug.apk');
      expect(debug[0]).toContain('assembleRelease');
      expect(debug[1]).toContain('Debug-iphonesimulator/MyApp.app');
      expect(debug[1]).toContain('-configuration Release');
    }));

    it('does not warn about a Debug build of a native app', () => withProject({ lodash: '4.0.0' }, (tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android,ios' }), baseEnv, { ...detectStubs, detectExpoProject: () => undefined }, tmp);
      expect(plan.warnings.filter((w) => w.includes('is a Debug build'))).toEqual([]);
    }));

    it('quotes an --apk path the shell would split', () => withProject({ 'react-native': '0.79.0' }, (tmp) => {
      const plan = resolveInitPlan(initArgs({ yes: true, apk: "my builds/it's.apk" }), baseEnv, { ...detectStubs, detectExpoProject: () => undefined }, tmp);
      expect(iosNote(plan.warnings)).toContain("`npx tapsmith init --force --apk 'my builds/it'\\''s.apk'`");
    }, false));

    it('carries the note into the --json result', () => withProject({ 'react-native': '0.79.0' }, (tmp) => {
      const args = initArgs({ yes: true, json: true, exampleTest: false, agentsMd: false });
      const plan = resolveInitPlan(args, baseEnv, { ...detectStubs, detectExpoProject: () => undefined }, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(iosNote(result.warnings)).toContain('no ios/ directory');
    }));

    it('says nothing in a native Android project, off macOS, with an explicit --platform, or with an unreadable package.json', () => {
      const noExpo = { ...detectStubs, detectExpoProject: () => undefined };
      withProject({ lodash: '4.0.0' }, (tmp) => {
        expect(iosNote(resolveInitPlan(initArgs({ yes: true }), baseEnv, noExpo, tmp).warnings)).toBeUndefined();
      });
      withProject({ 'react-native': '0.79.0' }, (tmp) => {
        expect(iosNote(resolveInitPlan(initArgs({ yes: true }), { ...baseEnv, isMacOS: false }, noExpo, tmp).warnings)).toBeUndefined();
        expect(iosNote(resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, noExpo, tmp).warnings)).toBeUndefined();
      });
      withProject('unreadable', (tmp) => {
        expect(iosNote(resolveInitPlan(initArgs({ yes: true }), baseEnv, noExpo, tmp).warnings)).toBeUndefined();
      });
    });
  });

  it('errors NO_PLATFORM when nothing inferable', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      expectInitError(() => resolveInitPlan(initArgs({ yes: true }), baseEnv, detectStubs, tmp), 'NO_PLATFORM');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects iOS physical-only as interactive-only', () => {
    expectInitError(() => resolveInitPlan(
      initArgs({ yes: true, platform: 'ios', deviceType: 'physical' }),
      baseEnv,
      detectStubs,
    ), 'IOS_PHYSICAL_INTERACTIVE_ONLY');
  });

  it('rejects iOS setup on non-macOS hosts before probing iOS artifacts', () => {
    const detect = {
      ...detectStubs,
      findIosAppCandidates: () => {
        throw new Error('should not probe iOS artifacts');
      },
    };
    const err = expectInitError(() => resolveInitPlan(
      initArgs({ yes: true, platform: 'ios' }),
      { ...baseEnv, isMacOS: false },
      detect,
    ), 'IOS_REQUIRES_MACOS');
    expect(err.fix).toContain('macOS');
  });

  it('downgrades iOS both to simulators with a warning', () => {
    const plan = resolveInitPlan(
      initArgs({ yes: true, platform: 'ios', deviceType: 'both' }),
      baseEnv,
      detectStubs,
    );
    expect(plan.ios?.usePhysicalDevice).toBe(false);
    expect(plan.warnings.some((w) => w.includes('physical'))).toBe(true);
  });

  it('builds the simulator agent for the simulator plan iOS both resolves to (PILOT-465)', () => {
    const plan = resolveInitPlan(
      initArgs({ yes: true, platform: 'ios', deviceType: 'both' }),
      baseEnv,
      detectStubs,
    );
    expect(needsSimulatorAgent(plan.ios)).toBe(true);
  });

  it('does not build the simulator agent for an Android-only plan (PILOT-465)', () => {
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detectStubs);
    expect(needsSimulatorAgent(plan.ios)).toBe(false);
  });

  it('warns when Node runs under Rosetta (PILOT-559)', () => {
    const rosettaWarning = 'Node.js is running under Rosetta (x64) on this Apple Silicon Mac. Install an arm64 Node';
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android' }), { ...baseEnv, rosettaWarning }, detectStubs);
    expect(plan.warnings).toEqual([rosettaWarning]);
    expect(resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detectStubs).warnings).toEqual([]);
  });

  it("takes Expo's hyphenated iOS bundle id without a warning, and warns about a hyphenated Android package", () => {
    const ios = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, { ...detectStubs, detectIosBundleId: () => 'com.anonymous.priya-app' });
    expect(ios.ios?.bundleId).toBe('com.anonymous.priya-app');
    expect(ios.warnings).toEqual([]);
    const android = resolveInitPlan(initArgs({ yes: true, platform: 'android', package: 'com.anonymous.priya-app' }), baseEnv, detectStubs);
    expect(android.android?.packageName).toBe('com.anonymous.priya-app');
    expect(android.warnings).toEqual([
      '"com.anonymous.priya-app" is not a valid Android package name: it may contain only letters, digits, dots and underscores, so Tapsmith cannot launch the app until package is set to the id the app is built with',
    ]);
  });

  it('warns about a bundle id no iOS app can have', () => {
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios', bundleId: 'com.example my app' }), baseEnv, detectStubs);
    expect(plan.warnings).toEqual([expect.stringContaining('"com.example my app" is not a valid iOS bundle identifier')]);
  });

  it('omits avd with a warning when none available', () => {
    const plan = resolveInitPlan(
      initArgs({ yes: true, platform: 'android' }),
      { ...baseEnv, avds: [], avdImages: [] },
      detectStubs,
    );
    expect(plan.android?.avd).toBeUndefined();
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('No Android AVDs found');
  });
});

// ─── Expo projects (PILOT-557) ───

describe('resolveInitPlan() on an Expo project (PILOT-557)', () => {
  const managed: ExpoProject = {
    androidPackage: 'com.example.expo',
    iosBundleId: 'com.example.expo.ios',
    hasAndroidDir: false,
    hasIosDir: false,
    usesTapsmithHooks: false,
    usesDevClient: false,
  };
  const withExpo = (expo: ExpoProject | undefined, over: Partial<DetectFns> = {}): DetectFns => ({
    ...detectStubs,
    detectExpoProject: () => expo,
    ...over,
  });

  it('NO_PLATFORM on a managed project says to build it first, with Expo commands, not gradlew', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true }), baseEnv, withExpo(managed), tmp), 'NO_PLATFORM');
      expect(err.message).toContain('Expo project');
      expect(err.fix).toContain('npx expo prebuild --platform android');
      expect(err.fix).toContain('./gradlew assembleRelease');
      expect(err.fix).toContain('npx expo prebuild --platform ios');
      expect(err.fix).toContain('EXPO_PUBLIC_TAPSMITH_HOOKS=1');
      expect(err.fix).toContain('--platform');
      expect(err.fix).not.toContain('assembleDebug');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('NO_PLATFORM off macOS gives only the Android build', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    try {
      const err = expectInitError(
        () => resolveInitPlan(initArgs({ yes: true }), { ...baseEnv, isMacOS: false }, withExpo(managed), tmp),
        'NO_PLATFORM',
      );
      expect(err.fix).toContain('npx expo prebuild --platform android');
      expect(err.fix).not.toContain('xcodebuild');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('NO_APK on an Expo project gives the Expo build, and --apk', () => {
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, withExpo(managed, { findApkCandidates: () => [] })),
      'NO_APK',
    );
    expect(err.fix).toContain('./gradlew assembleRelease');
    expect(err.fix).toContain('--apk');
    expect(err.fix).not.toContain('assembleDebug');
  });

  it('NO_IOS_APP on an Expo project gives the Expo build, and --app', () => {
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, withExpo(managed, { findIosAppCandidates: () => [] })),
      'NO_IOS_APP',
    );
    expect(err.fix).toContain('npx expo prebuild --platform ios');
    expect(err.fix).toContain('--app');
  });

  it('keeps the native-project fixes when the project is not Expo', () => {
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, withExpo(undefined, { findApkCandidates: () => [] })),
      'NO_APK',
    );
    expect(err.fix).toContain('./gradlew assembleDebug');
  });

  /** A project holding the stub builds, so they exist on disk. */
  function withBuilds(): string {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-'));
    const apk = path.join(tmp, detectStubs.findApkCandidates()[0]);
    fs.mkdirSync(path.dirname(apk), { recursive: true });
    fs.writeFileSync(apk, '');
    fs.mkdirSync(path.join(tmp, detectStubs.findIosAppCandidates()[0]), { recursive: true });
    return tmp;
  }
  const unreadable = { detectAndroidPackage: () => undefined, detectIosBundleId: () => undefined };

  it('falls back to the app config\'s ids when the builds cannot be read, and says so', () => {
    const tmp = withBuilds();
    try {
      const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android,ios' }), baseEnv, withExpo(managed, unreadable), tmp);
      expect(plan.android?.packageName).toBe('com.example.expo');
      expect(plan.ios?.bundleId).toBe('com.example.expo.ios');
      expect(plan.warnings.find((w) => w.includes('com.example.expo from the Expo app config'))).toContain('--package');
      expect(plan.warnings.find((w) => w.includes('com.example.expo.ios from the Expo app config'))).toContain('--bundle-id');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('never lets the app config\'s id cover for an --apk or --app that does not exist', () => {
    const tmp = withBuilds();
    try {
      expectInitError(() => resolveInitPlan(
        initArgs({ yes: true, platform: 'android', apk: 'android/app-relase.apk' }), baseEnv, withExpo(managed, unreadable), tmp,
      ), 'NO_PACKAGE');
      expectInitError(() => resolveInitPlan(
        initArgs({ yes: true, platform: 'ios', app: 'ios/Missing.app' }), baseEnv, withExpo(managed, unreadable), tmp,
      ), 'NO_BUNDLE_ID');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers the id read from the build over the app config\'s', () => {
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'android,ios' }), baseEnv, withExpo(managed));
    expect(plan.android?.packageName).toBe('com.example.app');
    expect(plan.ios?.bundleId).toBe('com.example.myapp');
  });

  it('does not detect Expo when the build already answers everything', () => {
    let detected = 0;
    resolveInitPlan(initArgs({ yes: true, platform: 'android,ios' }), baseEnv, {
      ...detectStubs,
      detectExpoProject: () => { detected++; return managed; },
    });
    expect(detected).toBe(0);
  });

  it('still errors NO_PACKAGE when neither the APK nor the app config has one', () => {
    const tmp = withBuilds();
    try {
      expectInitError(() => resolveInitPlan(
        initArgs({ yes: true, platform: 'android' }),
        baseEnv,
        withExpo({ ...managed, androidPackage: undefined }, { detectAndroidPackage: () => undefined }),
        tmp,
      ), 'NO_PACKAGE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── AVD choice and HTTPS capture (PILOT-403) ───

describe('resolveInitPlan() AVD choice with network capture', () => {
  // Android Studio's default AVD (a Google Play image, listed first) beside a create-avd one.
  const studioEnv: EnvScan = {
    ...baseEnv,
    avds: ['Medium_Phone_API_36', 'Tapsmith_Phone_API_36'],
    avdImages: [
      { name: 'Medium_Phone_API_36', tagId: 'google_apis_playstore', apiLevel: 36 },
      { name: 'Tapsmith_Phone_API_36', tagId: 'google_apis', apiLevel: 36 },
    ],
  };
  const playOnlyEnv: EnvScan = {
    ...baseEnv,
    avds: ['Medium_Phone_API_36'],
    avdImages: [{ name: 'Medium_Phone_API_36', tagId: 'google_apis_playstore', apiLevel: 36 }],
  };
  const android = (over: Partial<InitCommandOptions> = {}) => initArgs({ yes: true, platform: 'android', ...over });

  it('prefers a capture-capable AVD over an earlier Play image when capture is on', () => {
    const plan = resolveInitPlan(android({ networkCapture: true }), studioEnv, detectStubs);
    expect(plan.android?.avd).toBe('Tapsmith_Phone_API_36');
    expect(plan.warnings).toEqual([]);
  });

  it('prefers the capture-capable AVD when capture is off too, so route() mocking works later (PILOT-721)', () => {
    const plan = resolveInitPlan(android({ networkCapture: false }), studioEnv, detectStubs);
    expect(plan.android?.avd).toBe('Tapsmith_Phone_API_36');
    expect(plan.warnings).toEqual([]);
    expect(plan.captureAvdStep).toBeUndefined();
  });

  // PILOT-775: --yes takes the wizard's capture default instead of always off.
  it('turns capture on by default, like the wizard, on a capture-capable setup', () => {
    expect(resolveInitPlan(android(), studioEnv, detectStubs).networkCapture).toBe(true);
    expect(resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, detectStubs).networkCapture).toBe(true);
  });

  it('leaves capture off by default, without the Play warning, when the only AVD is a Play image', () => {
    const plan = resolveInitPlan(android(), playOnlyEnv, detectStubs);
    expect(plan.networkCapture).toBe(false);
    expect(plan.warnings).toEqual([]);
  });

  it('honours --no-network-capture', () => {
    expect(resolveInitPlan(android({ networkCapture: false }), studioEnv, detectStubs).networkCapture).toBe(false);
  });

  it('prefers an AVD whose image could not be read over a Play image (PILOT-721)', () => {
    const env: EnvScan = { ...playOnlyEnv, avds: ['Medium_Phone_API_36', 'Mystery'], avdImages: [...playOnlyEnv.avdImages, { name: 'Mystery' }] };
    expect(resolveInitPlan(android(), env, detectStubs).android?.avd).toBe('Mystery');
  });

  it('falls back to a Play image when it is all there is, offering create-avd as an optional step (PILOT-721)', () => {
    const plan = resolveInitPlan(android(), playOnlyEnv, detectStubs);
    expect(plan.android?.avd).toBe('Medium_Phone_API_36');
    expect(plan.captureAvdStep?.optional).toBe(true);
    expect(plan.captureAvdStep?.action).toContain('npx tapsmith create-avd');
  });

  it('warns, suggesting a NEW AVD, when only Play images exist', () => {
    const plan = resolveInitPlan(android({ networkCapture: true }), playOnlyEnv, detectStubs);
    expect(plan.android?.avd).toBe('Medium_Phone_API_36');
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('Medium_Phone_API_36 uses a Google Play system image');
    expect(plan.warnings[0]).toContain("run: npx tapsmith create-avd, then set avd: 'Tapsmith_Phone_API_36'");
    expect(plan.warnings[0]).not.toContain('--force');
  });

  it('honours an explicit Play-image --avd but warns, pointing at the capable one', () => {
    const plan = resolveInitPlan(android({ networkCapture: true, avd: 'Medium_Phone_API_36' }), studioEnv, detectStubs);
    expect(plan.android?.avd).toBe('Medium_Phone_API_36');
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("set avd: 'Tapsmith_Phone_API_36'");
  });

  it('does not vouch for an AVD whose image could not be read', () => {
    const env: EnvScan = { ...baseEnv, avds: ['Mystery'], avdImages: [{ name: 'Mystery' }] };
    const plan = resolveInitPlan(android({ networkCapture: true }), env, detectStubs);
    expect(plan.android?.avd).toBe('Mystery');
    expect(plan.warnings[0]).toContain('Could not read the system image of AVD Mystery');
  });

  it('suggests create-avd, not Android Studio, when there are no AVDs', () => {
    const plan = resolveInitPlan(android({ networkCapture: true }), { ...baseEnv, avds: [], avdImages: [] }, detectStubs);
    expect(plan.android?.avd).toBeUndefined();
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('No Android AVDs found');
    expect(plan.warnings[0]).toContain('npx tapsmith create-avd');
    expect(plan.warnings[0]).not.toContain('Android Studio');
  });

  it('says the emulator was not found, writing no avd, when only the AVD home lists AVDs', () => {
    // AVDs exist but the emulator binary was not found, so Tapsmith can't launch them.
    const plan = resolveInitPlan(android({ networkCapture: true }), { ...studioEnv, avds: [] }, detectStubs);
    expect(plan.android?.avd).toBeUndefined();
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('the Android emulator is not installed where Tapsmith looks');
  });

  it('warns about the emulator for an explicit --avd too, when emulator lists nothing', () => {
    const plan = resolveInitPlan(android({ avd: 'Tapsmith_Phone_API_36' }), { ...studioEnv, avds: [] }, detectStubs);
    expect(plan.android?.avd).toBe('Tapsmith_Phone_API_36');
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain('the Android emulator is not installed where Tapsmith looks');
    // The config already names the AVD, so re-running init is not the fix.
    expect(plan.warnings[0]).toContain('so Tapsmith can launch Tapsmith_Phone_API_36');
    expect(plan.warnings[0]).not.toContain('re-run');
  });

  it('adds no AVD warning for physical-device-only Android', () => {
    const plan = resolveInitPlan(android({ networkCapture: true, deviceType: 'physical' }), playOnlyEnv, detectStubs);
    expect(plan.android?.avd).toBeUndefined();
    expect(plan.warnings).toEqual([]);
  });

  it('points a Play-image AVD at create-avd in the next steps: before verify with capture, last and optional without (PILOT-711)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-exec-'));
    try {
      const step = "npx tapsmith create-avd, then change avd: 'Medium_Phone_API_36' to 'Tapsmith_Phone_API_36' in tapsmith.config.ts";
      const on = android({ networkCapture: true, exampleTest: false, agentsMd: false, force: true });
      const withCapture = executeInitPlan(resolveInitPlan(on, playOnlyEnv, detectStubs, tmp), on, tmp).nextSteps;
      // Part of the setup, before verify.
      expect(withCapture[0]).toBe(`Capture HTTPS: ${step}`);
      const off = android({ networkCapture: false, exampleTest: false, agentsMd: false, force: true });
      const without = executeInitPlan(resolveInitPlan(off, playOnlyEnv, detectStubs, tmp), off, tmp).nextSteps;
      // Not requested: an option, listed last, after verify.
      expect(without[0]).toContain('tapsmith verify');
      expect(without[without.length - 1]).toBe(`Optional, to capture HTTPS: ${step}, and add trace: { mode: 'retain-on-failure' }`);
      const args = android({ networkCapture: true, exampleTest: false, agentsMd: false, force: true });
      const capable = executeInitPlan(resolveInitPlan(args, studioEnv, detectStubs, tmp), args, tmp);
      expect(capable.nextSteps.some((s) => s.startsWith('Capture HTTPS'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('puts the warning in the --json result', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-exec-'));
    try {
      const args = android({ networkCapture: true, exampleTest: false, agentsMd: false });
      const plan = resolveInitPlan(args, playOnlyEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(result.warnings.some((w) => w.includes('Google Play system image'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('executeInitPlan()', () => {
  function makeTmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-exec-'));
  }

  it('writes config, example test, and AGENTS.md', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toContain("package: 'com.example.app',");
      expect(fs.existsSync(path.join(tmp, 'tests', 'example.tapsmith.ts'))).toBe(true);
      expect(fs.existsSync(path.join(tmp, 'tests', 'example.test.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8')).toContain('tapsmith:begin');
      expect(result.filesCreated).toEqual(expect.arrayContaining(['tapsmith.config.ts', 'tests/example.tapsmith.ts', 'AGENTS.md']));
      expect(result.configPath).toBe(path.join(tmp, 'tapsmith.config.ts'));
      expect(result.nextSteps.some((s) => s.includes('tapsmith verify'))).toBe(true);
      // The init --yes --json result, a public contract (docs/api-reference.md, CLI → JSON output).
      expect(Object.keys(result)).toEqual(['configPath', 'filesCreated', 'warnings', 'nextSteps']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('in a Yarn Plug\'n\'Play project, warns up front and leads the next steps with the nodeLinker fix (PILOT-778)', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, '.pnp.cjs'), '');
      const args = initArgs({ yes: true, json: true, platform: 'android' });
      const install = { command: 'yarn', args: ['add', '-D', 'tapsmith'], display: 'yarn add -D tapsmith' };
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp, install);
      expect(result.warnings.find((w) => w.includes("Plug'n'Play"))).toContain('nodeLinker: node-modules');
      expect(result.nextSteps[0]).toMatch(/nodeLinker: node-modules.*yarn install/);
      expect(result.nextSteps[1]).toContain('yarn add -D tapsmith');
      // The install comes after the linker switch, not "before anything else".
      expect(result.warnings.find((w) => w.includes('yarn add -D tapsmith'))).toContain('once Yarn is switched to node_modules');
      fs.rmSync(path.join(tmp, '.pnp.cjs'));
      const plain = executeInitPlan(resolveInitPlan({ ...args, force: true }, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(plain.warnings.some((w) => w.includes("Plug'n'Play"))).toBe(false);
      expect(plain.nextSteps.some((s) => s.includes('nodeLinker'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // `init --yes` in a project without tapsmith (PILOT-551): never installs
  // (that changes package.json and the lockfile unasked), but the install
  // comes first in Next steps and a warning says why.
  it('puts the tapsmith install first in Next steps when the project lacks it', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const install = { command: 'pnpm', args: ['add', '-D', 'tapsmith'], display: 'pnpm add -D tapsmith' };
      const result = executeInitPlan(plan, args, tmp, install);
      expect(result.nextSteps[0]).toBe('Install Tapsmith in this project: pnpm add -D tapsmith');
      expect(result.nextSteps[1]).toContain('tapsmith verify');
      expect(result.warnings).toContain("Tapsmith isn't installed in this project, and the files init wrote import it: run pnpm add -D tapsmith before anything else");
      expect(Object.keys(result)).toEqual(['configPath', 'filesCreated', 'warnings', 'nextSteps']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('names the project\'s runner in Next steps and warnings, not npx (PILOT-721)', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android', exampleTest: false, agentsMd: false });
      const playOnly: EnvScan = { ...baseEnv, avds: ['Medium_Phone_API_36'], avdImages: [{ name: 'Medium_Phone_API_36', tagId: 'google_apis_playstore', apiLevel: 36 }] };
      const plan = resolveInitPlan({ ...args, networkCapture: true }, playOnly, detectStubs, tmp);
      const result = executeInitPlan(plan, { ...args, networkCapture: true }, tmp, undefined, 'pnpm exec tapsmith');
      const text = [...result.nextSteps, ...result.warnings].join('\n');
      expect(text).toContain('pnpm exec tapsmith verify');
      expect(text).toContain('pnpm exec tapsmith create-avd');
      expect(text).toContain('claude mcp add tapsmith -- pnpm exec tapsmith mcp-server --prefer-ui');
      expect(text).not.toContain('npx tapsmith');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('lists the plugin install for the coding agents the project uses instead of the manual MCP registration', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android', exampleTest: false, agentsMd: false });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp, undefined, 'npx tapsmith', ['claude', 'cursor']);
      expect(result.nextSteps).toContain(
        'Install the Claude Code plugin (the Tapsmith MCP server and a test-writing skill): ' +
          'claude plugin marketplace add tapsmith/tapsmith && claude plugin install tapsmith@tapsmith',
      );
      expect(result.nextSteps.some((step) => step.startsWith('Install the Cursor plugin') && step.includes('docs/mcp-server.md'))).toBe(true);
      expect(result.nextSteps.join('\n')).not.toContain('claude mcp add');
      // With none found, the manual registration of the server the plugin uses.
      const none = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(none.nextSteps).toContain('Register the MCP server for richer agent tooling (it works in UI mode when that runs, headless otherwise): claude mcp add tapsmith -- npx tapsmith mcp-server --prefer-ui');
      expect(none.nextSteps.join('\n')).not.toContain('tapsmith-headless');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('points the AGENTS.md and the Cursor step at the docs a workspace hoisted to its root', () => {
    const root = fs.realpathSync(makeTmp());
    try {
      fs.mkdirSync(path.join(root, 'node_modules', 'tapsmith'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules', 'tapsmith', 'package.json'), '{"name":"tapsmith"}');
      const pkg = path.join(root, 'packages', 'e2e');
      fs.mkdirSync(pkg, { recursive: true });
      const args = initArgs({ yes: true, platform: 'android', exampleTest: false, agentsMd: true });
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, pkg), args, pkg, undefined, 'npx tapsmith', ['cursor']);
      expect(result.nextSteps.some((step) => step.includes('see "Install the plugin" in ../../node_modules/tapsmith/docs/mcp-server.md'))).toBe(true);
      const agentsMd = fs.readFileSync(path.join(pkg, 'AGENTS.md'), 'utf8');
      expect(agentsMd).toContain('`../../node_modules/tapsmith/docs/<page>.md`');
      expect(agentsMd).not.toMatch(/[^/]node_modules\/tapsmith\/docs/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('notes that the example test sits beside a Playwright project\'s tests', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'playwright.config.ts'), 'export default {};\n');
      const args = initArgs({ yes: true, platform: 'android', agentsMd: false });
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      expect(result.warnings).toContain(
        'tests/example.tapsmith.ts is in tests/ beside the tests of Playwright (playwright.config.ts). That\'s fine: Playwright\'s default testMatch '
          + 'doesn\'t run *.tapsmith.ts files, and tapsmith.config.ts runs only those, so neither picks up the other\'s tests.',
      );
      // No note without the example test, or without Playwright.
      const noExample = executeInitPlan(resolveInitPlan({ ...args, exampleTest: false }, baseEnv, detectStubs, tmp), { ...args, exampleTest: false, force: true }, tmp);
      expect(noExample.warnings.join('\n')).not.toContain('Playwright');
      fs.rmSync(path.join(tmp, 'playwright.config.ts'));
      fs.rmSync(path.join(tmp, 'tests'), { recursive: true });
      const plain = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(plain.warnings.join('\n')).not.toContain('Playwright');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // PILOT-631: no package.json in the project directory.
  it('says why the install step creates a package.json first', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const note = `There's no package.json in ${tmp}: on its own, \`npm i -D tapsmith\` would add Tapsmith to /home/u instead. If that is this project's root, run it there; otherwise create a package.json here first.`;
      const install = { command: 'npm', args: ['i', '-D', 'tapsmith'], display: 'npm init -y && npm i -D tapsmith', note };
      const result = executeInitPlan(plan, args, tmp, install);
      expect(result.nextSteps[0]).toBe('Install Tapsmith in this project: npm init -y && npm i -D tapsmith');
      expect(result.warnings).toContain(`Tapsmith isn't installed in this project, and the files init wrote import it: run npm init -y && npm i -D tapsmith before anything else. ${note}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adds no install step when the project has tapsmith', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp, undefined);
      expect(result.nextSteps[0]).toContain('tapsmith verify');
      expect(result.warnings.join('\n')).not.toContain('install');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Next steps print for a person without --json, and --json is for agents (PILOT-562).
  it('shows a person `tapsmith verify` and an agent `tapsmith verify --json`', () => {
    const tmp = makeTmp();
    try {
      const human = initArgs({ yes: true, platform: 'android' });
      const humanSteps = executeInitPlan(resolveInitPlan(human, baseEnv, detectStubs, tmp), human, tmp).nextSteps;
      expect(humanSteps[0]).toBe('Verify the setup end-to-end: npx tapsmith verify');
      expect(humanSteps.join('\n')).not.toContain('--json');

      const agent = initArgs({ yes: true, json: true, platform: 'android', force: true });
      const agentSteps = executeInitPlan(resolveInitPlan(agent, baseEnv, detectStubs, tmp), agent, tmp).nextSteps;
      expect(agentSteps[0]).toBe('Verify the setup end-to-end: npx tapsmith verify --json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adds the test output folders to .gitignore and lists it, warning instead of failing when it cannot (PILOT-562)', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, '.gitignore'), 'node_modules/\n');
      const args = initArgs({ yes: true, platform: 'android' });
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      expect(fs.readFileSync(path.join(tmp, '.gitignore'), 'utf8')).toContain('\ntapsmith-results/\n');
      expect(result.filesCreated).toContain('.gitignore');

      // Already there: not listed again.
      const again = executeInitPlan(resolveInitPlan({ ...args, force: true }, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(again.filesCreated).not.toContain('.gitignore');

      // Unwritable: init still succeeds, with a warning.
      fs.rmSync(path.join(tmp, '.gitignore'));
      fs.mkdirSync(path.join(tmp, '.gitignore'));
      const blocked = executeInitPlan(resolveInitPlan({ ...args, force: true }, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(blocked.filesCreated).not.toContain('.gitignore');
      expect(blocked.warnings.join('\n')).toMatch(/Could not add tapsmith-results\/ and tapsmith-report\/ to \.gitignore/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('writes a tsconfig.json covering the tests when there is none, even with --no-example-test, and lists it (PILOT-838)', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android', exampleTest: false });
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      expect(JSON.parse(fs.readFileSync(path.join(tmp, 'tsconfig.json'), 'utf8')).include).toContain('tests');
      expect(result.filesCreated).toContain('tsconfig.json');

      // The project's own tsconfig.json is never touched, nor listed.
      fs.writeFileSync(path.join(tmp, 'tsconfig.json'), '{}\n');
      const again = executeInitPlan(resolveInitPlan({ ...args, force: true }, baseEnv, detectStubs, tmp), { ...args, force: true }, tmp);
      expect(fs.readFileSync(path.join(tmp, 'tsconfig.json'), 'utf8')).toBe('{}\n');
      expect(again.filesCreated).not.toContain('tsconfig.json');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('adds node_modules/ to a native project\'s .gitignore, listing the file once (PILOT-832)', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, '.gitignore'), 'xcuserdata/\ntapsmith-results/\ntapsmith-report/\n');
      const args = initArgs({ yes: true, platform: 'android' });
      const result = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      expect(fs.readFileSync(path.join(tmp, '.gitignore'), 'utf8')).toMatch(/\nnode_modules\/\n$/);
      expect(result.filesCreated.filter((f) => f === '.gitignore')).toEqual(['.gitignore']);
      expect(result.warnings.join('\n')).not.toContain('node_modules');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('respects --no-example-test and --no-agents-md', () => {
    const tmp = makeTmp();
    try {
      const args = initArgs({ yes: true, platform: 'android', exampleTest: false, agentsMd: false });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      executeInitPlan(plan, args, tmp);
      expect(fs.existsSync(path.join(tmp, 'tests'))).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'AGENTS.md'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite existing config without --force', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts'), '// existing');
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      expectInitError(() => executeInitPlan(plan, args, tmp), 'CONFIG_EXISTS');
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toBe('// existing');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('overwrites with --force', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts'), '// existing');
      const args = initArgs({ yes: true, force: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      executeInitPlan(plan, args, tmp);
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toContain('defineConfig');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('removes alternate config extensions when force is enabled', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'tapsmith.config.mjs'), '// existing mjs');
      const args = initArgs({ yes: true, force: true, platform: 'android' });
      executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      expect(fs.existsSync(path.join(tmp, 'tapsmith.config.mjs'))).toBe(false);
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toContain('defineConfig');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The early --force guard runs before the iOS agent build and every write:
  // it must not delete the config a failed init would then leave missing (PILOT-623).
  it('assertConfigWritable() only checks: --force leaves the existing configs in place', () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts'), '// existing ts');
      fs.writeFileSync(path.join(tmp, 'tapsmith.config.mjs'), '// existing mjs');
      assertConfigWritable(true, tmp);
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toBe('// existing ts');
      expect(fs.existsSync(path.join(tmp, 'tapsmith.config.mjs'))).toBe(true);
      expectInitError(() => assertConfigWritable(false, tmp), 'CONFIG_EXISTS');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('replaces a symlinked config without clobbering the link target on force', () => {
    const tmp = makeTmp();
    try {
      const target = path.join(tmp, 'real-config.ts');
      fs.writeFileSync(target, '// link target');
      fs.symlinkSync(target, path.join(tmp, 'tapsmith.config.ts'));
      const args = initArgs({ yes: true, force: true, platform: 'android' });
      executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
      // The symlink is replaced by a regular file; its target is left untouched.
      expect(fs.lstatSync(path.join(tmp, 'tapsmith.config.ts')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toContain('defineConfig');
      expect(fs.readFileSync(target, 'utf8')).toBe('// link target');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips existing example test without error', () => {
    const tmp = makeTmp();
    try {
      fs.mkdirSync(path.join(tmp, 'tests'));
      fs.writeFileSync(path.join(tmp, 'tests', 'example.tapsmith.ts'), '// mine');
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(fs.readFileSync(path.join(tmp, 'tests', 'example.tapsmith.ts'), 'utf8')).toBe('// mine');
      expect(result.filesCreated).not.toContain('tests/example.tapsmith.ts');
      expect(result.warnings).toContain('tests/example.tapsmith.ts already exists — left untouched');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // PILOT-554: the generated config runs only *.tapsmith.ts files, so a re-init
  // over Tapsmith tests named *.test.ts (an older scaffold) must say they stop running.
  it("warns about existing Tapsmith tests the new config's testMatch would no longer run", () => {
    const tmp = makeTmp();
    try {
      fs.mkdirSync(path.join(tmp, 'tests', 'auth'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'src'));
      fs.mkdirSync(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'tests', 'example.test.ts'), "import { test, expect } from 'tapsmith'\n");
      fs.writeFileSync(path.join(tmp, 'tests', 'auth', 'login.spec.ts'), 'import { test } from "tapsmith";\n');
      fs.writeFileSync(path.join(tmp, 'tests', 'kept.tapsmith.ts'), "import { test } from 'tapsmith'\n");
      // Jest unit tests, and anything under node_modules, are not Tapsmith's.
      fs.writeFileSync(path.join(tmp, 'src', 'utils.test.ts'), "import { sum } from './utils'\n");
      fs.writeFileSync(path.join(tmp, 'node_modules', 'pkg', 'x.test.ts'), "import { test } from 'tapsmith'\n");
      const args = initArgs({ yes: true, platform: 'android', force: true });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      const warning = result.warnings.find((w) => w.includes('.tapsmith.ts'));
      expect(warning).toBeDefined();
      expect(warning).toContain('tests/auth/login.spec.ts');
      expect(warning).toContain('tests/example.test.ts');
      expect(warning).not.toContain('utils.test.ts');
      expect(warning).not.toContain('node_modules');
      expect(warning).not.toContain('kept.tapsmith.ts');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The AGENTS.md section recommends importing through a fixtures module, so
  // a spec that imports `tapsmith` one module away is a Tapsmith test too.
  it('counts specs that import tapsmith through a local fixtures module, or for side effects', () => {
    const tmp = makeTmp();
    try {
      fs.mkdirSync(path.join(tmp, 'e2e', 'support'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'e2e', 'fixtures'));
      fs.writeFileSync(path.join(tmp, 'e2e', 'fixtures.ts'), "export { test, expect } from 'tapsmith'\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'fixtures', 'index.ts'), "import { test as base } from 'tapsmith'\nexport const test = base\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'support', 'helpers.ts'), 'export const x = 1\n');
      fs.writeFileSync(path.join(tmp, 'e2e', 'login.test.ts'), "import { test, expect } from './fixtures.js'\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'cart.test.ts'), "import { test } from './fixtures/index'\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'setup.spec.ts'), "import 'tapsmith'\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'unit.test.ts'), "import { x } from './support/helpers'\n");
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const warning = executeInitPlan(plan, args, tmp).warnings.find((w) => w.includes('.tapsmith.ts'));
      expect(warning).toContain('e2e/login.test.ts');
      expect(warning).toContain('e2e/cart.test.ts');
      expect(warning).toContain('e2e/setup.spec.ts');
      expect(warning).not.toContain('unit.test.ts');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("counts specs that reach tapsmith through a path alias or a chain of modules, by the device fixture they use", () => {
    const tmp = makeTmp();
    try {
      fs.mkdirSync(path.join(tmp, 'e2e'));
      fs.writeFileSync(path.join(tmp, 'e2e', 'alias.test.ts'),
        "import { test, expect } from '@/e2e/fixtures'\n\ntest('signs in', async ({ device }) => {\n  await device.getByText('Hi').tap()\n})\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'info.test.ts'),
        "import { test } from '@/fixtures'\ntest('x', async ({ device }, testInfo) => {\n  await device.tap()\n})\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'hook.spec.ts'),
        "import { test } from '~/support'\ntest.beforeEach(async ({ device, page }) => {\n  await device.restartApp()\n})\n");
      // A Jest test that merely mentions a device is not one, even one that
      // destructures a `device` key in a table test or a factory.
      fs.writeFileSync(path.join(tmp, 'e2e', 'unit.test.ts'),
        "test('formats a device name', () => { const device = { name: 'x' }; expect(device.name).toBe('x') })\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'table.test.ts'),
        "it.each([{ device: 'ios' }])('labels $device', ({ device }) => { expect(label(device)).toBe(device.toUpperCase()) })\n"
        + "const row = ({ device }) => device.name\n");
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const warning = executeInitPlan(plan, args, tmp).warnings.find((w) => w.includes('.tapsmith.ts'));
      expect(warning).toContain('e2e/alias.test.ts');
      expect(warning).toContain('e2e/hook.spec.ts');
      expect(warning).toContain('e2e/info.test.ts');
      expect(warning).not.toContain('unit.test.ts');
      expect(warning).not.toContain('table.test.ts');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The scan is advisory: it runs after the config is written, so a path it
  // cannot probe must not fail init halfway.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps going when an import resolves into a directory it cannot search', () => {
    const tmp = makeTmp();
    const locked = path.join(tmp, 'e2e', 'locked');
    try {
      fs.mkdirSync(locked, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'e2e', 'a.test.ts'), "import { x } from './locked/helpers'\n");
      fs.writeFileSync(path.join(tmp, 'e2e', 'b.test.ts'), "import { test } from 'tapsmith'\n");
      fs.chmodSync(locked, 0o000);
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(result.filesCreated).toContain('tests/example.tapsmith.ts');
      const warning = result.warnings.find((w) => w.includes('.tapsmith.ts'));
      expect(warning).toContain('e2e/b.test.ts');
      expect(warning).not.toContain('e2e/a.test.ts');
    } finally {
      fs.chmodSync(locked, 0o755);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gives no such warning in a project without Tapsmith tests', () => {
    const tmp = makeTmp();
    try {
      fs.mkdirSync(path.join(tmp, 'src'));
      fs.writeFileSync(path.join(tmp, 'src', 'utils.test.ts'), "import { sum } from './utils'\n");
      const args = initArgs({ yes: true, platform: 'android' });
      const plan = resolveInitPlan(args, baseEnv, detectStubs, tmp);
      const result = executeInitPlan(plan, args, tmp);
      expect(result.warnings.join('\n')).not.toContain('testMatch');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── A file init cannot write (PILOT-623, PILOT-624) ───

// chmod cannot take write access away from root, and Windows ignores it.
const canDenyWrites = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('executeInitPlan() when a file cannot be written', () => {
  let tmp: string;
  const locked: string[] = [];
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-write-')));
  });
  afterEach(() => {
    for (const dir of locked.splice(0)) fs.chmodSync(dir, 0o755);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const lock = (dir: string): void => {
    fs.chmodSync(dir, 0o555);
    locked.push(dir);
  };
  const run = (over: Partial<InitCommandOptions> = {}) => {
    const args = initArgs({ yes: true, platform: 'android', ...over });
    return () => executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp);
  };
  const listing = (): string[] => fs.readdirSync(tmp).sort();

  it.skipIf(!canDenyWrites)('stops with WRITE_FAILED before writing anything when tests/ is read-only', () => {
    fs.mkdirSync(path.join(tmp, 'tests'));
    lock(path.join(tmp, 'tests'));
    const err = expectInitError(run(), 'WRITE_FAILED');
    expect(err.message).toContain('tests/example.tapsmith.ts');
    expect(err.message).toContain(path.join(tmp, 'tests'));
    expect(err.message).toContain('Nothing was written');
    expect(err.fix).toMatch(/--no-example-test/);
    expect(listing()).toEqual(['tests']);
  });

  it('stops with WRITE_FAILED when tests is a file', () => {
    fs.writeFileSync(path.join(tmp, 'tests'), 'not a directory');
    const err = expectInitError(run(), 'WRITE_FAILED');
    expect(err.message).toContain('tests/example.tapsmith.ts');
    expect(err.message).toMatch(/not a directory/);
    expect(listing()).toEqual(['tests']);
  });

  it.skipIf(!canDenyWrites)('stops with WRITE_FAILED naming tapsmith.config.ts when the project directory is read-only', () => {
    lock(tmp);
    const err = expectInitError(run({ exampleTest: false, agentsMd: false }), 'WRITE_FAILED');
    expect(err.message).toContain('tapsmith.config.ts');
    expect(err.message).toContain('Nothing was written');
    expect(listing()).toEqual([]);
  });

  it.skipIf(!canDenyWrites)('keeps the existing config when --force cannot write the new one', () => {
    fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts'), '// existing');
    lock(tmp);
    expectInitError(run({ force: true }), 'WRITE_FAILED');
    expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toBe('// existing');
    expect(listing()).toEqual(['tapsmith.config.ts']);
  });

  // Checked again before the questions and the iOS agent build, so a
  // read-only project fails at once rather than after minutes of work.
  it.skipIf(!canDenyWrites)('assertProjectWritable() refuses a read-only project with the same WRITE_FAILED', () => {
    expect(() => assertProjectWritable(tmp)).not.toThrow();
    lock(tmp);
    const err = expectInitError(() => assertProjectWritable(tmp), 'WRITE_FAILED');
    expect(err.message).toBe(`Could not write tapsmith.config.ts: ${tmp} is not writable. Nothing was written.`);
    expect(err.fix).toContain(`Give yourself write access to ${tmp}`);
  });

  it('stops with WRITE_FAILED naming AGENTS.md when it is a directory', () => {
    fs.mkdirSync(path.join(tmp, 'AGENTS.md'));
    const err = expectInitError(run(), 'WRITE_FAILED');
    expect(err.message).toContain('AGENTS.md');
    expect(err.message).toContain('Nothing was written');
    expect(err.fix).toMatch(/--no-agents-md/);
    expect(listing()).toEqual(['AGENTS.md']);
  });

  it.skipIf(!canDenyWrites)('stops with WRITE_FAILED naming a read-only AGENTS.md', () => {
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# mine\n');
    fs.chmodSync(path.join(tmp, 'AGENTS.md'), 0o444);
    const err = expectInitError(run(), 'WRITE_FAILED');
    expect(err.message).toContain('AGENTS.md');
    expect(listing()).toEqual(['AGENTS.md']);
  });

  it.skipIf(!canDenyWrites)('checks only the files it was asked to write', () => {
    fs.mkdirSync(path.join(tmp, 'tests'));
    lock(path.join(tmp, 'tests'));
    fs.mkdirSync(path.join(tmp, 'AGENTS.md'));
    const result = run({ exampleTest: false, agentsMd: false })();
    expect(result.filesCreated).toContain('tapsmith.config.ts');
  });

  // A failure the up-front check cannot foresee (a full disk, a directory
  // where the config goes): the config is written last, so none is left
  // behind, and the error lists what was written.
  it('writes the config last, and names the files already written when it fails', () => {
    fs.mkdirSync(path.join(tmp, 'tapsmith.config.ts'));
    fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts', 'keep'), '');
    const err = expectInitError(run({ force: true }), 'WRITE_FAILED');
    expect(err.message).toContain('Could not write tapsmith.config.ts');
    // The reason is Node's, without the temp file or a rename of the config onto itself.
    expect(err.message).toMatch(/Could not write tapsmith\.config\.ts: E[A-Z]+: [^,']+\. Already written/);
    expect(err.message).not.toContain('.tmp');
    expect(err.message).toContain('Already written: tests/example.tapsmith.ts, AGENTS.md');
    expect(listing()).toEqual(['AGENTS.md', 'tapsmith.config.ts', 'tests']);
    expect(fs.statSync(path.join(tmp, 'tapsmith.config.ts')).isDirectory()).toBe(true);
  });
});

describe('simulatorChoices() (PILOT-562)', () => {
  const sim = (name: string, runtime: string, state = 'Shutdown', udid = `${name}-${runtime}`) => ({ name, udid, state, runtime });

  it('lists every iOS simulator once, iPhones first, newest runtime first, keeping simctl order within a runtime', () => {
    const sims = [
      sim('iPhone 15', 'iOS 17.5'),
      sim('iPad Air', 'iOS 26.5'),
      sim('iPhone 17 Pro', 'iOS 26.5'),
      sim('iPhone 17', 'iOS 26.5'),
      sim('iPhone 17', 'iOS 26.0'),
      ...Array.from({ length: 25 }, (_, i) => sim(`iPhone Extra ${i}`, 'iOS 18.0')),
    ];
    const names = simulatorChoices(sims).map((s) => s.name);
    expect(names.slice(0, 3)).toEqual(['iPhone 17 Pro', 'iPhone 17', 'iPhone Extra 0']);
    expect(names.at(-2)).toBe('iPhone 15');
    expect(names.at(-1)).toBe('iPad Air');
    // Never cut short, one entry per name, newest runtime kept.
    expect(names).toHaveLength(29);
    expect(new Set(names).size).toBe(29);
    expect(simulatorChoices(sims).find((s) => s.name === 'iPhone 17')?.runtime).toBe('iOS 26.5');
  });

  it('puts a booted simulator first, even one on an older runtime than its namesake', () => {
    const sims = [
      sim('iPhone 17 Pro', 'iOS 26.5'),
      sim('iPhone 16', 'iOS 26.5'),
      sim('iPhone 16', 'iOS 18.2', 'Booted', 'BOOTED-16'),
    ];
    const ordered = simulatorChoices(sims);
    expect(ordered[0]).toMatchObject({ name: 'iPhone 16', udid: 'BOOTED-16', state: 'Booted' });
    expect(ordered.map((s) => s.name)).toEqual(['iPhone 16', 'iPhone 17 Pro']);
  });

  it('leaves out the clones parallel runs make, even a booted one', () => {
    const sims = [sim('iPhone 17 (Tapsmith Worker 1)', 'iOS 26.5', 'Booted'), sim('iPhone 17', 'iOS 26.5')];
    expect(simulatorChoices(sims).map((s) => s.name)).toEqual(['iPhone 17']);
  });

  it('leaves out watchOS, tvOS and visionOS simulators, which cannot run an iOS app', () => {
    const sims = [sim('Apple Watch Ultra', 'watchOS 11.0', 'Booted'), sim('Apple TV', 'tvOS 18.0'), sim('Apple Vision Pro', 'xrOS 2.0'), sim('iPhone 17', 'iOS 26.0')];
    expect(simulatorChoices(sims).map((s) => s.name)).toEqual(['iPhone 17']);
  });

  it('offers nothing when no iOS runtime is installed, so init warns instead of picking a watch or headset', () => {
    const sims = [sim('Apple Vision Pro', 'xrOS 2.0'), sim('Apple Watch Ultra', 'watchOS 11.0', 'Booted')];
    expect(simulatorChoices(sims)).toEqual([]);
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), { ...baseEnv, simulators: sims }, detectStubs);
    expect(plan.ios?.simulator).toBe('iPhone 17');
    expect(plan.warnings.join('\n')).toContain('No iOS simulators found');
  });

  it('puts custom-named simulators after stock ones, even a booted one (PILOT-721)', () => {
    const sims = [
      { ...sim('PersonaA iPhone', 'iOS 26.5', 'Booted'), deviceTypeName: 'iPhone 17' },
      { ...sim('iPhone 17', 'iOS 26.5'), deviceTypeName: 'iPhone 17' },
      { ...sim('iPad Air', 'iOS 26.5'), deviceTypeName: 'iPad Air' },
    ];
    expect(simulatorChoices(sims).map((s) => s.name)).toEqual(['iPhone 17', 'iPad Air', 'PersonaA iPhone']);
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), { ...baseEnv, simulators: sims }, detectStubs);
    expect(plan.ios?.simulator).toBe('iPhone 17');
    expect(plan.ios?.simulatorDeviceType).toBeUndefined();
    // Not silently (PILOT-1517): the booted one is named, and how to choose it.
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("'PersonaA iPhone' (PersonaA iPhone-iOS 26.5, iOS 26.5) is booted, but the config names 'iPhone 17'");
  });

  it('init --yes marks a custom-named simulator as machine-local when it is all there is, or was asked for (PILOT-721)', () => {
    const persona = { ...sim('PersonaA iPhone', 'iOS 26.5', 'Booted'), deviceTypeName: 'iPhone 17' };
    const only = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), { ...baseEnv, simulators: [persona] }, detectStubs);
    expect(only.ios).toMatchObject({ simulator: 'PersonaA iPhone', simulatorDeviceType: 'iPhone 17' });
    expect(only.warnings.join('\n')).toContain("Simulator 'PersonaA iPhone' is a custom name on this Mac");
    expect(only.warnings.join('\n')).toContain('iPhone 17');
    const asked = resolveInitPlan(
      initArgs({ yes: true, platform: 'ios', simulator: 'PersonaA iPhone' }),
      { ...baseEnv, simulators: [persona, { ...sim('iPhone 17', 'iOS 26.5'), deviceTypeName: 'iPhone 17' }] },
      detectStubs,
    );
    expect(asked.ios).toMatchObject({ simulator: 'PersonaA iPhone', simulatorDeviceType: 'iPhone 17' });
    // A UDID or unknown name is left alone: init cannot judge it.
    const udid = resolveInitPlan(initArgs({ yes: true, platform: 'ios', simulator: 'SOME-UDID' }), { ...baseEnv, simulators: [persona] }, detectStubs);
    expect(udid.ios?.simulatorDeviceType).toBeUndefined();
  });

  it('the wizard lists a booted custom-named simulator near the top, keeping the stock default first', () => {
    const custom = (name: string, state = 'Shutdown') => ({ ...sim(name, 'iOS 18.5', state), deviceTypeName: 'iPhone 16' });
    const stock = Array.from({ length: 30 }, (_, i) => ({ ...sim(`iPhone ${i}`, 'iOS 26.5'), deviceTypeName: `iPhone ${i}` }));
    const sims = [custom('Old Custom'), ...stock, custom('Onboard-A iPhone 16', 'Booted')];
    const names = simulatorPickerChoices(sims).map((s) => s.name);
    expect(names.slice(0, 2)).toEqual(['iPhone 0', 'Onboard-A iPhone 16']);
    expect(names.at(-1)).toBe('Old Custom');
    expect(names).toHaveLength(32);
    // After every booted stock simulator, which choosing avoids a boot as well.
    const booted = [{ ...sim('iPhone 16', 'iOS 26.5', 'Booted'), deviceTypeName: 'iPhone 16' }, ...stock, custom('Mine', 'Booted')];
    expect(simulatorPickerChoices(booted).map((s) => s.name).slice(0, 3)).toEqual(['iPhone 16', 'Mine', 'iPhone 0']);
    // Nothing to move: the order is simulatorChoices'.
    expect(simulatorPickerChoices(stock)).toEqual(simulatorChoices(stock));
    expect(simulatorPickerChoices([custom('Mine', 'Booted')]).map((s) => s.name)).toEqual(['Mine']);
    // With no stock simulator to keep first, a booted one stays the default.
    const farm = [custom('Farm 1'), custom('Mine', 'Booted'), custom('Farm 2')];
    expect(simulatorPickerChoices(farm).map((s) => s.name)).toEqual(['Mine', 'Farm 1', 'Farm 2']);
  });

  it('init --yes picks the booted simulator over the newest iPhone', () => {
    const env = { ...baseEnv, simulators: [sim('iPhone 17 Pro', 'iOS 26.5'), sim('iPhone 16', 'iOS 18.2', 'Booted')] };
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), env, detectStubs);
    expect(plan.ios?.simulator).toBe('iPhone 16');
    // The one booted simulator is the pick: nothing to warn about, nothing to look up.
    expect(plan.warnings).toEqual([]);
  });
});

// ─── Several booted simulators (PILOT-1517) ───

describe('init --yes with several booted simulators (PILOT-1517)', () => {
  const stock = (name: string, runtime: string, state: string, udid: string) => ({ name, udid, state, runtime, deviceTypeName: name });
  const custom = (name: string, runtime: string, state: string, udid: string, deviceTypeName = 'iPhone 16') => ({ name, udid, state, runtime, deviceTypeName });
  // Persona F: someone else's stock simulator and the developer's renamed one, both booted.
  const theirs = stock('iPhone 17e', 'iOS 27.2', 'Booted', '378267EB-0000-0000-0000-000000000001');
  const mine = custom('iPhone Onboard F', 'iOS 18.5', 'Booted', '3B630329-0000-0000-0000-000000000002');
  const resolve = (simulators: EnvScan['simulators'], installedOn: string[], over: Partial<InitCommandOptions> = {}) => {
    const lookups: string[] = [];
    const plan = resolveInitPlan(initArgs({ yes: true, platform: 'ios', ...over }), { ...baseEnv, simulators }, {
      ...detectStubs,
      isAppInstalledOnSimulator: (udid, bundleId) => {
        lookups.push(`${udid} ${bundleId}`);
        return installedOn.includes(udid);
      },
    });
    return { plan, lookups, warning: plan.warnings.find((w) => w.includes('booted')) };
  };

  it('picks the booted simulator that has the app over a booted stock one that does not, and names both', () => {
    const { plan, warning } = resolve([theirs, mine], [mine.udid]);
    expect(plan.ios).toMatchObject({ simulator: 'iPhone Onboard F', simulatorDeviceType: 'iPhone 16' });
    expect(warning).toContain("2 iOS simulators are booted: 'iPhone 17e' (378267EB-0000-0000-0000-000000000001, iOS 27.2), 'iPhone Onboard F' (3B630329-0000-0000-0000-000000000002, iOS 18.5)");
    expect(warning).toContain("the config names 'iPhone Onboard F', the one com.example.myapp is installed on");
    expect(warning).toContain('npx tapsmith init --force --simulator <name or UDID>');
    // The custom-name note still says how to make it portable.
    expect(plan.warnings.join('\n')).toContain("Simulator 'iPhone Onboard F' is a custom name on this Mac");
  });

  it('keeps the stock default when neither booted simulator has the app, and says the other one is booted', () => {
    const { plan, warning } = resolve([theirs, mine], []);
    expect(plan.ios?.simulator).toBe('iPhone 17e');
    expect(warning).toContain("2 iOS simulators are booted: 'iPhone 17e' (378267EB-0000-0000-0000-000000000001, iOS 27.2), 'iPhone Onboard F' (3B630329-0000-0000-0000-000000000002, iOS 18.5)");
    expect(warning).toContain("the config names 'iPhone 17e'.");
    expect(warning).toContain('--simulator <name or UDID>');
  });

  it('names every booted simulator the app is on when several have it, and takes the first in the ranking', () => {
    const qaStock = stock('iPhone 16e', 'iOS 27.2', 'Booted', 'QA-STOCK');
    const { plan, warning } = resolve([qaStock, theirs, mine], [theirs.udid, mine.udid]);
    expect(plan.ios?.simulator).toBe('iPhone 17e');
    expect(warning).toContain("the config names 'iPhone 17e', the first in the list of booted simulators com.example.myapp is installed on ('iPhone 17e', 'iPhone Onboard F')");
    expect(warning).not.toContain('the one com.example.myapp is installed on');
  });

  it('keeps the stock default when it has the app too', () => {
    const { plan, warning } = resolve([theirs, mine], [theirs.udid, mine.udid]);
    expect(plan.ios?.simulator).toBe('iPhone 17e');
    expect(warning).toContain("the config names 'iPhone 17e'.");
  });

  it('says so when the only booted simulator is not the pick, as tests then boot another one', () => {
    const stockOff = stock('iPhone 17', 'iOS 26.5', 'Shutdown', 'OFF-17');
    const { plan, warning } = resolve([stockOff, mine], []);
    expect(plan.ios?.simulator).toBe('iPhone 17');
    expect(warning).toContain("'iPhone Onboard F' (3B630329-0000-0000-0000-000000000002, iOS 18.5) is booted, but the config names 'iPhone 17', which is not: tests boot it instead");
    expect(warning).toContain('--simulator <name or UDID>');
    // With the app on the booted one, that one is the pick.
    const withApp = resolve([stockOff, mine], [mine.udid]);
    expect(withApp.plan.ios?.simulator).toBe('iPhone Onboard F');
    expect(withApp.warning).toBeUndefined();
  });

  it('neither warns nor looks anything up when --simulator chose one', () => {
    const { plan, lookups, warning } = resolve([theirs, mine], [mine.udid], { simulator: 'iPhone 17e' });
    expect(plan.ios?.simulator).toBe('iPhone 17e');
    expect(warning).toBeUndefined();
    expect(lookups).toEqual([]);
  });

  it('looks up only booted simulators, and none at all when the pick is the only one booted', () => {
    const off = stock('iPhone 16 Pro', 'iOS 26.5', 'Shutdown', 'OFF-16P');
    const one = resolve([theirs, off, custom('Old', 'iOS 18.5', 'Shutdown', 'OFF-OLD')], [theirs.udid]);
    expect(one.plan.ios?.simulator).toBe('iPhone 17e');
    expect(one.lookups).toEqual([]);
    expect(one.warning).toBeUndefined();
    const two = resolve([theirs, off, mine], []);
    expect(two.lookups).toEqual([`${theirs.udid} com.example.myapp`, `${mine.udid} com.example.myapp`]);
  });

  it('leaves Tapsmith worker clones out of the booted list', () => {
    const clone = stock('iPhone 17e (Tapsmith Worker 1)', 'iOS 27.2', 'Booted', 'CLONE-1');
    const { warning } = resolve([theirs, clone], []);
    expect(warning).toBeUndefined();
  });
});

// ─── Native project layouts (PILOT-832) ───

describe('resolveInitPlan() on native projects (PILOT-832)', () => {
  function nativeProject(setup: (dir: string) => void, fn: (dir: string) => void): void {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-native-')));
    try {
      setup(tmp);
      fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const xcodeProject = (dir: string): void => {
    fs.mkdirSync(path.join(dir, 'Notekeeper.xcodeproj'), { recursive: true });
  };
  const gradleProject = (dir: string): void => fs.writeFileSync(path.join(dir, 'settings.gradle.kts'), 'include(":app")\n');
  const noExpo = { detectExpoProject: () => undefined, findDerivedDataApps: () => [] };

  it('infers iOS from an Xcode project at the root', () => nativeProject(xcodeProject, (tmp) => {
    const detect = { ...detectStubs, ...noExpo, findIosAppCandidates: () => ['build/Build/Products/Debug-iphonesimulator/Notekeeper.app'] };
    const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, detect, tmp);
    expect(plan.platforms).toEqual(['ios']);
    expect(plan.ios?.appPath).toBe('build/Build/Products/Debug-iphonesimulator/Notekeeper.app');
  }));

  it('infers Android from a settings.gradle.kts at the root', () => nativeProject(gradleProject, (tmp) => {
    const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noExpo }, tmp);
    expect(plan.platforms).toEqual(['android']);
  }));

  it('infers both from a Gradle project with an Xcode project beside it (Kotlin Multiplatform)', () => nativeProject((dir) => {
    gradleProject(dir);
    fs.mkdirSync(path.join(dir, 'iosApp', 'iosApp.xcodeproj'), { recursive: true });
  }, (tmp) => {
    expect(resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noExpo }, tmp).platforms).toEqual(['android', 'ios']);
  }));

  it('does not infer iOS from an Xcode project off macOS', () => nativeProject(xcodeProject, (tmp) => {
    expectInitError(() => resolveInitPlan(initArgs({ yes: true }), { ...baseEnv, isMacOS: false }, { ...detectStubs, ...noExpo }, tmp), 'NO_PLATFORM');
  }));

  it('NO_APK in an Android Studio project names ./gradlew assembleDebug at the root, without Metro', () => nativeProject(gradleProject, (tmp) => {
    const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noExpo, findApkCandidates: () => [] }, tmp), 'NO_APK');
    expect(err.message).not.toContain('android/');
    expect(err.fix).toContain('`./gradlew assembleDebug`');
    expect(err.fix).toContain('app/build/outputs/apk/debug/app-debug.apk');
    expect(err.fix).not.toContain('cd android');
    expect(err.fix).not.toContain('Metro');
    expect(err.fix).toContain('--apk <path>');
  }));

  it('NO_IOS_APP in a native Xcode project names its own project and scheme', () => nativeProject(xcodeProject, (tmp) => {
    const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true }), baseEnv, { ...detectStubs, ...noExpo, findIosAppCandidates: () => [] }, tmp), 'NO_IOS_APP');
    expect(err.message).not.toContain('under ios/');
    expect(err.fix).toContain('`xcodebuild -project Notekeeper.xcodeproj -scheme Notekeeper -configuration Debug -sdk iphonesimulator -derivedDataPath build build`');
    expect(err.fix).not.toContain('cd ios');
    expect(err.fix).toContain('--app <path>');
  }));

  it('takes this project\'s build from Xcode\'s DerivedData when the project holds none, and warns it is this Mac\'s only', () => nativeProject(xcodeProject, (tmp) => {
    const derived = '/Users/me/Library/Developer/Xcode/DerivedData/Notekeeper-abc/Build/Products/Debug-iphonesimulator/Notekeeper.app';
    const lookedUp: Array<[string, string[], string]> = [];
    const detect = {
      ...detectStubs,
      ...noExpo,
      findIosAppCandidates: () => [],
      findDerivedDataApps: (cwd: string, projects: string[], sdk: 'iphonesimulator' | 'iphoneos') => {
        lookedUp.push([cwd, projects, sdk]);
        return [derived];
      },
    };
    const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, detect, tmp);
    expect(lookedUp).toEqual([[tmp, ['Notekeeper.xcodeproj'], 'iphonesimulator']]);
    expect(plan.ios?.appPath).toBe(derived);
    expect(plan.warnings.join('\n')).toMatch(/DerivedData: only this Mac has that path.*-derivedDataPath build/);
  }));

  it('lists every DerivedData build when there are several', () => nativeProject(xcodeProject, (tmp) => {
    const builds = ['/dd/Notekeeper-a/Build/Products/Debug-iphonesimulator/Notekeeper.app', '/dd/Notekeeper-a/Build/Products/Release-iphonesimulator/Notekeeper.app'];
    const detect = { ...detectStubs, ...noExpo, findIosAppCandidates: () => [], findDerivedDataApps: () => builds };
    const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true }), baseEnv, detect, tmp), 'AMBIGUOUS_IOS_APP');
    expect(err.candidates).toEqual(builds);
    // Says where they came from and how to get a path that works elsewhere.
    expect(err.message).toContain("in Xcode's DerivedData");
    expect(err.fix).toMatch(/only on this Mac.*-derivedDataPath build/);
  }));

  it('prefers a build in the project over DerivedData', () => nativeProject(xcodeProject, (tmp) => {
    let called = false;
    const detect = { ...detectStubs, ...noExpo, findDerivedDataApps: () => { called = true; return ['/dd/x.app']; } };
    resolveInitPlan(initArgs({ yes: true }), baseEnv, detect, tmp);
    expect(called).toBe(false);
  }));
});

// ─── Flutter projects (PILOT-868) ───

describe('resolveInitPlan() on Flutter projects (PILOT-868)', () => {
  /** `flutter create`'s layout, with whatever `builds` (project-relative files or .app folders) exist. */
  function flutterProject(builds: string[], fn: (dir: string) => void): void {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-flutter-')));
    try {
      fs.writeFileSync(path.join(tmp, 'pubspec.yaml'), 'name: shoplist\ndependencies:\n  flutter:\n    sdk: flutter\nflutter:\n  uses-material-design: true\n');
      fs.mkdirSync(path.join(tmp, 'android'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'android', 'settings.gradle.kts'), '');
      fs.mkdirSync(path.join(tmp, 'ios', 'Runner.xcworkspace'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'ios', 'Runner.xcodeproj'), { recursive: true });
      for (const build of builds) {
        if (build.endsWith('.app')) {
          fs.mkdirSync(path.join(tmp, build), { recursive: true });
        } else {
          fs.mkdirSync(path.dirname(path.join(tmp, build)), { recursive: true });
          fs.writeFileSync(path.join(tmp, build), '');
        }
      }
      fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  // The real build search; only reading ids out of the builds is stubbed.
  const detect = {
    findApkCandidates,
    detectAndroidPackage: () => 'dev.persona.shoplist',
    findIosAppCandidates,
    detectIosBundleId: () => 'dev.persona.shoplist',
    detectExpoProject: () => undefined,
    findDerivedDataApps: () => [],
  };

  it('--yes takes the builds `flutter build` wrote, despite the copies Gradle and Xcode leave beside them', () => flutterProject([
    'build/app/outputs/flutter-apk/app-debug.apk',
    'build/app/outputs/apk/debug/app-debug.apk',
    'build/ios/iphonesimulator/Runner.app',
    'build/ios/Debug-iphonesimulator/Runner.app',
  ], (tmp) => {
    const plan = resolveInitPlan(initArgs({ yes: true }), baseEnv, detect, tmp);
    expect(plan.platforms).toEqual(['android', 'ios']);
    expect(plan.android?.apkPath).toBe('build/app/outputs/flutter-apk/app-debug.apk');
    expect(plan.android?.packageName).toBe('dev.persona.shoplist');
    expect(plan.ios?.appPath).toBe('build/ios/iphonesimulator/Runner.app');
  }));

  it('NO_APK names flutter-apk/ and `flutter build apk --debug`, not Gradle', () => flutterProject([], (tmp) => {
    const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true, platform: 'android' }), baseEnv, detect, tmp), 'NO_APK');
    expect(err.message).toContain('build/app/outputs/flutter-apk/');
    expect(err.fix).toContain('`flutter build apk --debug`');
    expect(err.fix).not.toContain('gradlew');
    expect(err.fix).toContain('--apk <path>');
  }));

  it('NO_IOS_APP names build/ios/iphonesimulator/ and `flutter build ios --simulator --debug`, not xcodebuild', () => flutterProject([], (tmp) => {
    const err = expectInitError(() => resolveInitPlan(initArgs({ yes: true, platform: 'ios' }), baseEnv, detect, tmp), 'NO_IOS_APP');
    expect(err.message).toContain('build/ios/iphonesimulator/');
    expect(err.fix).toContain('`flutter build ios --simulator --debug`');
    expect(err.fix).not.toContain('xcodebuild');
    expect(err.fix).toContain('--app <path>');
  }));
});

// ─── The running emulator and --device (PILOT-1201) ───

describe('resolveInitPlan() with a running emulator or --device (PILOT-1201)', () => {
  const env = (androidDevices: EnvScan['androidDevices']): EnvScan => ({
    ...baseEnv,
    avds: ['Pilot_Probe_API_28', 'Pixel_8', 'Phone_API_36'],
    avdImages: [
      { name: 'Pilot_Probe_API_28', tagId: 'google_apis', apiLevel: 28 },
      { name: 'Pixel_8', tagId: 'google_apis', apiLevel: 34 },
      { name: 'Phone_API_36', tagId: 'google_apis', apiLevel: 36 },
    ],
    androidDevices,
  });
  const android = (over: Partial<InitCommandOptions> = {}) => initArgs({ yes: true, platform: 'android', ...over });

  it('writes the running emulator\'s AVD, not the first capable one in list order', () => {
    const plan = resolveInitPlan(android(), env([{ serial: 'emulator-5560', avd: 'Pixel_8', held: false }]), detectStubs);
    expect(plan.android).toMatchObject({ avd: 'Pixel_8', useEmulators: true });
    expect(plan.android?.device).toBeUndefined();
  });

  it('with nothing running, picks the newest capture-capable AVD', () => {
    const plan = resolveInitPlan(android(), env([]), detectStubs);
    expect(plan.android?.avd).toBe('Phone_API_36');
  });

  it('skips an emulator another Tapsmith session holds, and one whose AVD name is unreadable', () => {
    const plan = resolveInitPlan(android(), env([
      { serial: 'emulator-5560', avd: 'Pilot_Probe_API_28', held: true },
      { serial: 'emulator-5562', held: false },
    ]), detectStubs);
    expect(plan.android?.avd).toBe('Phone_API_36');
  });

  it('--device <emulator> writes that emulator\'s AVD', () => {
    const plan = resolveInitPlan(android({ device: 'emulator-5580' }), env([
      { serial: 'emulator-5560', avd: 'Pixel_8', held: false },
      { serial: 'emulator-5580', avd: 'Pilot_Probe_API_28', held: false },
    ]), detectStubs);
    expect(plan.android).toMatchObject({ avd: 'Pilot_Probe_API_28', useEmulators: true, usePhysicalDevices: false });
    expect(plan.android?.device).toBeUndefined();
  });

  it('--device <physical serial> pins device, and says the pin is this machine\'s', () => {
    const plan = resolveInitPlan(android({ device: 'R5CT10ABCDE' }), env([{ serial: 'R5CT10ABCDE', held: false }]), detectStubs);
    expect(plan.android).toMatchObject({ device: 'R5CT10ABCDE', useEmulators: false, usePhysicalDevices: true });
    expect(plan.android?.avd).toBeUndefined();
    expect(plan.warnings.join('\n')).toContain("device: 'R5CT10ABCDE'");
  });

  it('--device on an emulator whose AVD name cannot be read pins its serial', () => {
    const plan = resolveInitPlan(android({ device: 'emulator-5562' }), env([{ serial: 'emulator-5562', held: false }]), detectStubs);
    expect(plan.android).toMatchObject({ device: 'emulator-5562', useEmulators: false });
    expect(plan.android?.avd).toBeUndefined();
  });

  it('--device that adb does not list is DEVICE_NOT_FOUND, listing what is connected', () => {
    const err = expectInitError(
      () => resolveInitPlan(android({ device: 'emulator-5554' }), env([{ serial: 'emulator-5560', avd: 'Pixel_8', held: false }]), detectStubs),
      'DEVICE_NOT_FOUND',
    );
    expect(err.candidates).toEqual(['emulator-5560']);
    expect(err.fix).toContain('adb devices');
  });

  it('--device on a device adb lists as unauthorized or offline says so, with the fix for that state', () => {
    const unauthorized = expectInitError(
      () => resolveInitPlan(android({ device: 'R5CT10ABCDE' }), { ...env([]), unusableAndroidDevices: [{ serial: 'R5CT10ABCDE', state: 'unauthorized' }] }, detectStubs),
      'DEVICE_UNUSABLE',
    );
    expect(unauthorized.message).toContain('"unauthorized"');
    expect(unauthorized.fix).toContain('Accept the USB debugging prompt');
    const booting = expectInitError(
      () => resolveInitPlan(android({ device: 'emulator-5554' }), { ...env([]), unusableAndroidDevices: [{ serial: 'emulator-5554', state: 'offline' }] }, detectStubs),
      'DEVICE_UNUSABLE',
    );
    expect(booting.fix).toContain('finish booting');
  });

  it('--device with adb off PATH says adb is the problem, not the device', () => {
    const err = expectInitError(
      () => resolveInitPlan(android({ device: 'emulator-5554' }), { ...env([]), adbVersion: undefined, adbOffPath: '/sdk/platform-tools' }, detectStubs),
      'ADB_NOT_FOUND',
    );
    expect(err.message).toContain('adb is not on PATH');
    expect(err.fix).not.toContain('Start the emulator');
  });

  it('--device with an iOS-only setup points at --simulator', () => {
    const err = expectInitError(
      () => resolveInitPlan(initArgs({ yes: true, platform: 'ios', device: 'ABC-UDID' }), env([]), detectStubs),
      'DEVICE_NEEDS_ANDROID',
    );
    expect(err.fix).toContain('--simulator');
  });

  it('refuses --device with --avd or --device-type', () => {
    expectInitError(() => initArgs({ device: 'emulator-5554', avd: 'Pixel_8' }), 'CONFLICTING_FLAGS');
    expectInitError(() => initArgs({ device: 'emulator-5554', deviceType: 'physical' }), 'CONFLICTING_FLAGS');
    expect(initArgs({ device: 'emulator-5554' })).toMatchObject({ device: 'emulator-5554', anySetupFlag: true });
  });

  it('writes device: into the config, and a CI note above avd', () => {
    const physical = generateConfig(['android'], { apkPath: 'a.apk', packageName: 'com.x', useEmulators: false, usePhysicalDevices: true, device: 'R5CT10ABCDE' }, undefined, false);
    expect(physical).toContain("  device: 'R5CT10ABCDE',");
    const emulator = generateConfig(['android'], { apkPath: 'a.apk', packageName: 'com.x', useEmulators: true, usePhysicalDevices: false, avd: 'Pixel_8' }, undefined, false);
    expect(emulator).toContain("  avd: 'Pixel_8',");
    expect(emulator).toMatch(/\/\/ .*CI/);
  });
});

describe('init for coding agents (PILOT-1442)', () => {
  const SKIPPED = 'AGENTS.md section skipped: coding agents in this project won\'t get Tapsmith\'s locator/MCP instructions. Add it later with npx tapsmith init --agents-md-only';
  let tmp: string;
  beforeEach(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-init-agents-'))); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const run = (over: Partial<InitCommandOptions>, agentRunning = false) => {
    const args = initArgs({ yes: true, json: true, platform: 'android', exampleTest: false, ...over });
    return executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp, undefined, 'npx tapsmith', ['codex'], agentRunning);
  };

  it('warns that --no-agents-md leaves agents without instructions, unless they have them already', () => {
    expect(run({ agentsMd: false }).warnings).toContain(SKIPPED);
    expect(run({ agentsMd: false, force: true, json: false }).warnings).toContain(SKIPPED);
    expect(run({ force: true }).warnings).not.toContain(SKIPPED);
    expect(run({ agentsMd: false, force: true }).warnings).not.toContain(SKIPPED);
  });

  // Codex passed --no-agents-md to keep the Expo template's own AGENTS.md (PILOT-1523).
  it('says the section goes alongside an existing AGENTS.md, which keeps its content', () => {
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Expo\n\nMine.\n');
    const skipped = run({ agentsMd: false }).warnings.find((w) => w.startsWith('AGENTS.md section skipped'));
    expect(skipped).toMatch(/Without --no-agents-md, init adds the section alongside the content already in AGENTS\.md, not over it\./);
    expect(skipped).toContain('npx tapsmith init --agents-md-only');
    expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8')).toBe('# Expo\n\nMine.\n');
    expect(run({ force: true }).warnings.join('\n')).not.toContain('AGENTS.md section skipped');
    expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8')).toMatch(/^# Expo\n\nMine\.\n\n<!-- tapsmith:begin -->/);
  });

  it('puts the running agent\'s plugin and the docs to read first', () => {
    const { nextSteps } = run({}, true);
    expect(nextSteps[0]).toMatch(/^Tell the user, in your reply, to install the Codex plugin \(the Tapsmith MCP server and a test-writing skill\), then start a new session to use it: codex plugin marketplace add/);
    expect(nextSteps.join('\n')).not.toContain('give this to the user');
    expect(nextSteps[1]).toMatch(/^Read node_modules\/tapsmith\/docs\/agents\.md/);
    expect(nextSteps[2]).toContain('tapsmith verify --json');
  });

  it('lists the plugin right after installing Tapsmith, which the plugin\'s server runs from', () => {
    const args = initArgs({ yes: true, json: true, platform: 'android', exampleTest: false });
    const install = { display: 'pnpm add -D tapsmith', command: 'pnpm', args: ['add', '-D', 'tapsmith'] };
    const { nextSteps } = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp, install, 'npx tapsmith', ['claude'], true);
    expect(nextSteps[0]).toBe('Install Tapsmith in this project: pnpm add -D tapsmith');
    expect(nextSteps[1]).toMatch(/^Tell the user, in your reply, to install the Claude Code plugin/);
  });

  it('does not ask an agent running through the plugin to install the plugin', () => {
    const cfg = path.join(tmp, 'claude-config');
    fs.mkdirSync(path.join(cfg, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'tapsmith@tapsmith': [{ scope: 'user' }] } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', cfg);
    try {
      const args = initArgs({ yes: true, json: true, platform: 'android', exampleTest: false });
      const { nextSteps } = executeInitPlan(resolveInitPlan(args, baseEnv, detectStubs, tmp), args, tmp, undefined, 'npx tapsmith', ['claude'], true);
      expect(nextSteps.join('\n')).not.toMatch(/plugin/i);
      expect(nextSteps[0]).toMatch(/^Read node_modules\/tapsmith\/docs\/agents\.md/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps verify first for a person, and names the docs to read only under --json', () => {
    expect(run({}).nextSteps[0]).toContain('tapsmith verify');
    expect(run({ force: true }).nextSteps.join('\n')).toContain('node_modules/tapsmith/docs/agents.md');
    expect(run({ force: true, json: false }).nextSteps.join('\n')).not.toContain('docs/agents.md');
  });

  it('CONFIG_EXISTS names the command that adds only the section', () => {
    run({});
    expect(expectInitError(() => run({}), 'CONFIG_EXISTS').fix).toContain('npx tapsmith init --agents-md-only');
  });

  it.each([
    [{ platform: 'android' }, '--platform'], [{ bundleId: 'com.acme' }, '--bundle-id'], [{ force: true }, '--force'],
    [{ exampleTest: false }, '--no-example-test'], [{ agentsMd: false }, '--no-agents-md'],
    [{ networkCapture: true }, '--network-capture'], [{ networkCapture: false }, '--no-network-capture'],
  ])('refuses --agents-md-only with %j', (over, flag) => {
    expect(expectInitError(() => initArgs({ agentsMdOnly: true, ...over }), 'CONFLICTING_FLAGS').message).toContain(flag);
  });

  it('--agents-md-only runs non-interactively, with or without --yes and --json', () => {
    expect(initArgs({ agentsMdOnly: true })).toMatchObject({ agentsMdOnly: true, anySetupFlag: true });
    expect(initArgs({ agentsMdOnly: true, yes: true, json: true })).toMatchObject({ agentsMdOnly: true });
  });

  const only = () => writeAgentsMdOnly(tmp, { json: true, cli: 'pnpm exec tapsmith', codingAgents: ['claude'], agentRunning: true });

  it('--agents-md-only adds the section and touches nothing else', () => {
    fs.writeFileSync(path.join(tmp, 'tapsmith.config.ts'), '// mine');
    const result = only();
    expect(result).toMatchObject({ configPath: path.join(tmp, 'tapsmith.config.ts'), filesCreated: ['AGENTS.md'], warnings: [] });
    expect(result.nextSteps[0]).toContain('claude plugin install tapsmith@tapsmith');
    expect(result.nextSteps.join('\n')).not.toContain('init --yes');
    expect(fs.readFileSync(path.join(tmp, 'tapsmith.config.ts'), 'utf8')).toBe('// mine');
    expect(fs.readdirSync(tmp).sort()).toEqual(['AGENTS.md', 'tapsmith.config.ts']);
    expect(only().filesCreated).toEqual([]);
  });

  it('--agents-md-only reports the config Tapsmith loads', () => {
    fs.writeFileSync(path.join(tmp, 'tapsmith.config.mjs'), '');
    fs.writeFileSync(path.join(tmp, 'tapsmith.config.js'), '');
    expect(only().configPath).toBe(path.join(tmp, 'tapsmith.config.js'));
  });

  it('--agents-md-only without a config here leaves out configPath, and does not send a project whose config is elsewhere to init', () => {
    const result = only();
    expect(result).not.toHaveProperty('configPath');
    expect(result.nextSteps.join('\n')).not.toContain('init --yes');
  });

  it('--agents-md-only refuses stray markers rather than guess the section', () => {
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '<!-- tapsmith:begin -->\nmine\n');
    expectInitError(only, 'AGENTS_MD_MARKERS');
    expect(fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8')).toBe('<!-- tapsmith:begin -->\nmine\n');
  });

  it('--agents-md-only reports an AGENTS.md it cannot write', () => {
    fs.mkdirSync(path.join(tmp, 'AGENTS.md'));
    expect(expectInitError(only, 'WRITE_FAILED').message).toContain('is a directory');
  });
});
