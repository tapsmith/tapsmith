/**
 * App reset policy — the mobile analogue of Playwright's per-test browser
 * context.
 *
 * A policy says *how* the app under test is brought to a known state
 * (`mode`) and *how often* (`scope`). It is resolved once per suite scope from
 * config + `projects[].use` + `test.use()` and then executed by the runner as
 * traced fixture setup (see `session-preflight.ts` `executeAppReset`).
 *
 * This module holds only types and pure functions so it can be shared by the
 * runner, the UI server (tree glyphs, background preparation) and tests.
 */

import * as path from 'node:path';
import type { AppResetMode, AppResetScope, TapsmithConfig } from './config.js';
import { decodeXmlEntities } from './xml-entities.js';
import { HOOKS_MARKER_PREFIX } from './hooks-marker.js';

/** `appReset` with `'auto'` resolved away. */
export type ResolvedAppResetMode = Exclude<AppResetMode, 'auto'>;
/** `appResetScope` with `'auto'` resolved away. */
export type ResolvedAppResetScope = Exclude<AppResetScope, 'auto'>;

export interface AppResetPolicy {
  mode: ResolvedAppResetMode;
  scope: ResolvedAppResetScope;
  /**
   * `mode` is `clear` only because `appReset: 'auto'` saw no reset hooks when
   * the scope resolved it: a per-test reset that runs once the session knows
   * the hooks resets warm instead. Never set on a declared
   * `appReset: 'clear'`, nor with `appState` (which decides the reset itself).
   */
  clearUntilHooks?: true;
  /**
   * Saved app state to restore (absolute path). `''` means "clear app data"
   * (an explicit fresh, unauthenticated start); `undefined` means the scope
   * declared no app state and `mode` alone applies.
   */
  appState?: string;
  /**
   * Where the reset leaves the app (`appResetRoute`): a path resolved against
   * the hooks' URL prefix, or a full deep link. `undefined` = the app's launch
   * route, with no navigation.
   */
  route?: string;
}

/** What the device/session can offer, discovered at runtime. */
export interface ResetCapabilities {
  /** `@tapsmith/react-native` reset hooks were detected in the app's UI hierarchy. */
  hooksDetected?: boolean;
  /**
   * The daemon answered `WaitForAppReady` for this session's app, so its
   * restart/clear rungs already wait for rendered content before returning
   * (the RPC and that wait shipped together). On iOS the SDK then skips its
   * own repeat of that wait.
   */
  daemonWaitsForRender?: boolean;
  /** Physical device (not a simulator/emulator). */
  isPhysical?: boolean;
  /**
   * The URL prefix the hooks marker publishes (`myapp:///`), read with the
   * marker. Resolves a path `appResetRoute` into a deep link when the reset
   * itself could not land on it.
   */
  hooksUrlPrefix?: string;
  /**
   * The hooks marker says the hooks wrap the app and remount it on every
   * reset (`remount=1`), read with the URL prefix. Without it, a warm reset
   * leaves mounted screens holding their React state, and a test that fails
   * right after one gets a hint saying so.
   */
  hooksRemount?: boolean;
  /**
   * The last look for the hooks marker found a system permission prompt
   * hiding the app (Android, an app that asks for a permission as it starts).
   * Until the hooks are seen, a reset that `appReset: 'auto'` resolved to
   * clear first reads the screen the test left, where the prompt has been
   * answered: the clear itself revokes the grant, so every read after it
   * lands on the prompt again.
   */
  hooksBehindPrompt?: boolean;
  /**
   * The saved app state the last cold restore put on the device, with the
   * hooks marker's `boot` token and `writes` count read right after it. While
   * the app is still that process and its write count has not moved, the data
   * on the device still matches the archive, and the next restore of the same
   * archive can be a warm reset that keeps it. Self-validating — any other
   * relaunch changes `boot` — so a copy carried into a watch-mode or MCP
   * child never vouches for a different process.
   */
  appStateBaseline?: AppStateBaseline;
  /**
   * What this session learnt about keeping restored data, so resets stop
   * paying for attempts that cannot succeed: the app reports no writes (its
   * build has no `onReload`/`track`), or its warm resets keep writing
   * themselves (an `onReload` that writes back what it reads), or the
   * daemon cannot pass a keep request on (one older than the SDK).
   */
  appStateKeep?: { noWrites?: boolean; writingKeeps?: number; daemonCannotKeep?: boolean };
  /**
   * The app showed an Expo development-build screen (dev launcher or dev
   * menu) after a launch: an `expo-dev-client` build, which every later
   * launch connects to Metro. Only needed when no installed build says so.
   */
  devClientSeen?: boolean;
}

