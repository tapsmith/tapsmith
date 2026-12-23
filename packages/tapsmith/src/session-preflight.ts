import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_APP_RESET_COLD_EVERY, type TapsmithConfig } from './config.js';
import type { Device } from './device.js';
import { appResetAction, parseHooksMarker, routeDeepLink, satisfies, warmResetTarget, type AppResetPolicy, type AppResetReport, type AppResetStep, type PreparedState, type ResetCapabilities } from './app-reset.js';
import type { AppState, LaunchAppOptions, TapsmithGrpcClient } from './grpc-client.js';
import { blockingDialogOwnersViaAdb, detectBlockingSystemDialog, dismissSystemDialogsViaAdb, formatBlockingDialog, GENERIC_BLOCKING_DIALOG, isSystemDrawnDialog } from './emulator.js';
import { isAbortError } from './abort.js';
import { isTestEndedError } from './attempt-fence.js';
import { withActionProgress, type ActionProgressHandle } from './action-progress.js';
import { appDependsOn, appDependsOnTapsmithHooks } from './init-detect.js';
import { devClientLaunchUrl, devClientScheme, devServerPorts, devServerRouteHint, devServerUrlForDevice, findDevServer, inspectDevBuild, reverseDevServerPort, type DevServerFetch, type HostAdb } from './dev-client.js';
import { devClientScreen, METRO_DEV_CLIENT_DOCS, type DevClientScreen } from './dev-screen.js';
import { systemAlertAnswerCall } from './system-alert-call.js';
import { carryFailureKind, tagFailureKind } from './telemetry.js';

type SessionDevice = Pick<Device, '_sessionLaunches' | 'startAgent' | 'terminateApp' | 'launchApp' | 'restartApp' | 'waitForIdle' | 'currentPackage' | 'getByText' | 'locator' | 'pressBack' | 'clearAppData' | '_restoreAppState' | '_restartApp' | 'openDeepLink' | 'getAppState' | '_resetApp'>
type SessionClient = Pick<TapsmithGrpcClient, 'ping' | 'getUiHierarchy' | 'takeSystemDialogEvents' | 'waitForAppReady'>

export interface SessionPreflightContext {
  label: string
  config: Pick<TapsmithConfig, 'package' | 'activity' | 'platform' | 'resetAppDeepLink' | 'resetAppWaitMs' | 'appReset' | 'appResetColdEvery' | 'device'>
    // Only used to find the app's package.json for the missing-hooks warning
    // (from the config's folder and from the app build's);
    // optional so a context built without a project (unit tests) skips it.
    & Partial<Pick<TapsmithConfig, 'rootDir' | 'apk' | 'app'>>
  device: SessionDevice
  client: SessionClient
  agentApkPath?: string
  agentTestApkPath?: string
  iosXctestrunPath?: string
  /**
   * Device-signed .app bundle path. On physical iOS, the daemon caches this
   * so that `clearAppData` can reinstall the app. Ignored on simulators
   * and Android.
   */
  iosAppPath?: string
  /** ADB serial for this device — enables ADB-level recovery when agent is unavailable */
  deviceSerial?: string
  /**
   * Whether this session wants network tracing. Threaded through to
   * `startAgent` so daemon recovery paths don't spin up the physical-iOS
   * MITM proxy for a basic-track session. Default false is the safe
   * no-op. Callers should compute this once via `isNetworkTracingEnabled`.
   */
  networkTracingEnabled?: boolean
  /**
   * What the running app can offer for resets (in-app hooks detected, …).
   * Filled by {@link probeResetCapabilities} after a launch and refreshed by
   * every reset; the runner resolves `appReset: 'auto'` from it. Mutable on
   * purpose — one context object is shared across a worker's files.
   */
  capabilities?: ResetCapabilities
  /**
   * System dialogs the preflight handled, oldest first, waiting for the runner
   * to attach them to the affected test (a warning for the app under test's
   * own, a trace row for every one) and empty the list. Required so every
   * embedder hands the runner the same list it hands the preflight; shared by
   * reference, like `capabilities`.
   */
  notices: PreflightNotice[]
  /**
   * How many times {@link ensureSessionReady} has (re)launched the app this
   * session. One object per device session, shared by reference like
   * `notices`: the runner reads it around an embedder's own readiness check
   * (`beforeEachTest`), which knows nothing of the start route, to see whether
   * that check took the app off the route the reset just delivered. `at` is
   * when the last of them was.
   */
  relaunches: { count: number; at?: number }
  /**
   * Set when an in-app reset the hooks acknowledged has just left the app on
   * the screen it rendered, and nothing has acted on the app since: the next
   * {@link ensureSessionReady} skips its Android idle settle, and clears the
   * flag whatever it does. The hooks bump the epoch in the same
   * commit that remounts the app, so that screen is already rendered, and an
   * idle wait could only run to its cap on a screen that animates. Set just
   * before the check that should skip, never left set across other work. One
   * object per device session, shared by reference like `relaunches`.
   */
  freshInAppReset: { pending: boolean }
}

/** A system dialog the preflight or the agent dealt with (an Android ANR/crash
 *  dialog, an iOS leftover "Open in" prompt), or a session-level finding
 *  about the app. */
export interface PreflightNotice {
  /** `app-dialog`: the app under test's own, or one whose owner could not be
   *  read (dismissed, session recovered; its test gets a warning).
   *  `foreign-dialog`: another package's, or iOS SpringBoard's (dismissed;
   *  trace row only).
   *  `hooks-missing`: `@tapsmith/react-native` is installed but its hooks
   *  never showed up (its test gets a warning; no trace row).
   *  `app-reinstalled`: a long-lived session reinstalled a rebuilt app before
   *  the run (its test gets a warning; the reset row shows the relaunch).
   *  `expo-go`: the config's app is Expo Go, which opens its own home screen,
   *  not the user's project (its test gets a warning; no trace row). */
  kind: 'app-dialog' | 'foreign-dialog' | 'hooks-missing' | 'app-reinstalled' | 'expo-go'
  /** The dialog's title, e.g. `Pixel Launcher isn't responding`. */
  title: string
  /** Owning process, when dumpsys named exactly one (or it is the app's). */
  owner?: string
  /** One line for the test result and the trace row. */
  message: string
  /** When it was handled (ms since epoch). */
  timestamp: number
}

/** The iOS agent's event kind for a leftover "Open in “App”?" prompt it cancelled. */
const OPEN_IN_PROMPT_KIND = 'open-in-prompt';
/** The iOS agent's event kind for an alert it answered at a test boundary. */
const LEFTOVER_ALERT_KIND = 'leftover-alert';

/** Deadline for taking the agent's answered dialogs at the end of a test: a
 *  queue read on the device, so anything slower is a wedged agent, and the
 *  report must not hold the test's end for it. */
const ANSWERED_DIALOGS_DEADLINE_MS = 3_000;
/** The same on iOS, where the agent first answers any alert still up: each
 *  press waits up to 2 s for the alert to close and 0.7 s for a queued one,
 *  for at most three alerts. */
const LEFTOVER_ALERTS_DEADLINE_MS = 15_000;

/**
 * Where {@link collectAnsweredSystemDialogs} is called: both are boundaries
 * at which an alert still up cannot belong to the test about to run, so the
 * iOS agent answers it. `test-end`: a test attempt has just ended (its
 * failure screenshot already taken). `reset-start`: a declared app reset is
 * about to begin, before any of its steps can launch the app — the first
 * thing a run, a file or UI mode's background preparation does.
 */
export type DialogBoundary = 'test-end' | 'reset-start';

/**
 * Take the system dialogs the agent answered on its own and add them to
 * {@link SessionPreflightContext.notices}, so the runner reports them like the
 * preflight's: a trace row for each, and a warning on the test for the app
 * under test's own ANR (a finding, not noise). On Android these are ANR /
 * crash dialogs answered during a test, or a lookup or tap outside one.
 *
 * On iOS the agent first answers any SpringBoard alert still up, since at
 * `boundary` it is a leftover: a permission prompt a test raised and never
 * answered otherwise covers the app for every later test and run, even after
 * the app is uninstalled. It presses an allow-style button, never a denial
 * (iOS asks once per bundle id), and leaves up an alert with no such button.
 * Never in the middle of a test: an alert up then is the test's. Those, and
 * a leftover "Open in “App”?" prompt the agent cancelled before launching the
 * app, also get an info line, since they explain what was wrong with the
 * device. Best effort: an agent that cannot say (an older one, a dead
 * session) adds nothing, and the test's own outcome stands.
 */
export async function collectAnsweredSystemDialogs(ctx: SessionPreflightContext, boundary: DialogBoundary): Promise<void> {
  const ios = ctx.config.platform === 'ios';
  let events;
  try {
    ({ events } = await ctx.client.takeSystemDialogEvents(
      ios ? LEFTOVER_ALERTS_DEADLINE_MS : ANSWERED_DIALOGS_DEADLINE_MS,
      // At a boundary on both: iOS answers a leftover alert, and either
      // closes a notification list a test left open (PILOT-1632).
      { answerLeftoverAlerts: true },
    ));
  } catch {
    return;
  }
  for (const event of events ?? []) {
    const title = event.title || GENERIC_BLOCKING_DIALOG;
    const owner = event.owner || undefined;
    const timestamp = Number(event.timestampMs) || Date.now();
    if (event.kind === OPEN_IN_PROMPT_KIND) {
      const message = `A system alert left on the device, "${title}", was covering the app; `
        + `Tapsmith pressed ${event.button} before using the app. Something outside the test opened a link to the app `
        + '(npx expo run:ios does when it finishes).';
      ctx.notices.push({ kind: 'foreign-dialog', title, owner, message, timestamp });
      process.stderr.write(`[tapsmith] ${message}\n`);
      continue;
    }
    if (event.kind === LEFTOVER_ALERT_KIND) {
      const message = boundary === 'test-end'
        ? `A system alert was still up when the test ended: "${title}". `
          + `Tapsmith pressed ${event.button}, so it does not cover the app in the next test. `
          + 'A test that raises an alert should answer it before it ends, with '
          + `${systemAlertAnswerCall([event.button])}.`
        : `A system alert left on the device, "${title}", was covering the app; `
          + `Tapsmith pressed ${event.button} before resetting the app. An earlier test or run raised it and never answered it.`;
      ctx.notices.push({ kind: 'foreign-dialog', title, owner, message, timestamp });
      process.stderr.write(`[tapsmith] ${message}\n`);
      continue;
    }
    ctx.notices.push(event.ownedByTarget
      ? {
        kind: 'app-dialog',
        title,
        owner,
        message: `The app under test (${owner ?? ctx.config.package}) stopped responding and showed "${title}"; `
          + `Tapsmith pressed ${event.button}. Check the app's logs (adb logcat) for what blocked its main thread.`,
        timestamp,
      }
      : {
        kind: 'foreign-dialog',
        title,
        owner,
        message: `A system dialog from another app came up: ${formatBlockingDialog(title, owner)}. `
          + `Tapsmith pressed ${event.button}.`,
        timestamp,
      });
  }
}

/**
 * Look at the app's accessibility tree once and record whether it advertises
 * `@tapsmith/react-native` reset hooks. Cheap (one hierarchy fetch) and
 * best-effort: a failure leaves the capabilities unchanged.
 */
export async function probeResetCapabilities(
  ctx: SessionPreflightContext,
  options: { pollMs?: number } = {},
): Promise<ResetCapabilities> {
  // Mutate in place: embedders share one capabilities object between the
  // context and the runner options, so a replacement would leave the runner
  // looking at a stale copy (and never switch to per-test warm resets).
  const caps: ResetCapabilities = (ctx.capabilities ??= {});
  const deadline = Date.now() + (options.pollMs ?? HOOKS_PROBE_POLL_MS);
  let readWithoutMarker = false;
  // Consecutive reads that showed the app's own rendered UI and no marker,
  // and whether the project may stop on them (decided on first need).
  let renderedWithoutMarker = 0;
  let mayStopEarly: boolean | undefined;
  for (;;) {
    const read = await readHooksMarkerAndContent(ctx);
    if (read?.seen) {
      caps.hooksDetected = true;
      delete caps.hooksBehindPrompt;
      return caps;
    }
    // A system permission prompt hides the app's nodes, marker included, and
    // only the test will answer it: looking again until the budget runs out
    // sees the same prompt (PILOT-1569). Nor do the reads before it count:
    // they were launch frames from before the app raised it. The next reset
    // looks at the screen the test leaves instead (executeAppReset).
    if (read?.prompt) {
      caps.hooksBehindPrompt = true;
      return caps;
    }
    if (read) {
      readWithoutMarker = true;
      delete caps.hooksBehindPrompt;
    }
    // A session that already knows the answer has nothing to wait for. One
    // that has never seen the marker keeps looking for the budget: right
    // after a cold launch the first non-empty hierarchy can be the native
    // splash, before the React root (and the marker) has mounted, and a
    // single-shot miss there would pin every file of a sequential run to
    // clear resets with nothing to upgrade it.
    if (caps.hooksDetected !== undefined || Date.now() + HOOKS_PROBE_POLL_INTERVAL_MS > deadline) break;
    // Unless the app has rendered its own UI, twice in a row, without the
    // marker, and the project does not depend on @tapsmith/react-native: the
    // marker mounts with the React root, so there is nothing left to wait
    // for, and an app without the hooks (most apps) paid the whole budget
    // at every session start. A project that depends on the package keeps
    // the budget: its app could render before the component that mounts it.
    renderedWithoutMarker = read?.rendered ? renderedWithoutMarker + 1 : 0;
    if (renderedWithoutMarker >= HOOKS_PROBE_RENDERED_READS && (mayStopEarly ??= projectWithoutHooks(ctx.config))) break;
    await delay(HOOKS_PROBE_POLL_INTERVAL_MS);
  }
  // Sticky: hooks compiled into the app do not vanish mid-session. A probe
  // that misses the marker (mid-transition screen, keyboard, a slow dump
  // under load) must not demote the policy from warm — that silently
  // downgraded whole files to clear resets on loaded CI runners. Only a
  // session that never saw the marker records false, and only on the
  // strength of a hierarchy it actually read: a run of failed reads leaves
  // the question open for the next probe.
  if (readWithoutMarker) caps.hooksDetected ??= false;
  return caps;
}

/**
 * One look at the hierarchy for a usable hooks marker: `true` seen, `false` a
 * hierarchy read without one, `undefined` no read of the app: the read failed
 * (threw; with `strict`, also an error response with no hierarchy), or, on
 * Android, the dump holds none of the app's nodes (another app or the
 * launcher in front, or a permission prompt hiding the app) — which neither
 * confirms nor rules out the hooks.
 */
async function readHooksMarker(ctx: SessionPreflightContext, options: { strict?: boolean } = {}): Promise<boolean | undefined> {
  try {
    const h = await ctx.client.getUiHierarchy();
    // The daemon answers a failed dump with an error and no hierarchy rather
    // than throwing. Strict callers (the missing-hooks check) count that as
    // no read; on Android so does every caller, since such a dump holds none
    // of the app's nodes. A session left without an answer is re-read after
    // its next clear (executeAppReset), not upgraded through a recorded `false`.
    if (options.strict && (h.errorMessage || !h.hierarchyXml)) return undefined;
    if (androidDumpMissesApp(ctx, h.hierarchyXml)) return undefined;
    const marker = parseHooksMarker(h.hierarchyXml);
    if (!marker?.urlPrefix) return false;
    recordMarkerCapabilities(ctx, marker);
    return true;
  } catch {
    return undefined;
  }
}

/** What a usable hooks marker tells the session about the app's build. */
function recordMarkerCapabilities(ctx: SessionPreflightContext, marker: NonNullable<ReturnType<typeof parseHooksMarker>>): void {
  const caps = (ctx.capabilities ??= {});
  caps.hooksUrlPrefix = marker.urlPrefix;
  if (marker.remount) caps.hooksRemount = true;
  else delete caps.hooksRemount;
}

/**
 * {@link readHooksMarker} for the probe, with whether the read showed the
 * app's own rendered UI (`rendered`); undefined when it was no read of the
 * app (as there), except that a permission prompt hiding the app comes back
 * as `prompt`.
 */
async function readHooksMarkerAndContent(ctx: SessionPreflightContext): Promise<{ seen: boolean; rendered: boolean; prompt: boolean } | undefined> {
  let xml: string;
  try {
    xml = (await ctx.client.getUiHierarchy()).hierarchyXml ?? '';
  } catch {
    return undefined;
  }
  if (androidDumpMissesApp(ctx, xml)) {
    return androidPermissionPromptShowing(xml) ? { seen: false, rendered: false, prompt: true } : undefined;
  }
  const marker = parseHooksMarker(xml);
  if (marker?.urlPrefix) recordMarkerCapabilities(ctx, marker);
  const rendered = ctx.config.platform === 'ios'
    ? iosHierarchyHasRenderedContent(xml)
    : !!ctx.config.package && androidHierarchyHasRenderedContent(xml, ctx.config.package);
  return { seen: !!marker && marker.urlPrefix.length > 0, rendered, prompt: false };
}

/**
 * Android: the dump holds none of the configured app's nodes, so it says
 * nothing about the app's hooks. Another app or the launcher is in front (a
 * session adopted before the app was launched, a test that ended elsewhere),
 * a permission prompt hides the app, or the dump failed. Its marker, if it
 * has one, is another app's. iOS dumps only the app under test.
 */
