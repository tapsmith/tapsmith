import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// A long-lived process (UI mode) reloads the config when it changes. Node
// caches every module it imports, so `loadConfig(…, { fresh: true })`
// re-keys the config's local import graph. Vitest transforms dynamic imports
// itself, so these run the source in a bare `node` child, as the CLI does.

const configModule = path.resolve(__dirname, '..', 'config.ts');

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-fresh-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
  return file;
}

/**
 * Runs `body` in a bare node child with `load()` (a fresh load of `root`),
 * `deps(x)` (configDependenciesOf, sorted), `write(rel, content)` and
 * `emit(value)` in scope.
 */
function inBareNode<T>(body: string): T {
  const script = `const { loadConfig, configDependenciesOf } = await import(${JSON.stringify(configModule)});\n`
    + 'const fs = await import("node:fs");\nconst path = await import("node:path");\n'
    + `const root = ${JSON.stringify(root)};\n`
    + 'const load = () => loadConfig(root, undefined, { fresh: true });\n'
    + 'const deps = (x) => (configDependenciesOf(x) ?? []).map((f) => path.relative(root, f)).sort();\n'
    + 'const write = (rel, content) => fs.writeFileSync(path.join(root, rel), content, "utf-8");\n'
    + 'const emit = (v) => process.stdout.write(JSON.stringify(v));\n'
    + body;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  return JSON.parse(out) as T;
}

/** Load, edit with `edit`, load again: both configs' `retries` and the dependencies. */
function reloadAfter(edit: string): { first: number; second: number; deps: string[] } {
  return inBareNode(
    'const first = await load();\n'
    + `${edit}\n`
    + 'const second = await load();\n'
    + 'emit({ first: first.retries, second: second.retries, deps: deps(second) });\n',
  );
}

