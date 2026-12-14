/**
 * Opt-in timing lines for performance investigation, the SDK's half of the
 * daemon's `timing.rs`: when `TAPSMITH_TIMING_LOG` names a file, each call
 * appends one `[TIMING] pid=<n> <fields>` line to it, in the same format, so
 * one log holds both sides of a session start. Unset, it does
 * nothing. Never throws: a timing line is never worth failing a run over.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const ENV = 'TAPSMITH_TIMING_LOG';

/** Append `[TIMING] pid=<pid> <fields>` to the timing log, if one is set. */
export function timingLog(fields: string): void {
  const file = process.env[ENV];
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // One write per line: O_APPEND keeps concurrent writers' lines whole.
    fs.appendFileSync(file, `[TIMING] pid=${process.pid} ${fields}\n`);
  } catch {
    // Best-effort, like the daemon's.
  }
}

/**
 * Times a sequence of startup phases into the timing log, one
 * `kind=boot name=phase scope=<scope> phase=<name> dur_ms=<n> at_ms=<n>` line
 * per phase as it ends. `at_ms` is when the phase ended, in milliseconds since
 * this process started, so the lines of one start read as a timeline and the
 * gaps between phases show. Platform-neutral: the session layer and every
 * embedder use the same lines, whatever the device.
 *
 * `phase()` ends the running phase (if any) and starts the next; `end()` ends
 * the running one. Unset log: the calls only keep a timestamp.
 */
export class PhaseTimeline {
  private _current: { name: string; startedAt: number } | undefined;

  constructor(
    private readonly _scope: string,
    /** Extra fields for every line (`platform=ios`), already formatted. */
    private readonly _fields = '',
  ) {}

  /** End the running phase and start `name`. */
  phase(name: string): void {
    this.end();
    this._current = { name, startedAt: performance.now() };
  }

  /** End the running phase, with `outcome` when it did not simply finish. */
  end(outcome?: string): void {
    const current = this._current;
    if (!current) return;
    this._current = undefined;
    const now = performance.now();
    const fields = [
      'kind=boot name=phase',
      `scope=${this._scope}`,
      `phase=${current.name}`,
      `dur_ms=${Math.round(now - current.startedAt)}`,
      `at_ms=${Math.round(now)}`,
      ...(outcome ? [`outcome=${outcome}`] : []),
      ...(this._fields ? [this._fields] : []),
    ];
    timingLog(fields.join(' '));
  }
}