function androidDumpMissesApp(ctx: SessionPreflightContext, hierarchyXml: string): boolean {
  const pkg = ctx.config.package;
  return ctx.config.platform !== 'ios' && !!pkg && !hierarchyContainsPackage(hierarchyXml, pkg);
}

/**
 * True when the iOS hierarchy has an element of the app, other than the
 * application node itself (which carries the app's name from launch on),
 * with a label or an identifier: the app has drawn real UI. Keyboard subtrees
 * (`tapsmith-non-app`) and iOS 27's empty toolbar host do not count.
 */
function iosHierarchyHasRenderedContent(hierarchyXml: string): boolean {
  let nonAppDepth = 0;
  for (const [tag] of hierarchyXml.matchAll(/<\/?XCUIElementType\w+\b[^>]*>/g)) {
    const closing = tag.startsWith('</');
    const selfClosing = tag.endsWith('/>');
    if (nonAppDepth > 0) {
      if (closing) nonAppDepth--;
      else if (!selfClosing) nonAppDepth++;
      continue;
    }
    if (closing) continue;
    if (tag.includes('tapsmith-non-app="true"')) {
      if (!selfClosing) nonAppDepth = 1;
      continue;
    }
    if (tag.startsWith('<XCUIElementTypeApplication')) continue;
    // iOS 27's empty toolbar host carries "Toolbar" before the app has drawn
    // anything (non-app-nodes.ts isEmptyBarHostNode).
    if (tag.includes('tapsmith-empty-bar-host="true"')) continue;
    // Expo's splash screen, still up while the bundle loads.
    if (tag.includes('identifier="SplashScreenLogo"')) continue;
    if (/\blabel="[^"]+"/.test(tag) || /\bidentifier="[^"]+"/.test(tag)) return true;
  }
  return false;
}

/**
 * Whether the project's package.json lookup finds no `@tapsmith/react-native`
 * dependency. False when it finds one, and when there is no `rootDir` to look
 * from. A lookup that finds no package.json at all also reads as true: a
 * hooked app tested from outside its repo then stops early, and its first
 * resets are clear ones until a clear reset's re-read sees the marker.
 */
function projectWithoutHooks(config: SessionPreflightContext['config']): boolean {
  if (!config.rootDir) return false;
  return !appUsesTapsmithHooks({ rootDir: config.rootDir, apk: config.apk, app: config.app });
}

/**
 * Whether the app under test depends on `@tapsmith/react-native`, looking up
 * from the config's folder and from the app build's (`apk`/`app`, relative to
 * `rootDir`): in a monorepo the config often sits outside the app's folder,
 * but the build lives inside it.
 */
function appUsesTapsmithHooks(config: Pick<TapsmithConfig, 'rootDir' | 'apk' | 'app'>): boolean {
  return projectFolders(config).some((dir) => appDependsOnTapsmithHooks(dir));
}

/** Where to look up from for the app's package.json: the config's folder and the build's. */
function projectFolders(config: Pick<TapsmithConfig, 'rootDir' | 'apk' | 'app'>): string[] {
  const builds = [config.apk, config.app].filter((p): p is string => !!p);
  return [config.rootDir, ...builds.map((p) => path.dirname(path.resolve(config.rootDir, p)))];
}

/**
 * Run {@link checkMissingHooks} when `appReset: 'auto'` resolves to clear
 * because no marker has been seen (and no `resetAppDeepLink` makes it warm):
 * after the startup launch, after a child process adopts a session (a
 * single-file session never reaches an inline reset — the launch satisfies
 * its first one), and after each clear reset until the session is checked.
 */
export async function checkMissingResetHooks(ctx: SessionPreflightContext, pollMs: number = HOOKS_PROBE_POLL_MS): Promise<void> {
  if ((ctx.config.appReset ?? 'auto') !== 'auto' || ctx.config.resetAppDeepLink) return;
  if (ctx.capabilities?.hooksDetected !== false) return;
  await checkMissingHooks(ctx, ctx.capabilities, pollMs);
}

/**
 * Sessions already checked for the missing-hooks warning, keyed by their
 * shared capabilities object: the runner hands {@link executeAppReset} a
 * fresh spread of the session context on every reset, so a flag on the
 * context itself would not survive to the next one.
 */
const missingHooksChecked = new WeakSet<ResetCapabilities>();

/**
 * Once per session, after the startup probe or a clear reset's re-read found
 * no hooks marker: if the app depends on `@tapsmith/react-native`, look again
 * for the probe budget (a slow first mount, or a re-read that landed on a
 * splash before the React root mounted), and if a real hierarchy still has no marker,
 * leave a notice the runner attaches to the next test result as a warning —
 * the one channel every run path, UI mode and MCP included, shows. Almost
 * always a Release build with the hooks off: Expo inlines `EXPO_PUBLIC_*` only
 * in app code, never inside node_modules, so the package cannot read the flag.
 */
async function checkMissingHooks(ctx: SessionPreflightContext, caps: ResetCapabilities, pollMs: number): Promise<void> {
  if (missingHooksChecked.has(caps) || !ctx.config.rootDir) return;
  missingHooksChecked.add(caps);
  if (!appUsesTapsmithHooks({ rootDir: ctx.config.rootDir, apk: ctx.config.apk, app: ctx.config.app })) return;
  const deadline = Date.now() + pollMs;
  let read = false;
  for (;;) {
    const seen = await readHooksMarker(ctx, { strict: true });
    if (seen) {
      caps.hooksDetected = true;
      return;
    }
    if (seen === false) read = true;
    if (Date.now() + HOOKS_PROBE_POLL_INTERVAL_MS > deadline) break;
    await delay(HOOKS_PROBE_POLL_INTERVAL_MS);
  }
  if (!read) {
    // Nothing was actually read: no evidence either way, so ask again next reset.
    missingHooksChecked.delete(caps);
    return;
  }
  ctx.notices.push({
    kind: 'hooks-missing',
    title: '@tapsmith/react-native hooks not found',
    // Kept under 500 characters: MCP clips each warning line there.
    message: '@tapsmith/react-native is installed, but its reset hooks never showed up, so resets clear app data (5-10 s) '
      + 'instead of resetting in-app (~1 s). In a Release build the app must pass `enabled` itself, because Expo does not inline '
      + 'EXPO_PUBLIC_* inside node_modules: `enabled={__DEV__ || process.env.EXPO_PUBLIC_TAPSMITH_HOOKS === "1"}`, built with '
      + 'EXPO_PUBLIC_TAPSMITH_HOOKS=1 (bare React Native: your own flag). No hooks intended? Set `appReset: \'clear\'`. '
      + 'https://tapsmith.dev/guides/warm-reset/',
    timestamp: Date.now(),
  });
}

/** Expo Go's app id: `host.exp.exponent` on Android, `host.exp.Exponent` on iOS. */
export function isExpoGo(pkg: string | undefined): boolean {
  return /^host\.exp\.exponent$/i.test(pkg ?? '');
}

/** Sessions already told their app is Expo Go, keyed as {@link missingHooksChecked} is. */
const expoGoNoticed = new WeakSet<object>();

/**
 * Once per session, when the config's app is Expo Go: a notice saying it
 * opens its own home screen, not the project, so locators for the user's
 * screens find nothing until the test opens the project, and that a build of
 * the app is the thing to test. Not a refusal: a test that opens its
 * project with an `exp://` link is a working setup.
 */
export function checkExpoGo(ctx: Pick<SessionPreflightContext, 'config' | 'notices' | 'capabilities'>): void {
  const pkg = ctx.config.package;
  if (!isExpoGo(pkg)) return;
  const key: object = ctx.capabilities ?? ctx.notices;
  if (expoGoNoticed.has(key)) return;
  expoGoNoticed.add(key);
  const build = ctx.config.platform === 'ios' ? '`app` set to it and `package` to its bundle identifier' : '`apk` set to it and `package` to its applicationId';
  ctx.notices.push({
    kind: 'expo-go',
    title: 'The app under test is Expo Go',
    // Kept under 500 characters: MCP clips each warning line there.
    message: `${pkg} is Expo Go, which opens its own home screen, not your project: it runs your JavaScript inside Expo's app, `
      + 'so locators for your screens find nothing until the test opens the project with '
      + 'device.openDeepLink(\'exp://<your computer\'s LAN IP>:8081\'). '
      + `Recommended: test a build of your app instead, with ${build}. https://tapsmith.dev/guides/react-native/#expo-go`,
    timestamp: Date.now(),
  });
}

/** Marker poll cadence inside {@link probeResetCapabilities}. */
const HOOKS_PROBE_POLL_INTERVAL_MS = 250;
/**
 * Consecutive reads of rendered UI without the marker after which a project
 * without the hooks stops probing: two, a poll interval apart, so one frame
 * caught mid-launch is not the answer.
 */
const HOOKS_PROBE_RENDERED_READS = 2;
/**
 * How long a probe keeps looking for the hooks marker before concluding the
 * app has none. Only a session that has never seen the marker polls, so the
 * budget is paid once per session (per embedder process), and only by apps
 * without the hooks; an app with them answers on the first read.
 */
const HOOKS_PROBE_POLL_MS = 3_000;

export interface EnsureSessionReadyOptions {
  onRecovery?: (error: unknown) => void
  /**
   * Called whenever the check (re)launches the app — an inline relaunch of an
   * app that was no longer in front, or a session recovery. The app is then on
   * its launch screen, whatever screen it was left on.
   */
  onRelaunch?: () => void
  /**
   * Delay (ms) before recovery attempt N (the last entry is reused when
   * attempts exceed the list). Defaults to {@link DEFAULT_RETRY_BACKOFF_MS};
   * overridable so unit tests don't sleep for real.
   */
  retryBackoffMs?: number[]
  /**
   * Overrides for the iOS foreground probe's timing, defaulting to
   * {@link IOS_FOREGROUND_PROBE_BUDGET_MS} and
   * {@link IOS_FOREGROUND_PROBE_DEADLINE_MS}. Overridable so unit tests can
   * drive the retry ladder without burning the real budget.
   */
  iosForegroundProbe?: Partial<IosForegroundProbeTiming>
}

/**
 * Probe timing for one ladder rung of {@link ensureSessionReady}.
 *
 * A rung is clamped to a single deadline only when the previous rung already
 * spent a whole probe budget AND the `recoverSession` between them completed.
 * Nothing outside `ensureSessionReady` bounds preflight time, so without the
 * clamp a wedged agent would cost `maxAttempts x budget` (~90s) per preflight.
 *
 * Both conditions matter. A rung whose predecessor died at `ping` (probe never
 * ran) follows a terminate + launch, when `getAppState` is slowest, so it keeps
 * the full budget. A rung whose recovery THREW restarted nothing, so clamping it
 * would reintroduce the single-shot behaviour this change removes.
 */
function probeTimingForAttempt(
  clamp: boolean,
  overrides: Partial<IosForegroundProbeTiming> = {},
): Partial<IosForegroundProbeTiming> {
  if (!clamp) return overrides;
  const attemptDeadlineMs = overrides.attemptDeadlineMs ?? IOS_FOREGROUND_PROBE_DEADLINE_MS;
  return { ...overrides, budgetMs: Math.min(overrides.budgetMs ?? Infinity, attemptDeadlineMs) };
}

/** Thrown when the probe spent its whole budget without the agent answering,
 *  so the ladder can tell "already gave this agent a full budget" from "the
 *  probe never ran". */
class ProbeBudgetExhaustedError extends Error {}

/** Running total of probe time across one ladder. Each probe measures only its
 *  own run and the annotation is cleared per rung, so without this a ladder
 *  that burned 30s, recovered and then answered instantly would report
 *  `foreground probe 0.2s` and hide where the time went. */
interface ProbeLatencyTally { totalMs: number; probes: number }

/** Resolved timing for one {@link probeIosForegroundState} run. */
interface IosForegroundProbeTiming {
  /** Total wall-clock the probe may spend across attempts. */
  budgetMs: number
  /** gRPC deadline for a single attempt. */
  attemptDeadlineMs: number
  /** Pause between attempts; see {@link IOS_FOREGROUND_PROBE_RETRY_DELAY_MS}. */
  retryDelayMs: number
}

/** @internal — exported for unit testing.
 *  Another package's system dialog that kept coming back past the dismissal
 *  budget. Terminal for {@link ensureSessionReady}: a recovery round cannot
 *  clear a dialog the inline dismissals could not, and costs an agent restart. */
export class BlockingDialogError extends Error {
  constructor(message?: string) {
    super(message);
    tagFailureKind(this, 'dialog');
  }
}

/** @internal — exported for unit testing.
 *  A dialog that is (or may be) the app under test's own: its ANR or crash
 *  dialog, or one whose owner could not be read. Not handled inline, and not
 *  terminal: {@link ensureSessionReady}'s recovery clears it, relaunches the
 *  app and reports the recovery, which is what makes a before-test preflight
 *  retry the file. */
export class AppUnderTestDialogError extends Error {
  constructor(message?: string) {
    super(message);
    tagFailureKind(this, 'dialog');
  }
}

/** Dismissals of blocking system dialogs within one
 *  {@link ensureSessionReady} call, so a dialog that keeps coming back ends
 *  the preflight instead of spinning. */
interface BlockingDialogTally {
  dismissals: number
  /** Times each dialog title has been dismissed, for the final message. */
  seen: Map<string, number>
}

const DEFAULT_READY_TIMEOUT_MS = 5_000;
/**
 * Settle budget for the Android readiness check's idle wait. The check runs
 * before every test, and on a screen that never goes idle (a looping
 * animation, a spinner) the agent's idle wait holds for the whole budget — so
 * this is per-test overhead, not a ceiling that is rarely reached (PILOT-509).
 * Readiness itself is established by the hierarchy polls that follow. Skipped
 * right after an acknowledged in-app reset (`freshInAppReset`, PILOT-1554).
 */
const READY_SETTLE_IDLE_MS = 1_000;
const DEFAULT_MAX_ATTEMPTS = 3;
/**
 * Backoff before each recovery attempt. A transient agent-connection drop
 * (PILOT-282) takes a few seconds to clear, and the recovery RPCs themselves
 * can hit the same blip — immediate retries land inside the same window and
 * burn every layer's budget in milliseconds, failing the test at 0ms while an
 * interactive (UI-mode/MCP) session recovers from the identical drop simply
 * because the operator's next command arrives seconds later. This backoff
 * gives test runs the same wall-clock tolerance.
 */
const DEFAULT_RETRY_BACKOFF_MS = [1_000, 2_000];
/** Time to wait for UIAutomator2 to produce a non-empty hierarchy on cold start. */
const HIERARCHY_READY_TIMEOUT_MS = 10_000;
/** Time to wait for the *configured app's* nodes to appear in the Android
 *  hierarchy after a launch. Deliberately much larger than
 *  {@link HIERARCHY_READY_TIMEOUT_MS}: that one only asks UIAutomator2 for any
 *  dump at all, while this one waits for a cold RN launch to actually paint.
 *  On an oversubscribed CI runner the app process can start, run its JS bundle
 *  and still have no drawn window for tens of seconds — and a system ANR
 *  dialog from an unrelated package (Google Play services on a thrashing
 *  emulator) can own the screen for minutes before it does. This check sits
 *  outside `ensureSessionReady`'s retry envelope on the startup launch, so a
 *  single timeout kills the whole shard before one test runs; err on the side
 *  of patience, exactly as {@link IOS_APP_READY_TIMEOUT_MS} does. The poll
 *  returns the instant the app appears, so a healthy launch pays nothing.
 *
 *  NOTE: this sits INSIDE `ensureSessionReady`'s attempt loop, so a genuinely
 *  broken app costs up to DEFAULT_MAX_ATTEMPTS x this before the session is
 *  declared dead. That is the deliberate trade: a slow launch must not fail,
 *  and a broken one has a whole shard's worth of time to spare anyway. */
const ANDROID_APP_HIERARCHY_TIMEOUT_MS = 60_000;
/** Time to wait for a cold-launched iOS app to render a non-empty accessibility
 *  hierarchy. A first RN launch on a loaded CI runner (right after the agent's
 *  xcodebuild warmup) can take well over 30s to paint — observed when the app
 *  cold-starts at the tail of a 60s+ xcodebuild warmup on a pegged runner. The
 *  poll returns as soon as the hierarchy appears, so the generous ceiling costs
 *  nothing when healthy. This check runs once per file-level launch and sits
 *  outside `ensureSessionReady`'s retry envelope — a single timeout here kills
 *  the whole shard at setup, so err on the side of patience. */
const IOS_APP_READY_TIMEOUT_MS = 90_000;
/** Per-poll RPC deadline inside {@link waitForIosAppReady}. Without it, one
 *  snapshot call wedged on a busy simulator inherits the 60s client default
 *  and eats most of the readiness budget in a single sample. */
const IOS_APP_READY_POLL_DEADLINE_MS = 5_000;
/** How long the readiness poll tolerates a non-foreground app before its
 *  one-shot relaunch. Covers an app that crashed mid-launch or lost the
 *  foreground to SpringBoard on a slow runner. */
const IOS_APP_READY_RELAUNCH_AFTER_MS = 20_000;
/** Per-attempt gRPC deadline for the iOS foreground probe in
 *  {@link verifySession}. The XCUITest agent drains commands one at a time, so
 *  at a test boundary `getAppState` queues behind the previous test's last
 *  hierarchy dump. On a loaded macOS CI runner that alone costs 5-10s, so the
 *  old fixed 10s deadline sat right on the cliff (PILOT-350). Must stay under
 *  the daemon's own 30s agent timeout so the error we surface is ours. */
