/**
 * Project resolution and dependency ordering.
 *
 * Mirrors Playwright's project concept: named groups of test files with
 * dependency constraints and shared `use` options.
 */

import { ConfigValidationError, configPathOf, deviceGroupSize, effectiveConfigForProject, isConfigValidationError, pinnedDeviceSerials, resolveDeviceGroup, type DeviceGroupEntry, type TapsmithConfig, type ProjectConfig, type UseOptions } from './config.js';
import { matchesTestFile } from './test-file-discovery.js';

// ─── Types ───

export interface ResolvedProject {
  name: string
  testMatch: string[]
  testIgnore: string[]
  dependencies: string[]
  use?: UseOptions
  /** Populated by the CLI after file discovery. */
  testFiles: string[]
  /** Effective config (root config merged with `use`). Populated by resolveProjects. */
  effectiveConfig: TapsmithConfig
  /**
   * Stable identifier for the device this project targets. Projects with the
   * same signature can share a worker pool; differing signatures require
   * separate device provisioning. Populated by resolveProjects.
   */
  deviceSignature: string
  /**
   * True for the project invented when a config declares none. Callers that
   * present projects to a user hide it — but they must not do that by name,
   * because a config may legitimately call one of its own projects "default".
   */
  synthesized?: boolean
  /**
   * Explicit per-project worker count. When set, this project's bucket
   * gets exactly this many devices and bypasses the proportional split.
   */
  workers?: number
  /**
   * The tests each file runs, by exact full name: a `--last-failed` run. A
   * file it does not name runs whole.
   */
  fullNamesByFile?: Map<string, string[]>
  /** Per-project grep filter, intersected with the root `grep`. */
  grep?: RegExp | RegExp[]
  /** Per-project grep-invert filter, unioned with the root `grepInvert`. */
  grepInvert?: RegExp | RegExp[]
}

// ─── Device signature ───

/**
 * Build a stable signature describing the device a project targets.
 * Projects with identical signatures can share workers and devices.
 */
export function deviceSignature(config: TapsmithConfig): string {
  const platform = config.platform ?? 'android';
  const base = platform === 'ios'
    ? [
      'ios',
      config.simulator ?? '',
      config.device ?? '',
      config.package ?? '',
      config.app ?? '',
      config.iosXctestrun ?? '',
    ]
    : [
      'android',
      config.avd ?? '',
      config.device ?? '',
      config.package ?? '',
      config.apk ?? '',
      config.deviceStrategy ?? '',
      config.launchEmulators ? '1' : '0',
    ];
  // Deliberately not part of the signature: `use.devices`. A group project
  // and a single-device project on the same device shape share one target —
  // the group's primary is the single project's device — so the target is
  // provisioned once, for the largest group any of its projects declares
  // (`sharedDeviceGroup`), and a smaller project runs on the first N of it.
  return base.join('|');
}

/**
 * The group half of a target's identity — what `deviceSignature` leaves out.
 * Empty for a single-device config; names and pins otherwise
 * (`devices=alice,bob@emulator-5556`). For callers that key something per
 * *group* rather than per device target (the MCP dispatcher's daemon sets).
 */
export function deviceGroupSignature(config: Pick<TapsmithConfig, 'devices' | 'device'>): string {
  if (deviceGroupSize(config) <= 1) return '';
  return `devices=${resolveDeviceGroup(config).map((e) => `${e.name}${e.device ? `@${e.device}` : ''}`).join(',')}`;
}

/** The device group a set of projects sharing one device target run on. */
export interface SharedDeviceGroup {
  /** The effective config of the project that declares the largest group — the target's authority for provisioning. */
  config: TapsmithConfig
  /** That group, primary first. A group of one for single-device projects. */
  group: DeviceGroupEntry[]
}

const describeGroup = (group: DeviceGroupEntry[]): string =>
  group.map((e) => `${e.name}${e.device ? `@${e.device}` : ''}`).join(', ');

/**
 * Projects on one device target (same `deviceSignature`) share its devices:
 * the target is provisioned for the largest `use.devices` group among them,
 * and a project declaring a smaller group — or none — runs on the first N of
 * those devices. For that to be honest, every declared group must be a
 * prefix of the largest: the same names and the same pins, position by
 * position. Two projects that disagree are a config error, reported here by
 * name rather than surfacing as a wrong-device run.
 */
export function sharedDeviceGroup(
  projects: ReadonlyArray<Pick<ResolvedProject, 'name' | 'effectiveConfig'>>,
): SharedDeviceGroup {
  if (projects.length === 0) {
    throw new Error('sharedDeviceGroup: no projects given');
  }
  let largest = projects[0];
  for (const p of projects) {
    if (deviceGroupSize(p.effectiveConfig) > deviceGroupSize(largest.effectiveConfig)) largest = p;
  }
  const group = resolveDeviceGroup(largest.effectiveConfig);
  for (const p of projects) {
    // A group of one is a single device whatever it is called: its tests see
    // `devices[0]` only, so it has nothing to agree with the largest about.
    if (p === largest || deviceGroupSize(p.effectiveConfig) <= 1) continue;
    const own = resolveDeviceGroup(p.effectiveConfig);
    const compatible = own.every((entry, i) => {
      const shared = group[i];
      return shared !== undefined
        && shared.name === entry.name
        && (entry.device === undefined || shared.device === undefined || entry.device === shared.device);
    });
    if (!compatible) {
      throw new Error(
        `Projects "${largest.name}" and "${p.name}" target the same device but declare incompatible device groups `
        + `(${describeGroup(group)} vs ${describeGroup(own)}). Projects on one device target share its devices, so a `
        + 'smaller `use.devices` group must be the first members of the largest one — the same names and pins, in the same order.',
      );
    }
  }
  return { config: largest.effectiveConfig, group };
}

