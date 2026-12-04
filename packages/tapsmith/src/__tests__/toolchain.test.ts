import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import {
  adbMissingFix,
  androidHomeUnsetFix,
  androidToolchainBlocker,
  ADB_FROM_SDK_ENV,
  adbFromSdkDetail,
  assertAdbForEmulatorLaunch,
  ensureAdbOnPath,
  iosToolchainBlocker,
  XCODE_FIX,
  type ToolchainDeps,
} from '../toolchain.js';
import { ADB_FIX } from '../adb-devices.js';

/** A fake host: `files` and `dirs` are what exists; nothing else does. */
function host(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  files?: string[];
  dirs?: string[];
  xcode?: boolean;
} = {}): ToolchainDeps {
  const files = new Set(opts.files ?? []);
  const dirs = new Set(opts.dirs ?? []);
  return {
    env: opts.env ?? { PATH: '/usr/bin:/bin' },
    platform: opts.platform ?? 'darwin',
    homedir: () => '/Users/me',
    isFile: (f) => files.has(f),
    isDir: (d) => dirs.has(d),
    xcodeInstalled: () => opts.xcode ?? false,
  };
}

const DEFAULT_SDK = '/Users/me/Library/Android/sdk';

describe('adbMissingFix()', () => {
  it('with no Android SDK anywhere, says to install one and links the prerequisites', () => {
    const fix = adbMissingFix(host());
    expect(fix).toContain('Install Android Studio');
    expect(fix).toContain('ANDROID_HOME');
    expect(fix).toContain('platform-tools');
    expect(fix).toContain('https://tapsmith.dev/getting-started/#prerequisites');
  });

  it('treats an ANDROID_HOME that does not exist as no SDK', () => {
    expect(adbMissingFix(host({ env: { PATH: '/usr/bin', ANDROID_HOME: '/nope' } }))).toContain('Install Android Studio');
  });

  it('with an SDK but no platform-tools, says to install platform-tools', () => {
    expect(adbMissingFix(host({ dirs: [DEFAULT_SDK] }))).toBe(ADB_FIX);
  });

  it('with adb in an SDK\'s platform-tools, names that directory to add to PATH', () => {
    const tools = path.posix.join(DEFAULT_SDK, 'platform-tools');
    const fix = adbMissingFix(host({ dirs: [DEFAULT_SDK], files: [`${tools}/adb`] }));
    expect(fix).toBe(`adb is in ${tools} but not on PATH — add that directory to PATH (e.g. export PATH="${tools}:$PATH" in your shell profile)`);
  });

  it('looks in ANDROID_HOME before the default location', () => {
    const tools = '/sdk/platform-tools';
    const fix = adbMissingFix(host({ env: { PATH: '', ANDROID_HOME: '/sdk' }, dirs: ['/sdk'], files: [`${tools}/adb`] }));
    expect(fix).toContain(`adb is in ${tools}`);
  });
});

describe('androidToolchainBlocker()', () => {
  it('is undefined when adb is on PATH', () => {
    expect(androidToolchainBlocker(host({ env: { PATH: '/tools:/usr/bin' }, files: ['/tools/adb'] }))).toBeUndefined();
  });

  it('says no SDK was found, and how to install one, when there is none', () => {
    const blocker = androidToolchainBlocker(host());
    expect(blocker).toMatch(/^ADB is not on PATH and no Android SDK was found, so Tapsmith cannot reach any Android device: Install Android Studio/);
  });

  it('only says ADB is missing when an SDK exists', () => {
    const blocker = androidToolchainBlocker(host({ dirs: [DEFAULT_SDK] }));
    expect(blocker).toBe(`ADB is not on PATH, so Tapsmith cannot reach any Android device: ${ADB_FIX}`);
  });
});

describe('iosToolchainBlocker()', () => {
  it('is undefined on a Mac with Xcode', () => {
    expect(iosToolchainBlocker(host({ xcode: true }))).toBeUndefined();
  });

  it('says to install Xcode on a Mac without it (only the command-line tools, or nothing)', () => {
    expect(iosToolchainBlocker(host({ xcode: false }))).toBe(`Xcode is not installed, so there are no iOS simulators: ${XCODE_FIX}`);
    expect(XCODE_FIX).toContain('xcode-select -s');
  });

  it('says iOS needs macOS elsewhere, without asking about Xcode', () => {
    let asked = false;
    const deps = { ...host({ platform: 'linux' }), xcodeInstalled: () => { asked = true; return true; } };
    expect(iosToolchainBlocker(deps)).toBe('iOS testing needs macOS with Xcode installed');
    expect(asked).toBe(false);
  });
});

// Launching an emulator without adb boots it and then waits out the whole boot
// timeout on an adb that cannot run: refuse before launching instead.
describe('assertAdbForEmulatorLaunch()', () => {
  it('throws the adb blocker, naming the platform-tools directory, when adb is off PATH', () => {
    const tools = path.posix.join(DEFAULT_SDK, 'platform-tools');
    expect(() => assertAdbForEmulatorLaunch(host({ dirs: [DEFAULT_SDK], files: [`${tools}/adb`] })))
      .toThrow(`ADB is not on PATH, so Tapsmith cannot reach any Android device: adb is in ${tools} but not on PATH`);
  });

  it('does nothing when adb is on PATH', () => {
    expect(() => assertAdbForEmulatorLaunch(host({ env: { PATH: '/tools' }, files: ['/tools/adb'] }))).not.toThrow();
  });
});