const IOS_FOREGROUND_PROBE_DEADLINE_MS = 12_000;
/** Pause between probe attempts. Must not be zero: a timeout-shaped error that
 *  rejects faster than its deadline would otherwise turn the loop into a hot
 *  spin of RPCs and stderr lines. */
const IOS_FOREGROUND_PROBE_RETRY_DELAY_MS = 500;
/** Total budget for the foreground probe across attempts. A slow-but-answering
 *  agent is not a dead one; the recovery it would otherwise trigger costs
 *  25-47s and destroys beforeAll state.
 *
 *  INVARIANT: an attempt is only admitted while a full deadline still fits, so
 *  the budget must cover `n * (DEADLINE_MS + RETRY_DELAY_MS)` plus slack for a
 *  late-firing Node timer on a pegged runner. 30s / 12s / 0.5s gives two
 *  attempts with ~5.5s of lag tolerance; trimming toward 2x the deadline
 *  silently degrades the probe back to single-shot. */
const IOS_FOREGROUND_PROBE_BUDGET_MS = 30_000;
/** Error signatures meaning "the agent did not answer in time", the only ones
 *  retried inside the budget. Transport failures (`14 UNAVAILABLE`, dropped
 *  socket) still escalate to recovery immediately, as #68 intended. A daemon
 *  that is alive but wedged also answers `DEADLINE_EXCEEDED`, so the budget
 *  bounds that case too. `Agent command timed out` is the daemon's 30s timeout,
 *  unreachable while the per-attempt deadline is shorter; kept as defence. */
const AGENT_SLOW_SIGNATURES = ['DEADLINE_EXCEEDED', 'Agent command timed out'];
const HIERARCHY_POLL_INTERVAL_MS = 500;
/** How long a (re)launched app gets to render its first content before we
 * proceed anyway (see {@link waitForRenderedContent}). */
const APP_RENDER_READY_TIMEOUT_MS = 10_000;
/** How much longer than its budget the `waitForAppReady` RPC may take: the
 *  daemon answers at the end of the budget at the latest, plus its own agent
 *  round-trip slack. */
const APP_READY_RPC_SLACK_MS = 5_000;
const DEFAULT_SOFT_RESET_WAIT_MS = 750;
/**
 * Buttons that dismiss a system ANR/crash dialog, in the order we prefer them.
 * "Wait" before "Close app" so an app that is merely slow gets to finish
 * launching rather than being killed out from under the session.
 */
const SYSTEM_DIALOG_DISMISS_LABELS = ['Not Now', 'Wait', 'Close app', 'OK'] as const;

/** Dismissal rounds. Clearing one dialog often reveals the next (a thrashing
 *  emulator queues several), but the count is bounded so a dialog that keeps
 *  reappearing fails fast instead of spinning. */
const SYSTEM_DIALOG_DISMISS_ROUNDS = 4;

/** Blocking-dialog dismissals one {@link ensureSessionReady} call may make
 *  before it fails. A launcher that re-ANRs after each one would otherwise
 *  hold the preflight until its deadline; a thrashing emulator queueing a few
 *  distinct dialogs (GMS, then the launcher) still fits. */
const MAX_BLOCKING_DIALOG_DISMISSALS = 4;


export async function ensureSessionReady(
  ctx: SessionPreflightContext,
  phase: string,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  options: EnsureSessionReadyOptions = {},
): Promise<void> {
  // A relaunch here (the app was found in the background, or recovered) can
  // put a development build on its dev launcher: connect it once the session
  // is ready, as every other launch the session layer makes does.
  let launchedAt: number | undefined;
  const onRelaunch = (): void => {
    launchedAt = Date.now();
    ctx.relaunches.count++;
    ctx.relaunches.at = launchedAt;
    options.onRelaunch?.();
  };
  // Taken now, so a check that fails part-way never leaves it set.
  const skipIdleSettle = ctx.freshInAppReset.pending;
  ctx.freshInAppReset.pending = false;
  await ensureSessionReadyInner(ctx, phase, maxAttempts, options, onRelaunch, skipIdleSettle);
  if (launchedAt !== undefined) await connectDevClient(ctx, { launchedAt });
}

/**
 * {@link ensureSessionReady}, resolving to when it relaunched the app, if it
 * did: a look at the screen after it then measures its wait for a blank build
 * from that launch, not from now.
 */
async function ensureSessionReadyRelaunchedAt(
  ctx: SessionPreflightContext,
  phase: string,
  maxAttempts?: number,
  options?: EnsureSessionReadyOptions,
): Promise<number | undefined> {
  const before = ctx.relaunches.count;
  await ensureSessionReady(ctx, phase, maxAttempts, options);
  return ctx.relaunches.count === before ? undefined : ctx.relaunches.at;
}

async function ensureSessionReadyInner(
  ctx: SessionPreflightContext,
  phase: string,
  maxAttempts: number,
  options: EnsureSessionReadyOptions,
  onRelaunch: () => void,
  skipIdleSettle: boolean,
): Promise<void> {
  return withActionProgress('sessionReady', ctx.config.package, async (progress) => {
    let lastError: unknown;
    // Whether the recovery before THIS rung completed. Drives the probe's
    // budget clamp — see {@link probeTimingForAttempt}.
    let recovered = false;
    // Whether the previous rung's probe burned a whole budget (as opposed to
    // never running, or dying on a transport error). Together with `recovered`
    // this is what makes the clamp's premise true — see
    // {@link probeTimingForAttempt}.
    let budgetSpent = false;
    const tally: ProbeLatencyTally = { totalMs: 0, probes: 0 };
    const dialogs: BlockingDialogTally = { dismissals: 0, seen: new Map() };
    const backoff = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // Drop any annotation the previous attempt left: this attempt may fail
        // before it reaches the probe (a rejected `ping`, a disconnected
        // agent), and a stale detail would then describe the wrong attempt on
        // the end event.
        progress.setDetail(undefined);
        // Only the first attempt: a recovery relaunched the app.
        await verifySession(ctx, progress, probeTimingForAttempt(recovered && budgetSpent, options.iosForegroundProbe), tally, dialogs, onRelaunch, skipIdleSettle && attempt === 1);
        return;
      } catch (err) {
        lastError = err;
        budgetSpent = err instanceof ProbeBudgetExhaustedError;
        if (attempt === maxAttempts || err instanceof BlockingDialogError) break;
        options.onRecovery?.(err);
        // Give a transient agent-connection drop time to clear before
        // recovering — the recovery RPCs go over the same channel and an
        // immediate retry lands inside the same drop window (PILOT-282).
        await delay(backoff[attempt - 1] ?? backoff.at(-1) ?? 0);
        try {
          // Before the call: a recovery that fails part-way may already have
          // relaunched the app.
          onRelaunch();
          await recoverSession(ctx);
          recovered = true;
        } catch (recoveryErr) {
          recovered = false;
          // The recovery RPC can hit the same transient agent/ADB transport
          // blip that caused verification to fail. If the caller allowed more
          // attempts, loop back and probe the session again before giving up.
          lastError = recoveryErr;
          // The reported error is now the recovery's, not the probe's. Drop the
          // probe annotation so the end event does not read as though the probe
          // produced it (same misattribution guarded at rung start).
          progress.setDetail(undefined);
          if (attempt === maxAttempts - 1) break;
        }
      }
    }

    // Keeps the last error's category (a dialog, say) for telemetry; one
    // nothing recognises is the app's session not coming up: app_launch.
    throw carryFailureKind(lastError, new Error(
      `${ctx.label}: session preflight failed during ${phase}: ${formatError(lastError)}`,
    ), 'app_launch');
  });
}

/**
 * Startup / recovery launch. Brings the configured app to a fresh, ready
 * state without any policy involvement:
 *  - `freshInstall`: the app was installed onto a device that did not have
 *    it, so there is no data container to clear — launch and verify only.
 *    A reinstall over an existing bundle (`adb install -r`, `simctl
 *    install`) keeps the data container and must NOT claim this.
 *  - otherwise: hard clear + relaunch (the `clear` action).
 *
 * Between-file and per-test resets are NOT this function's job any more —
 * the runner executes the declared policy via {@link executeAppReset}.
 */
export async function launchConfiguredApp(
  ctx: SessionPreflightContext,
  phase: string,
  options: {
    readinessAttempts?: number
    freshInstall?: boolean
    hooksProbeMs?: number
    /**
     * The app was already cleared (unless `freshInstall`) and launched for
     * this phase, by `startAndroidLaunchEarly` before the agent started:
     * skip straight to the readiness checks.
     */
    appLaunched?: boolean
  } = {},
): Promise<PreparedState> {
  const readinessAttempts = options.readinessAttempts;
  const probe = { pollMs: options.hooksProbeMs ?? HOOKS_PROBE_POLL_MS };
  const started = Date.now();
  // Both paths leave the app in fresh-install state, i.e. they satisfy the
  // `clear` policy — the runner can skip the first file's reset. The
  // `freshInstall` path only holds that promise because the caller vouched
  // that no data container pre-existed.
  const prepared = (): PreparedState => ({
    policy: { mode: 'clear', scope: 'file' },
    preparedAt: Date.now(),
    durationMs: Date.now() - started,
    source: phase,
  });

  if (!ctx.config.package) {
    await ensureSessionReady(ctx, phase, readinessAttempts);
    return prepared();
  }
  if (!options.appLaunched) await reverseMetroPortForBuild(ctx);

  if (options.freshInstall) {
    // Fresh install: there's no state to clear. On Android,
    // explicitly launch the app (iOS auto-launches via the XCUITest agent
    // during startAgent), then go straight to ensuring the session is ready.
    if (ctx.config.platform !== 'ios' && !options.appLaunched) {
      await sessionLaunch(ctx, () => ctx.device.launchApp(ctx.config.package!, launchOptions(ctx.config)));
    }
    const relaunchedAt = await ensureSessionReadyRelaunchedAt(ctx, phase, readinessAttempts);
    const launchedAt = await waitForAppReady(ctx, { launchedAt: relaunchedAt });
    await checkReactNativeDevServer(ctx, launchedAt);
    await probeResetCapabilities(ctx, probe);
    await checkMissingResetHooks(ctx, probe.pollMs);
    checkExpoGo(ctx);
    return prepared();
  }

  if (!options.appLaunched) await hardClearAndLaunch(ctx);
  const relaunchedAt = await ensureSessionReadyRelaunchedAt(ctx, phase, readinessAttempts);
  const launchedAt = await waitForAppReady(ctx, { launchedAt: relaunchedAt });
  await checkReactNativeDevServer(ctx, launchedAt);
  await probeResetCapabilities(ctx, probe);
  await checkMissingResetHooks(ctx, probe.pollMs);
  checkExpoGo(ctx);
  return prepared();
}

/** A startup launch started by `startAndroidLaunchEarly`. */
export interface EarlyLaunch {
  /** Whether the launch went through. Never rejects. */
  launched: Promise<boolean>
}

/**
 * Android startup launch, started while the agent starts: terminate and
 * clear the app (unless it was just installed), then start its launch
 * without waiting for it, so the app's cold start overlaps the agent's
 * instrumentation start (each takes about a second). The instrumentation
 * targets the agent's own package, so neither step touches it. Resolves
 * once the clear has finished; pass `appLaunched` to `launchConfiguredApp`
 * once `launched` resolves true. Resolves undefined
 * when the clear fails, having launched nothing, so the caller's usual
 * launch path runs the whole sequence after the agent and reports the error
 * as it always has.
 */
export async function startAndroidLaunchEarly(
  ctx: Pick<SessionPreflightContext, 'config' | 'device' | 'deviceSerial' | 'capabilities'>,
  options: { freshInstall: boolean },
): Promise<EarlyLaunch | undefined> {
  const pkg = ctx.config.package;
  if (!pkg || ctx.config.platform === 'ios') return undefined;
  await reverseMetroPortForBuild(ctx);
  if (!options.freshInstall) {
    try {
      await ctx.device.terminateApp(pkg);
    } catch {
      // App may not be running yet
    }
    try {
      await ctx.device.clearAppData(pkg);
    } catch {
      return undefined;
    }
  }
  const launched = sessionLaunch(ctx, () => ctx.device.launchApp(pkg, launchOptions(ctx.config))).then(() => true, () => false);
  return { launched };
}

export interface ExecuteAppResetOptions {
  /** Label for error messages / progress, e.g. "file reset for auth.test.ts". */
  phase: string
  /**
   * Force a cold (terminate + relaunch) delivery of the warm reset hook.
   * Only retries set this: the daemon owns the warm-window policy
   * (`appResetColdEvery`, warm-failure streak), so file-boundary resets no
   * longer force cold from here.
   */
  forceCold?: boolean
  /**
   * A reset that already happened (startup launch, background preparation).
   * When it satisfies `policy`, no device work runs beyond the readiness
   * check and the report says so (`origin: 'prepared'`).
   */
  prepared?: PreparedState
  /** How long the missing-hooks check looks for the marker (default: the startup probe's budget). */
  hooksProbeMs?: number
}

/**
 * Execute a resolved {@link AppResetPolicy} against the device. This is the
 * single implementation of "make the app satisfy policy P" — the runner
 * calls it as fixture setup, UI mode's background preparation will call it,
 * and it always ends with a session readiness check.
 *
 * Never throws for a *fallback* (warm → clear); throws when the device
 * cannot be brought to a ready state at all, with `steps` in the report up
 * to the failing one attached to the error as `report`.
 */
