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

  it('sends nothing when the unloadable config mentions telemetry (its opt-out cannot be read)', () => {
    const { events, status } = runTest('export default { telemetry: false, workers: "two" };\n');
    expect(status).toBe(1);
    expect(events).toEqual([]);
  }, 90_000);

  it('sends nothing when telemetry is off in the environment', () => {
    const { events, status } = runTest(INVALID, [], { TAPSMITH_TELEMETRY: '0' });
    expect(status).toBe(1);
    expect(events).toEqual([]);
  }, 90_000);
});
