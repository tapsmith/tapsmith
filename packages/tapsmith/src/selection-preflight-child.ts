/**
 * Child process for `tapsmith test`'s checks before any device work: the
 * selection check, load failures, and which files a `.only` focuses the run on.
 *
 * Imports each test file to read its test names (and which of them a `.only`
 * leaves in) — no test body runs — and sends them back over IPC, or the error the file failed to load with. Out of the CLI's process so a test file's
 * top-level code never runs twice there (once here, once for the real run),
 * and so a shared helper's module cache, and whatever it registered while
 * loading, is not left behind for the run.
 */

import * as path from 'node:path';
import { registerTsxInProcess } from './child-scripts.js';
import { loadErrorForReport } from './load-failure.js';
import { discoverTestFile, type DiscoveredSuite, type DiscoveredTest } from './runner.js';
import type { FilePreflight, PreflightRequest, PreflightResponse } from './selection-preflight.js';

function testsOf(suite: DiscoveredSuite): DiscoveredTest[] {
  return [...suite.tests, ...suite.suites.flatMap(testsOf)];
}

/** What loading the file found: every test's name, and for a file with a `.only`, the focused ones'. */
function preflightOf(suite: DiscoveredSuite): FilePreflight {
  const tests = testsOf(suite);
  const found = { names: tests.map((t) => t.fullName), locations: tests.map((t) => t.location) };
  return suite.focused ? { ...found, focusedNames: tests.filter((t) => !t.outOfFocus).map((t) => t.fullName) } : found;
}

const hello: PreflightResponse = { type: 'pid', pid: process.pid };
process.send?.(hello);

process.once('message', async (msg: PreflightRequest) => {
  // Without tsx every TypeScript file would seem to fail to load: answer
  // nothing instead, which the parent takes as for any failed child (the run
  // goes ahead and reports whatever is wrong itself).
  if (msg.registerTsx && !await registerTsxInProcess(path.resolve(import.meta.dirname, '..'))) process.exit(1);
  const results: Extract<PreflightResponse, { type: 'names' }>['results'] = [];
  for (const file of msg.files) {
    try {
      results.push({ file, ...preflightOf(await discoverTestFile(file)) });
    } catch (err) {
      // Prepared here, where the loader's error still has its class (a
      // SyntaxError's location is found from it), and once: the parent only
      // rebuilds it.
      const error = loadErrorForReport(err, file);
      results.push({ file, error: { name: error.name, message: error.message, stack: error.stack } });
    }
  }
  const response: PreflightResponse = { type: 'names', results };
  process.send?.(response, () => process.exit(0));
});