export async function executeAppReset(
  ctx: SessionPreflightContext,
  declaredPolicy: AppResetPolicy,
  options: ExecuteAppResetOptions,
): Promise<AppResetReport> {
  // The report carries the policy this reset ran: an `auto` clear runs warm
  // once the session knows the app has hooks (below).
  let policy = declaredPolicy;
  const started = Date.now();
  const steps: AppResetStep[] = [];
  const step = async (name: string, fn: () => Promise<void>, detail?: string): Promise<void> => {
    const t0 = Date.now();
    try {
      await fn();
      steps.push({ name, durationMs: Date.now() - t0, ok: true, ...(detail ? { detail } : {}) });
    } catch (err) {
      steps.push({ name, durationMs: Date.now() - t0, ok: false, detail: formatError(err) });
      throw err;
    }
  };
  const finish = (partial: Omit<AppResetReport, 'policy' | 'durationMs' | 'steps'>): AppResetReport => ({
    policy,
    durationMs: Date.now() - started,
    steps,
    ...partial,
  });

  let action = appResetAction(policy);

  // On iOS, first answer a system alert an earlier test or run left up (a
  // permission prompt it never answered): before any step below can launch
  // the app, so nothing of this reset's own is answered. Best effort.
  if (ctx.config.platform === 'ios') {
    await step('leftoverAlertCheck', () => collectAnsweredSystemDialogs(ctx, 'reset-start'));
  }

  if (!ctx.config.package) {
    await step('ensureSessionReady', () => ensureSessionReady(ctx, options.phase));
    return finish({ origin: 'skipped', modeUsed: 'none', fellBack: false, reason: 'no package configured' });
  }

  if (options.prepared && satisfies(options.prepared.policy, policy)) {
    let relaunched = false;
    let relaunchedAt: number | undefined;
    // A run that starts on an app prepared earlier sends the iOS agent no
    // launch and no link, the points where it cancels a leftover "Open in"
    // prompt (one `npx expo run:ios` raised while UI mode sat between runs):
    // the leftover-alert check above answered it.
    await step('ensureSessionReady', async () => {
      relaunchedAt = await ensureSessionReadyRelaunchedAt(ctx, options.phase, undefined, {
        onRelaunch: () => { relaunched = true; },
      });
    });
    // The prepared state stands, but not necessarily on this scope's start
    // route: one navigation instead of a whole reset. An app the readiness
    // check had to relaunch is on its launch screen, whatever was prepared.
    if (policy.route !== undefined && action.kind !== 'none'
      && (relaunched || options.prepared.policy.route !== policy.route)) {
      // A link sent into a still-booting app is lost.
      if (relaunched) await step('waitForAppReady', async () => { await waitForAppReady(ctx, { launchedAt: relaunchedAt }); });
      await openStartRoute(ctx, policy.route, step, options.hooksProbeMs);
    }
    const when = new Date(options.prepared.preparedAt).toLocaleTimeString();
    return finish({
      origin: 'prepared',
      modeUsed: action.kind,
      fellBack: false,
      satisfiedBy: options.prepared,
      reason: options.prepared.durationMs > 0
        ? `satisfied by ${options.prepared.source} at ${when} (took ${formatSeconds(options.prepared.durationMs)})`
        : `satisfied by ${options.prepared.source} at ${when}`,
    });
  }

  if (action.kind === 'none') {
    await step('ensureSessionReady', () => ensureSessionReady(ctx, options.phase));
    return finish({ origin: 'skipped', modeUsed: 'none', fellBack: false, reason: 'appReset: none' });
  }

  if (policy.clearUntilHooks) {
    // The last look for the hooks found a permission prompt hiding the app
    // (PILOT-1569). Look at the screen the test left, the prompt answered by
    // now: a clear would revoke the grant and bring the prompt back on every
    // launch, so no read after one ever sees the app. Upgrade only: the
    // screen may be another app, which says nothing about this one's hooks.
    if (ctx.capabilities?.hooksBehindPrompt && !ctx.capabilities.hooksDetected) {
      await step('readHooksMarker', async () => {
        if (!(await readHooksMarker(ctx))) return;
        const caps = (ctx.capabilities ??= {});
        caps.hooksDetected = true;
        delete caps.hooksBehindPrompt;
      });
    }
    // `auto` is warm on an app with hooks. A per-test reset runs warm as soon
    // as the session knows them (this read, or the re-read after an earlier
    // clear): the scope resolved its policy before, and every later test would
    // clear the grant again. Nothing else relies on what a per-test reset ran.
    // A file-scoped reset keeps the policy its scope resolved, which nested
    // scopes, retries and prepared states are compared against; the next
    // scope resolves warm.
    if (policy.scope === 'test' && ctx.capabilities?.hooksDetected) {
      const { clearUntilHooks: _, ...rest } = policy;
      policy = { ...rest, mode: 'warm' };
      action = { kind: 'warm' };
    }
  }

  const pkg = ctx.config.package;
  let modeUsed: AppResetReport['modeUsed'] = action.kind;
  let fellBack = false;
  let reason: string | undefined;
  let processRecreated = true;
  // Whether the reset itself left the app on the declared start route (only
  // an acknowledged in-app reset can carry it).
  let routeReached = false;
  // An acknowledged hooks reset that kept the app's process.
  let inApp = false;

  // Set after a cold restore that may let the next restore of the same
  // archive keep the data: read the write count once the app is ready.
  let recordBaselineFor: string | undefined;
  // …or, when the hooks have not been seen yet, once the read after it finds them.
  let recordIfHooksAppearFor: string | undefined;

  if (action.kind === 'restore') {
    const archiveName = path.basename(action.archive);
    const plan = await planKeptRestore(ctx, policy, action.archive, options, step);
    let kept = false;
    if (plan.keep) {
      // The data on the device still matches the archive: reset in-memory
      // state through the hook (`onReload`) instead of restoring and
      // relaunching. Only the hooks rung can keep data, so no fallback and
      // no legacy reset link — any failure restores the archive below.
      const target = policy.route !== undefined ? warmResetTarget(policy.route, ctx.capabilities?.hooksUrlPrefix) : undefined;
      let result: Awaited<ReturnType<SessionDevice['_resetApp']>> | undefined;
      try {
        await step('resetApp', async () => {
          result = await ctx.device._resetApp(pkg, {
            mode: 'warm',
            fallback: false,
            keepAppData: true,
            recoverable: true,
            forceCold: false,
            // The SDK bounds a run of kept resets itself (planKeptRestore):
            // a valve relaunch here would only be followed by a restore.
            coldEveryNResets: 0,
            skipTraceCapture: true,
            ...(target !== undefined ? { target } : {}),
          });
          for (const s of result.steps) {
            steps.push({ name: s.name, durationMs: s.durationMs, ok: s.ok, ...(s.detail ? { detail: s.detail } : {}) });
          }
        });
      } catch (err) {
        reason = `warm reset keeping ${archiveName} failed (${formatError(err)}); restored it cold`;
      }
      // A restart keeps the data too (a fresh process reads it back); only a
      // clear lost it.
      if (result && result.modeUsed !== 'clear') {
        kept = true;
        modeUsed = result.modeUsed;
        processRecreated = result.modeUsed !== 'warm' || result.coldLaunch;
        routeReached = target !== undefined && result.modeUsed === 'warm' && result.targetReached;
        inApp = result.modeUsed === 'warm' && !processRecreated;
        reason = `kept ${archiveName}: no persisted writes since the restore`;
        // A process the reset recreated (a cold delivery: the warm-window
        // valve, or a warm delivery that relaunched) took its count with it:
        // a write made after the count was read cannot be checked any more.
        // One that survived dropped no pending timers: a write it had
        // scheduled before the reset (a debounced save) may have landed
        // since the count was read. Check again.
        const baseline = ctx.capabilities?.appStateBaseline;
        if (result.modeUsed === 'warm' && result.keptAppData !== true) {
          // The daemon could not pass the keep request on (one older than
          // this SDK): the hook ran its full reset, which clears data — some
          // of it possibly where the write count cannot see it (a native
          // sign-out). Every later attempt would do the same.
          kept = false;
          reason = `${DAEMON_CANNOT_KEEP}; restored ${archiveName} cold`;
          ((ctx.capabilities ??= {}).appStateKeep ??= {}).daemonCannotKeep = true;
        } else if (processRecreated) {
          kept = false;
          reason = `the warm reset relaunched the app (${result.reason ?? 'cold delivery'}), so writes made just before it cannot be ruled out; restored ${archiveName} cold`;
        } else if (baseline) {
          let after: ReturnType<typeof parseHooksMarker>;
          await step('readWriteCount', async () => { after = await readMarker(ctx); });
          // Unverified is not kept: a write the app made during the reset is
          // exactly what this read is for, and the next restore would only
          // catch it after a test had already run on it.
          if (after?.writes === undefined) {
            kept = false;
            reason = `could not read the app's write count after the warm reset; restored ${archiveName} cold`;
          } else if (after.boot !== baseline.boot) {
            // Relaunched after all (a delivery that went cold without the
            // daemon seeing it): as above, the count went with the process.
            kept = false;
            reason = `the warm reset relaunched the app, so writes made just before it cannot be ruled out; restored ${archiveName} cold`;
          } else if (after.writes !== baseline.writes) {
            kept = false;
            const n = after.writes - baseline.writes;
            reason = `the app wrote persisted data during the warm reset (${n} write${n === 1 ? '' : 's'}); restored ${archiveName} cold`;
            const keepState = ((ctx.capabilities ??= {}).appStateKeep ??= {});
            keepState.writingKeeps = (keepState.writingKeeps ?? 0) + 1;
          }
        }
        if (kept && baseline) {
          baseline.kept += 1;
          if (ctx.capabilities?.appStateKeep) ctx.capabilities.appStateKeep.writingKeeps = 0;
        }
      } else if (result) {
        reason = `warm reset keeping ${archiveName} cleared the app (${result.reason ?? 'no reason given'}); restored it cold`;
      }
      if (!kept) {
        fellBack = true;
        process.stderr.write(`[tapsmith] ${reason}\n`);
      }
    } else {
      reason = plan.reason;
    }
    if (!kept) {
      modeUsed = 'restore';
      processRecreated = true;
      routeReached = false;
      inApp = false;
      if (ctx.capabilities) delete ctx.capabilities.appStateBaseline;
      // Fixture setup, like the resets below: the screen before the restore is
      // the previous test's or the setup's, and before the relaunch the app is
      // stopped. The next captured step shows the relaunched app.
      await step('restoreAppState', () => ctx.device._restoreAppState(pkg, action.archive, { skipTraceCapture: true }));
      // No idle wait in the relaunch on Android, where a screen that animates
      // never goes idle and held every restore for the wait's 10 s cap
      // (PILOT-1553): the readiness check and the render wait below hand the
      // app back, as after the startup launch.
      const waitForIdle = ctx.config.platform === 'ios';
      await step('restartApp', () => sessionLaunch(ctx, () =>
        ctx.device._restartApp(pkg, { waitForIdle, skipTraceCapture: true })));
      if (plan.recordBaseline) recordBaselineFor = action.archive;
      else if (plan.recordIfHooksAppear) recordIfHooksAppearFor = action.archive;
    }
  } else {
    // warm / restart / clear run the daemon's ladder: it knows whether the app
    // advertises in-app reset hooks, owns the warm-window cold policy, and
    // reports exactly which rung ran so the trace stays honest.
    let result: Awaited<ReturnType<SessionDevice['_resetApp']>> | undefined;
    // A warm reset lands on the start route in the same delivery: the in-app
    // hook's reset link carries the route. A deep link outside the hooks' URL
    // prefix cannot ride on it — reset to "/" and open the link afterwards.
    const target = policy.route !== undefined && action.kind === 'warm'
      ? warmResetTarget(policy.route, ctx.capabilities?.hooksUrlPrefix)
      : undefined;
    await step('resetApp', async () => {
      result = await ctx.device._resetApp(pkg, {
        mode: action.kind,
        fallback: true,
        resetDeepLink: ctx.config.resetAppDeepLink,
        forceCold: options.forceCold,
        coldEveryNResets: ctx.config.appResetColdEvery ?? DEFAULT_APP_RESET_COLD_EVERY,
        // Fixture setup: the pre-reset screen is the previous test's leftover
        // state, not evidence for this test — skip the before-capture that
        // every traced action otherwise pays (screenshot + hierarchy dump).
        skipTraceCapture: true,
        // A declared warm policy promises state-clearing; when warm cannot
        // run (or land), a restart keeps persisted data and does not deliver
        // it — fall to clear. Explicit device.resetApp() calls keep the
        // gentler restart fallback.
        fallbackToClear: action.kind === 'warm',
        ...(target !== undefined ? { target } : {}),
      });
      for (const s of result.steps) {
        steps.push({ name: s.name, durationMs: s.durationMs, ok: s.ok, ...(s.detail ? { detail: s.detail } : {}) });
      }
    });
    if (result) {
      modeUsed = result.modeUsed;
      fellBack = result.fellBack;
      reason = result.reason
        // `appState: ''` asks for a clear even where a warm reset could run.
        ?? (policy.appState === '' && policy.mode === 'warm' && ctx.capabilities?.hooksDetected
          ? "warm skipped: appState '' clears the app's data"
          : undefined);
      processRecreated = result.modeUsed !== 'warm' || result.coldLaunch;
      routeReached = target !== undefined && result.modeUsed === 'warm' && result.targetReached;
      inApp = result.modeUsed === 'warm' && result.hooksDetected && !processRecreated;
      // The daemon seeing the marker is fresh proof of hooks. The reverse is
      // not: a missed read under load plans a fallback without disproving the
      // hooks, so detection only ever upgrades (sticky, like the probe).
      if (action.kind === 'warm' && result.hooksDetected) (ctx.capabilities ??= {}).hooksDetected = true;
      if (result.fellBack) {
        process.stderr.write(`[tapsmith] App reset fell back to ${result.modeUsed}: ${result.reason ?? 'unknown reason'}\n`);
      }
      if (result.modeUsed === 'warm' && !result.hooksDetected) {
        // Legacy deep-link hook: no acknowledgement, so give the app the
        // configured settle time as before.
        const waitMs = ctx.config.resetAppWaitMs ?? DEFAULT_SOFT_RESET_WAIT_MS;
        await step('settle', async () => {
          try {
            await ctx.device.waitForIdle(waitMs);
          } catch {
            await delay(waitMs);
          }
        });
      }
    }
  }

  // A relaunch by the readiness checks below puts the app back on its launch
  // screen, so a reset that landed on the start route no longer stands there.
  let relaunched = false;
  const relaunchedAfterReset = (): void => { relaunched = true; };
  let relaunchedAt: number | undefined;
  // The hooks acknowledged the reset with the app on its fresh screen.
  if (inApp) ctx.freshInAppReset.pending = true;
  await step('ensureSessionReady', async () => {
    relaunchedAt = await ensureSessionReadyRelaunchedAt(ctx, options.phase, undefined, { onRelaunch: relaunchedAfterReset });
  });
  // A relaunched process is "ready" only once the app has drawn something:
  // the session check above is satisfied by a bare Activity/splash window,
  // and a deep link or hooks probe fired into a still-booting React Native
  // app is silently lost. An acknowledged warm reset needs none of this —
  // the marker epoch is the proof of rendering — and on iOS neither does a
  // ladder restart/clear on a daemon that already waited for it before
  // answering: a second agent round trip there (a full snapshot) costs every
  // relaunch. iOS keeps only its non-empty-hierarchy check in both cases.
  // A relaunch by the session check above came after the daemon's wait, so
  // it always needs its own. Android keeps its own wait: its agent stops at
  // the first rendered node, so the repeat is nearly free, and skipping it
  // left CI's hook-less emulator still landscape after a rotation test
  // restored portrait.
  const daemonRendered = ctx.config.platform === 'ios'
    && (modeUsed === 'restart' || modeUsed === 'clear')
    && ctx.capabilities?.daemonWaitsForRender === true;
  const rendered = (processRecreated && !daemonRendered) || relaunched;
  if (rendered || ctx.config.platform === 'ios') {
    await step('waitForAppReady', async () => {
      await waitForAppReady(ctx, { rendered, onRelaunch: relaunchedAfterReset, launched: processRecreated || relaunched, launchedAt: relaunchedAt });
    });
  }
  if (
    action.kind !== 'warm'
    && (ctx.config.appReset ?? 'auto') === 'auto'
    && ctx.capabilities?.hooksDetected !== true
    // A session whose last look met a permission prompt reads the screen the
    // test leaves before its next reset instead: right after a clear the
    // prompt is back. A restore or restart keeps the grant, so it reads here.
    && !(action.kind === 'clear' && ctx.capabilities?.hooksBehindPrompt)
  ) {
    // `auto` resolved to clear because the session-level probe never saw the
    // marker (the app may have taken longer than its budget to mount), or
    // never read the app at all (a session adopted before the app was
    // launched, a prompt over it, failed dumps). The
    // app is freshly relaunched and rendering now: one read here is the
    // upgrade path — the next reset runs warm. A hookless app pays one
    // hierarchy read per clear reset; a hooked one upgrades on the first.
    await probeResetCapabilities(ctx, { pollMs: 0 });
    if (action.kind === 'clear') await checkMissingResetHooks(ctx, options.hooksProbeMs ?? HOOKS_PROBE_POLL_MS);
  }
  if (recordIfHooksAppearFor !== undefined) {
    // The relaunched app is rendering now, and the read above looked for the
    // hooks (a restore only records this under `appReset: 'auto'`).
    if (ctx.capabilities?.hooksDetected === true) recordBaselineFor = recordIfHooksAppearFor;
  }
  if (recordBaselineFor !== undefined) {
    // Before the start route opens: a screen that writes when it mounts
    // changes the data the next test would keep.
    const archive = recordBaselineFor;
    let marker: ReturnType<typeof parseHooksMarker>;
    await step('readWriteCount', async () => { marker = await recordAppStateBaseline(ctx, archive); });
    // A restore with no earlier baseline to compare against: what this read
    // found is why it could not have been kept.
    reason ??= marker?.writes === undefined
      ? (marker ? NO_WRITES_REASON : 'warm skipped: could not read the hooks marker')
      : `warm skipped: no earlier restore of ${path.basename(archive)} to compare against`;
  }
  // Last, on a ready app (a link sent into a still-booting app is lost), and
  // after the hooks re-read above, which may have just learnt the URL prefix.
  const route = policy.route;
  const opensRoute = route !== undefined && (!routeReached || relaunched);
  if (opensRoute) {
    await openStartRoute(ctx, route, step, options.hooksProbeMs);
  }
  // A relaunch by the readiness checks gave the app a fresh process after all.
  return finish({
    origin: 'inline', modeUsed, fellBack,
    ...(reason ? { reason } : {}),
    ...(inApp && !relaunched ? { inAppReset: true } : {}),
    ...(inApp && !relaunched && !opensRoute ? { endsOnFreshRender: true } : {}),
  });
}

// ─── Keeping a restored appState between tests ───

const DAEMON_CANNOT_KEEP = 'tapsmith-core did not pass the request to keep the app\'s data on to the app (a daemon older than this SDK: check `daemonBin` or the installed @tapsmith/core-* package)';

const NO_WRITES_REASON = 'warm skipped: the app does not report persisted writes (give <TapsmithTestHooks> onReload and track; a tracked store whose methods cannot be wrapped also turns the count off)';

interface KeptRestorePlan {
  /** The data still matches the archive: reset warm and keep it. */
  keep: boolean;
  /**
   * Why the restore runs cold (trace detail), when warm was possible in
   * principle. Undefined with `recordBaseline` set: the read after the
   * restore says why (no baseline yet, or an app that reports no writes).
   */
  reason?: string;
  /**
   * After a cold restore (including the fallback of a failed keep), read the
   * write count the next restore compares against.
   */
  recordBaseline: boolean;
  /**
   * The hooks have not been seen yet under `appReset: 'auto'` (a fresh MCP
   * session, a probe that ran before the app mounted them): record the
   * baseline after all if the read after this restore finds them, so the
   * next restore can already keep.
   */
  recordIfHooksAppear?: boolean;
}

/**
 * Decide whether a restore of `archive` can keep the data already on the
 * device. It can when the last cold restore was of the same archive, the app
 * is still the process that restore launched (`boot`), and the hooks have
 * counted no persisted write since (`writes`). Anything else — and every
 * forced-cold reset — restores the archive again. The marker is read only
 * when a baseline for this archive exists, the one case its answer can
 * change; every cold restore reads it once after the relaunch instead.
 */