/**
 * Which project `use` keys a single-target session takes from its device
 * target, and which it leaves to each run.
 *
 * `target` keys describe the device, the app and the agent: the session reads
 * them once, when it opens the device and builds the test's `Device`, so the
 * workers must get them from the target even when a config keeps them only in
 * its projects' `use` — a worker given the root had no default package, and
 * the test's `device.restartApp()` threw "Package name is required"
 * (PILOT-654). The ones `deviceSignature` covers are the same in every project
 * on the target.
 *
 * `run` keys are applied per run from the running project's own `use` (the
 * runner layers it over the session config), so the session keeps the root's
 * value: a sibling project that leaves one unset must not inherit another
 * project's `baseURL` or `trace`.
 *
 * Typed over every `UseOptions` key, so a new one does not compile until it
 * is classified.
 */
const USE_KEY_SCOPE = {
  platform: 'target',
  device: 'target',
  avd: 'target',
  simulator: 'target',
  apk: 'target',
  app: 'target',
  package: 'target',
  activity: 'target',
  agentApk: 'target',
  agentTestApk: 'target',
  iosXctestrun: 'target',
  deviceStrategy: 'target',
  launchEmulators: 'target',
  resetAppDeepLink: 'target',
  resetAppWaitMs: 'target',
  doubleTapInterval: 'target',
  timeout: 'run',
  screenshot: 'run',
  retries: 'run',
  trace: 'run',
  video: 'run',
  devices: 'run',
  appReset: 'run',
  appResetScope: 'run',
  appResetRoute: 'run',
  appResetColdEvery: 'run',
  baseURL: 'run',
  extraHTTPHeaders: 'run',
  appState: 'run',
} as const satisfies { readonly [K in keyof Required<UseOptions>]: 'target' | 'run' };

const TARGET_KEYS = (Object.keys(USE_KEY_SCOPE) as Array<keyof typeof USE_KEY_SCOPE>)
  .filter((key) => USE_KEY_SCOPE[key] === 'target') as Array<keyof UseOptions & keyof TapsmithConfig>;

/**
 * The config a single-target session's workers run under: the root config
 * with the device target's `target` keys (`USE_KEY_SCOPE`) taken from
 * `effective`, the effective config of a project on that target. Run-wide
 * keys (`workers`, `trace`, `baseURL`, `devices`, …) stay the root's.
 */
export function targetSessionConfig(effective: TapsmithConfig, root: TapsmithConfig): TapsmithConfig {
  const config = { ...root } as Record<string, unknown>;
  const source = effective as unknown as Record<string, unknown>;
  for (const key of TARGET_KEYS) config[key] = source[key];
  return config as unknown as TapsmithConfig;
}

// ─── Worker allocation ───

/**
 * Allocate the global `workers` budget across project buckets.
 *
 * Rules:
 * 1. Buckets containing any project with explicit `project.workers` get
 *    `max(explicit values across the bucket's projects)`. These do not
 *    consume from the global budget — they are additive.
 * 2. Every implicit bucket with test files gets at least 1 worker,
 *    regardless of the global budget. This means the total allocation may
 *    exceed `totalBudget` when there are more implicit buckets than the
 *    budget allows — the alternative would be to silently drop entire
 *    device buckets (and their files) from the run, which is worse.
 *    Callers should treat `totalBudget` as a target, sum the returned
 *    allocation, and warn the user when the effective total exceeds it.
 * 3. Any remaining budget above `implicit.length` is distributed across
 *    implicit buckets proportionally to file count.
 * 4. Any bucket with zero test files gets 0 workers.
 * 5. When `budgetCap` is set, the total allocation is scaled down to fit
 *    within the cap. Each active bucket keeps at least 1 worker, so the
 *    effective minimum is `active.length`.
 * 6. A bucket that pins a device (root `device`, `--device`, or a
 *    `use.devices` pin) gets exactly 1 worker — a pinned device hosts one —
 *    whatever its projects' `workers` say. It consumes 1 from the budget,
 *    and the rest goes to the unpinned buckets.
 */
