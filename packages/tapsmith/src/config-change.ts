/**
 * What changed between two configs, and what applying it takes.
 *
 * A long-lived session (UI mode) reloads its config when the file changes and
 * applies the difference with as little disruption as it can: a change to the
 * test selection re-discovers the tests, a per-run setting applies from the
 * next run, the `ui` defaults apply at once — and a change to the device a
 * project runs on, or to anything the session's daemons and server were
 * started with, needs a new session. Both configs are compared as declared
 * (after the command line's overrides, before the session wrote the devices it
 * picked onto them), so a reload is never mistaken for a device change.
 */

import { effectiveConfigForProject, type ProjectConfig, type TapsmithConfig } from './config.js';

/** How a changed key takes effect in a running session. */
export type ConfigChangeKind = 'selection' | 'per-run' | 'device' | 'ui' | 'restart';

export interface ConfigChange {
  /** The key, as written in the config: `timeout`, `projects.ios.use.app`, `projects.smoke`. */
  path: string;
  kind: ConfigChangeKind;
}

export interface ConfigChangePlan {
  /** Every change, by path. */
  changes: ConfigChange[];
  /** Tests to discover again: test matching, grep, or projects added or removed. */
  selection: boolean;
  /** Settings the next run picks up. */
  perRun: boolean;
  /** The `ui` session defaults. */
  ui: boolean;
  /** Changes to the device a project runs on: they need the session started again. */
  device: string[];
  /** Changes to what the session was started with (workers, daemon, directories, unknown keys). */
  restart: string[];
  /**
   * Whether a running session can apply this change: something applicable
   * changed and no project's device target did. A device change takes the
   * whole save with it, as half of it would leave projects pointing at devices
   * the session never set up.
   */
  applicable: boolean;
}

// ─── Key kinds ───

/** Keys that decide which device a project runs on and how it is set up. */
const DEVICE_KEYS = [
  'platform', 'device', 'devices', 'avd', 'simulator', 'apk', 'app', 'package', 'activity',
  'agentApk', 'agentTestApk', 'iosXctestrun', 'deviceStrategy', 'launchEmulators',
  'emulatorLaunchOptions', 'reducedMotion',
] as const;

/** The device keys a platform reads: an iOS project inherits a root `apk` it never uses. */
const ANDROID_ONLY = new Set(['avd', 'apk', 'activity', 'agentApk', 'agentTestApk', 'deviceStrategy', 'launchEmulators', 'emulatorLaunchOptions']);
const IOS_ONLY = new Set(['simulator', 'app', 'iosXctestrun']);

function deviceKeysFor(config: TapsmithConfig): readonly string[] {
  const skip = (config.platform ?? 'android') === 'ios' ? ANDROID_ONLY : IOS_ONLY;
  return DEVICE_KEYS.filter((k) => !skip.has(k));
}

const PER_RUN_KEYS = [
  'timeout', 'retries', 'screenshot', 'trace', 'video', 'baseURL', 'extraHTTPHeaders',
  'appReset', 'appResetScope', 'appResetRoute', 'appResetColdEvery', 'resetAppDeepLink',
  'resetAppWaitMs', 'telemetry', 'typingDelay', 'doubleTapInterval', 'maxFailures', 'reporter',
  // `use` only.
  'appState',
] as const;

const ROOT_KINDS: Record<string, ConfigChangeKind> = {
  testMatch: 'selection',
  grep: 'selection',
  grepInvert: 'selection',
  ui: 'ui',
  ...Object.fromEntries(PER_RUN_KEYS.map((k) => [k, 'per-run'])),
  ...Object.fromEntries(DEVICE_KEYS.map((k) => [k, 'device'])),
  // Anything else — workers, daemonAddress, daemonBin, rootDir, outputDir,
  // shard, a key this version does not know — needs a new session.
};

const PROJECT_KINDS: Record<string, ConfigChangeKind> = {
  name: 'selection',
  testMatch: 'selection',
  testIgnore: 'selection',
  dependencies: 'selection',
  grep: 'selection',
  grepInvert: 'selection',
  workers: 'restart',
};

const DEVICE_KEY_SET = new Set<string>(DEVICE_KEYS);

// ─── Comparison ───

/** A comparable form: functions by source, regular expressions by source and flags, object keys sorted. */
function normalize(value: unknown): unknown {
  if (typeof value === 'function') return `function:${String(value)}`;
  if (value instanceof RegExp) return `regexp:${String(value)}`;
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => [k, normalize((value as Record<string, unknown>)[k])]));
  }
  return value;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function changedKeys(a: object | undefined, b: object | undefined): string[] {
  const left = (a ?? {}) as Record<string, unknown>;
  const right = (b ?? {}) as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((k) => !same(left[k], right[k]))
    .sort();
}