describe('loadConfig({ fresh: true })', () => {
  it('re-runs an ES module config and the local module it imports', () => {
    write('package.json', '{ "type": "module" }\n');
    write('retries.mjs', 'export const retries = 1;\n');
    write('tapsmith.config.mjs', 'import { retries } from "./retries.mjs";\nexport default { retries };\n');
    expect(reloadAfter('write("retries.mjs", "export const retries = 2;\\n");')).toEqual({
      first: 1,
      second: 2,
      deps: ['retries.mjs', 'tapsmith.config.mjs'],
    });
  });

  it('follows the local graph through a config that extends another one', () => {
    write('package.json', '{ "type": "module" }\n');
    write('base/values.mjs', 'export const retries = 1;\n');
    write('base/tapsmith.config.mjs', 'import { retries } from "./values.mjs";\nexport default { retries };\n');
    write('tapsmith.config.mjs', 'import base from "./base/tapsmith.config.mjs";\nexport default { ...base };\n');
    expect(reloadAfter('write("base/values.mjs", "export const retries = 3;\\n");')).toEqual({
      first: 1,
      second: 3,
      deps: ['base/tapsmith.config.mjs', 'base/values.mjs', 'tapsmith.config.mjs'],
    });
  });

  it('shares packages with the process instead of running them again, and does not watch them', () => {
    write('package.json', '{ "type": "module" }\n');
    write('node_modules/counter/package.json', '{ "name": "counter", "type": "module", "exports": "./index.js" }\n');
    write('node_modules/counter/index.js', 'globalThis.__evaluations = (globalThis.__evaluations ?? 0) + 1;\nexport const retries = 1;\n');
    write('tapsmith.config.mjs', 'import { retries } from "counter";\nexport default { retries };\n');
    const out = inBareNode<{ evaluations: number; deps: string[] }>(
      'await load();\nconst c = await load();\nemit({ evaluations: globalThis.__evaluations, deps: deps(c) });\n',
    );
    expect(out).toEqual({ evaluations: 1, deps: ['tapsmith.config.mjs'] });
  });

  it('re-runs a CommonJS config and the local file it requires', () => {
    write('package.json', '{}\n');
    write('retries.js', 'module.exports = { retries: 1 };\n');
    write('tapsmith.config.js', 'const { retries } = require("./retries.js");\nmodule.exports = { retries };\n');
    expect(reloadAfter('write("retries.js", "module.exports = { retries: 2 };\\n");')).toEqual({
      first: 1,
      second: 2,
      deps: ['retries.js', 'tapsmith.config.js'],
    });
  });

  it('re-runs a TypeScript config that only tsx can load, and its TypeScript helper', () => {
    // `./helpers.js` for `helpers.ts` and an enum: Node cannot load it, tsx can.
    write('package.json', '{}\n');
    write('helpers.ts', 'export const retries: number = 1;\n');
    write('tapsmith.config.ts', 'import { retries } from "./helpers.js";\nenum Mode { A = 0 }\nexport default { retries: retries + Mode.A };\n');
    expect(reloadAfter('write("helpers.ts", "export const retries: number = 2;\\n");')).toEqual({
      first: 1,
      second: 2,
      deps: ['helpers.ts', 'tapsmith.config.ts'],
    });
  });

  it('loads a config again after a failed load, once the cause is fixed', () => {
    write('package.json', '{ "type": "module" }\n');
    write('tapsmith.config.mjs', 'import { retries } from "./retries.mjs";\nexport default { retries };\n');
    const out = inBareNode<{ error: boolean; retries: number }>(
      'let error = false;\ntry { await load(); } catch { error = true; }\n'
      + 'write("retries.mjs", "export const retries = 2;\\n");\n'
      + 'emit({ error, retries: (await load()).retries });\n',
    );
    expect(out).toEqual({ error: true, retries: 2 });
  });

  it('names the files a failed load read, so the broken one can be watched', () => {
    write('package.json', '{ "type": "module" }\n');
    write('retries.mjs', 'export const retries = ;\n');
    write('tapsmith.config.mjs', 'import { retries } from "./retries.mjs";\nexport default { retries };\n');
    const out = inBareNode<{ message: string; deps: string[] }>(
      'try { await load(); emit({}); } catch (e) { emit({ message: e.message, deps: deps(e) }); }\n',
    );
    expect(out.message).toContain('Failed to load config file');
    expect(out.deps).toEqual(['retries.mjs', 'tapsmith.config.mjs']);
  });

  it('names a local module a failed load could not find, so creating it reloads', () => {
    write('package.json', '{ "type": "module" }\n');
    write('tapsmith.config.mjs', 'import { retries } from "./lib/retries.mjs";\nexport default { retries };\n');
    const out = inBareNode<{ deps: string[] }>(
      'try { await load(); emit({}); } catch (e) { emit({ deps: deps(e) }); }\n',
    );
    expect(out.deps).toEqual(['lib/retries.mjs', 'tapsmith.config.mjs']);
  });

  it('names the config when it fails validation', () => {
    write('package.json', '{ "type": "module" }\n');
    write('tapsmith.config.mjs', 'export default { retries: "many" };\n');
    const out = inBareNode<{ message: string; deps: string[] }>(
      'try { await load(); emit({}); } catch (e) { emit({ message: e.message, deps: deps(e) }); }\n',
    );
    expect(out.message).toContain('retries');
    expect(out.deps).toEqual(['tapsmith.config.mjs']);
  });

  it('leaves an ordinary load cached, as before', () => {
    write('package.json', '{ "type": "module" }\n');
    write('retries.mjs', 'export const retries = 1;\n');
    write('tapsmith.config.mjs', 'import { retries } from "./retries.mjs";\nexport default { retries };\n');
    const out = inBareNode<{ retries: number; deps: unknown }>(
      'await loadConfig(root);\nwrite("retries.mjs", "export const retries = 2;\\n");\n'
      + 'const c = await loadConfig(root);\nemit({ retries: c.retries, deps: configDependenciesOf(c) ?? null });\n',
    );
    expect(out).toEqual({ retries: 1, deps: null });
  });
  // PILOT-1613: the fresh URL (`?tapsmith-reload=N`) sends a `.ts` file in a
  // commonjs package through Node's CommonJS translator, whose compile failure
  // has a different top frame than the plain import's. It must still reach
  // the tsx retry, and without Node's "add \"type\": \"module\"" advice.
  describe('a TypeScript config with ESM syntax', () => {
    const PACKAGES = {
      'without "type"': '{ "name": "app" }\n',
      '"type": "commonjs"': '{ "name": "app", "type": "commonjs" }\n',
      '"type": "module"': '{ "name": "app", "type": "module" }\n',
    };

    it.each(Object.entries(PACKAGES))('loads fresh in a package %s, without a module-type warning', (_type, pkg) => {
      write('package.json', pkg);
      write('retries.ts', 'export const retries: number = 2;\n');
      write('tapsmith.config.ts', 'import { retries } from "./retries.ts";\nconst platform: string = "ios";\nexport default { platform, retries };\n');
      const script = `const { loadConfig } = await import(${JSON.stringify(configModule)});\n`
        + `const c = await loadConfig(${JSON.stringify(root)}, undefined, { fresh: true });\n`
        + 'process.stdout.write(JSON.stringify({ platform: c.platform, retries: c.retries }));\n';
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf-8', timeout: 30_000 });
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ platform: 'ios', retries: 2 });
      // Not `toBe('')`: Node 26 prints its own DEP0205 for `module.register()`.
      expect(child.stderr).not.toMatch(/MODULE_TYPELESS_PACKAGE_JSON|Failed to load the ES module|"type": "module"/);
    });
  });
});