export function allocateBucketWorkers(
  totalBudget: number,
  bucketEntries: Array<{ signature: string; projects: ResolvedProject[] }>,
  budgetCap: number | undefined,
  /**
   * Signatures of the buckets that pin a device — {@link pinnedBucketSignatures},
   * taken *before* any device setup. Required, not derived here: the
   * sequential setup writes the device it auto-picked onto the effective
   * config, so reading pins afterwards mistakes that pick for a user's pin.
   */
  pinnedSignatures: { has(signature: string): boolean },
): Map<string, number> {
  const result = new Map<string, number>();

  const active = bucketEntries.filter(
    (b) => b.projects.reduce((sum, p) => sum + p.testFiles.length, 0) > 0,
  );
  for (const inactive of bucketEntries.filter((b) => !active.includes(b))) {
    result.set(inactive.signature, 0);
  }
  if (active.length === 0) return result;

  const pinned = active.filter((b) => pinnedSignatures.has(b.signature));
  for (const b of pinned) result.set(b.signature, 1);
  const scalable = active.filter((b) => !pinned.includes(b));
  const scaleBudget = (cap: number) => scaleToBudget(result, cap - pinned.length, scalable);
  if (scalable.length === 0) return result;
  const budget = Math.max(0, totalBudget - pinned.length);

  const explicit: typeof active = [];
  const implicit: typeof active = [];
  for (const b of scalable) {
    const explicitValues = b.projects
      .map((p) => p.workers)
      .filter((w): w is number => typeof w === 'number' && w > 0);
    if (explicitValues.length > 0) {
      result.set(b.signature, Math.max(...explicitValues));
      explicit.push(b);
    } else {
      implicit.push(b);
    }
  }

  if (implicit.length === 0) {
    if (budgetCap !== undefined) scaleBudget(budgetCap);
    return result;
  }

  const implicitFiles = implicit.reduce(
    (sum, b) => sum + b.projects.reduce((s, p) => s + p.testFiles.length, 0),
    0,
  );

  for (const b of implicit) {
    result.set(b.signature, 1);
  }
  let remaining = Math.max(0, budget - implicit.length);

  if (remaining > 0 && implicitFiles > 0) {
    const ranked = implicit
      .map((b) => ({
        signature: b.signature,
        files: b.projects.reduce((s, p) => s + p.testFiles.length, 0),
      }))
      .sort((a, b) => b.files - a.files);

    while (remaining > 0) {
      let madeProgress = false;
      for (const r of ranked) {
        if (remaining === 0) break;
        const fairShare = Math.floor((budget * r.files) / implicitFiles);
        const current = result.get(r.signature) ?? 1;
        if (current < fairShare) {
          result.set(r.signature, current + 1);
          remaining--;
          madeProgress = true;
        }
      }
      if (!madeProgress) {
        // Distribute leftover workers round-robin — handles the rounding gap
        // where Math.floor(fairShare) sums to less than totalBudget.
        for (const r of ranked) {
          if (remaining === 0) break;
          result.set(r.signature, (result.get(r.signature) ?? 1) + 1);
          remaining--;
        }
        break;
      }
    }
  }

  if (budgetCap !== undefined) scaleBudget(budgetCap);
  return result;
}

/** A pinned bucket as it was before device setup: the serials it pins and its device group. */
export interface PinnedBucket {
  /** Every serial the bucket's shared group pins, primary first. */
  pins: readonly string[]
  /** The bucket's shared device group, primary first, pins as the user set them. */
  group: readonly DeviceGroupEntry[]
}

/** Pinned buckets by signature — see {@link pinnedBucketSignatures}. */
export type PinnedBuckets = ReadonlyMap<string, PinnedBucket>;

/**
 * The buckets whose device target pins a device (root `device`, `--device`, a
 * `use.devices` pin), each fixed to one worker, with the serials they pin.
 * Call it before any device setup — see `allocateBucketWorkers` — and read
 * the pins from here afterwards, never from the configs again: the setup
 * writes its auto-picked serial onto the root config `use`-less projects
 * share, and a bucket re-reading its pins then took another platform's
 * auto-pick for one.
 */
export function pinnedBucketSignatures(
  bucketEntries: Array<{ signature: string; projects: ResolvedProject[] }>,
): Map<string, PinnedBucket> {
  const snapshot = new Map<string, PinnedBucket>();
  for (const b of bucketEntries) {
    const pins = bucketPins(b.projects);
    if (pins.length === 0) continue;
    snapshot.set(b.signature, { pins, group: bucketGroup(b.projects) });
  }
  return snapshot;
}

/** The device group a bucket is provisioned for (its shared group; any project's on a mismatch). */
function bucketGroup(projects: ResolvedProject[]): DeviceGroupEntry[] {
  try {
    return resolveDeviceGroup(sharedDeviceGroup(projects).config).map((e) => ({ ...e }));
  } catch {
    return resolveDeviceGroup(projects[0].effectiveConfig).map((e) => ({ ...e }));
  }
}

/**
 * The pins a bucket's devices are provisioned on: its shared group's (the
 * largest `use.devices` group, which is what every embedder provisions), so
 * the one-worker cap never fires for a pin nobody honours. An incompatible
 * set of groups is reported by `sharedDeviceGroup` wherever the bucket is
 * provisioned; here it counts any project's pin.
 */
export function bucketPins(projects: ResolvedProject[]): string[] {
  try {
    return pinnedDeviceSerials(sharedDeviceGroup(projects).config);
  } catch {
    return [...new Set(projects.flatMap((p) => pinnedDeviceSerials(p.effectiveConfig)))];
  }
}

const countLabel = (count: number, singular: string): string => `${count} ${count === 1 ? singular : `${singular}s`}`;