/** Each project's device target, by name — one unnamed target for a config without projects. */
function deviceTargets(config: TapsmithConfig): Map<string, { project?: ProjectConfig; effective: TapsmithConfig }> {
  const targets = new Map<string, { project?: ProjectConfig; effective: TapsmithConfig }>();
  if (!config.projects || config.projects.length === 0) {
    targets.set('', { effective: config });
    return targets;
  }
  for (const project of config.projects) targets.set(project.name, { project, effective: effectiveConfigForProject(config, project) });
  return targets;
}

function targetFingerprint(effective: TapsmithConfig): string {
  return JSON.stringify(normalize(Object.fromEntries(deviceKeysFor(effective).map((k) => [k, (effective as unknown as Record<string, unknown>)[k]]))));
}

/** Device-key paths whose effective value changed for some project. */
function deviceChanges(before: TapsmithConfig, after: TapsmithConfig): string[] {
  const oldTargets = deviceTargets(before);
  const newTargets = deviceTargets(after);
  const known = new Set([...oldTargets.values()].map((t) => targetFingerprint(t.effective)));
  const paths = new Set<string>();
  for (const [name, target] of newTargets) {
    const old = oldTargets.get(name);
    if (!old) {
      // A new project (or a config that gained or lost its projects) on a
      // device target the session already runs needs nothing new.
      if (!known.has(targetFingerprint(target.effective))) paths.add(name ? `projects.${name}` : 'projects');
      continue;
    }
    const keys = new Set([...deviceKeysFor(old.effective), ...deviceKeysFor(target.effective)]);
    for (const key of DEVICE_KEYS) {
      if (!keys.has(key)) continue;
      if (same(old.effective[key], target.effective[key])) continue;
      const own = (p: ProjectConfig | undefined) => p?.use !== undefined && key in p.use;
      paths.add(name && (own(old.project) || own(target.project)) ? `projects.${name}.use.${key}` : key);
    }
  }
  return [...paths];
}

// ─── Classification ───

export function classifyConfigChange(before: TapsmithConfig, after: TapsmithConfig): ConfigChangePlan {
  const changes: ConfigChange[] = [];

  for (const key of changedKeys(before, after)) {
    if (key === 'projects' || DEVICE_KEY_SET.has(key)) continue;
    changes.push({ path: key, kind: ROOT_KINDS[key] ?? 'restart' });
  }

  const oldProjects = before.projects ?? [];
  const newProjects = after.projects ?? [];
  if ((oldProjects.length === 0) !== (newProjects.length === 0)) {
    changes.push({ path: 'projects', kind: 'selection' });
  } else {
    const oldByName = new Map(oldProjects.map((p) => [p.name, p]));
    const newByName = new Map(newProjects.map((p) => [p.name, p]));
    for (const name of [...new Set([...oldByName.keys(), ...newByName.keys()])]) {
      const old = oldByName.get(name);
      const next = newByName.get(name);
      if (!old || !next) {
        changes.push({ path: `projects.${name}`, kind: 'selection' });
        continue;
      }
      for (const key of changedKeys(old, next)) {
        if (key === 'use') continue;
        changes.push({ path: `projects.${name}.${key}`, kind: PROJECT_KINDS[key] ?? 'restart' });
      }
      for (const key of changedKeys(old.use, next.use)) {
        if (DEVICE_KEY_SET.has(key)) continue;
        changes.push({ path: `projects.${name}.use.${key}`, kind: ROOT_KINDS[key] === 'per-run' ? 'per-run' : 'restart' });
      }
    }
  }

  for (const path of deviceChanges(before, after)) changes.push({ path, kind: 'device' });

  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const has = (kind: ConfigChangeKind) => changes.some((c) => c.kind === kind);
  const of = (kind: ConfigChangeKind) => changes.filter((c) => c.kind === kind).map((c) => c.path);
  const device = of('device');
  return {
    changes,
    selection: has('selection'),
    perRun: has('per-run'),
    ui: has('ui'),
    device,
    restart: of('restart'),
    applicable: device.length === 0 && (has('selection') || has('per-run') || has('ui')),
  };
}

/**
 * A copy of a config as declared, to compare a reload against: the session
 * writes the devices it picks, its daemon address and its worker count onto
 * the config it runs, which must not read as changes. Plain objects and
 * arrays are copied; regular expressions and functions are shared.
 */
export function cloneDeclaredConfig(config: TapsmithConfig): TapsmithConfig {
  const clone = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clone);
    if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
    }
    return value;
  };
  return clone(config) as TapsmithConfig;
}
