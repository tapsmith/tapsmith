/**
 * When a UI session reloads its config.
 *
 * Saves are debounced (an editor's save can be several writes), and a save
 * during a run waits for the run to end, as Playwright's watch mode does
 * with file changes: the run keeps the settings it started with. Reloads
 * never overlap; a save during one reloads again once it is done.
 */

import type { TapsmithConfig } from '../config.js';
import { sharedDeviceGroup, targetSessionConfig, type ResolvedProject } from '../project.js';
import { serializeConfig, type SerializedConfig } from '../worker-protocol.js';
import { DEFAULT_UI_PREFERENCES, type UIPreferences } from './ui-protocol.js';

export interface ConfigReloaderOptions {
  debounceMs: number;
  /** A run is in progress (or waiting to start): reloading waits for `idle()`. */
  isBusy(): boolean;
  /**
   * Load the config and apply it. Returns `'busy'` when a run started while it
   * loaded, so nothing was applied: it is tried again at `idle()`.
   */
  reload(): Promise<'done' | 'busy'>;
  /** A reload threw — a bug, not a config that failed to load, which `reload` reports itself. */
  onError(err: unknown): void;
  /** A save is waiting for the run in progress. Called once per waiting save. */
  onQueued?(): void;
}

export class ConfigReloader {
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _pending = false;
  private _queuedNoticeSent = false;
  private _running: Promise<void> | null = null;
  /** The last reload found a run in progress: nothing more until `idle()`. */
  private _waitForIdle = false;
  private _closed = false;

  constructor(private readonly _options: ConfigReloaderOptions) {}

  /** The config, or a file it imports, changed on disk. */
  changed(): void {
    if (this._closed) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this._pending = true;
      this._flush();
    }, this._options.debounceMs);
  }

  /** The session went idle (a run ended): apply a save that waited for it. */
  idle(): void {
    this._waitForIdle = false;
    this._flush();
  }

  /** Whether a save is waiting to be applied. */
  get pending(): boolean {
    return this._pending || this._timer !== null;
  }

  /** Settles once no reload is running or due. For tests and shutdown. */
  async settled(): Promise<void> {
    while (this._running) await this._running;
  }

  close(): void {
    this._closed = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._pending = false;
  }

  private _flush(): void {
    if (this._closed || !this._pending || this._running || this._timer || this._waitForIdle) return;
    if (this._options.isBusy()) {
      if (!this._queuedNoticeSent) {
        this._queuedNoticeSent = true;
        this._options.onQueued?.();
      }
      return;
    }
    this._pending = false;
    this._queuedNoticeSent = false;
    this._running = this._options.reload()
      .then((outcome) => {
        // A run started while the config loaded: try again when it ends.
        if (outcome === 'busy') {
          this._pending = true;
          this._waitForIdle = true;
        }
      })
      .catch((err: unknown) => this._options.onError(err))
      .finally(() => {
        this._running = null;
        this._flush();
      });
  }
}

/**
 * The settings of a worker's config that a reload applies from the next run.
 * Everything else in it describes the device the worker was set up on, which
 * a reload never changes.
 */
export const PER_RUN_SERIALIZED_KEYS = [
  'timeout', 'retries', 'screenshot', 'trace', 'video', 'testMatch', 'grep', 'grepInvert',
  'resetAppDeepLink', 'resetAppWaitMs', 'appReset', 'appResetScope', 'appResetRoute', 'appResetColdEvery',
  'baseURL', 'extraHTTPHeaders', 'telemetry', 'typingDelay', 'doubleTapInterval',
] as const satisfies ReadonlyArray<keyof SerializedConfig>;

/** Copy the per-run settings of `from` onto `to`, in place. */
export function applyPerRunSettings(to: SerializedConfig, from: SerializedConfig): void {
  for (const key of PER_RUN_SERIALIZED_KEYS) {
    (to as unknown as Record<string, unknown>)[key] = from[key];
  }
}

/**
 * Copy the run settings of each device's projects onto that device's worker
 * config (`configByDevice`, a multi-target session), in place. A device whose
 * target no project runs on keeps its config.
 */
export function applyBucketRunSettings(
  configByDevice: ReadonlyMap<string, SerializedConfig>,
  bucketByDevice: ReadonlyMap<string, string> | undefined,
  projects: readonly ResolvedProject[],
): void {
  for (const [serial, workerConfig] of configByDevice) {
    const bucket = bucketByDevice?.get(serial);
    const bucketProjects = projects.filter((p) => p.deviceSignature === bucket);
    if (bucketProjects.length === 0) continue;
    applyPerRunSettings(workerConfig, serializeConfig(sharedDeviceGroup(bucketProjects).config));
  }
}

/**
 * Put back, on `config`, the keys at `paths` (`classifyConfigChange`'s
 * `restart` paths) as `running` has them, in place: a reload leaves what
 * needs a restart as the session runs it.
 */