/**
 * Why `--device` and `--workers` cannot be combined, or `undefined` when they
 * can. A pinned device hosts one worker, so when the pin leaves fewer workers
 * usable than `--workers` asks for, the two ask for different runs — both
 * explicit on the command line, so neither silently wins. In a config that
 * spans platforms the pin holds one platform's bucket to one worker and the
 * other bucket may use the rest; that is not a conflict.
 */
export function devicePinWorkersConflict(
  device: string | undefined,
  workers: number | undefined,
  /** Workers the allocation can run with the pin applied. */
  usableWorkers: number,
  /**
   * Workers the run could use at all (its largest wave's file count). Past
   * that, extra workers sit idle with or without a pin, so asking for them is
   * no conflict: `--device X --workers 2` on one file runs on X, as it did.
   */
  usefulWorkers: number = Number.POSITIVE_INFINITY,
): string | undefined {
  if (!device || workers === undefined || workers <= 1 || Math.min(workers, usefulWorkers) <= usableWorkers) return undefined;
  return `--device ${device} pins the run to one device, so it cannot run --workers ${workers} in parallel. `
    + 'Drop --device to spread the run across devices, or drop --workers to run on that device.';
}

/**
 * The note explaining a worker count that differs from the one asked for:
 * more because every device target needs a worker, fewer because a pinned
 * device hosts one. `undefined` when there is nothing to explain.
 */
export function workerPlanNote(opts: {
  /** `workers` as the config or `--workers` gave it. */
  requested: number
  /** The user set it — in the config file or with `--workers` (`isExplicitWorkers`). */
  explicit: boolean
  /** It came from `--workers` on this command line, not the config file. */
  fromCli: boolean
  running: number
  activeBuckets: number
  /** The pins of the active buckets that were capped to one worker. */
  pins: string[]
}): string | undefined {
  const { requested, explicit, fromCli, running, activeBuckets, pins } = opts;
  const asked = `${fromCli ? 'requested' : 'config asks for'} ${countLabel(requested, 'worker')}`;
  if (explicit && running > requested) {
    return `${asked}; running ${running} because ${countLabel(activeBuckets, 'device target')} `
      + `${activeBuckets === 1 ? 'needs a worker' : 'need one each'}`;
  }
  if (running < requested && pins.length > 0) {
    return `${asked}; running ${running} because `
      + `${pins.join(', ')} ${pins.length === 1 ? 'is a pinned device' : 'are pinned devices'} (a pinned device hosts one worker)`;
  }
  return undefined;
}

/**
 * Scale an allocation map so its total matches `cap`. Handles both
 * directions: scales down when over budget, scales up when under.
 * Each active bucket keeps at least 1 worker; if `cap < active.length`
 * the effective minimum is `active.length`.
 */
function scaleToBudget(
  result: Map<string, number>,
  cap: number,
  active: Array<{ signature: string; projects: ResolvedProject[] }>,
): void {
  if (active.length === 0) return;
  const total = active.reduce((s, b) => s + (result.get(b.signature) ?? 0), 0);
  if (total === cap) return;

  const effectiveCap = Math.max(cap, active.length);
  const natural = new Map(result);

  for (const b of active) {
    result.set(b.signature, 1);
  }
  let remaining = effectiveCap - active.length;
  if (remaining <= 0) return;

  const ranked = active
    .map((b) => ({
      signature: b.signature,
      natural: natural.get(b.signature) ?? 0,
    }))
    .sort((a, b) => b.natural - a.natural);

  for (const r of ranked) {
    if (remaining === 0) break;
    const targetShare = Math.floor((effectiveCap * r.natural) / total);
    const toAdd = Math.min(remaining, Math.max(0, targetShare - 1));
    if (toAdd > 0) {
      result.set(r.signature, 1 + toAdd);
      remaining -= toAdd;
    }
  }

  if (remaining > 0) {
    for (const r of ranked) {
      if (remaining === 0) break;
      result.set(r.signature, (result.get(r.signature) ?? 1) + 1);
      remaining--;
    }
  }
}

/**
 * Group resolved projects by their device signature, preserving first-seen
 * order. Each entry contains the signature and the projects sharing it.
 */
export function bucketizeProjects(
  projects: ResolvedProject[],
): Array<{ signature: string; projects: ResolvedProject[] }> {
  const m = new Map<string, ResolvedProject[]>();
  for (const p of projects) {
    const arr = m.get(p.deviceSignature) ?? [];
    arr.push(p);
    m.set(p.deviceSignature, arr);
  }
  return [...m.entries()].map(([signature, projects]) => ({ signature, projects }));
}

// ─── Per-project use validation ───

