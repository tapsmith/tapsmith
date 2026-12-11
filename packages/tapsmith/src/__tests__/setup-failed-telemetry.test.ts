import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import type { TelemetryPayload } from '../telemetry.js';

// `tapsmith test` reports a run that ends before its first test file
// (PILOT-1633). These run the real CLI on a config that fails validation —
// a setup failure that needs no device — with the telemetry dry run on, and
// read what it would have sent.

const PKG_ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(PKG_ROOT, 'src', 'cli.ts');
const TSX_LOADER = pathToFileURL(path.join(PKG_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-setup-failed-'));
  fs.mkdirSync(path.join(tmpDir, 'tests'));
  fs.mkdirSync(path.join(tmpDir, 'tmp'));
  fs.writeFileSync(path.join(tmpDir, 'tests', 'a.test.mjs'), "import { test } from 'tapsmith';\ntest('a', async () => {});\n");
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function runTest(config: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): { events: TelemetryPayload[]; status: number | null; stderr: string } {
  fs.writeFileSync(path.join(tmpDir, 'tapsmith.config.mjs'), config);
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['TAPSMITH_TELEMETRY', 'DO_NOT_TRACK', 'CI', 'TAPSMITH_TELEMETRY_ENDPOINT', 'TAPSMITH_TELEMETRY_SESSION']) delete base[key];
  const child = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, 'test', ...args], {
    cwd: tmpDir,
    encoding: 'utf-8',
    timeout: 60_000,
    env: {
      ...base,
      // Its own home, so the state file (and the notice flag) start fresh.
      HOME: path.join(tmpDir, 'home'),
      // And its own temp dir: the emulator manifest lives in os.tmpdir(), and
      // a run must never see (or clean up) an emulator a real run left behind.
      TMPDIR: path.join(tmpDir, 'tmp'),
      TMP: path.join(tmpDir, 'tmp'),
      TEMP: path.join(tmpDir, 'tmp'),
      ANDROID_AVD_HOME: path.join(tmpDir, 'avd'),
      TAPSMITH_TELEMETRY_DEBUG: '1',
      NO_COLOR: '1',
      ...env,
    },
  });
  const events = child.stderr.split('\n')
    .filter((line) => line.startsWith('[telemetry] '))
    .map((line) => JSON.parse(line.slice('[telemetry] '.length)) as TelemetryPayload);
  return { events, status: child.status, stderr: child.stderr };
}

const INVALID = 'export default { workers: "two" };\n';

/**
 * An Android project with no device: a fake `adb` on PATH that lists none and
 * an empty SDK, so the run fails at device setup without touching a real one.
 * Two test files (with no tests, which device setup never gets far enough to
 * notice), so `--workers 2` really runs in parallel.
 */