describe('androidHomeUnsetFix() (PILOT-832)', () => {
  it('names the SDK it found at the default location, with the export line', () => {
    const fix = androidHomeUnsetFix(host({ env: {}, dirs: [DEFAULT_SDK] }));
    expect(fix).toBe(`Your Android SDK is at ${DEFAULT_SDK}: set ANDROID_HOME to it (e.g. export ANDROID_HOME="${DEFAULT_SDK}" in your shell profile)`);
  });

  it('uses ~/Android/Sdk on Linux, and no export example on Windows', () => {
    expect(androidHomeUnsetFix(host({ env: {}, platform: 'linux', dirs: ['/Users/me/Android/Sdk'] }))).toContain('export ANDROID_HOME="/Users/me/Android/Sdk"');
    const win = androidHomeUnsetFix(host({ env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, platform: 'win32', dirs: ['C:\\Users\\me\\AppData\\Local\\Android\\Sdk'] }));
    expect(win).toBe('Your Android SDK is at C:\\Users\\me\\AppData\\Local\\Android\\Sdk: set ANDROID_HOME to it');
  });

  it('keeps the generic advice when no SDK is at the default location', () => {
    expect(androidHomeUnsetFix(host({ env: {} }))).toBe('Set ANDROID_HOME to your Android SDK location');
  });
});

// A stock Android Studio install has adb in the SDK but neither ANDROID_HOME
// nor platform-tools on PATH. Every adb Tapsmith and its daemon run is a bare
// `adb`, so the CLI puts the SDK's platform-tools on its own PATH (PILOT-516).
describe('ensureAdbOnPath() (PILOT-516)', () => {
  const tools = path.posix.join(DEFAULT_SDK, 'platform-tools');

  it('appends the default SDK\'s platform-tools to PATH when adb is only there, and records it', () => {
    const deps = host({ env: { PATH: '/usr/bin:/bin' }, dirs: [DEFAULT_SDK], files: [`${tools}/adb`] });
    expect(ensureAdbOnPath(deps)).toBe(tools);
    expect(deps.env.PATH).toBe(`/usr/bin:/bin:${tools}`);
    expect(deps.env[ADB_FROM_SDK_ENV]).toBe(tools);
    // The run paths' checks now see adb, and doctor says where it came from.
    expect(androidToolchainBlocker(deps)).toBeUndefined();
    expect(adbFromSdkDetail(deps.env)).toBe(`from ${tools}, which is not on your PATH: Tapsmith adds it for its own runs`);
  });

  it('leaves PATH alone when adb is already on it, even with an SDK that has one too', () => {
    const deps = host({ env: { PATH: '/tools:/usr/bin' }, dirs: [DEFAULT_SDK], files: ['/tools/adb', `${tools}/adb`] });
    expect(ensureAdbOnPath(deps)).toBeUndefined();
    expect(deps.env.PATH).toBe('/tools:/usr/bin');
    expect(deps.env[ADB_FROM_SDK_ENV]).toBeUndefined();
    expect(adbFromSdkDetail(deps.env)).toBeUndefined();
  });

  it('is idempotent: a second call (a re-exec, a forked child) adds nothing and keeps the record', () => {
    const deps = host({ env: { PATH: '/usr/bin' }, dirs: [DEFAULT_SDK], files: [`${tools}/adb`] });
    ensureAdbOnPath(deps);
    expect(ensureAdbOnPath(deps)).toBeUndefined();
    expect(deps.env.PATH).toBe(`/usr/bin:${tools}`);
    expect(deps.env[ADB_FROM_SDK_ENV]).toBe(tools);
  });

  it('takes the first SDK root whose platform-tools has adb (an ANDROID_HOME without it falls through)', () => {
    const deps = host({ env: { PATH: '/usr/bin', ANDROID_HOME: '/sdk' }, dirs: ['/sdk', DEFAULT_SDK], files: [`${tools}/adb`] });
    expect(ensureAdbOnPath(deps)).toBe(tools);
    const home = host({ env: { PATH: '/usr/bin', ANDROID_HOME: '/sdk' }, dirs: ['/sdk', DEFAULT_SDK], files: ['/sdk/platform-tools/adb', `${tools}/adb`] });
    expect(ensureAdbOnPath(home)).toBe('/sdk/platform-tools');
  });

  it('sets PATH to the directory alone when PATH is empty or unset', () => {
    const empty = host({ env: { PATH: '' }, dirs: [DEFAULT_SDK], files: [`${tools}/adb`] });
    ensureAdbOnPath(empty);
    expect(empty.env.PATH).toBe(tools);
    const unset = host({ env: {}, dirs: [DEFAULT_SDK], files: [`${tools}/adb`] });
    ensureAdbOnPath(unset);
    expect(unset.env.PATH).toBe(tools);
  });

  it('changes nothing with no SDK, or an SDK without platform-tools: the existing advice stands', () => {
    const none = host();
    expect(ensureAdbOnPath(none)).toBeUndefined();
    expect(none.env.PATH).toBe('/usr/bin:/bin');
    expect(androidToolchainBlocker(none)).toMatch(/no Android SDK was found/);
    const noTools = host({ dirs: [DEFAULT_SDK] });
    expect(ensureAdbOnPath(noTools)).toBeUndefined();
    expect(androidToolchainBlocker(noTools)).toBe(`ADB is not on PATH, so Tapsmith cannot reach any Android device: ${ADB_FIX}`);
  });

  it('on Windows, finds adb.exe and appends with ; to the Path key the environment uses', () => {
    const local = 'C:\\Users\\me\\AppData\\Local';
    const winTools = `${local}\\Android\\Sdk\\platform-tools`;
    const deps = host({ env: { Path: 'C:\\Windows', LOCALAPPDATA: local }, platform: 'win32', files: [`${winTools}\\adb.exe`] });
    expect(ensureAdbOnPath(deps)).toBe(winTools);
    expect(deps.env.Path).toBe(`C:\\Windows;${winTools}`);
    expect(deps.env.PATH).toBeUndefined();
  });
});