function projectUseIssue(name: string, use: UseOptions | undefined): string | undefined {
  if (!use) return undefined;

  const platform = use.platform;
  if (platform === 'ios') {
    if (use.avd != null) {
      return `Project "${name}" sets platform: 'ios' but also \`avd\` (Android-only). Remove \`avd\` or change platform.`;
    }
    if (use.apk != null) {
      return `Project "${name}" sets platform: 'ios' but also \`apk\` (Android-only). Use \`app\` for iOS.`;
    }
    if (use.agentApk != null || use.agentTestApk != null) {
      return `Project "${name}" sets platform: 'ios' but also \`agentApk\`/\`agentTestApk\` (Android-only).`;
    }
  } else if (platform === 'android') {
    if (use.simulator != null) {
      return `Project "${name}" sets platform: 'android' but also \`simulator\` (iOS-only). Remove \`simulator\` or change platform.`;
    }
    if (use.app != null) {
      return `Project "${name}" sets platform: 'android' but also \`app\` (iOS-only). Use \`apk\` for Android.`;
    }
    if (use.iosXctestrun != null) {
      return `Project "${name}" sets platform: 'android' but also \`iosXctestrun\` (iOS-only).`;
    }
  } else {
    // Platform unset — fall back to detecting via mutually-exclusive fields
    if ((use.avd != null || use.apk != null) && (use.simulator != null || use.app != null || use.iosXctestrun != null)) {
      return `Project "${name}" mixes Android (\`avd\`/\`apk\`) and iOS (\`simulator\`/\`app\`) fields. Set \`platform\` and use only one set.`;
    }
  }
  return undefined;
}

/**
 * The name to attribute a project's results to, or `undefined` when the
 * project is one Tapsmith invented rather than one the user declared.
 *
 * The single place that decision is made. Every consumer used to test the name
 * against "default", which silently dropped attribution for a project a config
 * genuinely named that — and any half-migration is worse than either
 * consistent state, because the side that lists projects and the side that
 * records their results then disagree and joins come up empty.
 */
export function projectLabel(project: Pick<ResolvedProject, 'name' | 'synthesized'> | undefined): string | undefined {
  return project && !project.synthesized ? project.name : undefined;
}

// ─── Validation ───

/**
 * Every reason the config's `projects` cannot run: a missing or duplicate
 * name, a dependency on a project that does not exist or on itself, a
 * dependency cycle, and a project `use` that mixes platforms or that the
 * per-project merge rejects. Throws one {@link ConfigValidationError} listing
 * them all, naming the config file, so `tapsmith test` prints it as the config
 * error it is (not a crash) and `tapsmith doctor` reports the same message.
 *
 * The only project validation there is: `resolveProjects` runs it before
 * anything else and adds none of its own (a guard test keeps it that way).
 */
export function validateProjects(config: TapsmithConfig): void {
  const projects = config.projects ?? [];
  if (projects.length === 0) return;
  const issues: string[] = [];
  const names = new Set<string>();

  for (const p of projects) {
    if (!p.name) {
      issues.push('Every project must have a name');
    } else if (names.has(p.name)) {
      issues.push(`Duplicate project name: "${p.name}"`);
    } else {
      names.add(p.name);
    }
  }

  let referencesSound = true;
  for (const p of projects) {
    for (const dep of p.dependencies ?? []) {
      if (dep === p.name) {
        issues.push(`Project "${p.name}" cannot depend on itself`);
        referencesSound = false;
      } else if (!names.has(dep)) {
        issues.push(
          `Project "${p.name}" depends on "${dep}", which does not exist. ` +
          `Available projects: ${[...names].join(', ')}`,
        );
        referencesSound = false;
      }
    }
  }

  // A self-dependency is a cycle too: report it once, as itself.
  if (referencesSound) {
    const cycle = findCycle(projects);
    if (cycle) issues.push(`Circular dependency detected: ${cycle.join(' → ')}`);
  }

  for (const p of projects) {
    const useIssue = projectUseIssue(p.name, p.use);
    if (useIssue) {
      issues.push(useIssue);
      continue;
    }
    try {
      effectiveConfigForProject(config, p);
    } catch (err) {
      const found = isConfigValidationError(err) ? err.issues : [err instanceof Error ? err.message : String(err)];
      issues.push(...found.map((issue) => `Project "${p.name}": ${issue}`));
    }
  }

  if (issues.length > 0) throw new ConfigValidationError(issues, { configPath: configPathOf(config) });
}

// ─── Resolution ───

/**
 * Resolve the project configuration. When `config.projects` is defined,
 * validates it with {@link validateProjects} — and nothing else, so `tapsmith
 * doctor`, which calls this too, refuses exactly what a run refuses.
 * When not defined, returns a
 * single synthetic "default" project so the rest of the pipeline always
 * works with the project abstraction.
 */
export function resolveProjects(config: TapsmithConfig): ResolvedProject[] {
  if (!config.projects || config.projects.length === 0) {
    return [{
      name: 'default',
      synthesized: true,
      testMatch: config.testMatch,
      testIgnore: [],
      dependencies: [],
      use: undefined,
      testFiles: [],
      effectiveConfig: config,
      deviceSignature: deviceSignature(config),
    }];
  }

  validateProjects(config);
  const projects = config.projects;

  return projects.map((p) => {
    const effective = effectiveConfigForProject(config, p);
    return {
      name: p.name,
      testMatch: p.testMatch ?? config.testMatch,
      testIgnore: p.testIgnore ?? [],
      dependencies: p.dependencies ?? [],
      use: p.use,
      testFiles: [],
      effectiveConfig: effective,
      deviceSignature: deviceSignature(effective),
      workers: p.workers,
      grep: p.grep,
      grepInvert: p.grepInvert,
    };
  });
}

// ─── Topological sort ───