/**
 * Forget, in place, what `caps` learnt about the app build: after a reinstall
 * those facts describe a build that is gone, and they never downgrade on their
 * own (a probe only upgrades `hooksDetected`; `appStateKeep` only learns
 * reasons to stop trying). What describes the device or the daemon stays.
 */
export function forgetBuildCapabilities(caps: ResetCapabilities): void {
  delete caps.hooksDetected;
  delete caps.hooksUrlPrefix;
  delete caps.hooksRemount;
  delete caps.hooksBehindPrompt;
  delete caps.devClientSeen;
  if (caps.appStateKeep) {
    delete caps.appStateKeep.noWrites;
    delete caps.appStateKeep.writingKeeps;
    if (Object.keys(caps.appStateKeep).length === 0) delete caps.appStateKeep;
  }
}

/**
 * Fold a watch-mode or MCP child's capabilities back into the parent's
 * per-device store. The child was seeded from that store and its probes only
 * upgrade, so its capabilities as they ended are the store's new contents —
 * replaced, not merged, so whatever a reinstall in the child forgot
 * ({@link forgetBuildCapabilities}) does not come back with the next child.
 */
export function foldBackCapabilities(store: ResetCapabilities, child: ResetCapabilities): void {
  for (const key of Object.keys(store) as Array<keyof ResetCapabilities>) delete store[key];
  Object.assign(store, structuredClone(child));
}

export interface AppStateBaseline {
  /** Absolute path of the restored archive. */
  archive: string;
  /** The archive file's mtime and size when it was restored: a re-saved archive holds other data. */
  archiveStamp: string;
  boot: string;
  writes: number;
  /**
   * Warm resets that kept this restore since it ran. The SDK bounds them
   * itself (`appResetColdEvery`) by restoring cold, rather than letting the
   * daemon's warm-window valve relaunch the app during a keep and then
   * restore on top of it.
   */
  kept: number;
}

/**
 * A reset that already happened, e.g. the startup launch of a freshly
 * installed app or a background preparation in UI mode. The runner compares
 * it against the policy a file/test asks for and skips the inline reset when
 * it is satisfied (recording the fact in the trace).
 */
export interface PreparedState {
  policy: AppResetPolicy;
  /** Wall-clock time the preparation finished. */
  preparedAt: number;
  /** How long the preparation took. */
  durationMs: number;
  /** Human-readable source, e.g. "startup launch" or "background preparation". */
  source: string;
  /**
   * Whether the preparation was an in-app reset that kept the app's process
   * ({@link AppResetReport.inAppReset}). Set by preparations that may run
   * warm (UI mode's background preparation); left out by cold launches, and
   * then a reset this satisfies says nothing about kept screens.
   */
  inAppReset?: boolean;
}

/** Where the work behind a recorded reset step happened. */
export type AppResetOrigin = 'inline' | 'prepared' | 'skipped';

export interface AppResetStep {
  name: string;
  durationMs: number;
  ok: boolean;
  detail?: string;
}

