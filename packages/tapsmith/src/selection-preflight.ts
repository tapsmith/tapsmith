/**
 * Load every test file in a child process before `tapsmith test` touches a
 * device: for the check that a `--grep` selects something, and to report a
 * file that fails to load before a device is acquired for it.
 * See selection-preflight-child.ts for why it is a child.
 */

import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canRegisterTsxInProcess, needsTsxLoader, resolveChildLoader, withoutTsxNodeFlags } from './child-scripts.js';
import type { SourceLocation } from './trace/types.js';

export interface PreflightRequest {
  type: 'discover-names';
  files: string[];
  /**
   * Register tsx in the child before it imports the files: it was forked by
   * plain Node, which has already loaded Tapsmith natively.
   */
  registerTsx: boolean;
}

/** A load error as it crosses the IPC channel: already prepared for a report (`loadErrorForReport`). */
export interface PreflightLoadError {
  name: string;
  message: string;
  stack?: string;
}

/**
 * What loading one file found: its test names — and, when the file holds a
 * `.only`, the names of the focused tests, which alone run — or why it could
 * not be loaded.
 */
export type FilePreflight = {
  names: string[]
  focusedNames?: string[]
  /** Where each of `names` was declared, by index. */
  locations: Array<SourceLocation | undefined>
} | { error: PreflightLoadError };

export type PreflightResponse =
  /** Sent first: the process that imports the files (under tsx, a grandchild). */
  | { type: 'pid'; pid: number }
  | { type: 'names'; results: Array<{ file: string } & FilePreflight> };

/** Long enough for a slow machine to import a large suite under tsx. */
const PREFLIGHT_TIMEOUT_MS = 60_000;

/**
 * What loading each file found, or `undefined` for every file when the child
 * itself failed or timed out: the run then goes ahead and reports whatever is
 * wrong itself.
 */
export function preflightTestFiles(
  files: string[],
  timeoutMs = PREFLIGHT_TIMEOUT_MS,
): Promise<Map<string, FilePreflight | undefined>> {
  // import.meta.dirname is src/ or dist/; the package root is one level up.
  const jsScript = path.resolve(import.meta.dirname, 'selection-preflight-child.js');
  const tsScript = path.resolve(import.meta.dirname, 'selection-preflight-child.ts');
  const script = !fs.existsSync(jsScript) && fs.existsSync(tsScript) ? tsScript : jsScript;
  const pkgDir = path.resolve(import.meta.dirname, '..');
  // From every file being checked, not this shard's: a shard of .js files
  // still has to import the suite's .ts files to answer the same way.
  // When only the test files need tsx, the child registers it itself, after
  // loading Tapsmith natively: the tsx binary would start a second process
  // and load all of Tapsmith through its hooks, ~0.25 s, as the CLI now does
  // (PILOT-1647). Its own script in TypeScript (a source checkout) still needs
  // the binary.
  const registerTsx = !needsTsxLoader([script], []) && needsTsxLoader([], files) && canRegisterTsxInProcess();
  const loader = registerTsx ? undefined : resolveChildLoader([script], files, pkgDir);
  const unknown = new Map<string, FilePreflight | undefined>(files.map((f) => [f, undefined]));

  return new Promise((resolve) => {
    let child: ReturnType<typeof fork>;
    try {
      child = fork(script, [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        // Not detached: it stays in the terminal's foreground process group,
        // so Ctrl-C reaches it — and, under tsx, the grandchild that imports
        // the files — even when the CLI itself dies by the signal, with no
        // 'exit' event to clean up from.
        ...(loader ? { execPath: loader } : {}),
        // Not the tsx flags a CLI that registered tsx in-process passes on to
        // its children: this one registers tsx itself, after loading Tapsmith
        // natively.
        ...(registerTsx ? { execArgv: withoutTsxNodeFlags(process.execArgv) } : {}),
        env: { ...process.env, NODE_PATH: path.resolve(pkgDir, '..') },
      });
    } catch {
      resolve(unknown);
      return;
    }
    // Under tsx the files are imported by a grandchild that tsx does not
    // pass SIGKILL to, so the importer reports its pid and is killed itself.
    let importerPid: number | undefined;
    const killTree = (): void => {
      for (const pid of [importerPid, child.pid]) {
        if (pid === undefined) continue;
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    };
    let settled = false;
    const settle = (result: Map<string, FilePreflight | undefined>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('exit', killTree);
      resolve(result);
    };
    process.once('exit', killTree);
    const timer = setTimeout(() => {
      killTree();
      settle(unknown);
    }, timeoutMs);
    timer.unref?.();

    child.on('message', (msg: PreflightResponse) => {
      if (msg?.type === 'pid') importerPid = msg.pid;
      else if (msg?.type === 'names') settle(new Map(msg.results.map(({ file, ...found }) => [file, found])));
    });
    child.on('error', () => settle(unknown));
    // 'disconnect', not 'exit': 'exit' can arrive before the names message has
    // been read, while every message is delivered before the channel closes.
    child.on('disconnect', () => settle(unknown));
    const request: PreflightRequest = { type: 'discover-names', files, registerTsx };
    child.send(request, (err) => { if (err) settle(unknown); });
  });
}

/** A load error from {@link preflightTestFiles} as an `Error` again, for a test result. */
export function preflightLoadError(error: PreflightLoadError): Error {
  const rebuilt = new Error(error.message);
  rebuilt.name = error.name;
  if (error.stack !== undefined) rebuilt.stack = error.stack;
  return rebuilt;
}