/**
 * Sort projects into execution waves using Kahn's algorithm.
 * Returns an array of waves — each wave is a list of projects whose
 * dependencies are satisfied by all preceding waves.
 *
 * Wave 0 = no dependencies, wave 1 = depends only on wave 0, etc.
 */
export function topologicalSort(projects: ResolvedProject[]): ResolvedProject[][] {
  const byName = new Map(projects.map((p) => [p.name, p]));
  const inDegree = new Map(projects.map((p) => [p.name, 0]));

  for (const p of projects) {
    for (const _dep of p.dependencies) {
      inDegree.set(p.name, (inDegree.get(p.name) ?? 0) + 1);
    }
  }

  const waves: ResolvedProject[][] = [];
  const remaining = new Set(projects.map((p) => p.name));

  while (remaining.size > 0) {
    const wave: ResolvedProject[] = [];

    for (const name of remaining) {
      if ((inDegree.get(name) ?? 0) === 0) {
        wave.push(byName.get(name)!);
      }
    }

    if (wave.length === 0) {
      // Should not happen if validateProjects passed, but guard anyway
      throw new Error(
        `Circular dependency detected among projects: ${[...remaining].join(', ')}`,
      );
    }

    for (const p of wave) {
      remaining.delete(p.name);

      // Decrease in-degree for dependents
      for (const other of projects) {
        if (other.dependencies.includes(p.name)) {
          inDegree.set(other.name, (inDegree.get(other.name) ?? 0) - 1);
        }
      }
    }

    waves.push(wave);
  }

  return waves;
}

// ─── Dependency collection ───

/**
 * Given a set of project names, collect all their transitive dependencies.
 * Returns the full set of project names that need to run (including the input names).
 */
export function collectTransitiveDeps(
  projectNames: Set<string>,
  allProjects: ResolvedProject[],
): Set<string> {
  const byName = new Map(allProjects.map((p) => [p.name, p]));
  const result = new Set<string>();

  function collect(name: string): void {
    if (result.has(name)) return;
    result.add(name);
    const project = byName.get(name);
    if (project) {
      for (const dep of project.dependencies) {
        collect(dep);
      }
    }
  }

  for (const name of projectNames) {
    collect(name);
  }

  return result;
}

// ─── Sharding ───

/**
 * Cut every project's `testFiles` down to one shard (`--shard=current/total`),
 * in place, and return the shard's files as one deduplicated, sorted list.
 *
 * Each project is split on its own, by each file's position in the sorted
 * list, so every machine splits it the same way even when the command lines
 * name the files in different orders; the run keeps the given order. A project another one
 * depends on (a setup project) is not split: it runs whole on a shard that
 * has files from one of its dependents, and not at all on one that has none.
 *
 * The run iterates the projects' lists, so the split has to land there — a
 * config without `projects` runs under one synthesized project, which is cut
 * like any other (cutting only a flat copy ran every file on
 * every shard).
 */
export function shardProjects(
  projects: ResolvedProject[],
  shard: { current: number; total: number },
): string[] {
  const { current, total } = shard;
  const dependedOn = new Set(projects.flatMap((p) => p.dependencies));
  for (const project of projects) {
    if (dependedOn.has(project.name)) continue;
    // Split by sorted position, not list position: explicit file arguments
    // keep their command-line order, which need not match across machines.
    const sorted = [...new Set(project.testFiles)].sort();
    const mine = new Set(sorted.filter((_, i) => i % total === current - 1));
    project.testFiles = project.testFiles.filter((f) => mine.delete(f));
  }
  return dropUnneededSetupProjects(projects, dependedOn);
}

/**
 * Empty every setup project (one another project depends on) whose dependents
 * were left with no file, and return the run's files as one deduplicated,
 * sorted list.
 */
function dropUnneededSetupProjects(projects: ResolvedProject[], dependedOn: Set<string>): string[] {
  // Until nothing changes: emptying one setup project in a chain
  // (`setup` → `api` → `e2e`) can leave the one it depends on with no
  // dependent files either, whatever order the config lists them in.
  for (let changed = true; changed;) {
    changed = false;
    for (const project of projects) {
      if (!dependedOn.has(project.name) || project.testFiles.length === 0) continue;
      const hasDependentTests = projects.some(
        (p) => p.dependencies.includes(project.name) && p.testFiles.length > 0,
      );
      if (!hasDependentTests) {
        project.testFiles = [];
        changed = true;
      }
    }
  }
  return [...new Set(projects.flatMap((p) => p.testFiles))].sort();
}

// ─── Focus (`.only`) ───

/**
 * Whether a `.only` focuses the run: some file of a project that no other
 * project depends on holds one. `entries` is the whole suite, before
 * sharding, so every shard decides it the same way. A `.only` in a setup
 * project focuses nothing beyond its own file: as in Playwright, which
 * applies `.only` to the top-level projects only.
 */
export function runIsFocused(
  entries: Array<{ project: ResolvedProject; files: string[] }>,
  isFocused: (file: string) => boolean,
): boolean {
  const dependedOn = new Set(entries.flatMap(({ project }) => project.dependencies));
  return entries.some(({ project, files }) => !dependedOn.has(project.name) && files.some(isFocused));
}