export interface AppResetReport {
  /** When `origin` is 'prepared': the earlier preparation that satisfied the policy. */
  satisfiedBy?: PreparedState;
  policy: AppResetPolicy;
  origin: AppResetOrigin;
  /** The mode that actually ran (may differ from `policy.mode` after a fallback). */
  modeUsed: ResolvedAppResetMode | 'restore';
  fellBack: boolean;
  /** Human-readable explanation for a fallback or a skipped reset. */
  reason?: string;
  durationMs: number;
  steps: AppResetStep[];
  /**
   * An acknowledged in-app reset through the `@tapsmith/react-native` hooks
   * that kept the app's process (no relaunch): screens that stayed mounted
   * keep their React state unless the hooks remount the app.
   */
  inAppReset?: boolean;
  /**
   * The reset ended on the screen its acknowledged in-app reset rendered:
   * nothing relaunched the app or opened a start route after it. The runner's
   * readiness check right after a per-test reset then skips its idle settle.
   */
  endsOnFreshRender?: boolean;
}

/**
 * Resolve the effective policy for a scope.
 *
 * `scopeOptions.appState` is the scope's own `test.use({ appState })` (not
 * cascaded — a nested describe without `appState` declares none, as before).
 * `appReset` / `appResetScope` are ordinary config keys and arrive already
 * cascaded through `config` (root → project `use` → `test.use()`).
 */
export function resolveAppResetPolicy(
  scopeOptions: { appState?: string } | undefined,
  config: Pick<TapsmithConfig, 'appReset' | 'appResetScope' | 'appResetRoute' | 'resetAppDeepLink' | 'rootDir'>,
  caps: ResetCapabilities = {},
): AppResetPolicy {
  const warmAvailable = !!caps.hooksDetected || !!config.resetAppDeepLink;

  const requestedMode = config.appReset ?? 'auto';
  const mode: ResolvedAppResetMode = requestedMode === 'auto'
    ? (warmAvailable ? 'warm' : 'clear')
    : requestedMode;

  // `auto` isolation is per-file: one reset at scope entry. Even a warm
  // reset costs ~1-2 s, and most suites navigate to their screen per test
  // anyway, so defaulting to per-test roughly doubled suite time for no
  // isolation the tests asked for. Files that genuinely need a reset before
  // every test opt in with `appResetScope: 'test'` (still warm when the app
  // mounts `@tapsmith/react-native`).
  const appState = scopeOptions?.appState;
  const requestedScope = config.appResetScope ?? 'auto';
  const scope: ResolvedAppResetScope = requestedScope === 'auto' ? 'file' : requestedScope;

  const policy: AppResetPolicy = { mode, scope };
  if (config.appResetRoute) policy.route = config.appResetRoute;
  if (appState !== undefined) {
    policy.appState = appState === ''
      ? ''
      : (path.isAbsolute(appState) ? appState : path.resolve(config.rootDir, appState));
  } else if (requestedMode === 'auto' && mode === 'clear') {
    policy.clearUntilHooks = true;
  }
  return policy;
}

/**
 * The concrete action a policy implies. `appState` takes precedence over
 * `mode`: a non-empty archive means "restore", an empty string means "clear".
 */
export type AppResetAction =
  | { kind: 'restore'; archive: string }
  | { kind: 'clear' }
  | { kind: 'restart' }
  | { kind: 'warm' }
  | { kind: 'none' };

export function appResetAction(policy: AppResetPolicy): AppResetAction {
  if (policy.appState !== undefined) {
    return policy.appState === '' ? { kind: 'clear' } : { kind: 'restore', archive: policy.appState };
  }
  return { kind: policy.mode };
}

/**
 * Whether a device already in state `have` satisfies what `want` asks for.
 *
 * Lattice: `clear` (fresh install state) satisfies every mode-only policy;
 * `restart` and `warm` satisfy themselves and `none`; `none` satisfies only
 * `none`. A restored archive satisfies only the identical archive — and a
 * plain `clear` never satisfies a restore (the restore owns that state).
 */
export function satisfies(have: AppResetPolicy, want: AppResetPolicy): boolean {
  const h = appResetAction(have);
  const w = appResetAction(want);
  if (w.kind === 'restore') return h.kind === 'restore' && h.archive === w.archive;
  if (h.kind === 'restore') return w.kind === 'none';
  if (w.kind === 'none') return true;
  if (h.kind === 'clear') return true;
  return h.kind === w.kind;
}