async function planKeptRestore(
  ctx: SessionPreflightContext,
  policy: AppResetPolicy,
  archive: string,
  options: ExecuteAppResetOptions,
  step: StepRunner,
): Promise<KeptRestorePlan> {
  const hooks = ctx.capabilities?.hooksDetected === true;
  const unseenUnderAuto = !hooks && (ctx.config.appReset ?? 'auto') === 'auto' && !options.forceCold;
  if (policy.mode !== 'warm') {
    return {
      keep: false, recordBaseline: false,
      ...(hooks ? { reason: `warm skipped: appReset is '${policy.mode}'` } : {}),
      ...(unseenUnderAuto ? { recordIfHooksAppear: true } : {}),
    };
  }
  if (!hooks) return { keep: false, recordBaseline: false, ...(unseenUnderAuto ? { recordIfHooksAppear: true } : {}) };
  if (options.forceCold) return { keep: false, recordBaseline: true, reason: 'warm skipped: a retry restores the archive cold' };
  const learnt = ctx.capabilities?.appStateKeep;
  // A build's hooks either report writes or they do not: no need to look again.
  if (learnt?.noWrites) return { keep: false, recordBaseline: false, reason: NO_WRITES_REASON };
  if (learnt?.daemonCannotKeep) return { keep: false, recordBaseline: false, reason: `warm skipped: ${DAEMON_CANNOT_KEEP}` };
  // One write during a warm reset can be a save the test had scheduled; two
  // in a row are the reset itself (an `onReload` that writes back what it
  // reads), and every later attempt would pay a warm reset on top of the restore.
  if ((learnt?.writingKeeps ?? 0) >= WRITING_KEEPS_LIMIT) {
    return { keep: false, recordBaseline: false, reason: 'warm skipped: the app writes persisted data during its warm resets (an onReload that writes, or a save on blur), so restored data cannot be kept' };
  }
  const baseline = ctx.capabilities?.appStateBaseline;
  if (!baseline) return { keep: false, recordBaseline: true };
  if (baseline.archive !== archive) {
    return { keep: false, recordBaseline: true, reason: `warm skipped: the last restore on this device was of ${path.basename(baseline.archive)}` };
  }
  // The same path saved again (a setup project re-run, possibly on another
  // device) holds other data than this device restored.
  if (archiveStamp(archive) !== baseline.archiveStamp) {
    return { keep: false, recordBaseline: true, reason: `warm skipped: ${path.basename(archive)} was saved again since it was restored` };
  }
  let marker: ReturnType<typeof parseHooksMarker>;
  await step('readWriteCount', async () => { marker = await readMarker(ctx); });
  if (!marker) return { keep: false, recordBaseline: true, reason: 'warm skipped: could not read the hooks marker' };
  if (marker.writes === undefined) return { keep: false, recordBaseline: true, reason: NO_WRITES_REASON };
  if (marker.boot !== baseline.boot) {
    return { keep: false, recordBaseline: true, reason: 'warm skipped: the app relaunched since the restore' };
  }
  const bound = ctx.config.appResetColdEvery ?? DEFAULT_APP_RESET_COLD_EVERY;
  if (bound > 0 && baseline.kept >= bound) {
    return { keep: false, recordBaseline: true, reason: `warm skipped: ${baseline.kept} resets in a row kept ${path.basename(archive)} (appResetColdEvery)` };
  }
  if (marker.writes !== baseline.writes) {
    // Same process, so the count only grew.
    const n = marker.writes - baseline.writes;
    return { keep: false, recordBaseline: true, reason: `warm skipped: the app wrote persisted data since the restore (${n} write${n === 1 ? '' : 's'})` };
  }
  return { keep: true, recordBaseline: true };
}

const WRITING_KEEPS_LIMIT = 2;
const MARKER_READ_ATTEMPTS = 3;
const MARKER_READ_RETRY_MS = 250;

/**
 * Read the hooks marker, trying again briefly on a miss: right after a
 * relaunch or mid-transition a dump can come back without it, and a miss
 * costs a cold restore (the daemon's own marker reads retry the same way).
 */
async function readMarker(ctx: SessionPreflightContext): Promise<ReturnType<typeof parseHooksMarker>> {
  for (let attempt = 1; ; attempt++) {
    try {
      const marker = parseHooksMarker((await ctx.client.getUiHierarchy()).hierarchyXml ?? '');
      if (marker) return marker;
    } catch { /* a failed read is a miss */ }
    if (attempt >= MARKER_READ_ATTEMPTS) return undefined;
    await delay(MARKER_READ_RETRY_MS);
  }
}

/**
 * After a cold restore of `archive`, remember the process it launched and
 * its write count, so the next restore of the same archive can tell whether
 * the data changed. A marker without a count records nothing. Returns the
 * marker read (undefined when none was found).
 */
async function recordAppStateBaseline(ctx: SessionPreflightContext, archive: string): Promise<ReturnType<typeof parseHooksMarker>> {
  const marker = await readMarker(ctx);
  const stamp = archiveStamp(archive);
  if (marker?.boot && marker.writes !== undefined && stamp !== undefined) {
    (ctx.capabilities ??= {}).appStateBaseline = { archive, archiveStamp: stamp, boot: marker.boot, writes: marker.writes, kept: 0 };
  } else if (marker && marker.writes === undefined) {
    // The hooks publish the count from their first render, so a marker
    // without one is this build's answer, not a read taken too early.
    ((ctx.capabilities ??= {}).appStateKeep ??= {}).noWrites = true;
  }
  return marker;
}