function noDeviceEnv(): NodeJS.ProcessEnv {
  const bin = path.join(tmpDir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\nif [ "$1" = "devices" ]; then echo "List of devices attached"; echo; fi\nexit 0\n');
  fs.chmodSync(path.join(bin, 'adb'), 0o755);
  // A fake `emulator` too, so the host's AVD list never decides the outcome.
  fs.writeFileSync(path.join(bin, 'emulator'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(bin, 'emulator'), 0o755);
  fs.mkdirSync(path.join(tmpDir, 'sdk'), { recursive: true });
  for (const name of ['a', 'b']) fs.writeFileSync(path.join(tmpDir, 'tests', `${name}.test.ts`), 'export {};\n');
  return {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    ANDROID_HOME: path.join(tmpDir, 'sdk'),
    ANDROID_SDK_ROOT: path.join(tmpDir, 'sdk'),
  };
}
const ANDROID = "export default { platform: 'android', package: 'com.example.app' };\n";

describe('tapsmith test reports a setup failure (PILOT-1633)', () => {
  it('sends one "tapsmith setup failed" event with the config category, after the first-run notice', () => {
    const { events, status, stderr } = runTest(INVALID);
    expect(status).toBe(1);
    const failed = events.filter((e) => e.event === 'tapsmith setup failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].properties).toMatchObject({ mode: 'test', failure_kind: 'config' });
    // No platform was known when the config failed to load.
    expect(failed[0].properties).not.toHaveProperty('platform');
    expect(stderr).toContain('Tapsmith collects anonymous usage data');
    // The error itself never reaches the payload.
    expect(JSON.stringify(events)).not.toContain('positive integer');
  }, 90_000);

  it('names the parallel mode when --workers asks for it', () => {
    const { events } = runTest(INVALID, ['--workers', '2']);
    expect(events.find((e) => e.event === 'tapsmith setup failed')?.properties).toMatchObject({ mode: 'test-parallel' });
  }, 90_000);

  it('sends nothing when the failing config opts out, or never evaluated so its opt-out cannot be read', () => {
    for (const config of ['export default { telemetry: false, workers: "two" };\n', 'export default { workers: ;\n']) {
      const { events, status } = runTest(config);
      expect(status).toBe(1);
      expect(events).toEqual([]);
    }
  }, 90_000);

  it('sends nothing when telemetry is off in the environment', () => {
    const { events, status } = runTest(INVALID, [], { TAPSMITH_TELEMETRY: '0' });
    expect(status).toBe(1);
    expect(events).toEqual([]);
  }, 90_000);

  it('reports no device as a device failure, with its platform, sequentially and in parallel', () => {
    if (process.platform === 'win32') return;
    const env = noDeviceEnv();
    for (const [args, mode] of [[['--workers', '1'], 'test'], [['--workers', '2'], 'test-parallel']] as const) {
      const { events, status } = runTest(ANDROID, [...args], env);
      expect(status).toBe(1);
      const failed = events.filter((e) => e.event === 'tapsmith setup failed');
      expect(failed).toHaveLength(1);
      expect(failed[0].properties).toMatchObject({ mode, platform: 'android', failure_kind: 'device' });
    }
  }, 120_000);

  it('reports a device-setup failure nothing marks (an emulator that cannot be launched) as a device failure', () => {
    if (process.platform === 'win32') return;
    const env = noDeviceEnv();
    const { events, status } = runTest(
      "export default { platform: 'android', package: 'com.example.app', avd: 'Pixel_Typo', launchEmulators: true };\n",
      ['--workers', '1'],
      env,
    );
    expect(status).toBe(1);
    expect(events.find((e) => e.event === 'tapsmith setup failed')?.properties).toMatchObject({ mode: 'test', failure_kind: 'device' });
  }, 120_000);

  it('reports a test file that fails to load, with the platform of the project it belongs to', () => {
    fs.writeFileSync(path.join(tmpDir, 'tests', 'broken.test.ts'), 'export const x = ;\n');
    const { events, status } = runTest(
      "export default { projects: [{ name: 'ios-sim', use: { platform: 'ios', simulator: 'iPhone 16', package: 'com.example.app' } }] };\n",
    );
    expect(status).toBe(1);
    const failed = events.filter((e) => e.event === 'tapsmith setup failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].properties).toMatchObject({ mode: 'test', platform: 'ios', failure_kind: 'user_code' });
  }, 90_000);

  it('reports a project with no config file as a config failure, printing the notice once', () => {
    fs.rmSync(path.join(tmpDir, 'tapsmith.config.mjs'), { force: true });
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ['TAPSMITH_TELEMETRY', 'DO_NOT_TRACK', 'CI']) delete base[key];
    const child = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI, 'test'], {
      cwd: tmpDir,
      encoding: 'utf-8',
      timeout: 60_000,
      env: { ...base, HOME: path.join(tmpDir, 'home'), TAPSMITH_TELEMETRY_DEBUG: '1', NO_COLOR: '1' },
    });
    expect(child.status).toBe(1);
    const events = child.stderr.split('\n').filter((l) => l.startsWith('[telemetry] ')).map((l) => JSON.parse(l.slice(12)) as TelemetryPayload);
    expect(events.filter((e) => e.event === 'tapsmith setup failed').map((e) => e.properties.failure_kind)).toEqual(['config']);
    expect(child.stderr.split('Tapsmith collects anonymous usage data')).toHaveLength(2);
  }, 90_000);
});