export function appResetPolicyEquals(a: AppResetPolicy | undefined, b: AppResetPolicy | undefined): boolean {
  if (!a || !b) return a === b;
  return a.mode === b.mode && a.scope === b.scope && a.appState === b.appState && a.route === b.route;
}

/** Trace-friendly action label: "App reset (clear)", "App reset (warm → /settings)". */
export function describeAction(policy: AppResetPolicy): string {
  const action = appResetAction(policy);
  const label = action.kind === 'restore' ? `restore ${path.basename(action.archive)}` : action.kind;
  return policy.route !== undefined && action.kind !== 'none'
    ? `App reset (${label} → ${policy.route})`
    : `App reset (${label})`;
}

// ─── Start route (appResetRoute) ───

/** A route given as a full deep link (`myapp:///settings`) rather than a path. */
export function isDeepLinkRoute(route: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(route);
}

function prefixBase(urlPrefix: string): string {
  return urlPrefix.endsWith('/') ? urlPrefix : `${urlPrefix}/`;
}

/**
 * The in-app path a warm reset should carry for `route`: a path as given, or
 * a deep link relative to the hooks' URL prefix. `undefined` when a deep link
 * is not under the prefix (or the prefix is not known yet) — the reset then
 * lands on `/` and the runner opens the link itself.
 */
export function warmResetTarget(route: string, urlPrefix: string | undefined): string | undefined {
  if (!isDeepLinkRoute(route)) return route;
  if (!urlPrefix) return undefined;
  const base = prefixBase(urlPrefix);
  if (route === urlPrefix || route === base) return '/';
  return route.startsWith(base) ? `/${route.slice(base.length)}` : undefined;
}

/**
 * The deep link that opens `route`: a deep link as given, or a path joined to
 * the hooks' URL prefix the way the daemon builds reset links (one `/`
 * between them). `undefined` for a path when no prefix is known.
 */
export function routeDeepLink(route: string, urlPrefix: string | undefined): string | undefined {
  if (isDeepLinkRoute(route)) return route;
  if (!urlPrefix) return undefined;
  return prefixBase(urlPrefix) + route.trim().replace(/^\/+/, '');
}

// ─── @tapsmith/react-native hooks marker ───

export interface HooksMarker {
  version: number;
  epoch: number;
  /** Counts every URL the process received (navigation ack). */
  nav?: number;
  /** URL prefix the module builds reset links from; empty when it could not determine one. */
  urlPrefix: string;
  /** Per-process token: changes whenever the app process is recreated. */
  boot?: string;
  /**
   * Persisted writes the hooks counted in this process. Present only when
   * the app can reset while keeping its data (`onReload` + `track`).
   */
  writes?: number;
  /**
   * The hooks wrap the app and remount it on every reset (`remount=1`), so
   * no screen keeps React state across one.
   */
  remount?: boolean;
  error?: string;
}

/**
 * Find the in-app reset hooks marker in a UI hierarchy dump (Android
 * `text="…"`, iOS `label="…"`/`name="…"`). Mirrors `app_reset::parse_hooks_marker`
 * in the daemon; the SDK uses it to resolve `appReset: 'auto'`.
 */