/** The archive file's identity on disk (mtime and size), or undefined when it cannot be read. */
function archiveStamp(archive: string): string | undefined {
  try {
    const st = fs.statSync(archive);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

/**
 * Open the declared start route (`appResetRoute`) as a deep link, for a reset
 * that could not land on it itself (a restart, clear or restore, a fallback,
 * or a prepared device). A path needs the hooks' URL prefix; a session that
 * has not recorded it yet looks at the marker for it.
 */
async function openStartRoute(
  ctx: SessionPreflightContext,
  route: string,
  step: StepRunner,
  hooksProbeMs: number | undefined,
): Promise<void> {
  let url = routeDeepLink(route, ctx.capabilities?.hooksUrlPrefix);
  if (url === undefined) {
    await step('readHooksUrlPrefix', async () => {
      // Look for the whole budget even when the session recorded no hooks:
      // that `false` only says the startup probe never saw the marker (a
      // probe can miss it under load), and a path on a hooked app must not
      // fail on one missed read. Only a misconfigured hookless app pays the
      // budget, on its way to the error below.
      const deadline = Date.now() + (hooksProbeMs ?? HOOKS_PROBE_POLL_MS);
      for (;;) {
        if (await readHooksMarker(ctx)) {
          // Fresh proof of hooks: detection only ever upgrades.
          (ctx.capabilities ??= {}).hooksDetected = true;
          break;
        }
        if (Date.now() + HOOKS_PROBE_POLL_INTERVAL_MS > deadline) break;
        await delay(HOOKS_PROBE_POLL_INTERVAL_MS);
      }
    });
    url = routeDeepLink(route, ctx.capabilities?.hooksUrlPrefix);
  }
  if (url === undefined) {
    const example = `myapp://${route.startsWith('/') ? route : `/${route}`}`;
    throw new Error(
      `appResetRoute '${route}' is a path, which Tapsmith resolves against the URL prefix that `
        + '@tapsmith/react-native publishes in its hooks marker, but the app shows no hooks marker. '
        + `Wrap the app's root navigator in <TapsmithTestHooks>, or give the full deep link instead (e.g. appResetRoute: '${example}').`,
    );
  }
  const link = url;
  await step('openRoute', async () => {
    try {
      await ctx.device.openDeepLink(link);
    } catch (err) {
      // Name the option: the bare delivery error reads as though the test
      // itself had opened the link.
      const wrapped = new Error(`Could not open appResetRoute '${route}' (${link}): ${formatError(err)}`);
      throw Object.assign(wrapped, { cause: err });
    }
  }, link);
}

type StepRunner = (name: string, fn: () => Promise<void>, detail?: string) => Promise<void>;
const runDirect: StepRunner = (_name, fn) => fn();

/**
 * Put the app back on the declared start route after a readiness check outside
 * the reset relaunched it (the app is then on its launch screen). Waits for
 * the relaunched app first: a link sent into a still-booting app is lost.
 */
export async function reopenStartRoute(ctx: SessionPreflightContext, route: string, hooksProbeMs?: number): Promise<void> {
  // That check already looked at the relaunched app: its wait for a blank
  // build is not started again here.
  await waitForAppReady(ctx, { launchedAt: ctx.relaunches.at });
  await openStartRoute(ctx, route, runDirect, hooksProbeMs);
}

/**
 * The `clear` action: wipe app data and cold-launch. Does NOT include the
 * final readiness check — callers add `ensureSessionReady` (+ iOS ready wait).
 */
async function hardClearAndLaunch(ctx: SessionPreflightContext, step: StepRunner = runDirect): Promise<void> {
  const pkg = ctx.config.package!;

  if (ctx.config.platform === 'ios') {
    // On iOS, clear data then restart for isolation.
    // clearAppData removes AsyncStorage (including React Navigation state).
    // restartApp handles terminate → relaunch atomically through the daemon
    // with fallback mechanisms (in-runner relaunch → simctl relaunch →
    // full agent restart), avoiding the race condition where a separate
    // terminateApp + launchApp sequence can reconnect to a dying process.
    //
    // On physical iOS devices the daemon implements clearAppData via
    // uninstall + reinstall (devicectl), since there's no host-side
    // app-container access. That path requires StartAgent to have been
    // called with ios_app_path — tapsmith's CLI + worker runners always do.
    await step('clearAppData', () => ctx.device.clearAppData(pkg));
    try {
      await step('restartApp', () => sessionLaunch(ctx, () => ctx.device.restartApp(pkg)));
    } catch (err) {
      // restartApp can fail on iOS if the agent session is stale after
      // clearAppData. The app will be relaunched by ensureSessionReady's
      // recovery path, or by the test's own beforeAll/beforeEach. Surface
      // the error to stderr so a real app crash here is debuggable rather
      // than silently masked until the next test fails for an unrelated
      // reason.
      process.stderr.write(`[tapsmith] iOS restartApp after clear failed (will recover): ${formatError(err)}\n`);
    }
    return;
  }

  // Android uses separate terminate → clear → launch steps. Unlike iOS,
  // Android's terminateApp reliably kills the process before clearAppData
  // runs, and launchApp doesn't race with a dying process. iOS must use
  // the atomic restartApp path (above) to avoid reconnecting to a stale
  // process that's mid-teardown after clearAppData.
  try {
    await step('terminateApp', () => ctx.device.terminateApp(pkg));
  } catch {
    // App may not be running yet
  }

  // Clear app data before launching to ensure proper isolation. Without
  // this, state from a previous file (e.g. auth tokens in AsyncStorage)
  // leaks into the next file. Scopes that need persisted state declare
  // test.use({ appState }) which restores instead of clearing.
  await step('clearAppData', () => ctx.device.clearAppData(pkg));

  // Restart the agent BEFORE launching the app. The terminate + clearAppData
  // sequence above kills the agent process. If we launch the app first and
  // then let ensureSessionReady discover the dead agent, its recoverSession
  // path does a redundant terminateApp + launchApp cycle that can restore
  // the Activity's saved instance state Bundle (e.g. React Navigation route).
  // Best-effort: if the agent restart fails here (e.g. missing APK),
  // ensureSessionReady's recovery path will retry with a clearer error.
  try {
    await step('startAgent', () => ctx.device.startAgent(
      pkg, ctx.agentApkPath, ctx.agentTestApkPath, ctx.iosXctestrunPath, ctx.iosAppPath,
      ctx.networkTracingEnabled ?? false,
    ));
  } catch {
    // Will be recovered by ensureSessionReady below
  }

  await step('launchApp', () => sessionLaunch(ctx, () => ctx.device.launchApp(pkg, launchOptions(ctx.config))));
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function isAgentSlowError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return AGENT_SLOW_SIGNATURES.some((sig) => message.includes(sig));
}

/**
 * Ask the iOS agent whether `pkg` is in the foreground, tolerating a
 * slow-but-alive agent (PILOT-350).
 *
 * `ping` has already confirmed the daemon holds an agent connection; this is a
 * *state* query that queues behind whatever the agent is still finishing from
 * the previous test. Keep asking for the whole budget instead of treating the
 * first missed deadline as a dead session.
 *
 * The agent drains one FIFO (`SocketServer.swift`) and an abandoned command
 * still runs to completion, so a retry never answers *earlier* than one wide
 * deadline would. What it adds is a fresh daemon-side stream, which is what
 * recovers a stale cached socket. Headroom against a busy agent comes from the
 * budget, not the attempt count.
 *
 * Reports its latency through `progress` so slow-runner drift is visible on
 * the "App ready" line before it crosses the budget.
 */
async function probeIosForegroundState(
  ctx: SessionPreflightContext,
  pkg: string,
  progress?: ActionProgressHandle,
  timing: Partial<IosForegroundProbeTiming> = {},
  tally: ProbeLatencyTally = { totalMs: 0, probes: 0 },
): Promise<AppState> {
  const budgetMs = timing.budgetMs ?? IOS_FOREGROUND_PROBE_BUDGET_MS;
  const attemptDeadlineMs = timing.attemptDeadlineMs ?? IOS_FOREGROUND_PROBE_DEADLINE_MS;
  const retryDelayMs = timing.retryDelayMs ?? IOS_FOREGROUND_PROBE_RETRY_DELAY_MS;
  const started = Date.now();
  let attempts = 0;
  let lastError: unknown;

  const report = (): void => {
    const elapsed = Date.now() - started;
    tally.totalMs += elapsed;
    tally.probes += 1;
    const suffix = attempts > 1 ? ` after ${attempts} attempts` : '';
    const across = tally.probes > 1
      ? ` (${formatSeconds(tally.totalMs)} across ${tally.probes} probes)`
      : '';
    progress?.setDetail(`foreground probe ${formatSeconds(elapsed)}${suffix}${across}`);
  };

  let exhausted = true;
  let effectiveDeadlineMs = attemptDeadlineMs;
  for (;;) {
    const remaining = budgetMs - (Date.now() - started);
    // Only start an attempt that can run to a full deadline: a sliver at the
    // end of the budget cannot tell a slow agent from a dead one, and its
    // "Deadline exceeded after 1.0s" would replace the real timeout as the
    // reported error. The first attempt is exempt so a tiny budget still asks
    // once; its deadline is clamped to the budget and reported as used.
    if (attempts > 0 && remaining < attemptDeadlineMs) break;
    attempts++;
    effectiveDeadlineMs = Math.max(1, Math.min(attemptDeadlineMs, remaining));
    try {
      const state = await ctx.device.getAppState(pkg, { timeout: effectiveDeadlineMs });
      report();
      return state;
    } catch (err) {
      lastError = err;
      // A transport-level failure means the session really is broken — throw
      // now rather than spending the rest of the budget on it.
      if (!isAgentSlowError(err)) {
        exhausted = false;
        break;
      }
      process.stderr.write(
        `[tapsmith] iOS foreground probe slow (attempt ${attempts}, ${formatSeconds(Date.now() - started)} elapsed): ${formatError(err)}\n`,
      );
      // Decide pacing and admission together: the loop-top check runs after
      // the delay, so the delay must be counted here or it either burns as a
      // hot spin or consumes the attempt it was pacing for.
      if (budgetMs - (Date.now() - started) < attemptDeadlineMs + retryDelayMs) break;
      await delay(retryDelayMs);
    }
  }

  if (!exhausted) {
    // A dropped socket is not probe latency; leave the progress line unannotated.
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  report();
  // Name the budget, not just the last attempt's deadline. The original message
  // stays embedded so `isRecoverableInfrastructureError` still matches on it.
  throw new ProbeBudgetExhaustedError(
    `iOS foreground probe gave up after ${formatSeconds(Date.now() - started)}`
    + ` (${attempts} attempt${attempts === 1 ? '' : 's'},`
    + ` ${formatSeconds(effectiveDeadlineMs)} deadline each, ${formatSeconds(budgetMs)} budget):`
    + ` ${formatError(lastError)}`,
  );
}

async function verifySession(
  ctx: SessionPreflightContext,
  progress?: ActionProgressHandle,
  iosForegroundProbe?: Partial<IosForegroundProbeTiming>,
  tally?: ProbeLatencyTally,
  dialogs: BlockingDialogTally = { dismissals: 0, seen: new Map() },
  onRelaunch?: () => void,
  skipIdleSettle = false,
): Promise<void> {
  const pong = await ctx.client.ping();
  if (!pong.agentConnected) {
    throw new Error('agent is not connected');
  }

  if (ctx.config.platform === 'ios') {
    // On iOS, ensure the configured app is in the foreground. If a previous
    // test terminated, backgrounded, or otherwise displaced the app, relaunch
    // it cheaply via launchApp (no clearData) so the next test starts on a
    // sensible state. We deliberately do NOT poll the UI hierarchy here —
    // that path was triggering expensive recovery on every test, see
    // waitForIosAppReady (used only by launchConfiguredApp) for the
    // post-launch readiness check.
    if (ctx.config.package) {
      let state: AppState;
      try {
        state = await probeIosForegroundState(ctx, ctx.config.package, progress, iosForegroundProbe, tally);
      } catch (err) {
        // A socket disconnect, or nothing answering for the whole budget, means
        // the session is broken. Throw so ensureSessionReady decides whether to
        // recover; this line must not promise a recovery that may not happen.
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[tapsmith] iOS foreground probe failed: ${message}\n`);
        throw err;
      }
      if (state !== 'foreground') {
        try {
          onRelaunch?.();
          await sessionLaunch(ctx, () => ctx.device.launchApp(ctx.config.package!));
        } catch (err) {
          // The probe answered; the relaunch is what broke. Drop the probe
          // annotation so triage is not pointed at the deadline constant.
          progress?.setDetail(undefined);
          const message = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[tapsmith] iOS app was '${state}', relaunch failed: ${message}\n`);
          throw err;
        }
      }
    }
    return;
  }

  // Not right after an acknowledged in-app reset: see `freshInAppReset`.
  if (!skipIdleSettle) await ctx.device.waitForIdle(READY_SETTLE_IDLE_MS);

  let hierarchy = await waitForHierarchy(ctx.client);
  while (await clearBlockingDialog(ctx, hierarchy.hierarchyXml, dialogs)) {
    hierarchy = await waitForHierarchy(ctx.client);
  }

  if (ctx.config.package) {
    const currentPackage = await ctx.device.currentPackage();
    if (currentPackage !== ctx.config.package) {
      // The app may still be visible underneath a system overlay (e.g. launcher
      // text-selection, share sheet). Check if the hierarchy contains nodes
      // from the expected package — if so, dismiss the overlay rather than failing.
      const appInHierarchy = hierarchyContainsPackage(hierarchy.hierarchyXml, ctx.config.package);
      if (!appInHierarchy) {
        // Not an infra failure by itself: a previous test may have
        // intentionally terminated or backgrounded the app (the
        // device-management tests do exactly that). Relaunch cheaply inline —
        // mirroring the iOS branch above — instead of throwing, which would
        // classify this routine state as a session recovery and (since
        // recovery destroys beforeAll-established state) escalate to a
        // whole-file retry. A genuinely broken session fails the relaunch or
        // the readiness wait below, and THAT propagates into real recovery.
        onRelaunch?.();
        // No idle wait in the launch (PILOT-1553): an animating screen never
        // goes idle, and the app-hierarchy wait below is the readiness.
        await sessionLaunch(ctx, () => ctx.device.launchApp(ctx.config.package!, { waitForIdle: false }));
        const relaunched = await waitForHierarchy(ctx.client);
        await waitForAndroidAppHierarchy(ctx, relaunched.hierarchyXml, ctx.config.package, dialogs);
        return;
      }
      await ctx.device.pressBack();
      await ctx.device.waitForIdle(DEFAULT_READY_TIMEOUT_MS);
    } else {
      await waitForAndroidAppHierarchy(ctx, hierarchy.hierarchyXml, ctx.config.package, dialogs);
    }
  }
}

/**
 * Wait for a (re)launched app to have rendered its first content. Platform
 * dispatch: iOS first needs a non-empty hierarchy ({@link waitForIosAppReady});
 * both then wait, bounded, for rendered content ({@link waitForRenderedContent}).
 * `launchedAt` is when the app was last launched, when a check before this one
 * relaunched it (now, otherwise). Resolves to when it was last launched, a
 * relaunch here included: the look for a blank build's red screen is bounded
 * from that launch, once, however many looks follow it.
 */
async function waitForAppReady(
  ctx: SessionPreflightContext,
  options: { rendered?: boolean; onRelaunch?: () => void; launched?: boolean; launchedAt?: number } = {},
): Promise<number> {
  let relaunched = false;
  let launchedAt = options.launchedAt ?? Date.now();
  const onRelaunch = (): void => {
    launchedAt = Date.now();
    options.onRelaunch?.();
  };
  if (ctx.config.platform === 'ios') relaunched = await waitForIosAppReady(ctx, { ...options, onRelaunch });
  else await waitForAndroidAppReady(ctx);
  // After a launch (`launched`, the default), not an in-app warm reset: a
  // development build may be on its dev launcher or dev menu, not the app.
  // The wait above is for the first content, whichever screen draws it.
  if (options.launched !== false || relaunched) await connectDevClient(ctx, { settleMs: LINK_SETTLE_MS, launchedAt });
  return launchedAt;
}

// ─── Expo development builds ───

/** How long a dev client gets to load its bundle from Metro once Tapsmith
 *  has pointed it there: a first bundle on a cold Metro cache can take a
 *  minute on a busy Mac, and an error screen ends the wait early. */
const DEV_BUNDLE_LOAD_TIMEOUT_MS = 180_000;

/** How long a screen that is neither a development screen nor readable app
 *  content is waited on after the link, or after a launch of a build that
 *  loads its JavaScript from Metro, before it is taken for the app. A bundle
 *  request that hangs (a proxy that never answers) leaves such a build on its
 *  splash until the request fails, and only then does React Native's red
 *  screen come up. */
const DEV_BLANK_SCREEN_MS = 30_000;

/** How long after the link a development screen may still be the one the link
 *  was opened on; the launcher keeps its place until Metro's manifest is in. */
const DEV_SCREEN_STALE_MS = 5_000;
const DEV_LAUNCHER_STALE_MS = 30_000;

/** When to look again for a dev menu opened over a freshly loaded app. */
const DEV_MENU_CONFIRM_MS = 1_000;

/** How long {@link connectDevClient} looks for anything drawn at all when what
 *  came before has already waited for content. */
export const LINK_SETTLE_MS = 2_000;

/** {@link connectDevClient}'s options: `settleMs` is how long a blank screen is looked at again. */
interface DevClientDeps {
  fetch?: DevServerFetch
  adb?: HostAdb
  settleMs?: number
  /**
   * When the launch this look follows returned. A build that loads from Metro
   * and has drawn nothing yet is then looked at again until
   * {@link DEV_BLANK_SCREEN_MS} after it, at least `settleMs`: its bundle may
   * still be on its way, and a request for it that fails ends on React
   * Native's red screen only then.
   */
  launchedAt?: number
  /** Only when the app is the one in front. */
  ifInFront?: boolean
}


/**
 * What the dev-client checks need of a session: the MCP server's own tools
 * build one of these for a launch they make outside any test session.
 */
export type DevClientContext = Pick<SessionPreflightContext, 'config' | 'client' | 'deviceSerial' | 'capabilities'> & {
  device: Pick<SessionDevice, 'openDeepLink' | 'terminateApp' | 'launchApp' | 'restartApp' | 'currentPackage' | '_sessionLaunches'>
};

/**
 * Before a launch of a React Native Debug build that finds Metro by itself:
 * forward the build's Metro port from the Android device to this machine
 * (`adb reverse`), as `react-native run-android` does. React Native asks
 * for Metro at `localhost` on a physical device and on emulator images it
 * does not take for stock ones (at `10.0.2.2` on those, which needs no
 * forward). Best effort: a failed reverse leaves the launch as it was, and
 * the red screen it may end on is handled after it. Only for a build known
 * to load from Metro: the forward holds the device's port, which another
 * app may want to listen on.
 */
async function reverseMetroPortForBuild(
  ctx: Pick<DevClientContext, 'config' | 'deviceSerial' | 'capabilities'>,
  deps: { adb?: HostAdb } = {},
): Promise<void> {
  if (ctx.config.platform === 'ios' || devBuildKind(ctx).kind !== 'metro') return;
  await reverseMetroPort(ctx, deps);
}

/** {@link reverseMetroPortForBuild}'s forward, for any build. Resolves to whether adb was run. */
async function reverseMetroPort(ctx: Pick<DevClientContext, 'config' | 'deviceSerial'>, deps: { adb?: HostAdb }): Promise<boolean> {
  const serial = ctx.deviceSerial ?? ctx.config.device;
  if (ctx.config.platform === 'ios' || !serial) return false;
  await reverseDevServerPort(serial, devServerPorts()[0]!, deps);
  return true;
}

/** The build Tapsmith installed for this session, resolved against `rootDir`. */
function configuredBuildPath(config: SessionPreflightContext['config']): string | undefined {
  const build = config.platform === 'ios' ? config.app : config.apk;
  if (!build) return undefined;
  return config.rootDir ? path.resolve(config.rootDir, build) : path.resolve(build);
}

/**
 * What a launch of the app needs a look at the screen for: an Expo development
 * build (`dev-client`), or a React Native Debug build that loads from Metro
 * itself (`metro`). The installed build says which; without a build to read,
 * a project that depends on `expo-dev-client`, or one this session already
 * saw on a dev-client screen, is taken for a dev client. `unknown` is a React
 * Native project whose build cannot be read.
 */
function devBuildKind(ctx: Pick<DevClientContext, 'config' | 'capabilities'>): { kind: 'dev-client' | 'metro' | 'unknown' | 'none'; scheme?: string } {
  // Expo Go is its own app, with a home screen of its own: the test opens the project.
  if (isExpoGo(ctx.config.package)) return { kind: 'none' };
  const build = inspectDevBuild(configuredBuildPath(ctx.config));
  if (build?.devClient) return { kind: 'dev-client', ...(build.scheme ? { scheme: build.scheme } : {}) };
  if (build?.embedsJs) return { kind: 'none' };
  if (!build && ctx.capabilities?.devClientSeen) return { kind: 'dev-client' };
  const { rootDir, apk, app } = ctx.config;
  if (!rootDir) return { kind: 'none' };
  const folders = projectFolders({ rootDir, apk, app });
  const dependsOn = (name: string): boolean => folders.some((dir) => appDependsOn(dir, name));
  if (!build && dependsOn('expo-dev-client')) return { kind: 'dev-client' };
  if (!dependsOn('react-native') && !dependsOn('expo')) return { kind: 'none' };
  return { kind: build ? 'metro' : 'unknown' };
}

/**
 * What a worker's start may take on top of the usual: a build that loads from
 * Metro may wait for its first bundle (or the named error) before it is ready.
 */
export function devBundleAllowanceMs(config: Pick<TapsmithConfig, 'package' | 'platform' | 'apk' | 'app' | 'rootDir'>): number {
  const { kind } = devBuildKind({ config: config as SessionPreflightContext['config'], capabilities: undefined });
  return kind === 'none' ? 0 : DEV_BUNDLE_LOAD_TIMEOUT_MS;
}

/**
 * Whether the session's build loads its JavaScript from Metro (a React Native
 * Debug build or an Expo development build), so that it can stand on a
 * development error screen instead of the app.
 */
export function loadsJsFromMetro(ctx: Pick<DevClientContext, 'config' | 'capabilities'>): boolean {
  return devBuildKind(ctx).kind !== 'none';
}

/**
 * Connect a dev client after a launch made outside any test session (the MCP
 * server's own tools), the way a session's launches do. `rootDir` and the
 * build come from the server's config; with no build to read, the check runs
 * only for a project that depends on `expo-dev-client`.
 */
export function connectDevClientForTool(target: {
  client: SessionPreflightContext['client']
  device: DevClientContext['device']
  packageName: string
  platform: 'android' | 'ios'
  serial?: string
  rootDir: string
  /** The config's build for this app, relative to `rootDir`, when it names one. */
  apk?: string
  app?: string
}, deps: DevClientDeps = {}): Promise<boolean> {
  return connectDevClient({
    config: {
      package: target.packageName, platform: target.platform, rootDir: target.rootDir, device: target.serial,
      ...(target.apk ? { apk: target.apk } : {}), ...(target.app ? { app: target.app } : {}),
    } as SessionPreflightContext['config'],
    client: target.client,
    device: target.device,
    deviceSerial: target.serial,
    capabilities: {},
  }, deps);
}

/** The error a session stops with when Metro cannot be used. */
function devServerError(pkg: string, screen: DevClientScreen, why: string, metro: 'missing' | 'answers' | 'unreachable' = 'missing'): Error {
  const where = screen === 'launcher'
    ? 'is an Expo development build and opened on Expo\'s dev launcher'
    : screen === 'dev-menu'
      ? 'is an Expo development build and opened its dev menu'
      : screen === 'load-error'
        ? 'could not load its JavaScript'
        : 'is a React Native Debug build and could not load its JavaScript from Metro (React Native\'s red "Unable to load script" / "No bundle URL present" screen)';
  if (metro === 'unreachable') return new Error(`${pkg} ${where}: ${why} See ${METRO_DEV_CLIENT_DOCS}`);
  return new Error(
    metro === 'answers'
      ? `${pkg} ${where}: ${why}, although Metro answers this machine. Check the Metro terminal for a bundling error. See ${METRO_DEV_CLIENT_DOCS}`
      : `${pkg} ${where}: ${why}. A Debug build loads the app from the Metro dev server: start it in the app's folder `
    + '(`npx expo start`, or `npx react-native start`) and keep it running while the tests run, or test a Release build, '
    + `which carries its JavaScript. See ${METRO_DEV_CLIENT_DOCS}`,
  );
}

/**
 * After a launch: bring a build that loads its JavaScript from Metro to the
 * app's own UI, so tests start on the app and not on a development screen. An
 * Expo development build on its dev launcher (as after every clear), or with
 * its dev menu open, is pointed at this app's Metro with the dev-client link;
 * any Debug build still loading its bundle is waited for. A build that cannot
 * reach Metro stops the session with an error saying so. An app already drawn
 * costs one hierarchy read, and a build that carries its JavaScript nothing.
 * True when it had the app load again.
 */
export async function connectDevClient(ctx: DevClientContext, deps: DevClientDeps = {}): Promise<boolean> {
  const pkg = ctx.config.package;
  if (!pkg) return false;
  const build = devBuildKind(ctx);
  if (build.kind !== 'dev-client' && build.kind !== 'metro') return false;
  // An Android link may have gone to another app.
  if (deps.ifInFront && ctx.config.platform !== 'ios' && await ctx.device.currentPackage() !== pkg) return false;
  return leaveDevScreens(ctx, pkg, { kind: build.kind, ...(build.scheme ? { scheme: build.scheme } : {}) }, deps);
}

/**
 * At the session's first launch of a React Native app whose build could not be
 * read (nothing to install, say): the same look, for the loading banner and
 * the red screen, that {@link connectDevClient} gives a known Debug build.
 */
async function checkReactNativeDevServer(ctx: SessionPreflightContext, launchedAt: number): Promise<void> {
  const pkg = ctx.config.package;
  if (!pkg || devBuildKind(ctx).kind !== 'unknown') return;
  await leaveDevScreens(ctx, pkg, { kind: 'metro' }, { settleMs: LINK_SETTLE_MS, launchedAt });
}

/** What one look at the app found: the development screen it shows, or whether its own UI is drawn. */
interface DevLook {
  screen?: DevClientScreen
  rendered: boolean
}

/** How long reads of the screen may keep failing before the failure is the story, not the app. */
const DEV_READ_FAILURE_MS = 30_000;

/**
 * A look at the app, undefined when the read failed: a snapshot can time out
 * on a busy machine. A stopped run ends it at once, and a device that keeps
 * failing to answer for {@link DEV_READ_FAILURE_MS}.
 */
function devLooker(ctx: DevClientContext, pkg: string): () => Promise<DevLook | undefined> {
  let failingSince: number | undefined;
  return async () => {
    let xml: string;
    try {
      const read = await ctx.client.getUiHierarchy(IOS_APP_READY_POLL_DEADLINE_MS);
      // The daemon answers a failed dump with an empty hierarchy and its error.
      if (!read.hierarchyXml) throw new Error(read.errorMessage || 'the UI hierarchy is empty');
      xml = read.hierarchyXml;
    } catch (err) {
      if (isAbortError(err) || isTestEndedError(err)) throw err;
      if (Date.now() - (failingSince ??= Date.now()) >= DEV_READ_FAILURE_MS) throw err;
      return undefined;
    }
    failingSince = undefined;
    const screen = devClientScreen(xml);
    if (screen) return { screen, rendered: false };
    // Android's permission prompt hides the app's own nodes: the app is up.
    if (androidPermissionPromptShowing(xml)) return { rendered: true };
    // Expo's floating tools button and Android's launch icon are up before the
    // app is: alone, they are not its content.
    const content = xml.replace(/\b(text|content-desc|label|identifier)="(Tools|gearshape\.fill|Application icon)"/g, '$1=""');
    return { rendered: ctx.config.platform === 'ios' ? iosHierarchyHasRenderedContent(content) : androidHierarchyHasRenderedContent(content, pkg) };
  };
}

/** {@link connectDevClient}'s loop: look, act on a development screen, until the app is there. */
async function leaveDevScreens(
  ctx: DevClientContext,
  pkg: string,
  build: { kind: 'dev-client' | 'metro'; scheme?: string },
  deps: DevClientDeps,
): Promise<boolean> {
  const look = devLooker(ctx, pkg);
  let seen = await look();
  if (seen?.rendered) return false;
  // A launch returns before the dev launcher has drawn (a test's own
  // `launchApp()` comes here straight from the launch), so a screen with
  // nothing on it yet is read again, bounded: an app still blank after that
  // is left to the tests' own waiting. After a launch, that is not before
  // DEV_BLANK_SCREEN_MS from it (`launchedAt`): a bundle request that
  // hangs keeps the splash up until it fails into the red screen.
  // A read that failed saw nothing, so it does not count towards the bound.
  // Its own progress step: an app let through blank was not loaded.
  if (!seen?.screen) {
    const onDevScreen = await withActionProgress('awaitFirstScreen', pkg, async (progress) => {
      let settleBy: number | undefined;
      while (!seen?.screen) {
        if (seen?.rendered) return false;
        if (seen) {
          settleBy ??= Math.max(
            Date.now() + (deps.settleMs ?? APP_RENDER_READY_TIMEOUT_MS),
            deps.launchedAt === undefined ? 0 : deps.launchedAt + DEV_BLANK_SCREEN_MS,
          );
          if (Date.now() >= settleBy) {
            progress.setDetail('nothing drawn yet: left to the tests');
            return false;
          }
        }
        await delay(HIERARCHY_POLL_INTERVAL_MS);
        seen = await look();
      }
      return true;
    });
    if (!onDevScreen) return false;
  }
  let links = 0;
  let menuLinks = 0;
  /** When a Debug build was started again from React Native's red screen (once at most). */
  let metroRelaunchedAt: number | undefined;
  await withActionProgress('loadDevBundle', pkg, async (progress) => {
    const start = Date.now();
    let target: { link: string; serverUrl: string } | undefined;
    let linkedAt = 0;
    let blankSince: number | undefined;
    let confirming = false;
    for (;;) {
      const screen = seen?.screen;
      if (seen?.rendered) {
        // A build that ignores the link's dev-menu switches (SDK 56, and
        // 57 before expo-dev-launcher 57.0.20) opens the menu as its content
        // appears: look once more.
        if (confirming || links === 0) return;
        confirming = true;
      } else {
        confirming = false;
      }
      if (screen || seen?.rendered) blankSince = undefined;
      if (screen && screen !== 'loading') {
        if (build.kind === 'metro' && screen === 'load-error') {
          throw devServerError(pkg, screen, 'its bundle does not compile', 'answers');
        }
        if (build.kind === 'metro' && screen === 'no-dev-server') {
          // The red screen that a relaunch was made from can still be up for a moment.
          if (metroRelaunchedAt === undefined || Date.now() - metroRelaunchedAt >= DEV_SCREEN_STALE_MS) {
            const metroServer = await hostMetroFor(ctx, pkg, screen, deps);
            if (metroRelaunchedAt !== undefined) throw metroUnreachableError(ctx, pkg, screen, metroServer.port);
            // Metro answers this machine: forward its port (a build Tapsmith
            // could not read was not forwarded before its launch) and start
            // the app once more, for a load an emulator on a busy machine dropped.
            await reverseMetroPort(ctx, deps);
            progress.setDetail(`relaunching: Metro answers on port ${metroServer.port}`);
            await sessionLaunch(ctx, async () => {
              if (ctx.config.platform === 'ios') {
                await ctx.device.restartApp(pkg);
              } else {
                await ctx.device.terminateApp(pkg);
                await ctx.device.launchApp(pkg, launchOptions(ctx.config));
              }
            });
            metroRelaunchedAt = Date.now();
          }
          if (Date.now() - start >= DEV_BUNDLE_LOAD_TIMEOUT_MS) throw devBundleTimeout(pkg, build.kind, screen, undefined);
          await delay(HIERARCHY_POLL_INTERVAL_MS);
          seen = await look();
          continue;
        }
        if (screen !== 'no-dev-server') (ctx.capabilities ??= {}).devClientSeen = true;
        const failed = screen === 'load-error' || screen === 'no-dev-server';
        // The screen a link was opened on stays up until the load starts, and
        // a load that failed is worth one more try: Metro has just answered
        // this machine, and an emulator on a busy one can drop a connection.
        const stale = screen === 'launcher' ? DEV_LAUNCHER_STALE_MS : DEV_SCREEN_STALE_MS;
        if (links === 0 || Date.now() - linkedAt >= stale) {
          if (failed && links - menuLinks >= 2) throw devServerError(pkg, screen, `the app could not load from ${target!.serverUrl}`, 'answers');
          // Closing the menu is not a retry of the load, so each has its own two.
          if ((screen === 'dev-menu' ? menuLinks : links - menuLinks) < 2) {
            target ??= await devClientTarget(ctx, pkg, screen, build.scheme, deps);
            progress.setDetail(target.serverUrl);
            const { link } = target;
            // The open menu is a window of its own on iOS, that a warm link
            // leaves up over the reloaded app, and on Android a warm link
            // reloads an app that is still starting, which can crash it (a red
            // screen from react-native-screens): start it afresh with the link.
            const fresh = screen === 'dev-menu';
            const cold = fresh && ctx.config.platform === 'ios';
            await sessionLaunch(ctx, async () => {
              // Android delivers a link to the running app: stop it first.
              if (fresh && !cold) await ctx.device.terminateApp(pkg);
              await (cold ? ctx.device.openDeepLink(link, { forceColdLaunch: true }) : ctx.device.openDeepLink(link));
            });
            links++;
            if (screen === 'dev-menu') menuLinks++;
            linkedAt = Date.now();
          }
        }
      } else if (seen && !screen && !seen.rendered) {
        // No development screen, but nothing readable of the app's either: a
        // first screen without text, or a permission dialog over it. Left to
        // the tests' own waiting, as any other launch is.
        if (Date.now() - (blankSince ??= Date.now()) >= DEV_BLANK_SCREEN_MS) {
          // Unless it is not there: Expo's error screen can crash on a bundle
          // that does not compile.
          if (links > 0 && ctx.config.platform !== 'ios' && await ctx.device.currentPackage() !== pkg) {
            throw new Error(`${pkg} is an Expo development build and closed while loading from Metro (${target!.serverUrl}). Check the Metro terminal for a bundling error. See ${METRO_DEV_CLIENT_DOCS}`);
          }
          return;
        }
      }
      if (Date.now() - start >= DEV_BUNDLE_LOAD_TIMEOUT_MS) throw devBundleTimeout(pkg, build.kind, screen, target?.serverUrl);
      await delay(confirming ? DEV_MENU_CONFIRM_MS : HIERARCHY_POLL_INTERVAL_MS);
      seen = await look();
    }
  });
  return links > 0 || metroRelaunchedAt !== undefined;
}

/**
 * The Metro on this machine serving a Debug build that showed React Native's
 * "no dev server" red screen; when none does, the error that says so.
 */
async function hostMetroFor(ctx: DevClientContext, pkg: string, screen: DevClientScreen, deps: { fetch?: DevServerFetch }): Promise<{ port: number }> {
  const search = await findDevServer(pkg, ctx.config.platform === 'ios' ? 'ios' : 'android', deps.fetch ? { fetch: deps.fetch } : {});
  if (!search.server) throw devServerError(pkg, screen, search.reason);
  return search.server;
}

/** The error for a Debug build that could not reach a Metro that answers this machine, after a relaunch. */
function metroUnreachableError(ctx: DevClientContext, pkg: string, screen: DevClientScreen, serverPort: number): Error {
  const hint = devServerRouteHint({
    platform: ctx.config.platform === 'ios' ? 'ios' : 'android',
    serial: ctx.deviceSerial ?? ctx.config.device ?? '',
    buildPort: devServerPorts()[0]!,
    serverPort,
    buildPortFromEnv: devServerPorts().length === 1,
  });
  return devServerError(pkg, screen, `Metro is running on this machine (port ${serverPort}), but the app could not reach it from the device, also after a relaunch. ${hint}`, 'unreachable');
}

/** The Metro to point a dev client at, and the link that does. */
async function devClientTarget(
  ctx: DevClientContext,
  pkg: string,
  screen: DevClientScreen,
  buildScheme: string | undefined,
  deps: { fetch?: DevServerFetch },
): Promise<{ link: string; serverUrl: string }> {
  const platform = ctx.config.platform === 'ios' ? 'ios' : 'android';
  const search = await findDevServer(pkg, platform, {
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(buildScheme ? { scheme: buildScheme } : {}),
  });
  if (!search.server) throw devServerError(pkg, screen, search.reason);
  const scheme = buildScheme ?? (search.server.slug ? devClientScheme(search.server.slug) : undefined);
  if (!scheme) {
    throw devServerError(pkg, screen, `the Metro server on port ${search.server.port} serves no Expo config to read the app's dev-client scheme (exp+<slug>) from`);
  }
  const serial = ctx.deviceSerial ?? ctx.config.device ?? '';
  const serverUrl = await devServerUrlForDevice({ platform, serial, port: search.server.port });
  return { link: devClientLaunchUrl(scheme, serverUrl), serverUrl };
}

/** The error for a bundle that has not loaded in {@link DEV_BUNDLE_LOAD_TIMEOUT_MS}. */
function devBundleTimeout(pkg: string, kind: 'dev-client' | 'metro', screen: DevClientScreen | undefined, serverUrl: string | undefined): Error {
  const shows: Record<DevClientScreen, string> = {
    'launcher': 'its dev launcher', 'dev-menu': 'its dev menu', 'load-error': 'a load error',
    'no-dev-server': 'a load error', 'loading': 'the bundle loading',
  };
  return new Error(
    `${pkg} is ${kind === 'metro' ? 'a React Native Debug build' : 'an Expo development build'}`
    + `${serverUrl ? `: Tapsmith pointed it at Metro (${serverUrl}), but` : ', and'} after `
    + `${Math.round(DEV_BUNDLE_LOAD_TIMEOUT_MS / 1000)} s it still showed ${screen ? shows[screen] : 'no app content'}. `
    + `Check the Metro terminal for a bundling error. See ${METRO_DEV_CLIENT_DOCS}`,
  );
}

/**
 * True when the Android hierarchy has at least one node of `packageName`
 * carrying text or a content description — i.e. the app has drawn real UI,
 * not just its Activity/splash window. Exported for tests.
 */
export function androidHierarchyHasRenderedContent(hierarchyXml: string, packageName: string): boolean {
  const nodeRe = /<node\b[^>]*>/g;
  const pkgAttr = `package="${packageName}"`;
  for (const match of hierarchyXml.matchAll(nodeRe)) {
    const node = match[0];
    if (!node.includes(pkgAttr)) continue;
    // A value that holds a double quote is written in single quotes.
    if (/\b(?:text|content-desc)=(?:"[^"]+"|'[^']+')/.test(node)) return true;
  }
  return false;
}

/**
 * After a cold launch on Android, `ensureSessionReady` returns as soon as
 * the app's window exists — for a React Native app that is the splash,
 * seconds before the JS bundle has rendered anything. Anything sent to the
 * app in that window (a deep link, the hooks-marker probe) is lost. Wait for
 * rendered content, bounded (see {@link waitForRenderedContent}).
 */
async function waitForAndroidAppReady(ctx: SessionPreflightContext): Promise<void> {
  const pkg = ctx.config.package;
  if (!pkg) return;
  await waitForRenderedContent(ctx, pkg, (xml) => androidHierarchyHasRenderedContent(xml, pkg));
}

/**
 * Wait, bounded, for the app to draw real content; a first screen with none
 * simply falls through after {@link APP_RENDER_READY_TIMEOUT_MS} with a
 * breadcrumb — the tests' own auto-waiting takes over.
 *
 * The daemon's `WaitForAppReady` has the agent watch the app itself (Android
 * PILOT-976, iOS PILOT-1058). A daemon or agent that predates it, or a call
 * that fails, gets polling of full hierarchy dumps read with `hasContent` for
 * what is left of the budget.
 */
async function waitForRenderedContent(
  ctx: SessionPreflightContext,
  pkg: string,
  hasContent: (hierarchyXml: string) => boolean,
): Promise<void> {
  const start = Date.now();
  const noContent = (): void => {
    process.stderr.write(
      `[tapsmith] ${pkg} showed no rendered content ${APP_RENDER_READY_TIMEOUT_MS}ms after launch; continuing\n`,
    );
  };
  try {
    const answer = await ctx.client.waitForAppReady(
      pkg,
      APP_RENDER_READY_TIMEOUT_MS,
      APP_RENDER_READY_TIMEOUT_MS + APP_READY_RPC_SLACK_MS,
    );
    if (answer.supported) {
      (ctx.capabilities ??= {}).daemonWaitsForRender = true;
      if (!answer.ready) noContent();
      return;
    }
  } catch {
    // An older daemon (UNIMPLEMENTED) or a failed call: poll dumps below.
  }
  while (true) {
    try {
      const h = await ctx.client.getUiHierarchy(IOS_APP_READY_POLL_DEADLINE_MS);
      if (hasContent(h.hierarchyXml ?? '')) return;
    } catch {
      // Agent may still be settling after the relaunch — keep polling.
    }
    if (Date.now() - start >= APP_RENDER_READY_TIMEOUT_MS) {
      noContent();
      return;
    }
    await delay(HIERARCHY_POLL_INTERVAL_MS);
  }
}

/**
 * Wait for an iOS app to be ready after launch: first a non-empty
 * accessibility hierarchy (the app is up), then, bounded, rendered content.
 * Used at the file level (after launchConfiguredApp) where we know the app
 * should be in the foreground; not used per-test because tests may
 * intentionally leave the app stopped. `rendered: false` (an acknowledged warm
 * reset, whose epoch already proves rendering) skips the second phase.
 *
 * A non-empty hierarchy alone is not "ready": a relaunched React Native app
 * is a bare shell (application, window, empty containers) until its bundle
 * renders. A warm deep link sent into it finds no content and falls back to a
 * cold relaunch, and the hooks-marker read misses, pinning a hooked session
 * to clear resets (PILOT-1058). True when it relaunched the app itself.
 */
async function waitForIosAppReady(
  ctx: SessionPreflightContext,
  options: { rendered?: boolean; onRelaunch?: () => void } = {},
): Promise<boolean> {
  // A relaunch inside the hierarchy phase puts the app back on a bare shell,
  // so it needs the rendered-content phase even where the caller skipped it.
  let relaunched = false;
  await waitForIosAppHierarchy(ctx, () => {
    relaunched = true;
    options.onRelaunch?.();
  });
  if ((options.rendered !== false || relaunched) && ctx.config.package) {
    await waitForRenderedContent(ctx, ctx.config.package, iosHierarchyHasRenderedContent);
  }
  return relaunched;
}

/** The first phase of {@link waitForIosAppReady}: a non-empty hierarchy. */
async function waitForIosAppHierarchy(ctx: SessionPreflightContext, onRelaunch?: () => void): Promise<void> {
  const start = Date.now();
  const deadline = start + IOS_APP_READY_TIMEOUT_MS;
  // An "empty hierarchy" almost never means an empty tree: the daemon maps
  // agent snapshot failures (e.g. "Unable to lookup in current state" while
  // the app is still launching) to an empty string + errorMessage. Track the
  // last problem so the final error reports the real cause instead of the
  // misleading "hierarchy is empty".
  let lastProblem = '';
  let relaunched = false;
  while (Date.now() < deadline) {
    try {
      const h = await ctx.client.getUiHierarchy(IOS_APP_READY_POLL_DEADLINE_MS);
      if (h.hierarchyXml && h.hierarchyXml.trim().length > 0) return;
      lastProblem = h.errorMessage || '(hierarchy genuinely empty)';
    } catch (err) {
      // Agent may not be ready yet
      lastProblem = err instanceof Error ? err.message : String(err);
    }
    // Distinguish "app alive, still loading" from "app never made it to the
    // foreground" (crashed mid-launch / stuck behind SpringBoard): after a
    // grace window, relaunch once and keep polling. Guarded to a single shot
    // so a crash loop still surfaces as a failure, with a stderr breadcrumb.
    if (
      !relaunched &&
      ctx.config.package &&
      Date.now() - start >= IOS_APP_READY_RELAUNCH_AFTER_MS
    ) {
      try {
        const state = await ctx.device.getAppState(ctx.config.package, { timeout: 5_000 });
        // Consume the one-shot only once the probe answered: a transient
        // probe failure (caught below) must not permanently disable the
        // relaunch — the next poll tick gets to probe again.
        relaunched = true;
        if (state !== 'foreground') {
          process.stderr.write(
            `[tapsmith] iOS app not in foreground (${state}) after ` +
            `${Math.round((Date.now() - start) / 1000)}s waiting for readiness; relaunching once\n`,
          );
          onRelaunch?.();
          await sessionLaunch(ctx, () => ctx.device.launchApp(ctx.config.package!));
        }
      } catch {
        // Keep polling — the relaunch probe itself may hit a still-busy agent.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, HIERARCHY_POLL_INTERVAL_MS));
  }
  throw new Error(
    `iOS app not ready ${IOS_APP_READY_TIMEOUT_MS}ms after launch: ` +
    `${lastProblem || 'accessibility hierarchy is empty'}`,
  );
}

async function waitForAndroidAppHierarchy(
  ctx: SessionPreflightContext,
  initialHierarchyXml: string,
  packageName: string,
  dialogs: BlockingDialogTally,
): Promise<void> {
  let hierarchyXml = initialHierarchyXml;
  // A dialog is checked before the package: the app's nodes are still in the
  // dump underneath one, so "app present" alone would let the tests start
  // behind it.
  if (!(await clearBlockingDialog(ctx, hierarchyXml, dialogs))) {
    if (androidAppIsUp(hierarchyXml, packageName)) return;

    if (isAndroidSystemOverlay(hierarchyXml)) {
      const dismissedHierarchy = await dismissAndroidSystemOverlay(ctx, packageName);
      if (dismissedHierarchy) {
        hierarchyXml = dismissedHierarchy;
        if (androidAppIsUp(hierarchyXml, packageName)) return;
      }
    }
  }

  const deadline = Date.now() + ANDROID_APP_HIERARCHY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const h = await ctx.client.getUiHierarchy();
      hierarchyXml = h.hierarchyXml;
      // The dialog can arrive after the launch (a launcher ANR on a cold
      // emulator): clear it and keep waiting within the deadline.
      if (await clearBlockingDialog(ctx, hierarchyXml, dialogs)) continue;
      if (androidAppIsUp(hierarchyXml, packageName)) return;
      if (isAndroidSystemOverlay(hierarchyXml)) {
        const dismissedHierarchy = await dismissAndroidSystemOverlay(ctx, packageName);
        if (dismissedHierarchy) {
          hierarchyXml = dismissedHierarchy;
          if (androidAppIsUp(hierarchyXml, packageName)) return;
        }
      }
    } catch (err) {
      if (err instanceof BlockingDialogError || err instanceof AppUnderTestDialogError) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, HIERARCHY_POLL_INTERVAL_MS));
  }

  throw new Error(
    `Android app hierarchy for ${packageName} not ready ` +
    `${ANDROID_APP_HIERARCHY_TIMEOUT_MS}ms after launch; ` +
    `last hierarchy ${describeHierarchyForDiagnostics(hierarchyXml)}`,
  );
}

/**
 * One-line description of what the hierarchy actually held, for the timeout
 * message. Without it "hierarchy not ready" is the same sentence whether the
 * app crashed, a system ANR dialog owned the screen, or UIAutomator2 returned
 * nothing at all — three very different causes that each cost an hour of
 * logcat archaeology to tell apart.
 */
export function describeHierarchyForDiagnostics(hierarchyXml: string): string {
  const trimmed = hierarchyXml.trim();
  if (!trimmed) return 'was empty (UIAutomator2 returned nothing)';
  // A dump with no nodes at all: the app is mid-launch with no drawn window,
  // or the window list is genuinely empty. Distinct from "returned nothing".
  if (!trimmed.includes('<node')) return 'held no windows (app has not drawn yet)';

  const packages = [...new Set(
    [...trimmed.matchAll(/\bpackage="([^"]+)"/g)].map((m) => m[1]),
  )];
  const shown = packages.slice(0, 3).join(', ') || 'no package attributes';
  const more = packages.length > 3 ? ` (+${packages.length - 3} more)` : '';

  const title = androidAlertTitle(trimmed);
  return title
    ? `showed the system dialog "${title}" (packages: ${shown}${more})`
    : `showed packages: ${shown}${more}`;
}

/** Text of the `android:id/alertTitle` node, whichever order the attributes
 *  appear in. Both bounded to a single tag by `[^>]`. */
function androidAlertTitle(hierarchyXml: string): string | undefined {
  const ALERT_ID = 'resource-id="android:id/alertTitle"';
  for (const re of [
    new RegExp(`\\btext="([^"]+)"[^>]*${ALERT_ID}`),
    new RegExp(`${ALERT_ID}[^>]*\\btext="([^"]+)"`),
  ]) {
    const match = hierarchyXml.match(re);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/**
 * Whether the hierarchy holds a system runtime-permission prompt (AOSP's
 * `com.android.permissioncontroller` or Google's `com.google.android...`).
 * An app that requests a permission as it starts is up behind it, and the
 * prompt hides its own nodes, so the session's readiness checks count the
 * prompt as the app (the test answers it, e.g. `device.grantPermission`). The
 * agent's AppReadiness and the daemon's dump fallback apply the same rule.
 */
export function androidPermissionPromptShowing(hierarchyXml: string): boolean {
  return /\bpackage="com\.(google\.)?android\.permissioncontroller"/.test(hierarchyXml);
}

/** The configured app's own nodes, or the permission prompt it raised, are on screen. */
function androidAppIsUp(hierarchyXml: string, packageName: string): boolean {
  return hierarchyContainsPackage(hierarchyXml, packageName) || androidPermissionPromptShowing(hierarchyXml);
}

function hierarchyContainsPackage(hierarchyXml: string, packageName: string): boolean {
  return hierarchyXml.includes(`package="${packageName}"`);
}

async function dismissAndroidSystemOverlay(
  ctx: SessionPreflightContext,
  packageName: string,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ctx.device.pressBack();
      await ctx.device.waitForIdle(1_000);
      const h = await ctx.client.getUiHierarchy();
      if (hierarchyContainsPackage(h.hierarchyXml, packageName) || !isAndroidSystemOverlay(h.hierarchyXml)) {
        return h.hierarchyXml;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isAndroidSystemOverlay(hierarchyXml: string): boolean {
  return hierarchyXml.includes('package="com.android.systemui"') && (
    hierarchyXml.includes('resource-id="com.android.systemui:id/notification_panel"') ||
    hierarchyXml.includes('resource-id="com.android.systemui:id/notification_stack_scroller"') ||
    hierarchyXml.includes('resource-id="com.android.systemui:id/quick_settings_container"') ||
    hierarchyXml.includes('resource-id="com.android.systemui:id/qs_frame"')
  );
}

/**
 * Clear a system ANR/crash dialog found in `hierarchyXml`. Returns false when
 * there is no system dialog; the caller re-reads the screen after a true.
 * Throws
 * {@link AppUnderTestDialogError} when the dialog is the app under test's own
 * (after closing it) or its owner is unknown, and {@link BlockingDialogError} when other packages' dialogs keep
 * coming back past {@link MAX_BLOCKING_DIALOG_DISMISSALS}.
 *
 * Handled inline rather than by `ensureSessionReady`'s recovery: that path's
 * adb dismissal cannot read the screen while the agent holds UiAutomation, and
 * each round pays an agent restart while a hung launcher re-ANRs within
 * seconds of every app relaunch (PILOT-398).
 */
async function clearBlockingDialog(
  ctx: SessionPreflightContext,
  hierarchyXml: string,
  dialogs: BlockingDialogTally,
): Promise<boolean> {
  const title = detectBlockingSystemDialog(hierarchyXml);
  if (!title) return false;

  // No system-drawn node with the phrase: the app under test is showing
  // "… isn't responding" text of its own. Not ours to tap.
  if (!isSystemDrawnDialog(hierarchyXml)) return false;
  // The dialog's nodes all say package="android"; only the window title names
  // the owner, and only adb can read it.
  const owners = ctx.deviceSerial ? blockingDialogOwnersViaAdb(ctx.deviceSerial) : [];

  const pkg = ctx.config.package;
  const appOwnsIt = !!pkg && owners.includes(pkg);
  // Named only when unambiguous: with several error windows listed, the
  // window list cannot say which one the title belongs to.
  const owner = appOwnsIt ? pkg : owners.length === 1 ? owners[0] : undefined;
  const dialog = formatBlockingDialog(title, owner);
  if (process.env.TAPSMITH_DEBUG) {
    process.stderr.write(`[tapsmith] Blocking system dialog ${dialog}; hierarchy:\n${hierarchyXml}\n`);
  }

  if (appOwnsIt) {
    // The app under test hung or crashed: not a dialog to wave away. Close it
    // (left up, it would fail every later test on the device) and hand over
    // to ensureSessionReady's recovery. That relaunches the app and reports
    // the recovery, so a before-test preflight retries the file and beforeAll
    // runs again; if the dialog keeps coming back, this message is the error.
    const message = `The app under test is showing a system dialog: ${dialog}. `
      + 'It stopped responding or crashed. Check the app\'s logs (adb logcat) for the cause.';
    process.stderr.write(`[tapsmith] ${message} Closing it.\n`);
    // Never "Close app" while system_server's ANR is up: the tap might land
    // on its dialog, and killing it restarts the whole runtime.
    const dismissed = await dismissDialogOnce(ctx, hierarchyXml, owners.includes(SYSTEM_SERVER_PROCESS) ? NEVER_CLOSE_LABELS : CLOSE_FIRST_LABELS);
    ctx.notices.push({
      kind: 'app-dialog',
      title,
      owner,
      message: `The app under test (${pkg}) showed "${title}"; `
        + (dismissed ? 'Tapsmith dismissed it.' : 'Tapsmith could not dismiss it.'),
      timestamp: Date.now(),
    });
    throw new AppUnderTestDialogError(message);
  }
  if (owners.length === 0) {
    // dumpsys named no owner, so this may be the app under test's own dialog:
    // nothing inline may kill it or wait it out as a stranger's. The normal
    // recovery clears it and reports the relaunch, as for any session fault.
    // It may be the app's, and the recovery relaunches it: warn on the test.
    ctx.notices.push({
      kind: 'app-dialog',
      title,
      message: `A system dialog was on screen and its owner could not be read (it may be the app's own): "${title}".`,
      timestamp: Date.now(),
    });
    throw new AppUnderTestDialogError(
      `A system dialog is on screen and its owner could not be read: ${dialog}.`,
    );
  }
  if (dialogs.dismissals >= MAX_BLOCKING_DIALOG_DISMISSALS) {
    const times = dialogs.seen.get(title) ?? 0;
    const history = times === dialogs.dismissals
      ? `Tapsmith dismissed it ${times} times and it kept coming back.`
      : `Tapsmith dismissed ${dialogs.dismissals} system dialogs in a row and they kept appearing.`;
    throw new BlockingDialogError(
      `A system dialog is blocking the device: ${dialog}. ${history} `
      + 'This usually means the emulator is overloaded: close other emulators and heavy host apps, '
      + 'give the AVD more CPU cores and RAM, or cold-boot it. '
      + 'Set TAPSMITH_DEBUG=1 to log the screen\'s hierarchy.',
    );
  }

  dialogs.seen.set(title, (dialogs.seen.get(title) ?? 0) + 1);
  dialogs.dismissals++;
  // Another package's dialog: "Close app" kills the hung process and the
  // system restarts it clean, where "Wait" leaves it hung to re-ANR within
  // seconds. Never for system_server ("Process system isn't responding"):
  // killing it restarts the whole runtime, agent and app with it.
  const order = owners.includes(SYSTEM_SERVER_PROCESS) ? NEVER_CLOSE_LABELS : CLOSE_FIRST_LABELS;
  ctx.notices.push({
    kind: 'foreign-dialog',
    title,
    owner,
    message: `A system dialog from another app was on screen: ${dialog}.`,
    timestamp: Date.now(),
  });
  process.stderr.write(
    `[tapsmith] Dismissing system dialog ${dialog} `
    + `(${dialogs.dismissals}/${MAX_BLOCKING_DIALOG_DISMISSALS})\n`,
  );
  await dismissDialogOnce(ctx, hierarchyXml, order);
  await waitForDialogGone(ctx, title);
  // No relaunch: another package's dialog leaves the app under test running
  // underneath, and a launch with the configured activity is `am start -S`,
  // which would silently drop beforeAll state without the recovery signal
  // the before-test embedders retry the file on. The callers' own checks
  // bring the app back to the front if it is not there.
  return true;
}

/** Dismissal order for a dialog whose process may be killed. */
const CLOSE_FIRST_LABELS = ['Close app', ...SYSTEM_DIALOG_DISMISS_LABELS.filter((l) => l !== 'Close app')];
/** Dismissal order that never kills the dialog's process (BACK when no other button). */
const NEVER_CLOSE_LABELS = SYSTEM_DIALOG_DISMISS_LABELS.filter((l) => l !== 'Close app');

/** system_server's process name in an ANR dialog's window title. */
const SYSTEM_SERVER_PROCESS = 'system';

/** Resource ids of the ANR / crash dialog's buttons (AOSP `aerr_*`). */
const SYSTEM_DIALOG_BUTTON_IDS: Partial<Record<string, string>> = {
  'Close app': 'android:id/aerr_close',
  'Wait': 'android:id/aerr_wait',
};

/** One tap on a dismissal button the dialog shows, or BACK when none is.
 *  False when the tap itself failed. */
async function dismissDialogOnce(
  ctx: SessionPreflightContext,
  hierarchyXml: string,
  order: readonly string[],
): Promise<boolean> {
  // Only the dialog's own buttons: the app's nodes are in the dump underneath.
  // The ANR/crash buttons are tapped by their system resource id, which no app
  // control carries; `first()` because a thrashing emulator can stack two such
  // dialogs, and closing either one is progress. Any other label is tapped by
  // text only when the app shows no control with the same text.
  // A label counts when the dump has its button id (even if the button's text
  // differs from the English label) or a system node with its text.
  const hasId = (l: string) => {
    const buttonId = SYSTEM_DIALOG_BUTTON_IDS[l];
    return !!buttonId && hierarchyXml.includes(`resource-id="${buttonId}"`);
  };
  const label = order.find((l) => hasId(l) || androidSystemNodeHasText(hierarchyXml, l));
  const id = label && hasId(label) ? SYSTEM_DIALOG_BUTTON_IDS[label] : undefined;
  try {
    if (id) {
      await ctx.device.locator({ id }).first().tap();
    } else if (label && !androidAppNodeHasText(hierarchyXml, label)) {
      await ctx.device.getByText(label, { exact: true }).tap();
    } else {
      await ctx.device.pressBack();
    }
    await ctx.device.waitForIdle(1_000);
    return true;
  } catch {
    // The dialog may have gone on its own between the dump and the tap; the
    // caller re-reads the screen either way.
    return false;
  }
}

/** True when a system-drawn (`package="android"`) node's text is exactly `text`. */
function androidSystemNodeHasText(hierarchyXml: string, text: string): boolean {
  return nodesWithText(hierarchyXml, text).some((node) => node.includes('package="android"'));
}

/** True when a node of any other package has text exactly `text`. */
function androidAppNodeHasText(hierarchyXml: string, text: string): boolean {
  return nodesWithText(hierarchyXml, text).some((node) => !node.includes('package="android"'));
}

function nodesWithText(hierarchyXml: string, text: string): string[] {
  const attr = `text="${escapeXmlAttribute(text)}"`;
  return [...hierarchyXml.matchAll(/<node\b[^>]*>/g)].map(([node]) => node).filter((node) => node.includes(attr));
}

/** How long a dismissed dialog gets to leave the screen before the preflight
 *  reads it again. On an overloaded emulator it can linger past the tap, and
 *  re-reading it would count as the dialog coming back. */
const DIALOG_GONE_TIMEOUT_MS = 2_000;

/** Poll until no dialog titled `title` is on screen, bounded; best effort. */
async function waitForDialogGone(ctx: SessionPreflightContext, title: string): Promise<void> {
  const deadline = Date.now() + DIALOG_GONE_TIMEOUT_MS;
  for (;;) {
    try {
      const { hierarchyXml } = await ctx.client.getUiHierarchy(IOS_APP_READY_POLL_DEADLINE_MS);
      // An empty dump proves nothing: the agent failed to read the screen.
      if (hierarchyXml.trim() && detectBlockingSystemDialog(hierarchyXml) !== title) return;
    } catch {
      // A failed read proves nothing either; keep polling to the deadline.
    }
    if (Date.now() >= deadline) return;
    await delay(HIERARCHY_POLL_INTERVAL_MS);
  }
}

async function recoverSession(ctx: SessionPreflightContext): Promise<void> {
  // First try ADB-level dismissal — works even when the agent is dead (Android only)
  if (ctx.deviceSerial && ctx.config.platform !== 'ios') {
    dismissSystemDialogsViaAdb(ctx.deviceSerial);
  }

  // Then try agent-level dismissal if the agent is reachable
  await dismissBlockingSystemUi(ctx);
  await ctx.device.startAgent(ctx.config.package ?? '', ctx.agentApkPath, ctx.agentTestApkPath, ctx.iosXctestrunPath, ctx.iosAppPath, ctx.networkTracingEnabled ?? false);
  if (!ctx.config.package) return;

  try {
    await ctx.device.terminateApp(ctx.config.package);
  } catch {
    // App may not be running
  }

  await sessionLaunch(ctx, () => ctx.device.launchApp(ctx.config.package!, launchOptions(ctx.config)));
}

async function dismissBlockingSystemUi(ctx: SessionPreflightContext): Promise<void> {
  let hierarchy = '';
  try {
    hierarchy = (await ctx.client.getUiHierarchy()).hierarchyXml;
  } catch {
    return;
  }

  if (!detectBlockingSystemDialog(hierarchy)) return;

  for (let round = 0; round < SYSTEM_DIALOG_DISMISS_ROUNDS; round++) {
    // Only tap a label the dump we are holding actually shows. Tapping blind
    // costs a full auto-wait timeout PER ABSENT LABEL — on a loaded emulator
    // that was ~30s of the preflight budget spent waiting for buttons that
    // were never going to appear, on exactly the runs least able to spare it.
    const label = SYSTEM_DIALOG_DISMISS_LABELS.find((l) => androidHierarchyHasText(hierarchy, l));
    if (!label) break;

    try {
      await ctx.device.getByText(label, { exact: true }).tap();
      await ctx.device.waitForIdle(1_000);
    } catch {
      // The dialog may have gone on its own between the dump and the tap.
      break;
    }

    try {
      hierarchy = (await ctx.client.getUiHierarchy()).hierarchyXml;
    } catch {
      return;
    }
    if (!detectBlockingSystemDialog(hierarchy)) return;
  }

  try {
    await ctx.device.pressBack();
    await ctx.device.waitForIdle(1_000);
  } catch {
    // Best effort
  }
}

/**
 * True when the hierarchy has a node whose `text` is exactly `text`. Matches
 * what `getByText(text, { exact: true })` resolves, so it is a safe guard
 * against blind taps. Exported for tests.
 */
export function androidHierarchyHasText(hierarchyXml: string, text: string): boolean {
  return hierarchyXml.includes(`text="${escapeXmlAttribute(text)}"`);
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function launchOptions(config: Pick<TapsmithConfig, 'activity'>): LaunchAppOptions {
  return {
    ...(config.activity ? { activity: config.activity } : {}),
    waitForIdle: false,
  };
}

async function waitForHierarchy(
  client: SessionClient,
): Promise<{ hierarchyXml: string }> {
  const deadline = Date.now() + HIERARCHY_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const hierarchy = await client.getUiHierarchy();
    if (hierarchy.hierarchyXml.trim()) {
      return hierarchy;
    }
    await new Promise(resolve => setTimeout(resolve, HIERARCHY_POLL_INTERVAL_MS));
  }
  throw new Error('UI hierarchy is empty (timed out waiting for UIAutomator2)');
}

/**
 * Run one of the session layer's own launches: what follows it connects a dev
 * client itself (`waitForAppReady`, or `ensureSessionReady` after a relaunch
 * of its own), so the device's after-launch hook, meant for a test's own
 * launches, stays out of it.
 */
async function sessionLaunch<T>(ctx: { device: Pick<SessionDevice, '_sessionLaunches'> }, launch: () => Promise<T>): Promise<T> {
  ctx.device._sessionLaunches = (ctx.device._sessionLaunches ?? 0) + 1;
  try {
    return await launch();
  } finally {
    ctx.device._sessionLaunches = (ctx.device._sessionLaunches ?? 1) - 1;
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