/**
 * Cut every top-level project's `testFiles` down to the files that hold a
 * `.only`, in place, for a run {@link runIsFocused} says is focused: the other
 * files would run no test. Setup projects run whole, and not at all once
 * their dependents keep no file. Returns the run's files as one
 * deduplicated, sorted list — empty for a shard that holds no focused file.
 */
export function focusProjects(
  projects: ResolvedProject[],
  isFocused: (file: string) => boolean,
): string[] {
  const dependedOn = new Set(projects.flatMap((p) => p.dependencies));
  for (const project of projects) {
    if (!dependedOn.has(project.name)) project.testFiles = project.testFiles.filter(isFocused);
  }
  return dropUnneededSetupProjects(projects, dependedOn);
}

/**
 * Validate that every requested `--project` name matches a configured project.
 * Throws with the list of available names if any name is unknown.
 */
export function validateProjectNames(
  requested: string[],
  allProjects: ResolvedProject[],
): void {
  const available = new Set(allProjects.map((p) => p.name));
  for (const name of requested) {
    if (!available.has(name)) {
      throw new Error(
        `Project "${name}" not found. Available projects: ${[...available].join(', ')}`,
      );
    }
  }
}

/**
 * Find ALL projects a file belongs to by matching against testMatch/testIgnore
 * patterns. A file can match multiple projects (e.g. the same test running on
 * both Android and iOS).
 */
export function findProjectsForFile(
  filePath: string,
  projects: ResolvedProject[],
  rootDir: string,
): string[] {
  const matches: string[] = [];
  for (const project of projects) {
    if (matchesTestFile(filePath, project.testMatch, rootDir, project.testIgnore)) {
      matches.push(project.name);
    }
  }
  return matches;
}

// ─── Cycle detection ───

/** The first dependency cycle among the projects, as a path that ends where it starts. */
function findCycle(projects: ProjectConfig[]): string[] | undefined {
  const visited = new Set<string>();
  const stack = new Set<string>();
  const depMap = new Map(projects.map((p) => [p.name, p.dependencies ?? []]));

  function dfs(name: string, path: string[]): string[] | undefined {
    if (stack.has(name)) return [...path.slice(path.indexOf(name)), name];
    if (visited.has(name)) return undefined;

    stack.add(name);
    path.push(name);
    for (const dep of depMap.get(name) ?? []) {
      const cycle = dfs(dep, path);
      if (cycle) return cycle;
    }
    stack.delete(name);
    path.pop();
    visited.add(name);
    return undefined;
  }

  for (const p of projects) {
    const cycle = dfs(p.name, []);
    if (cycle) return cycle;
  }
  return undefined;
}

// ─── `--device` platform scoping ───