export function parseHooksMarker(hierarchyXml: string): HooksMarker | undefined {
  const start = hierarchyXml.indexOf(HOOKS_MARKER_PREFIX);
  if (start < 0) return undefined;
  const rest = hierarchyXml.slice(start + HOOKS_MARKER_PREFIX.length);
  const end = rest.search(/["'<\n]/);
  const raw = decodeXmlEntities(end < 0 ? rest : rest.slice(0, end));
  const [versionRaw, ...fields] = raw.split(';');
  const version = Number.parseInt(versionRaw, 10);
  // Only protocol version 1 is understood. A future version may change field
  // semantics, so treat it as "no marker" — detection degrades to cold resets
  // instead of misreading acks.
  if (version !== 1) return undefined;
  let epoch: number | undefined;
  let nav: number | undefined;
  let urlPrefix = '';
  let boot: string | undefined;
  let writes: number | undefined;
  let remount = false;
  let error: string | undefined;
  for (const field of fields) {
    const eq = field.indexOf('=');
    if (eq < 0) continue;
    const key = field.slice(0, eq).trim();
    const value = field.slice(eq + 1).trim();
    if (key === 'epoch') epoch = Number.parseInt(value, 10);
    else if (key === 'nav') nav = Number.parseInt(value, 10);
    else if (key === 'url') urlPrefix = value;
    else if (key === 'boot' && value) boot = value;
    else if (key === 'writes' && /^\d+$/.test(value)) writes = Number.parseInt(value, 10);
    else if (key === 'remount') remount = value === '1';
    else if (key === 'err' && value) {
      try { error = decodeURIComponent(value); } catch { error = value; }
    }
  }
  if (epoch === undefined || !Number.isFinite(epoch)) return undefined;
  return {
    version, epoch, urlPrefix,
    ...(nav !== undefined && Number.isFinite(nav) ? { nav } : {}),
    ...(boot ? { boot } : {}),
    ...(writes !== undefined ? { writes } : {}),
    ...(remount ? { remount } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * The warning a test gets when it fails after a warm in-app reset in an app
 * whose hooks do not remount it: the reset re-navigated and cleared storage,
 * but screens that stayed mounted kept the previous test's React state, and
 * the failure itself reads as an ordinary locator timeout. Kept under 500
 * characters: MCP clips each warning line there.
 */
export const KEPT_SCREENS_HINT =
  'This test started after a warm in-app reset, which keeps the app running: a screen that stayed mounted '
  + '(a visited tab, or the screen the reset landed on) still had the previous test\'s React state. '
  + 'If the screen showed an earlier test\'s data, update @tapsmith/react-native to the same version as Tapsmith and wrap your root '
  + 'navigator in <TapsmithTestHooks>, so every reset remounts the app: '
  + 'https://tapsmith.dev/guides/warm-reset/#what-a-warm-reset-does-not-clear';

/**
 * The warning a failed test gets when it failed the way a leftover screen,
 * keyboard or state fails (an element not found, covered by the keyboard,
 * off-screen) and an earlier test in the same file ran since the app was last
 * reset: with the default per-file reset the app is where that test left it,
 * and the failure reads as a plain locator miss. Kept under 500 characters:
 * MCP clips each warning line there.
 */
export const SAME_FILE_STATE_HINT =
  "An earlier test in this file ran since the app was last reset (appResetScope is 'file', the default), "
  + 'so this test may have started on the screen, keyboard or state that test left. '
  + "If so, add test.use({ appResetScope: 'test' }) to this file or describe to reset before every test: "
  + 'https://tapsmith.dev/guides/writing-tests/#test-isolation';

const LEFTOVER_STATE_FAILURE = /was not found after waiting|covered by the keyboard|may be off-screen|is not visible on screen|to be visible, but it was not|but no element matched|to exist, but it did not|scrollIntoView:/;

/** Whether a failure's message is one a leftover screen, keyboard or state produces ({@link SAME_FILE_STATE_HINT}). */
export function suggestsLeftoverState(message: string): boolean {
  return LEFTOVER_STATE_FAILURE.test(message);
}

/**
 * Whether a scope's reset left any device's app on screens that kept their
 * React state: an in-app reset (the process kept) on a device whose hooks do
 * not remount the app. `undefined` when no reset ran here and no preparation
 * that did says how it left the app (a cold launch, a skipped reset), which
 * says nothing about the app the next test starts on.
 */
export function resetKeptScreens(
  reports: ReadonlyArray<{ report: AppResetReport; capabilities?: ResetCapabilities }>,
): boolean | undefined {
  // A reset satisfied by a preparation that ran warm (UI mode's background
  // preparation) left the app as that preparation did.
  const inApp = ({ report }: { report: AppResetReport }): boolean | undefined =>
    report.origin === 'inline' ? report.inAppReset === true
      : report.origin === 'prepared' ? report.satisfiedBy?.inAppReset
        : undefined;
  const known = reports.filter((r) => inApp(r) !== undefined);
  if (known.length === 0) return undefined;
  return known.some((r) => inApp(r) === true && r.capabilities?.hooksRemount !== true);
}