export function keepRestartKeys(config: TapsmithConfig, running: TapsmithConfig, paths: readonly string[]): void {
  const target = config as unknown as Record<string, unknown>;
  const source = running as unknown as Record<string, unknown>;
  for (const key of paths) {
    if (!key.startsWith('projects.')) {
      if (key in source) target[key] = source[key];
      else delete target[key];
      continue;
    }
    // `projects.<name>.<key>` or `projects.<name>.use.<key>`, for a project
    // both configs declare. A name may contain dots: the longest that fits.
    const project = (config.projects ?? [])
      .filter((p) => key.startsWith(`projects.${p.name}.`))
      .sort((a, b) => b.name.length - a.name.length)[0];
    const old = running.projects?.find((p) => p.name === project?.name);
    if (!project || !old) continue;
    const rest = key.slice(`projects.${project.name}.`.length);
    const [to, from, name] = rest.startsWith('use.')
      ? [(project.use ??= {}) as Record<string, unknown>, (old.use ?? {}) as Record<string, unknown>, rest.slice(4)]
      : [project as unknown as Record<string, unknown>, old as unknown as Record<string, unknown>, rest];
    if (name in from) to[name] = from[name];
    else delete to[name];
  }
}

/**
 * Carry onto a reloaded config what the session wrote onto its own when it
 * set up (the device it picked, its daemon, its worker count) and, onto each
 * reloaded project, the device and daemon of the running target it is on (or
 * the session target's). Returns the session target's config: the root with
 * the target keys of a project on a running target, as setup takes them (a
 * project's `use` may hold some, `resetAppDeepLink`, the root does not).
 */
export function carrySessionTargets(
  next: TapsmithConfig,
  nextProjects: readonly ResolvedProject[],
  running: TapsmithConfig,
  runningProjects: readonly ResolvedProject[] | undefined,
  runningTarget: TapsmithConfig,
): TapsmithConfig {
  next.device = running.device;
  next.daemonAddress = running.daemonAddress;
  next.workers = running.workers;
  const runningBySignature = new Map((runningProjects ?? []).map((p) => [p.deviceSignature, p.effectiveConfig]));
  for (const project of nextProjects) {
    if (project.effectiveConfig === next) continue;
    const from = runningBySignature.get(project.deviceSignature) ?? runningTarget;
    project.effectiveConfig.device = from.device;
    project.effectiveConfig.daemonAddress = from.daemonAddress;
  }
  // Without projects before, there is one target and every project is on it.
  const onRunningTarget = (p: ResolvedProject) => runningBySignature.size === 0 || runningBySignature.has(p.deviceSignature);
  const primary = nextProjects.find((p) => p.testFiles.length > 0 && onRunningTarget(p)) ?? nextProjects.find(onRunningTarget);
  return targetSessionConfig(primary?.effectiveConfig ?? runningTarget, next);
}

/** The `ui` defaults a config declares. */
export function configPreferences(config: TapsmithConfig): Partial<UIPreferences> {
  const fromConfig: Partial<UIPreferences> = {};
  if (config.ui?.prepareBetweenRuns !== undefined) fromConfig.prepareBetweenRuns = config.ui.prepareBetweenRuns;
  if (config.ui?.prepareDelayMs !== undefined) fromConfig.prepareDelayMs = config.ui.prepareDelayMs;
  return fromConfig;
}

/** The session's preferences: the config's `ui` defaults, under what people chose in the UI. */
export function sessionPreferences(config: TapsmithConfig, chosen: Partial<UIPreferences>): UIPreferences {
  return { ...DEFAULT_UI_PREFERENCES, ...configPreferences(config), ...chosen };
}

/** One line for the reload notice: what the reload did. */
export function describeReload(effects: {
  rediscovered?: { added: number; removed: number; files: number };
  perRun: boolean;
  ui: boolean;
  restartRequired: string[];
}): string {
  const parts: string[] = [];
  if (effects.rediscovered) {
    const { added, removed, files } = effects.rediscovered;
    const delta = [added > 0 ? `${added} added` : '', removed > 0 ? `${removed} removed` : ''].filter(Boolean).join(', ');
    parts.push(`re-discovered tests (${files} file${files === 1 ? '' : 's'}${delta ? `, ${delta}` : ''})`);
  }
  if (effects.perRun) parts.push('run settings apply from the next run');
  if (effects.ui) parts.push('UI defaults updated');
  let line = parts.length > 0 ? `Config reloaded: ${parts.join('; ')}.` : 'Config reloaded: nothing the session uses changed.';
  if (effects.restartRequired.length > 0) line += ` ${restartRequiredMessage(effects.restartRequired)}`;
  return line;
}

/** Why some of the config is not in effect, and what to do about it. */
export function restartRequiredMessage(paths: string[]): string {
  return `Restart UI mode to apply: ${[...new Set(paths)].join(', ')}.`;
}