// Simulator UDID, current physical UDID, pre-XS physical UDID (40 hex).
const IOS_UDID = /^(?:[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|[0-9A-F]{8}-[0-9A-F]{16}|[0-9A-F]{40})$/i;

/**
 * The platform a device serial belongs to. iOS identifiers — simulators and
 * physical devices alike — always have a UDID's shape; Android serials are
 * free-form (emulator-5554, a USB serial, host:port for wireless adb), so
 * anything else is Android, connected right now or not.
 */
export function platformOfSerial(serial: string): 'android' | 'ios' {
  return IOS_UDID.test(serial) ? 'ios' : 'android';
}

/**
 * Apply `--device <serial>` to a loaded config so it wins over every device pin
 * the config declares: "the CLI flag takes precedence over the
 * config file". Setting root `device` alone lost to a project's `use.device`
 * and to a `use.devices` member's pin, which merge over the root, so the run
 * silently stayed on the config's device.
 *
 * The flag replaces a pin only where it can apply: a project of another
 * platform than the serial's keeps its own pin. A `use.devices` group keeps its
 * members; the flag replaces the primary's pin, as it fills in an unpinned one.
 * Mutates `config`, as the other flag overrides do.
 */
export function applyDeviceFlag(config: TapsmithConfig, serial: string): void {
  const platform = platformOfSerial(serial);
  const rootPlatform = config.platform ?? 'android';
  const rootPin = config.device;
  config.device = serial;
  // In a config spanning both platforms the root pin belongs to the projects of
  // the root's platform; when the flag names the other platform's device they
  // must keep it instead of inheriting the flag (which scoping would drop).
  const spansPlatforms = new Set((config.projects ?? []).map((p) => p.use?.platform ?? rootPlatform)).size > 1;
  const keepRootPin = spansPlatforms && rootPlatform !== platform && rootPin !== undefined;
  const repin = (devices: TapsmithConfig['devices']): TapsmithConfig['devices'] =>
    Array.isArray(devices) && devices[0]?.device ? [{ ...devices[0], device: serial }, ...devices.slice(1)] : devices;
  if (rootPlatform === platform) config.devices = repin(config.devices);
  config.projects = config.projects?.map((p) => {
    const use = p.use;
    if ((use?.platform ?? rootPlatform) !== platform) {
      return keepRootPin && use?.device === undefined ? { ...p, use: { ...use, device: rootPin } } : p;
    }
    if (!use) return p;
    const next = { ...use };
    if (use.device !== undefined) next.device = serial;
    if (use.devices !== undefined) next.devices = repin(use.devices);
    // A project that sets its own platform inherits the root group even when
    // the root's platform differs, so the root repin above skipped it.
    else if (rootPlatform !== platform) next.devices = repin(config.devices);
    return { ...p, use: next };
  });
}

/**
 * Why `--device <serial>` cannot run, when no project that has tests to run
 * is on the serial's platform: an iOS UDID given to an Android-only
 * selection (or an Android serial to an iOS one). Without this the flag lost
 * silently to a project's own pin, or failed late with a "not connected"
 * that blames the wrong thing. `undefined` when some project can use it.
 */
export function deviceFlagPlatformRefusal(
  projects: ReadonlyArray<Pick<ResolvedProject, 'name' | 'testFiles' | 'effectiveConfig'>>,
  serial: string,
): string | undefined {
  const platform = platformOfSerial(serial);
  const running = projects.filter((p) => p.testFiles.length > 0);
  if (running.length === 0 || running.some((p) => (p.effectiveConfig.platform ?? 'android') === platform)) return undefined;
  const other = platform === 'ios' ? 'Android' : 'iOS';
  const own = platform === 'ios' ? 'iOS' : 'Android';
  const names = running.map((p) => p.name).join(', ');
  return `--device ${serial} is an ${own} device, but the project${running.length === 1 ? '' : 's'} to run `
    + `(${names}) ${running.length === 1 ? 'targets' : 'target'} ${other}. Pass an ${other} device instead.`;
}

/**
 * Why an iOS `--device <udid>` cannot run: the Mac knows no simulator or
 * physical device with it. The daemon answers the same question with "not
 * found. Run ListDevices first" only after minutes of selection retries.
 * Each list is `undefined` when its listing failed (a timed-out `simctl` or
 * `devicectl`): that is no evidence about the device, so any failed listing
 * leaves the question to the daemon. `undefined` also for an Android serial,
 * a known device, or when both lists are empty (no simulators or devices at
 * all, where the daemon's own answer is the better one).
 */
export function unknownIosDeviceRefusal(
  serial: string,
  simulators: ReadonlyArray<{ udid: string, name: string }> | undefined,
  physical: ReadonlyArray<{ udid: string, name: string }> | undefined,
): string | undefined {
  if (platformOfSerial(serial) !== 'ios' || !simulators || !physical) return undefined;
  const known = [...simulators, ...physical];
  if (known.length === 0) return undefined;
  // Exact, as the daemon matches serials: a wrong-case UDID it would not find.
  if (known.some((d) => d.udid === serial)) return undefined;
  return `--device ${serial}: no iOS simulator or device with this UDID is known to this Mac. `
    + '`tapsmith list-devices` shows the ones that are.';
}

/**
 * Confine a `--device` pin to the projects of the device's own platform.
 *
 * The flag is applied to the root config, so every project inherits it —
 * including the other platform's, whose bucket then counted as pinned to a
 * serial it cannot drive. Those projects get a copy of their effective config
 * without the pin (it may be the root config itself, shared) and a fresh
 * device signature. A project pinning a device of its own is left alone.
 */
export function scopeDevicePinToPlatform(
  projects: ResolvedProject[],
  serial: string,
  platform: 'android' | 'ios',
): void {
  for (const p of projects) {
    if ((p.effectiveConfig.platform ?? 'android') === platform || p.effectiveConfig.device !== serial) continue;
    p.effectiveConfig = { ...p.effectiveConfig, device: undefined };
    p.deviceSignature = deviceSignature(p.effectiveConfig);
  }
}

/**
 * Confine the root config's `device` pin to its platform's projects, when the
 * projects span both platforms (`scopeDevicePinToPlatform`). The session's
 * setup and a UI-mode config reload both call it, so a reloaded project keeps
 * the device signature its target was set up under.
 */
export function scopeRootDevicePin(projects: ResolvedProject[], device: string | undefined): void {
  if (!device || new Set(projects.map((p) => p.effectiveConfig.platform ?? 'android')).size <= 1) return;
  scopeDevicePinToPlatform(projects, device, platformOfSerial(device));
}

/**
 * Devices more than one active pinned bucket is pinned to, with the projects
 * pinning them. A pinned device hosts one worker, and the cap is per device:
 * two buckets for different apps inheriting one `--device` each got a worker
 * on it, and two agents drove one device at once.
 */
export function devicesPinnedByManyBuckets(
  bucketEntries: Array<{ signature: string; projects: ResolvedProject[] }>,
  pinnedSignatures: PinnedBuckets,
): Array<{ serial: string; projects: string[] }> {
  const bucketsBySerial = new Map<string, Array<{ signature: string; projects: ResolvedProject[] }>>();
  for (const b of bucketEntries) {
    if (!pinnedSignatures.has(b.signature) || !b.projects.some((p) => p.testFiles.length > 0)) continue;
    for (const serial of new Set(pinnedSignatures.get(b.signature)?.pins)) {
      bucketsBySerial.set(serial, [...(bucketsBySerial.get(serial) ?? []), b]);
    }
  }
  return [...bucketsBySerial]
    .filter(([, buckets]) => buckets.length > 1)
    .map(([serial, buckets]) => ({ serial, projects: buckets.flatMap((b) => b.projects.map((p) => p.name)) }));
}
