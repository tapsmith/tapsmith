import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PhaseTimeline, timingLog } from '../timing-log.js';

describe('timingLog', () => {
  const saved = process.env.TAPSMITH_TIMING_LOG;
  const dirs: string[] = [];
  afterEach(() => {
    if (saved === undefined) delete process.env.TAPSMITH_TIMING_LOG;
    else process.env.TAPSMITH_TIMING_LOG = saved;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('appends lines in the daemon\'s format, creating the directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-timing-'));
    dirs.push(dir);
    const file = path.join(dir, 'nested', 'ios-timing-1.log');
    process.env.TAPSMITH_TIMING_LOG = file;
    timingLog('kind=boot name=app_install dur_ms=12');
    timingLog('kind=boot name=app_install dur_ms=34');
    expect(fs.readFileSync(file, 'utf8')).toBe(
      `[TIMING] pid=${process.pid} kind=boot name=app_install dur_ms=12\n`
      + `[TIMING] pid=${process.pid} kind=boot name=app_install dur_ms=34\n`,
    );
  });

  it('does nothing when the log is not set', () => {
    delete process.env.TAPSMITH_TIMING_LOG;
    expect(() => timingLog('kind=boot name=x dur_ms=1')).not.toThrow();
  });

  it('never throws when the log cannot be written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-timing-'));
    dirs.push(dir);
    // A directory where the file should be: the append fails.
    process.env.TAPSMITH_TIMING_LOG = dir;
    expect(() => timingLog('kind=boot name=x dur_ms=1')).not.toThrow();
  });
});

describe('PhaseTimeline', () => {
  const saved = process.env.TAPSMITH_TIMING_LOG;
  const dirs: string[] = [];
  afterEach(() => {
    if (saved === undefined) delete process.env.TAPSMITH_TIMING_LOG;
    else process.env.TAPSMITH_TIMING_LOG = saved;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function logFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-timing-'));
    dirs.push(dir);
    const file = path.join(dir, 'timing.log');
    process.env.TAPSMITH_TIMING_LOG = file;
    return file;
  }

  it('writes one line per phase as the next one starts, then at the end', () => {
    const file = logFile();
    const timeline = new PhaseTimeline('session', 'platform=ios');
    timeline.phase('select');
    timeline.phase('agent');
    timeline.end();
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[TIMING\] pid=\d+ kind=boot name=phase scope=session phase=select dur_ms=\d+ at_ms=\d+ platform=ios$/);
    expect(lines[1]).toMatch(/ phase=agent dur_ms=\d+ at_ms=\d+ platform=ios$/);
  });

  it('names how a phase ended when it did not finish', () => {
    const file = logFile();
    const timeline = new PhaseTimeline('setup');
    timeline.phase('daemon');
    timeline.end('failed');
    expect(fs.readFileSync(file, 'utf8')).toMatch(/ scope=setup phase=daemon dur_ms=\d+ at_ms=\d+ outcome=failed\n$/);
  });

  it('writes nothing for an end with no phase running', () => {
    const file = logFile();
    const timeline = new PhaseTimeline('setup');
    timeline.end();
    timeline.phase('target');
    timeline.end();
    timeline.end();
    expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});
