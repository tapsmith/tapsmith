import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HeadlessTestDispatcher, selectPlatformTarget } from '../mcp/headless-dispatcher.js';
import { telemetry, classifyFailure } from '../telemetry.js';
import { ConfigValidationError } from '../config.js';

// `tapsmith mcp-server` reports a run request that never got a file to a run
// child, in a session where none ever has, as `tapsmith setup failed`
// (PILOT-1633). The client itself sends it at most once per process.

interface Internals {
  _config: Record<string, unknown> | null
  _serializedConfig: unknown
  _testFiles: string[]
  _projects: unknown[]
  _targetErrorKinds: Map<string, string>
  _configLoadError: unknown
  _fileRanThisSession: boolean
  _scripts: unknown
  ensureDevicesReady: () => Promise<void>
  refreshTestFiles: () => Promise<void>
  _ensureTargetForProject: () => Promise<never>
}

function dispatcher(setup: (d: Internals) => void): HeadlessTestDispatcher {
  const d = new HeadlessTestDispatcher({});
  const internals = d as unknown as Internals;
  internals._testFiles = ['/proj/tests/a.test.ts', '/proj/tests/b.test.ts'];
  internals._projects = [];
  internals._scripts = { watchRunScript: '/nonexistent' };
  internals.ensureDevicesReady = async () => {};
  internals.refreshTestFiles = async () => {};
  setup(internals);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MCP setup-failure telemetry (PILOT-1633)', () => {
  it('reports a run whose target never started, once per run request, with the target error\'s category', async () => {
    const record = vi.spyOn(telemetry, 'recordSetupFailed').mockImplementation(() => undefined);
    const d = dispatcher((i) => {
      i._config = { platform: 'ios' };
      i._serializedConfig = {};
      i._targetErrorKinds.set('ios', 'device');
      i._ensureTargetForProject = async () => { throw new Error('No ios device is available.'); };
    });
    await d.runAll();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toEqual({ platform: 'ios' });
    expect(record.mock.calls[0][1]).toEqual({ mode: 'mcp', platform: 'ios', failureKind: 'device' });
  });

  it('reports nothing once a file has reached a run child this session', async () => {
    const record = vi.spyOn(telemetry, 'recordSetupFailed').mockImplementation(() => undefined);
    const d = dispatcher((i) => {
      i._config = { platform: 'android' };
      i._serializedConfig = {};
      i._fileRanThisSession = true;
      i._ensureTargetForProject = async () => { throw new Error('The daemon stopped responding.'); };
    });
    await d.runAll();
    expect(record).not.toHaveBeenCalled();
  });

  it('reports a config that failed to load, with the file it failed from for the opt-out check', async () => {
    const record = vi.spyOn(telemetry, 'recordSetupFailed').mockImplementation(() => undefined);
    const configPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-mcp-setup-')), 'tapsmith.config.mjs');
    const d = dispatcher((i) => {
      i._config = null;
      i._serializedConfig = null;
      i._configLoadError = new ConfigValidationError(['workers must be a positive integer'], { configPath });
    });
    await d.runFiles(['/proj/tests/a.test.ts']).catch(() => undefined);
    await d.runAll();
    expect(record).toHaveBeenCalled();
    expect(record.mock.calls[0][0]).toBeUndefined();
    expect(record.mock.calls[0][1]).toEqual({ mode: 'mcp', platform: undefined, failureKind: 'config' });
    expect(record.mock.calls[0][2]).toEqual({ unloadedConfigPath: configPath });
  });

  it('classifies the real target-selection errors, not only kinds seeded by hand', () => {
    let thrown: unknown;
    try { selectPlatformTarget('ios', new Map(), new Map()); } catch (err) { thrown = err; }
    expect(classifyFailure(thrown)).toBe('device');
  });

  it('uses another target\'s category when a session-wide request fails on that target\'s error', async () => {
    const record = vi.spyOn(telemetry, 'recordSetupFailed').mockImplementation(() => undefined);
    const d = dispatcher((i) => {
      i._config = {};
      i._serializedConfig = {};
      i._targetErrorKinds.set('android', 'infrastructure');
      i._ensureTargetForProject = async () => { throw new Error('Failed to start the agent on emulator-5554: boom'); };
    });
    await d.runAll();
    expect(record.mock.calls[0][1]).toMatchObject({ mode: 'mcp', platform: 'android', failureKind: 'infrastructure' });
  });
});
