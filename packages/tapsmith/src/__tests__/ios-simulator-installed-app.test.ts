import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bplistCreator from 'bplist-creator';

const home = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: () => home.dir };
});

const { findInstalledSimulatorApp } = await import('../ios-simulator.js');

const UDID = 'D502EBA7-E611-4152-B800-4A33139A0173';

function install(container: string, app: string, bundleId: string, binary = true): string {
  const appPath = path.join(home.dir, 'Library/Developer/CoreSimulator/Devices', UDID, 'data/Containers/Bundle/Application', container, app);
  fs.mkdirSync(appPath, { recursive: true });
  const info = { CFBundleIdentifier: bundleId };
  fs.writeFileSync(path.join(appPath, 'Info.plist'), binary ? bplistCreator(info) : `<plist><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`);
  return appPath;
}

describe('findInstalledSimulatorApp (PILOT-1640)', () => {
  beforeEach(() => {
    home.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-sim-home-'));
  });
  afterEach(() => {
    fs.rmSync(home.dir, { recursive: true, force: true });
  });

  it('finds the installed app by its bundle id, whatever its container', () => {
    install('AAA', 'Other.app', 'com.example.other');
    const app = install('BBB', 'Shop.app', 'com.example.shop');
    fs.writeFileSync(path.join(path.dirname(app), 'BundleMetadata.plist'), 'x');
    expect(findInstalledSimulatorApp(UDID, 'com.example.shop')).toBe(app);
  });

  it('leaves the answer to simctl when the app is not found there', () => {
    install('AAA', 'Other.app', 'com.example.other');
    expect(findInstalledSimulatorApp(UDID, 'com.example.shop')).toBeUndefined();
    // No device directory at all.
    expect(findInstalledSimulatorApp('0000-1111', 'com.example.shop')).toBeUndefined();
    // Not a udid: no directory lookup.
    expect(findInstalledSimulatorApp('booted', 'com.example.shop')).toBeUndefined();
    expect(findInstalledSimulatorApp('../..', 'com.example.shop')).toBeUndefined();
  });

  it('leaves the answer to simctl when two containers hold the same bundle id', () => {
    install('AAA', 'Shop.app', 'com.example.shop');
    install('BBB', 'Shop.app', 'com.example.shop');
    expect(findInstalledSimulatorApp(UDID, 'com.example.shop')).toBeUndefined();
  });

  it('skips an Info.plist it cannot read rather than guessing', () => {
    install('AAA', 'Shop.app', 'com.example.shop', false);
    expect(findInstalledSimulatorApp(UDID, 'com.example.shop')).toBeUndefined();
  });
});
