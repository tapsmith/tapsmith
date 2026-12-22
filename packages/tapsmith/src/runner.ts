/**
 * Minimal test runner for Tapsmith.
 *
 * Supports:
 *   - test(name, fn) / test.only / test.skip
 *   - describe(name, fn) / describe.only / describe.skip
 *   - beforeAll, afterAll, beforeEach, afterEach hooks
 *   - Sequential execution with proper error reporting
 *   - Screenshot capture on failure
 *   - Timing information
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { NetworkSnapshots } from './trace/network-snapshots.js';
import { decodeHttpBody, headerValue } from './http-body.js';
import type { TapsmithConfig, Platform, UseOptions } from './config.js';
import { pendingWaiterMark, type Device, type RouteRegistrationRecord } from './device.js';
import type { TapsmithReporter } from './reporter.js';
import { fileLoadFailureTitle, loadErrorForReport } from './load-failure.js';
import { beginTestFileImport } from './test-file-import.js';
import { APIRequestContext } from './api-request.js';
import { takeSoftErrors } from './expect.js';
import { FixtureRegistry, resolveFixtures, fixtureParameterNames, functionHasParameters, type FixtureDefinitions, type BuiltinFixtures } from './fixtures.js';
import { resolveTraceConfig, type TraceConfig } from './trace/types.js';
import { shouldRecord, shouldRetain, uiModeTraceMode } from './trace/trace-mode.js';
import { resolveVideoConfig } from './video/types.js';
import { recordOutputFile } from './output-ledger.js';
import { appendEventsToTrace, hookActionIndexOffset, packageTrace } from './trace/trace-packager.js';
import { TraceCollector, extractSourceLocation, screenshotFileName, setActiveTraceCollector, withActiveTraceCollector } from './trace/trace-collector.js';
import type { AnyTraceEvent, GroupTraceEvent, SourceLocation } from './trace/types.js';
import { getSimulatorScreenScale } from './ios-simulator.js';
import type { NetworkCaptureRoute, NetworkEntry, TraceDeviceInfo } from './trace/types.js';
import { STOPPED_BY_USER, TestAbortedError, isAbortError } from './abort.js';
import {
  appResetAction,
  appResetPolicyEquals,
  describeAction,
  KEPT_SCREENS_HINT,
  SAME_FILE_STATE_HINT,
  suggestsLeftoverState,
  resetKeptScreens,
  resolveAppResetPolicy,
  type AppResetPolicy,
  type AppResetReport,
  type PreparedState,
  type ResetCapabilities,
} from './app-reset.js';
import { collectAnsweredSystemDialogs, executeAppReset, reopenStartRoute, type ExecuteAppResetOptions, type SessionPreflightContext } from './session-preflight.js';
import { deviceGroupSize, resolveDeviceGroup, validateAppResetOptions, validateDevicesOption, validateRecordingModes } from './config.js';
import { takeActionWarnings } from './action-warnings.js';
import { type AttemptToken } from './attempt-fence.js';
import { isRunnerTimeoutError, runBounded } from './run-bounded.js';
import { closeErrorScope, mergeUnhandledErrors, openErrorScope, ownUnhandledErrors } from './unhandled-errors.js';
import { runInRouteScope, type RouteScope } from './network.js';
import { passesSelectionFilters } from './test-filter.js';
import { startLiveNetwork } from './trace/live-network.js';
import { telemetry, runEventFromResults, carryFailureKind, type RunMode } from './telemetry.js';
import { isRecoverableInfrastructureError } from './worker-protocol.js';
import { filterEntriesByHosts } from './trace/filter-hosts.js';
import { TlsRejectWarnings, osServiceTlsRejectNote, tlsRejectWarning } from './tls-reject-warning.js';
import { loopbackCaptureWarning, loopbackUnfiredRouteReason } from './loopback-capture-warning.js';
import { defineStandIns, notSupportedYet } from './not-supported.js';
import { captureFailureNotice } from './capture-warnings.js';
import { HTTPS_PASSTHROUGH_ROUTE_CAUSE, addHttpsPassthroughHint } from './https-passthrough-notice.js';
import { addStaleBuildHint, checkStaleBuilds, markStaleBuildWarningShown, pendingStaleBuildWarning, type CheckedConfig, type StaleBuild } from './stale-build.js';

// ─── Trace Device Info ───

async function buildTraceDeviceInfo(
  opts: RunOptions,
  rd: RunDevice,
  index: number,
  networkCapturing?: ReadonlySet<Device>,
): Promise<TraceDeviceInfo> {
  // The primary's serial historically came from `config.device`; group
  // members carry their own.
  const serial = rd.serial ?? (index === 0 ? opts.config.device : undefined) ?? 'unknown';
  const platform = opts.config.platform ?? 'android';
  const info: TraceDeviceInfo = {
    serial,
    name: rd.name,
    platform,
    isEmulator: serial.startsWith('emulator-'),
    devicePixelRatio: platform === 'ios' && serial !== 'unknown'
      ? getSimulatorScreenScale(serial)
      : undefined,
  };
  if (rd.device && networkCapturing?.has(rd.device) && rd.device._networkCaptureRoute) {
    info.networkCaptureRoute = rd.device._networkCaptureRoute;
  }
  if (rd.device && networkCapturing?.has(rd.device) && rd.device._networkHttpsPassthrough) {
    info.networkHttpsPassthrough = true;
  }
  if (rd.device?._fetchDeviceInfo) {
    try {
      const cached = await rd.device._fetchDeviceInfo(serial);
      if (cached.model) info.model = cached.model;
      if (cached.osVersion) info.osVersion = cached.osVersion;
      if (cached.isEmulator != null) info.isEmulator = cached.isEmulator;
    } catch { /* best-effort enrichment */ }
  }
  return info;
}

/**
 * Trace metadata for every device of the run: `device` (the primary, kept for
 * readers of older traces) and `devices` (the whole group, primary first).
 * `networkCapturing` is the set of devices whose capture started for this
 * test; each of them records the route its traffic took.
 */
async function traceDeviceMetadata(
  opts: RunOptions,
  networkCapturing?: ReadonlySet<Device>,
): Promise<{ device: TraceDeviceInfo; devices: TraceDeviceInfo[] }> {
  const group = opts.devices.length > 0 ? opts.devices : [{ name: 'device-1', device: undefined as unknown as Device }];
  const devices = await Promise.all(group.map((rd, i) => buildTraceDeviceInfo(opts, rd, i, networkCapturing)));
  return { device: devices[0], devices };
}

/** The primary device of the run (`devices[0]`), if any. */
function primaryDevice(opts: RunOptions): Device | undefined {
  return opts.devices[0]?.device;
}

/** Every device of the run, primary first. */
function allDevices(opts: RunOptions): Device[] {
  return opts.devices.map((d) => d.device);
}

/** What the actions on every device of the run have warned about since the last call. */
function takeDeviceActionWarnings(opts: RunOptions): string[] {
  const devices = allDevices(opts);
  // Optional client: lifecycle mocks have none.
  return devices.flatMap((d) => (d._client ? takeActionWarnings(d._client) : []).map((w) =>
    devices.length > 1 && d._traceDeviceId ? `[${d._traceDeviceId}] ${w}` : w));
}

/**
 * Budget for the best-effort idle wait before each test. Short on purpose: a
 * screen that never goes idle (a looping animation, a spinner) holds the
 * Android agent's wait for the full budget, and with the config timeout that
 * was 30s of silent overhead per test (PILOT-509). Matches the settle waits in
 * session-preflight.ts.
 */
const PRE_TEST_IDLE_TIMEOUT_MS = 1_000;

/**
 * Whether the device still holds routes a `beforeAll`/`afterAll` registered
 * (the test's own were removed at test end): its route manager must then
 * survive the per-test disposal, or an untraced attempt (`on-first-retry`)
 * would drop the scope's mocks for every later test (PILOT-534).
 */
function keepsScopedRoutes(d: Device): boolean {
  return d._routeManager?.hasRoutes === true;
}

/** Run `fn` against every device concurrently, swallowing per-device errors. */
async function forEachDeviceBestEffort(opts: RunOptions, fn: (device: Device) => Promise<unknown> | unknown): Promise<void> {
  await Promise.allSettled(allDevices(opts).map(async (d) => { await fn(d); }));
}

/**
 * Take the notices the preflight left on each device's session context: for
 * system dialogs a trace row for every one (when a trace is recording), and a
 * warning — held for the next test result — for the app under test's own; for
 * a missing-hooks, reinstall or Expo Go notice, the warning alone.
 */
function drainPreflightNotices(opts: RunOptions, collector: TraceCollector | null): void {
  const devices = resettableDevices(opts);
  for (const rd of devices) {
    for (const notice of rd.sessionContext.notices.splice(0)) {
      // In a group, say whose app it was.
      const message = devices.length > 1 ? `[${rd.name}] ${notice.message}` : notice.message;
      // A missing-hooks notice the session has since disproved (a slow first
      // mount the next read caught) would blame a build that is fine.
      if (notice.kind === 'hooks-missing' && rd.sessionContext.capabilities?.hooksDetected) continue;
      if (notice.kind !== 'foreign-dialog') {
        const pending = (opts._preflightWarnings ??= []);
        if (!pending.includes(message)) pending.push(message);
      }
      // Not a dialog: the reset row already shows the clear (or the
      // relaunch of the reinstalled app) it caused.
      if (notice.kind === 'hooks-missing' || notice.kind === 'app-reinstalled' || notice.kind === 'expo-go') continue;
      // Stamped now, not when the dialog was handled (possibly before this
      // trace began): rows keep their order on the timeline. The handling
      // time goes in the log.
      const now = Date.now();
      collector?.addActionEvent({
        category: 'device',
        action: 'systemDialog',
        duration: 0,
        startTime: now,
        endTime: now,
        success: true,
        detail: message,
        log: [`handled at ${new Date(notice.timestamp).toISOString()}`],
        hasScreenshotBefore: false,
        hasScreenshotAfter: false,
        hasHierarchyBefore: false,
        hasHierarchyAfter: false,
        ...(rd.device._traceDeviceId ? { deviceId: rd.device._traceDeviceId } : {}),
      });
    }
  }
}

/**
 * Whether the app's source changed after the build the devices run
 * (PILOT-1398). A failed test then says so in its error. A long-lived run
 * path (UI mode, watch, MCP) also gets a warning on the next test result,
 * once per edit, which MCP's `run_tests` lists; `tapsmith test` prints its
 * own line before the run instead, once, rather than once per worker.
 */
async function noteStaleBuilds(opts: RunOptions): Promise<void> {
  const configs: CheckedConfig[] = [opts.config];
  for (const d of opts.devices) {
    const own = d.sessionContext?.config;
    if (own) configs.push({ ...opts.config, platform: own.platform, apk: own.apk, app: own.app, rootDir: own.rootDir ?? opts.config.rootDir });
  }
  // A UI worker outlives its runs, and an app edit outside the folders UI
  // mode watches does not recycle it: it looks afresh for every file.
  const stale = await checkStaleBuilds(configs, { fresh: opts.runMode === 'ui' }).catch(() => []);
  opts._staleBuilds = stale;
  if (opts.runMode === 'test' || opts.runMode === 'test-parallel') return;
  for (const s of stale) {
    const warning = pendingStaleBuildWarning(s);
    if (!warning) continue;
    const pending = (opts._preflightWarnings ??= []);
    if (!pending.includes(warning.message)) pending.push(warning.message);
    (opts._staleBuildWarningKeys ??= new Map()).set(warning.message, warning.key);
  }
}

/** The warnings a result just took: a stale-build one among them has now been shown. */
function noteWarningsShown(opts: RunOptions, warnings: readonly string[]): void {
  const keys = opts._staleBuildWarningKeys;
  if (!keys) return;
  for (const w of warnings) {
    const key = keys.get(w);
    if (key !== undefined) markStaleBuildWarningShown(key);
  }
}

/**
 * A failure whose error already carries the stale-build note does not repeat
 * it as a warning right above it (`warnings` is edited in place).
 */
function dropWarningsTheErrorCarries(opts: RunOptions, warnings: string[], error: Error | undefined): void {
  const keys = opts._staleBuildWarningKeys;
  if (!keys || !error) return;
  for (let i = warnings.length - 1; i >= 0; i--) {
    if (keys.has(warnings[i]!) && error.message.includes(warnings[i]!)) warnings.splice(i, 1);
  }
}

/** Say on a failed test's error that the build is older than the app's source. */
function hintStaleBuild(error: Error | undefined, opts: RunOptions): void {
  // A user's stop is not a failure, and UI mode and MCP recognise it by its
  // exact message.
  if (!error || isAbortError(error) || error.message === STOPPED_BY_USER) return;
  for (const s of opts._staleBuilds ?? []) addStaleBuildHint(error, s);
}

/** Devices whose embedder supplied a session context — the ones the runner can reset. */
function resettableDevices(opts: RunOptions): Array<RunDevice & { sessionContext: SessionPreflightContext }> {
  return opts.devices.filter((d): d is RunDevice & { sessionContext: SessionPreflightContext } => !!d.sessionContext);
}

// ─── Result types ───

/**
 * Warnings emitted by the daemon's `start_network_capture` that the
 * runner has already printed once this process. Keeps repeating
 * "Network capture disabled: …" from polluting the per-test output in
 * a run where the underlying cause (e.g. SE not approved) is the same
 * for every test.
 */
const _printedCaptureWarnings = new Set<string>();
/** Rejected-certificate hosts already reported on the terminal this run (PILOT-712). */
const _tlsRejectWarnings = new TlsRejectWarnings();
/**
 * Loopback servers already warned about in this test file's run, per device
 * (PILOT-320). Reset as each file starts: a UI-mode worker runs file after
 * file in one process, and each run must show the warning again.
 */
let _loopbackWarnings = new TlsRejectWarnings();

type RawNetworkEntries = Awaited<ReturnType<Device['_stopNetworkCapture']>>['entries'];
type DeviceNetworkEntries = Array<{ deviceId?: string; entries: RawNetworkEntries }>;

/** Keep row/body identities stable as streams finish or new devices report data. */
function createNetworkMapper(testStartTime: number): (
  rawNetworkByDevice: DeviceNetworkEntries, events: readonly AnyTraceEvent[], apiEntries: NetworkEntry[],
) => Promise<NetworkEntry[]> {
  const decodedBodies = new WeakMap<Buffer, Map<string, Promise<Buffer | undefined>>>();
  const decode = (body: Buffer | undefined, headers: Record<string, string>): Promise<Buffer | undefined> => {
    if (!body?.length) return Promise.resolve(body);
    const key = JSON.stringify([headerValue(headers, 'transfer-encoding'), headerValue(headers, 'content-encoding')]);
    let cached = decodedBodies.get(body);
    if (!cached) { cached = new Map(); decodedBodies.set(body, cached); }
    let decoded = cached.get(key);
    if (!decoded) { decoded = decodeHttpBody(body, headers); cached.set(key, decoded); }
    return decoded;
  };
  const indices = new Map<string, number>();
  const stableIndex = (key: string): number => {
    let index = indices.get(key);
    if (index === undefined) { index = indices.size; indices.set(key, index); }
    return index;
  };
  return async (rawNetworkByDevice, events, apiEntries) => {
    // Collect action start times and indices; completion order may differ.
    const actionTimestamps = events
      .filter((e): e is import('./trace/types.js').ActionTraceEvent | import('./trace/types.js').AssertionTraceEvent =>
        e.type === 'action' || e.type === 'assertion')
      // `timestamp` is the step's completion time; a request the step
      // itself triggers (tap → fetch) starts before that, so anchor on
      // when the step began. Falls back to completion for events that
      // carry no start time.
      .map((e) => ({ timestamp: e.startTime ?? e.timestamp, actionIndex: e.actionIndex, deviceId: e.deviceId }));

    // A request is anchored to the latest step that started before it
    // — on the device that made it. Group members interleave in the
    // shared index space, so a global walk would hang bob's request off
    // alice's step whenever hers was the more recent one. A device with
    // no steps of its own (or an unlabelled entry) falls back to the
    // whole list.
    const findActionIndex = (startTimeMs: number, deviceId: string | undefined): number => {
      const own = deviceId ? actionTimestamps.filter((a) => a.deviceId === deviceId) : [];
      const candidates = own.length > 0 ? own : actionTimestamps;
      let best = 0;
      let bestTimestamp = -Infinity;
      for (const a of candidates) {
        if (a.timestamp <= startTimeMs && a.timestamp >= bestTimestamp) {
          best = a.actionIndex;
          bestTimestamp = a.timestamp;
        }
      }
      return best;
    };

    const networkEntries = await Promise.all(rawNetworkByDevice.flatMap(({ deviceId, entries }) => entries.map((e) => ({ deviceId, e }))).map(async ({ deviceId, e }, i) => {
      const requestHeaders = e.requestHeadersJson ? JSON.parse(e.requestHeadersJson) : {};
      const responseHeaders = e.responseHeadersJson ? JSON.parse(e.responseHeadersJson) : {};
      return {
        index: stableIndex(JSON.stringify([deviceId ?? '', e.captureId || `legacy:${i}`])),
        ...(deviceId ? { deviceId } : {}),
        actionIndex: findActionIndex(e.startTimeMs, deviceId),
        startTime: e.startTimeMs,
        observedStartTime: e.startTimeMs < testStartTime ? testStartTime : undefined,
        endTime: e.startTimeMs + e.durationMs,
        method: e.method,
        url: e.url,
        status: e.statusCode,
        contentType: e.contentType,
        requestSize: e.requestSize,
        responseSize: e.responseSize,
        duration: e.durationMs,
        inFlight: e.inFlight || undefined,
        requestHeaders,
        responseHeaders,
        requestBody: await decode(e.requestBody, requestHeaders),
        responseBody: await decode(e.responseBody, responseHeaders),
        routeAction: e.routeAction
          ? e.routeAction as import('./trace/types.js').NetworkEntry['routeAction']
          : undefined,
      };
    }));

    return [...networkEntries, ...apiEntries.map((entry, i) => ({
      ...entry, index: stableIndex(`api:${i}`),
    }))];
  };
}

function _warnCaptureOnce(prefix: string, msg: string): void {
  const key = `${prefix}:${msg}`;
  if (_printedCaptureWarnings.has(key)) return;
  _printedCaptureWarnings.add(key);
  console.warn(`[tapsmith] ${prefix}: ${msg}`);
}

/**
 * Warn that a test's `device.route()` handlers could never fire because no
 * network proxy was running. Once per test (and device) per process, so a
 * suite of route-using tests names each one without repeating on retries.
 * `captureAttempted`: this attempt tried to start capture and it failed — the
 * cause is that failure (warned separately), not the trace settings.
 */
function _warnRoutesWithoutProxy(fullName: string, deviceName: string | undefined, captureAttempted: boolean): void {
  const who = deviceName ? `[${deviceName}] ` : '';
  const why = captureAttempted
    ? 'but network capture failed to start on this device (see the "Network capture" warning above), ' +
      'so no request could reach them.'
    : 'but network capture was not running, so no request could reach them. Routes go through the ' +
      'network proxy, which the test runner starts with the session when the run\'s test files call ' +
      'route(), waitForRequest() or waitForResponse(), on the first such call of a test file, or for a ' +
      'test whose trace records network traffic.';
  _warnCaptureOnce(
    'device.route() handlers never fired',
    `${who}"${fullName}" registered route handlers, ${why} ` +
      'See https://tapsmith.dev/guides/network/#prerequisites',
  );
}

/**
 * Start one device's network capture, warning (once per run) when it fails or
 * the daemon reports something capture cannot do. Used for a trace that
 * records network, and on demand otherwise (PILOT-775). Resolves whether the
 * daemon confirmed capture.
 */
async function startNetworkCaptureOn(d: Device, multiDevice: boolean, httpPorts: number[] | undefined): Promise<boolean> {
  const forDevice = (msg: string): string =>
    multiDevice && d._traceDeviceId ? `[${d._traceDeviceId}] ${msg}` : msg;
  try {
    const res = await d._startNetworkCapture({ requireIsolation: multiDevice, httpPorts });
    if (!res.success && res.errorMessage) {
      // Once per session: in full the first time, in one line on the first
      // start of a later run (a watch or MCP re-run is a fresh process).
      const notice = captureFailureNotice(forDevice(res.errorMessage));
      if (notice === 'full') {
        console.warn(`[tapsmith] Network capture disabled: ${forDevice(res.errorMessage)}`);
      } else if (notice === 'repeat') {
        console.warn(`[tapsmith] Network capture disabled: ${forDevice(
          'still unavailable, for the reason an earlier run of this session printed (tried again on each test)',
        )}`);
      }
    } else if (res.errorMessage) {
      // The daemon joins independent warnings with newlines, and which ones
      // appear varies between the first start and the per-test reuse of a
      // running proxy; dedupe each on its own so a persistent one prints
      // once per run.
      for (const line of res.errorMessage.split('\n')) {
        if (line.trim()) _warnCaptureOnce('Network capture warning', forDevice(line));
      }
    }
    return res.success;
  } catch (err) {
    _warnCaptureOnce(
      'Network capture failed to start',
      forDevice(err instanceof Error ? err.message : String(err)),
    );
    return false;
  }
}

/**
 * Let every device start network capture on demand (PILOT-775): the first
 * route(), waitForRequest() or waitForResponse() of a test or hook starts it
 * when no trace already has, so mocking needs no config. The proxy then stays
 * up like a traced one — drained after each test, released at close(). Armed
 * for the file, and re-armed for each test attempt so a failed start is tried
 * once more per test rather than on every call.
 */
function armOnDemandNetworkCapture(opts: RunOptions): void {
  const devices = allDevices(opts);
  const httpPorts = resolveTraceConfig(opts.config.trace).networkHttpPorts;
  for (const d of devices) {
    d._setOnDemandNetworkCapture?.(async () => {
      await startNetworkCaptureOn(d, devices.length > 1, httpPorts);
    });
  }
}

/**
 * Start every device's proxy now, before the file's worker fixtures, hooks
 * and first test, when the run's test files use the network APIs
 * (`RunOptions.networkApisInRun`): connections the app opens from
 * here on go through it, so a test that mocks a server an earlier test
 * already talked to still sees its requests. Once per device — usually the
 * session open already did it, before the app launched; this covers sessions
 * that adopted a running app (watch and MCP re-runs, an adopted UI-mode
 * primary). Silent, like the open's start: the start at the beginning of
 * each test reports a running proxy's warnings inside that test, and a failed
 * start is tried again, and reported, by the on-demand start of a test that
 * needs it.
 */
async function startSessionNetworkCapture(opts: RunOptions): Promise<void> {
  if (!opts.networkApisInRun) return;
  const devices = allDevices(opts);
  const httpPorts = resolveTraceConfig(opts.config.trace).networkHttpPorts;
  for (const d of devices) {
    // The app is already running here: the session open did not start the
    // proxy before launching it (it adopted a running app, or the run's
    // first mocking test was written after the session opened).
    await d._startNetworkProxyForSession?.({ requireIsolation: devices.length > 1, httpPorts, appRunning: true });
  }
}

/**
 * Warn that a failed test's routes never fired although the proxy was running, when
 * the capture shows why (PILOT-775): the device passed HTTPS through
 * uncaptured (a Google Play emulator image cannot trust Tapsmith's CA, nor
 * an iOS simulator whose CA install failed; a
 * configured or certificate-rejecting host is tunneled), or the proxy only
 * came up with the test's first route, or with its file in a session whose
 * app was already running, after the app may have opened the
 * connections it went on using. Also (PILOT-1196): the proxy captured a
 * request matching a route before that route was registered (an app that
 * fetches as it launches), or captured nothing from the app at all. None
 * shows: nothing to say — the app may simply not have made the request.
 */
function _warnUnfiredRoutes(
  fullName: string,
  deviceName: string | undefined,
  reasons: {
    passthroughHosts: string[];
    proxyStartedLate: 'mid-test' | 'after-launch' | undefined;
    /** Requests matching a route that the proxy captured before that route was registered. */
    earlyRequests: EarlyRouteRequest[];
    /** Whether the proxy saw any request from the app; undefined when this test drained no capture. */
    appTrafficSeen: boolean | undefined;
    /** Loopback servers the app connected to, which capture cannot see (PILOT-320). */
    loopbackDestinations: string[];
    /** The device passes all its HTTPS through uncaptured (no trusted CA), whether or not the proxy saw a host. */
    httpsPassthroughDevice: boolean;
  },
): void {
  const possible: string[] = [];
  // A property of the device, not of what this test happened to send: named
  // first, and even when the proxy saw no request at all.
  if (reasons.httpsPassthroughDevice && reasons.passthroughHosts.length === 0) {
    possible.push(
      `${HTTPS_PASSTHROUGH_ROUTE_CAUSE} (if the app's request is HTTPS, this is why the routes did not fire)`,
    );
  }
  if (reasons.loopbackDestinations.length > 0) {
    possible.push(loopbackUnfiredRouteReason(reasons.loopbackDestinations));
  }
  if (reasons.earlyRequests.length > 0) {
    const shown = reasons.earlyRequests.slice(0, 3).map((r) =>
      `${r.method ? `${r.method} ` : ''}${r.url} ${formatLeadTime(r.msBefore)} before the route for ${r.pattern} was registered`,
    );
    const more = reasons.earlyRequests.length > 3 ? `, and ${reasons.earlyRequests.length - 3} more` : '';
    possible.push(
      `the app sent ${shown.join(', and ')}${more} — a route only sees requests sent after it is registered ` +
        '(register it before the step that sends the request: relaunch the app after registering it, with ' +
        'device.restartApp(), or register it in beforeAll and reset with a relaunch before every test — appReset ' +
        "'restart' or 'clear' with appResetScope 'test'; a warm reset does not relaunch the app), and the app may answer a repeat of that " +
        'request from its HTTP cache, which no route sees',
    );
  }
  if (reasons.appTrafficSeen === false) {
    possible.push(
      'the network proxy saw no request from the app during this test (if the test reached the step that sends ' +
        'the request, the app may have sent it over a connection it opened before the proxy started, or answered ' +
        'it from its HTTP cache)',
    );
  }
  if (reasons.passthroughHosts.length > 0) {
    const hosts = reasons.passthroughHosts.slice(0, 5).join(', ') +
      (reasons.passthroughHosts.length > 5 ? `, and ${reasons.passthroughHosts.length - 5} more` : '');
    possible.push(
      `HTTPS to ${hosts} passed through the network proxy uncaptured, where routes cannot see it ` +
        "(the device does not trust Tapsmith's CA — a Google Play emulator image has no adb root, so use a " +
        'Google APIs image; on an iOS simulator, installing the CA failed, as the "Network capture warning" ' +
        "printed when capture started says —, the host is in trace.networkPassthroughHosts, or the app rejected " +
        "Tapsmith's certificate)",
    );
  }
  if (reasons.proxyStartedLate === 'after-launch') {
    possible.push(
      'the network proxy started at the beginning of this file, after the app was already running ' +
        '(the session\'s first test that mocks was written after it started, or the app was launched before ' +
        'the session), and connections the app had already opened bypass it until the app is relaunched ' +
        '(relaunch the app — a clear reset or device.restartApp() — or restart watch or UI mode, which then ' +
        'starts the proxy before the app launches)',
    );
  }
  if (reasons.proxyStartedLate === 'mid-test') {
    possible.push(
      'the network proxy started on demand during this test or its hooks, and connections the app had ' +
        'already opened bypass it (Tapsmith starts it with the session when it finds route(), ' +
        'waitForRequest() or waitForResponse() in the run\'s test files or the local modules they import, ' +
        'and did not find this call — make it from a test file or a local helper rather than an npm ' +
        'package or a computed method name, or record network in the trace so the proxy starts with each test)',
    );
  }
  if (possible.length === 0) return;
  possible.push('the app never sent a request matching the route patterns');
  const who = deviceName ? `[${deviceName}] ` : '';
  _warnCaptureOnce(
    'device.route() handlers never fired',
    `${who}"${fullName}" registered route handlers and none of them fired. Possible reasons: ` +
      possible.map((p, i) => `(${i + 1}) ${p}`).join('; ') +
      '. See https://tapsmith.dev/guides/network/#prerequisites',
  );
}

/**
 * When the current test file's run began (its root scope), so the
 * unfired-route reasons ignore what the proxy captured before it — between
 * runs of a UI-mode, watch or MCP session, say (PILOT-1196). A worker runs
 * one file at a time.
 */
let _fileRunStartedAtMs: number | undefined;

/** A captured request that matched a route registered after it was sent (PILOT-1196). */
interface EarlyRouteRequest {
  method: string;
  url: string;
  pattern: string;
  msBefore: number;
}

/** A captured request, as the unfired-route reasons read it. */
interface CapturedAppRequest {
  method: string;
  url: string;
  startTimeMs: number;
  routeAction: string;
}

/**
 * The captured requests (not passed through: those carry only a host; not
 * WebSockets, which routes never see) that matched one of the test's routes
 * before it was registered, oldest first, each named once against the first
 * route it matches.
 */
function earlyRouteRequests(
  requests: CapturedAppRequest[],
  registrations: RouteRegistrationRecord[],
): EarlyRouteRequest[] {
  const early: EarlyRouteRequest[] = [];
  for (const req of [...requests].sort((a, b) => a.startTimeMs - b.startTimeMs)) {
    if (req.routeAction === 'passthrough') continue;
    // Routes never apply to a WebSocket (PILOT-246), as in Playwright.
    if (/^wss?:/i.test(req.url)) continue;
    const route = registrations.find((r) => req.startTimeMs < r.registeredAtMs && r.matches(req.url));
    if (route) {
      early.push({ method: req.method, url: req.url, pattern: route.pattern, msBefore: route.registeredAtMs - req.startTimeMs });
    }
  }
  return early;
}

function formatLeadTime(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** How a test ended. */
export type TestStatus = 'passed' | 'failed' | 'skipped';

/** One test's outcome, as reporters receive it. */
export interface TestResult {
  /** The test's own title. */
  name: string;
  /** The titles of its describe blocks and the test, joined with " > ". */
  fullName: string;
  /** Whether the test passed, failed or was skipped. */
  status: TestStatus;
  /**
   * How long this attempt took, in milliseconds, setup and hooks included. A
   * retried test reports each attempt as its own result.
   */
  durationMs: number;
  /** The error that failed the test, when it failed. */
  error?: Error;
  /** Path to the screenshot taken for this test, if one was kept. */
  screenshotPath?: string;
  /** Path to the trace archive, if recorded. */
  tracePath?: string;
  /** Path to the recorded MP4 video, if `video` was enabled and retained. */
  videoPath?: string;
  /** Index of the worker that ran this test (only set in parallel mode). */
  workerIndex?: number;
  /** Project name this test belongs to (only set when projects are configured). */
  project?: string;
  /** Zero-based attempt number on which this result was recorded (omitted for first run). */
  retry?: number;
  /**
   * The first failed attempt's error, kept on a flaky (passed-on-retry)
   * result so reporters can show why the test flaked. The failed attempt's
   * trace/screenshot/video are linked via the regular path fields.
   */
  firstAttemptError?: Error;
  /**
   * For flaky (passed-on-retry) results: which of the linked artifacts came
   * from the first failed attempt rather than the passing retry, so
   * reporters can label them (a failure screenshot under a green ✓ is
   * confusing otherwise). Artifacts can mix: e.g. trace from the failed
   * attempt (retain-on-failure) alongside a video from the retry
   * (on-first-retry).
   */
  failedAttemptArtifacts?: { screenshot?: boolean; trace?: boolean; video?: boolean };
  /** @internal True when this result represents a failed attempt that will be retried. */
  _willRetry?: boolean;
  /** Path to the test file this result belongs to. */
  filePath?: string;
  /**
   * Scope setup time (declared app reset + beforeAll hooks) attributed to
   * this test because it was the first to run in its scope. Already included
   * in `durationMs`, mirroring how Playwright counts fixture setup.
   */
  setupMs?: number;
  /**
   * Things that happened to this test's session that did not fail it but that
   * a reader should know — e.g. the app under test showed an ANR or crash
   * dialog that the preflight closed before retrying.
   */
  warnings?: string[];
  /**
   * True when this result stands for a whole file rather than a test in it —
   * the file failed to load (a missing module, an error thrown at import), so
   * none of its tests could be registered or run. Its `name` and
   * `fullName` are `<file name> — failed to load`; `filePath` names the file.
   */
  fileLevelFailure?: boolean;
}

/** A describe block's results: its tests and nested blocks. */
export interface SuiteResult {
  /**
   * The describe block's full title: the titles of it and its enclosing
   * blocks joined with " > " (empty for a file's root suite).
   */
  name: string;
  /** Results of the tests declared directly in this block. */
  tests: TestResult[];
  /** Results of the nested describe blocks. */
  suites: SuiteResult[];
  /** Wall time of the block, in milliseconds, its hooks and nested blocks included. */
  durationMs: number;
}

// ─── Fixtures ───

/** The built-in fixtures every test and hook receives. */
export interface TestFixtures {
  /** The primary device — an alias for `devices[0]`. */
  device: Device;
  /**
   * Every device this test drives, in the order declared by the project's
   * `use.devices`. One entry without `devices` configured. Destructure by
   * position (`{ devices: [alice, bob] }`) to drive two app sessions from one
   * test — the mobile analogue of Playwright's multi-context tests.
   */
  devices: Device[];
  /** API request context for making HTTP calls during tests. */
  request: APIRequestContext;
  /** Name of the project running this test, if projects are configured. */
  projectName?: string;
  /**
   * Platform the device under test is running on (`'android'` or `'ios'`).
   * Sourced from the resolved config so tests can branch on platform without
   * relying on project-name conventions, which differ between the multi-device
   * config and the single-platform configs. Always set — defaults to
   * `'android'` when `config.platform` is unset (mirrors the
   * `TapsmithConfig.platform` doc default), so test branches like
   * `if (platform === 'android') ...` cannot silently skip both arms when a
   * caller forgets to declare the platform.
   */
  platform: Platform;
}

// ─── Per-scope option overrides ───

// UseOptions is defined in config.ts (where TapsmithConfig lives) to avoid circular deps.
// Re-exported here for backward compatibility.
export type { UseOptions } from './config.js';

// ─── Internal registration types ───

type HookFn = ((fixtures: TestFixtures) => void | Promise<void>) | (() => void | Promise<void>);

/** Test functions can either take fixtures or no arguments. */
type TestCallback = ((fixtures: TestFixtures) => void | Promise<void>) | (() => void | Promise<void>);

interface TestEntry {
  name: string;
  fn: TestCallback;
  only: boolean;
  skip: boolean;
  registry?: FixtureRegistry;
  /** Where the test was declared: in the test file, or a module it imports. */
  location?: SourceLocation;
}

interface HookEntry {
  fn: HookFn
  registry?: FixtureRegistry
  /** Where the hook was registered — named by its timeout error. */
  location?: SourceLocation
}

type HookKind = 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach';

/** The registering call's user-code frame (the `beforeEach(…)` line). */
function hookLocation(): SourceLocation | undefined {
  return extractSourceLocation(new Error().stack ?? '');
}

interface SuiteEntry {
  name: string;
  fn: () => void;
  only: boolean;
  skip: boolean;
  /** Set by `describe.serial()`; a `describe.configure({ mode })` inside the body overrides it. */
  mode?: DescribeMode;
  ctx?: SuiteContext;
}

// ─── Global registration state ───

interface SuiteContext {
  tests: TestEntry[];
  suites: SuiteEntry[];
  beforeAll: HookEntry[];
  afterAll: HookEntry[];
  beforeEach: HookEntry[];
  afterEach: HookEntry[];
  useOptions?: UseOptions;
  /** `'serial'`: a failed test skips the rest of this scope. */
  mode?: DescribeMode;
  /**
   * Set by a describe-level `test.skip(condition)`: every test of
   * this scope, nested describes included, is skipped and no hook runs.
   */
  skipped?: boolean;
}

// Store registration state on globalThis so ESM and CJS module instances
// share the same context stack. Without this, CJS projects (no "type":
// "module") get a separate module instance when tsx loads the test file,
// and describe()/test() calls write to an empty stack.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const G = globalThis as any;
const STACK_KEY = Symbol.for('tapsmith.contextStack');
const REGISTRY_KEY = Symbol.for('tapsmith.fixtureRegistry');
if (!G[STACK_KEY]) G[STACK_KEY] = [] as SuiteContext[];
if (!G[REGISTRY_KEY]) G[REGISTRY_KEY] = new FixtureRegistry();

function getContextStack(): SuiteContext[] { return G[STACK_KEY] as SuiteContext[]; }
function setContextStack(v: SuiteContext[]): void { G[STACK_KEY] = v; }
function getActiveFixtureRegistry(): FixtureRegistry { return G[REGISTRY_KEY] as FixtureRegistry; }
function setActiveFixtureRegistry(v: FixtureRegistry): void { G[REGISTRY_KEY] = v; }

/** Get the current fixture registry (used by the runner). */
export function getFixtureRegistry(): FixtureRegistry {
  return getActiveFixtureRegistry();
}

function currentContext(): SuiteContext {
  const stack = getContextStack();
  return stack[stack.length - 1];
}

function pushContext(): SuiteContext {
  const ctx: SuiteContext = {
    tests: [],
    suites: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
  };
  getContextStack().push(ctx);
  return ctx;
}

function popContext(): SuiteContext {
  return getContextStack().pop()!;
}

/**
 * Promises returned by async describe() callbacks while a file's tree was
 * collected, for {@link settleAsyncDescribes}. Reset per file.
 */
let asyncDescribeBodies: Array<{ name: string; settled: Promise<unknown> }> = [];

function materializeSuiteEntry(entry: SuiteEntry): SuiteContext {
  if (entry.ctx) return entry.ctx;
  const ctx = pushContext();
  if (entry.mode) ctx.mode = entry.mode;
  try {
    const returned: unknown = entry.fn();
    if (isThenable(returned)) {
      const settled = Promise.resolve(returned);
      // Handled from the start: a later describe can throw before
      // settleAsyncDescribes() runs, and the file has failed to load then
      // anyway — this one's rejection must not outlive it unhandled.
      settled.catch(() => {});
      asyncDescribeBodies.push({ name: entry.name, settled });
    }
    entry.ctx = popContext();
    return entry.ctx;
  } catch (err) {
    popContext();
    throw err;
  }
}

// ─── Focus (`.only`) ───

/**
 * Whether a scope holds a focused entry: a `.only` test, or a describe that
 * is `.only` or holds one beneath it. In such a scope only the focused
 * entries run, as Playwright's `.only` filters the whole tree: a `.only` deep
 * in a describe also leaves out the tests and describes beside that describe.
 */
function holdsFocus(ctx: SuiteContext): boolean {
  return ctx.tests.some((t) => t.only) || ctx.suites.some(suiteFocused);
}

/**
 * Whether a describe survives its scope's focus: it is `.only` itself (and
 * then runs whole, unless it holds a `.only` of its own), or holds one.
 */
function suiteFocused(entry: SuiteEntry): boolean {
  return entry.only || holdsFocus(materializeSuiteEntry(entry));
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Settle the async describe() callbacks met while collecting a file's tree.
 * Tests are collected synchronously, so such a callback is fine only if it
 * registers everything before its first await. One that rejects, or is still
 * running a moment later, is a load error of its file (PILOT-543) — before,
 * a rejection was unhandled and killed the whole run.
 */
async function settleAsyncDescribes(): Promise<void> {
  const bodies = asyncDescribeBodies;
  asyncDescribeBodies = [];
  if (bodies.length === 0) return;
  const outcomes = bodies.map((body) => {
    const outcome: { done: boolean; error?: unknown; rejected: boolean } = { done: false, rejected: false };
    body.settled.then(
      () => { outcome.done = true; },
      (err: unknown) => { outcome.done = true; outcome.rejected = true; outcome.error = err; },
    );
    return outcome;
  });
  // One macrotask: long enough for a callback that never really awaited
  // anything to finish, and short enough not to wait on real I/O.
  await new Promise<void>((resolve) => setImmediate(resolve));
  bodies.forEach((body, i) => {
    const outcome = outcomes[i];
    if (outcome.rejected) throw outcome.error;
    if (!outcome.done) {
      throw new Error(
        `describe('${body.name}') callback is still running after it returned: Tapsmith collects the tests a describe() `
        + 'callback registers synchronously, so a test registered after an await is lost. '
        + 'Remove the await (and async) from the callback; do the async work in a beforeAll hook or the tests.',
      );
    }
  });
}

function collectFixtureRegistries(ctx: SuiteContext, registries: Set<FixtureRegistry>): void {
  for (const t of ctx.tests) {
    if (t.registry) registries.add(t.registry);
  }
  for (const h of [...ctx.beforeAll, ...ctx.afterAll, ...ctx.beforeEach, ...ctx.afterEach]) {
    if (h.registry) registries.add(h.registry);
  }
  for (const suite of ctx.suites) {
    collectFixtureRegistries(materializeSuiteEntry(suite), registries);
  }
}

/** Where each test a file registered was declared, in every describe (each already materialized). */
function registeredTestFiles(ctx: SuiteContext): Array<string | undefined> {
  return [
    ...ctx.tests.map((t) => t.location?.file),
    ...ctx.suites.flatMap((suite) => registeredTestFiles(materializeSuiteEntry(suite))),
  ];
}

// ─── Public registration API ───

/**
 * The `test` function: declares a test, and carries `test.describe`,
 * `test.use`, `test.extend`, `test.skip` and the hooks.
 */
export interface TestFn<Fixtures extends object = TestFixtures> {
  /** Declare a test. `fn` receives the fixtures (`device`, …). */
  (name: string, fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)): void;
  /**
   * Declare a focused test. When any test or describe in the run is
   * focused, only the focused ones run: the other tests and describes of
   * its file are skipped, and a `tapsmith test` run leaves out every file
   * that has no focused test.
   */
  only: (name: string, fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)) => void;
  /** Skip a test, a scope or the running test; see `SkipFn`. */
  skip: SkipFn<Fixtures>;
  /**
   * Override configuration options for all tests in the current describe scope.
   * Overrides cascade — inner describe blocks inherit and can further override.
   *
   * ```ts
   * describe("slow screen", () => {
   *   test.use({ timeout: 60000 })
   *   test("animation completes", async ({ device }) => { ... })
   * })
   * ```
   */
  use: (options: UseOptions) => void;
  /**
   * Playwright's `test.describe` — the same API as the bare `describe` export,
   * including `.only`, `.skip`, `.serial` and `.configure`.
   *
   * ```ts
   * test.describe("login", () => {
   *   test("works", async ({ device }) => { ... })
   * })
   * ```
   */
  describe: DescribeFn;
  /**
   * Create a new test function with additional fixtures.
   *
   * ```ts
   * const test = base.extend<{ auth: Device }>({
   *   auth: [async ({ device }, use) => {
   *     await loginHelper(device)
   *     await use(device)
   *   }, { scope: 'worker' }],
   * })
   * ```
   */
  extend: <T extends Record<string, unknown>>(
    definitions: FixtureDefinitions<T, Fixtures & T>,
  ) => TestFn<Fixtures & T>;
  /**
   * Run `fn` once before the tests of the enclosing describe block (or file),
   * and again when a failed test's retry or a later test starts from a fresh app.
   */
  beforeAll: (fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)) => void;
  /**
   * Run `fn` once after the tests of the enclosing describe block (or file),
   * and also before a failed test's retry or a later test starts from a fresh app.
   */
  afterAll: (fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)) => void;
  /** Run `fn` before each test of the enclosing describe block (or file). */
  beforeEach: (fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)) => void;
  /** Run `fn` after each test of the enclosing describe block (or file). */
  afterEach: (fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)) => void;
}

/**
 * Playwright's `test.skip` overloads.
 *
 * ```ts
 * test.skip("broken", async ({ device }) => { ... })   // declare a skipped test
 *
 * test.describe("ci only", () => {
 *   test.skip(!process.env.CI, "needs the CI backend")   // skip the whole scope
 *   test("...", async ({ device }) => { ... })
 * })
 *
 * test("ios only", async ({ platform }) => {
 *   test.skip(platform !== "ios", "iOS only")            // skip the running test
 * })
 * ```
 */
export interface SkipFn<Fixtures extends object = TestFixtures> {
  /** Declare a test that is reported as skipped and never runs. */
  (name: string, fn: ((fixtures: Fixtures) => void | Promise<void>) | (() => void | Promise<void>)): void;
  /**
   * In a describe block or at the top of a file: skip every test of that
   * scope. Inside a test, hook or fixture: skip the running test (or, in
   * `beforeAll`, every test of the scope) and stop it there.
   */
  (): void;
  /** Like `test.skip()`, but only when `condition` is truthy. */
  (condition: boolean, description?: string): void;
}

/**
 * How the tests of a describe scope relate to each other.
 * - `'default'`: independent tests (a failure does not affect the others).
 * - `'serial'`: a failed test skips every later test of the scope, including
 *   nested describes (Playwright `test.describe.serial`).
 * - `'parallel'`: accepted for Playwright compatibility. Tapsmith runs the
 *   tests of a file in order on one device, so this behaves like `'default'`;
 *   use `--workers` to run files in parallel.
 */
export type DescribeMode = 'default' | 'parallel' | 'serial';

/** Options for `test.describe.configure()` (Playwright's shape). */
export interface DescribeConfigureOptions {
  /** How the scope's tests relate: `'default'`, `'serial'` or `'parallel'`. */
  mode?: DescribeMode;
  /** Retry count for failed tests in this scope — same as `test.use({ retries })`. */
  retries?: number;
  /** Action/assertion timeout for this scope (ms) — same as `test.use({ timeout })`. */
  timeout?: number;
}

/** The `describe` function (also `test.describe`): groups tests under a title. */
export interface DescribeFn {
  /** Declare a group of tests; `fn` declares them synchronously. */
  (name: string, fn: () => void): void;
  /**
   * Declare a focused group. It runs whole, unless it holds focused tests
   * or groups of its own, which it is then narrowed to. As with `test.only`,
   * everything unfocused in the run is left out.
   */
  only: (name: string, fn: () => void) => void;
  /** Declare a group whose tests are all reported as skipped. */
  skip: (name: string, fn: () => void) => void;
  /**
   * Declare a group of tests that depend on each other: when one fails, the
   * rest of the group (nested describes included) is skipped.
   */
  serial: ((name: string, fn: () => void) => void) & {
    only: (name: string, fn: () => void) => void;
  };
  /**
   * Configure the enclosing describe scope, or the whole file when called at
   * the top level.
   *
   * ```ts
   * test.describe.configure({ mode: "serial", retries: 1 })
   * ```
   */
  configure: (options: DescribeConfigureOptions) => void;
}

/**
 * Validate the scope options shared by `test.use()` and
 * `test.describe.configure()`; `api` names the caller in the message.
 */
function validateScopeTimeoutAndRetries(options: { timeout?: number; retries?: number }, api: string): void {
  if (options.timeout !== undefined && !(typeof options.timeout === 'number' && options.timeout > 0)) {
    throw new Error(`${api} timeout must be a positive number`);
  }
  if (options.retries !== undefined && !(typeof options.retries === 'number' && options.retries >= 0)) {
    throw new Error(`${api} retries must be a non-negative number`);
  }
}

/** How to keep a Playwright tag without the details object. */
const TAG_HINT = (title: string): string =>
  `To keep a tag, put it in the title ('${title} @smoke') and run the tagged tests with --grep @smoke.`;

/**
 * The title and test function of a `test()` or `test.only()` declaration,
 * refusing the call shapes Tapsmith does not support at load time. Without
 * this, Playwright's `(title, details, callback)` form stores the details
 * object as the test function and drops the callback, and fails only when
 * the test runs, with a raw TypeError.
 */
function testDeclaration(api: string, args: unknown[]): [string, TestCallback] {
  const [name, second, third] = args;
  if (typeof name !== 'string') {
    throw new Error(`${api}() takes a title string and a test function: ${api}('my test', async () => { ... }).`);
  }
  if (typeof second === 'function') return [name, second as TestCallback];
  if (second !== null && typeof second === 'object' && typeof third === 'function') {
    throw new Error(
      `${api}('${name}', details, callback): the details object (tag, annotation) isn't supported yet. `
      + `Drop it and call ${api}('${name}', async () => { ... }). ${TAG_HINT(name)}`,
    );
  }
  throw new Error(
    `${api}('${name}') needs a test function: ${api}('${name}', async () => { ... }). `
    + `Got ${second === null ? 'null' : typeof second} instead.`,
  );
}

function createTestFn<F extends object = TestFixtures>(registry: FixtureRegistry): TestFn<F> {
  const syncRegistry = () => { setActiveFixtureRegistry(registry); };
  const fn = Object.assign(
    (...args: unknown[]) => {
      const [name, testFn] = testDeclaration('test', args);
      syncRegistry();
      currentContext().tests.push({ name, fn: testFn, only: false, skip: false, registry, location: hookLocation() });
    },
    {
      only: (...args: unknown[]) => {
        const [name, testFn] = testDeclaration('test.only', args);
        syncRegistry();
        currentContext().tests.push({ name, fn: testFn, only: true, skip: false, registry, location: hookLocation() });
      },
      skip: (...args: unknown[]) => {
        if (typeof args[0] === 'string' && typeof args[1] === 'function') {
          syncRegistry();
          currentContext().tests.push({ name: args[0], fn: args[1] as TestCallback, only: false, skip: true, registry, location: hookLocation() });
          return;
        }
        applySkipModifier(args);
      },
      use: (options: UseOptions) => {
        syncRegistry();
        validateScopeTimeoutAndRetries(options, 'test.use()');
        validateAppResetOptions(options, 'test.use()');
        validateRecordingModes(options, 'test.use()');
        if (options.devices !== undefined) {
          // Every other device-shaping key is silently ignored here (the worker
          // is bound before the file is imported); a group declared this way
          // would leave the test destructuring devices that never exist, so
          // fail with the fix instead.
          throw new Error(
            'test.use({ devices }) is not supported: the device group is bound to the worker before any test runs. '
            + 'Declare it on a project instead: projects: [{ name, testMatch, use: { devices: 2 } }].',
          );
        }
        validateDevicesOption(options, 'test.use()');
        const ctx = currentContext();
        ctx.useOptions = { ...ctx.useOptions, ...options };
      },
      describe,
      extend: <T extends Record<string, unknown>>(
        definitions: FixtureDefinitions<T, F & T>,
      ): TestFn<F & T> => {
        const childRegistry = new FixtureRegistry();
        // Cast needed: register() is typed for BuiltinFixtures but F may be a wider fixture set
        childRegistry.register(definitions as FixtureDefinitions<T, BuiltinFixtures & T>);
        const merged = registry.merge(childRegistry);
        setActiveFixtureRegistry(merged);
        return createTestFn<F & T>(merged);
      },
      beforeAll: (hookFn: HookFn) => { syncRegistry(); currentContext().beforeAll.push({ fn: hookFn, registry, location: hookLocation() }); },
      afterAll: (hookFn: HookFn) => { syncRegistry(); currentContext().afterAll.push({ fn: hookFn, registry, location: hookLocation() }); },
      beforeEach: (hookFn: HookFn) => { syncRegistry(); currentContext().beforeEach.push({ fn: hookFn, registry, location: hookLocation() }); },
      afterEach: (hookFn: HookFn) => { syncRegistry(); currentContext().afterEach.push({ fn: hookFn, registry, location: hookLocation() }); },
    },
  // Object.assign can't infer the generic F — cast through unknown is safe
  // because each property is typed correctly in the object literal above.
  ) as unknown as TestFn<F>;
  defineStandIns(fn, TEST_STAND_INS);
  return fn;
}

// ─── test.skip modifiers (PILOT-546) ───

/**
 * Thrown by a runtime `test.skip()` to stop the running test, hook or
 * fixture; the runner turns it into a skipped result instead of a failure.
 */
/** Brand for cross-instance checks: CJS projects load a second copy of this module. */
const TEST_SKIP_BRAND = Symbol.for('tapsmith.TestSkipError');

class TestSkipError extends Error {
  readonly [TEST_SKIP_BRAND] = true;

  constructor(description: unknown) {
    super(typeof description === 'string' && description ? `Test skipped: ${description}` : 'Test skipped');
    this.name = 'TestSkipError';
  }
}

/** Brand-based like isAbortError: the user's file may throw another instance's class. */
function isTestSkip(err: unknown): err is TestSkipError {
  return typeof err === 'object' && err !== null && (err as Record<symbol, unknown>)[TEST_SKIP_BRAND] === true;
}

/**
 * `test.skip()`, `test.skip(condition)` and `test.skip(condition, description)`.
 * Mirrors Playwright's modifier rules: while a file or describe body is
 * registering tests (the context stack is non-empty — bodies run
 * synchronously) it applies to that whole scope; otherwise it applies to the
 * running test. A truthy condition of any type counts, as in Playwright.
 */
function applySkipModifier(args: unknown[]): void {
  const [condition, description] = args;
  if (typeof description === 'function') {
    // Playwright refuses this too: the title is not a string, so it is
    // neither a declaration nor a condition with a description.
    throw new Error(
      `test.skip(title, fn) needs a string title (got ${condition === null ? 'null' : typeof condition}): `
      + 'test.skip(\'my test\', async () => { ... }).',
    );
  }
  if (typeof condition === 'function') {
    throw new Error(
      'test.skip(callback) isn\'t supported yet. Call test.skip(condition, description) inside the test instead: '
      + 'test(\'my test\', async ({ platform }) => { test.skip(platform === \'ios\', \'Android only\'); ... }).',
    );
  }
  if (typeof condition === 'string' && description !== null && typeof description === 'object' && typeof args[2] === 'function') {
    throw new Error(
      `test.skip('${condition}', details, callback): the details object (tag, annotation) isn't supported yet. `
      + `Drop it and call test.skip('${condition}', async () => { ... }). ${TAG_HINT(condition)}`,
    );
  }
  // A title with something other than a function or a description after it
  // is a test declaration whose function is missing (e.g. an undefined
  // import) — not a condition that should silently skip the whole scope.
  if (typeof condition === 'string' && args.length >= 2 && typeof description !== 'string') {
    throw new Error(
      `test.skip('${condition}', …) needs a test function: test.skip('${condition}', async () => { ... }). `
      + `Got ${description === null ? 'null' : typeof description} instead.`,
    );
  }
  if (args.length > 0 && !condition) return;
  if (getContextStack().length > 0) {
    currentContext().skipped = true;
    return;
  }
  throw new TestSkipError(description);
}

/** Playwright `test.*` APIs Tapsmith doesn't have yet — see not-supported.ts. */
const TEST_STAND_INS = {
  step: notSupportedYet('test.step', 'Group actions in the trace with device.tracing.group(name) / groupEnd() instead.'),
  fixme: notSupportedYet('test.fixme', 'Use test.skip(title, fn) for now.'),
  fail: notSupportedYet('test.fail'),
  slow: notSupportedYet('test.slow', 'Raise the timeout for a describe scope with test.use({ timeout }).'),
  setTimeout: notSupportedYet('test.setTimeout', 'Raise the timeout for a describe scope with test.use({ timeout }).'),
  info: notSupportedYet('test.info'),
};

/**
 * Register a suite, refusing the Playwright call shapes Tapsmith does not
 * support with a message that says so — without this they reach the runner
 * as a suite whose body is not a function and fail with a raw TypeError.
 */
function registerSuite(api: string, args: unknown[], flags: Pick<SuiteEntry, 'only' | 'skip' | 'mode'>): void {
  const [name, second, third] = args;
  if (typeof name === 'function') {
    throw new Error(
      `${api}() needs a title: anonymous describe blocks aren't supported yet. `
      + `Give the group a title: ${api}('my group', () => { ... }).`,
    );
  }
  if (typeof name !== 'string') {
    throw new Error(`${api}() takes a title string and a callback: ${api}('my group', () => { ... }).`);
  }
  if (typeof second !== 'function') {
    if (second !== null && typeof second === 'object' && typeof third === 'function') {
      throw new Error(
        `${api}('${name}', details, callback): the details object (tag, annotation) isn't supported yet. `
        + `Drop it and call ${api}('${name}', () => { ... }). ${TAG_HINT(name)}`,
      );
    }
    throw new Error(`${api}('${name}') needs a callback: ${api}('${name}', () => { ... }).`);
  }
  currentContext().suites.push({ name, fn: second as () => void, only: flags.only, skip: flags.skip, mode: flags.mode });
}

const DESCRIBE_MODES: readonly DescribeMode[] = ['default', 'parallel', 'serial'];
const DESCRIBE_CONFIGURE_KEYS = new Set(['mode', 'retries', 'timeout']);

function configureDescribe(options: DescribeConfigureOptions): void {
  const api = 'test.describe.configure()';
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error(`${api} takes an options object: { mode?, retries?, timeout? }`);
  }
  for (const key of Object.keys(options)) {
    if (!DESCRIBE_CONFIGURE_KEYS.has(key)) {
      throw new Error(`${api} does not support '${key}'. Supported options: mode, retries, timeout.`);
    }
  }
  if (options.mode !== undefined && !DESCRIBE_MODES.includes(options.mode)) {
    throw new Error(`${api} mode must be one of 'default', 'parallel' or 'serial' (got ${JSON.stringify(options.mode)})`);
  }
  validateScopeTimeoutAndRetries(options, api);
  const ctx = currentContext();
  if (options.mode !== undefined) ctx.mode = options.mode;
  const { retries, timeout } = options;
  if (retries !== undefined || timeout !== undefined) {
    ctx.useOptions = {
      ...ctx.useOptions,
      ...(retries !== undefined ? { retries } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }
}

/** Group tests under a title. Same as `test.describe`. */
export const describe: DescribeFn = Object.assign(
  (...args: unknown[]) => { registerSuite('test.describe', args, { only: false, skip: false }); },
  {
    only: (...args: unknown[]) => { registerSuite('test.describe.only', args, { only: true, skip: false }); },
    skip: (...args: unknown[]) => { registerSuite('test.describe.skip', args, { only: false, skip: true }); },
    serial: Object.assign(
      (...args: unknown[]) => { registerSuite('test.describe.serial', args, { only: false, skip: false, mode: 'serial' }); },
      {
        only: (...args: unknown[]) => {
          registerSuite('test.describe.serial.only', args, { only: true, skip: false, mode: 'serial' });
        },
      },
    ),
    configure: configureDescribe,
  },
) as DescribeFn;
defineStandIns(describe, {
  fixme: notSupportedYet('test.describe.fixme', 'Use test.describe.skip(title, fn) for now.'),
  parallel: notSupportedYet(
    'test.describe.parallel',
    'Use test.describe(): Tapsmith runs the tests of a file in order on one device, and runs files in parallel with --workers.',
  ),
});

/** Declare a test: `test(title, async ({ device }) => { … })`. */
export const test: TestFn = createTestFn(getActiveFixtureRegistry());

/**
 * Run `fn` once before the tests of the enclosing describe block (or file),
 * and again when a failed test's retry or a later test starts from a fresh app.
 */
export function beforeAll(fn: HookFn): void {
  currentContext().beforeAll.push({ fn, location: hookLocation() });
}

/**
 * Run `fn` once after the tests of the enclosing describe block (or file),
 * and also before a failed test's retry or a later test starts from a fresh app.
 */
export function afterAll(fn: HookFn): void {
  currentContext().afterAll.push({ fn, location: hookLocation() });
}

/** Run `fn` before each test of the enclosing describe block (or file). */
export function beforeEach(fn: HookFn): void {
  currentContext().beforeEach.push({ fn, location: hookLocation() });
}

/** Run `fn` after each test of the enclosing describe block (or file). */
export function afterEach(fn: HookFn): void {
  currentContext().afterEach.push({ fn, location: hookLocation() });
}

// ─── Helpers ───

function getPackageVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dirname, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Resolve the `platform` fixture value from the effective config and
 * validate against silent misconfiguration.
 *
 * Defaulting an unset `platform` to `'android'` matches the documented
 * `TapsmithConfig.platform` default and keeps the fixture non-optional so
 * platform-conditional tests can't silently skip both branches. But
 * blindly defaulting hides a sharp class of misconfig: the user
 * supplies an iOS app bundle, simulator, or xctestrun (clear iOS
 * intent) yet forgets `platform: 'ios'`, and every iOS-conditional
 * test runs against an Android target — usually failing in confusing
 * ways further down the stack. Catching it at fixture-injection time
 * means the failure surfaces immediately with a message that names
 * the missing field, instead of cascading through device setup and
 * snapshot finder errors.
 */
function resolvePlatformFixture(config: TapsmithConfig): Platform {
  if (config.platform != null) {
    return config.platform;
  }
  const iosIndicators: Array<[keyof TapsmithConfig, string]> = [
    ['app', 'app'],
    ['simulator', 'simulator'],
    ['iosXctestrun', 'iosXctestrun'],
  ];
  const present = iosIndicators
    .filter(([key]) => config[key] != null)
    .map(([, label]) => label);
  if (present.length > 0) {
    throw new Error(
      `Tapsmith config has iOS-only field(s) [${present.join(', ')}] but ` +
        `\`platform\` is not set. Add \`platform: 'ios'\` to the config (or to the ` +
        `relevant project's \`use\`) so iOS-conditional tests target the right device.`,
    );
  }
  return 'android';
}

// ─── Runner engine ───

/** Details announced with a test's start (UI mode). */
export interface TestStartOptions {
  /** Re-tag of trace attribution to a finished test (afterAll hooks). */
  attributionOnly?: boolean;
  /**
   * The isolation policy this execution runs under — `auto` resolved, and the
   * test's own scope (a describe's `test.use({ appResetScope: 'test' })`),
   * even when an enclosing scope announces the test ahead of its beforeAll.
   */
  policy?: AppResetPolicy;
}

/**
 * One device of a run, as the embedder hands it to the runner. `devices[0]`
 * is the primary: it records the trace, hosts video recording, and is what
 * the `device` fixture resolves to.
 */
export interface RunDevice {
  /** Group entry name (`alice`, `device-1`) — the trace's `deviceId` for this device. */
  name: string;
  device: Device;
  /** Serial / UDID, for trace metadata. Falls back to `config.device` for the primary. */
  serial?: string;
  /**
   * Session context used to execute the declared app reset policy
   * (`appReset` / `appResetScope` / `appState`) on this device as traced
   * fixture setup. Without it the runner performs no reset on the device
   * (unit tests, embedders that manage isolation themselves).
   */
  sessionContext?: SessionPreflightContext;
  /**
   * A reset that already happened on this device before the file started
   * (the startup launch of a fresh install, a background preparation).
   * Consumed once: the first reset the file would perform is skipped when
   * this satisfies it.
   */
  prepared?: PreparedState;
}

export interface RunOptions {
  config: TapsmithConfig;
  /**
   * The devices this file's tests drive, primary first — deliberately
   * REQUIRED, like `resetCapabilities`. Every embedder (sequential CLI,
   * worker-runner, ui-worker, watch-run — which also serves the MCP
   * dispatcher) must thread its whole device group here: a group project
   * whose embedder passed only the primary would hand tests a `devices`
   * fixture missing the members they destructure. Pass `[]` only for runs
   * with no device at all (unit tests of the runner itself).
   */
  devices: RunDevice[];
  screenshotDir?: string;
  reporter?: TapsmithReporter;
  /**
   * Notification fired before tracing/group starts so UI mode can tag
   * subsequent trace events to this test. Must be lightweight (no device
   * actions) — it runs outside the beforeEach trace group.
   *
   * `attributionOnly` marks re-tags for a test that already finished (the
   * afterAll hook path re-targets trace events at the last test that ran).
   * Consumers must not treat these as a new test execution — the UI would
   * otherwise flip a finished test back to 'running' and clear its trace.
   */
  onTestStart?: (fullName: string, options?: TestStartOptions) => Promise<void>;
  /**
   * Setup work that runs inside the beforeEach trace group. Use this for
   * any device actions (e.g. session readiness checks) so they appear
   * grouped in the trace viewer instead of as ungrouped top-level events.
   * Every embedder passes a readiness check (`ensureSessionReady`) on each
   * device, and nothing else: on Android its idle settle stands in for the
   * runner's pre-test idle wait on a device it did not relaunch.
   */
  beforeEachTest?: (fullName: string) => Promise<void>;
  abortFileOnError?: (error: Error) => boolean;
  /**
   * This is the embedder's last attempt at the file: it will not re-run the
   * file after an `abortFileOnError` abort. The tests the abort leaves unrun
   * are then reported as failed ("Did not run: …") instead of being left out
   * of the results, and a recoverable error in the file-entry reset fails
   * every test of the file instead of propagating. Without it, a
   * file abort holds those results back for the embedder's retry
   * ({@link takeDeferredNotRunResults}).
   */
  finalFileAttempt?: boolean;
  /** @internal — the file's abort state: set up by runTestFile when abortFileOnError is. */
  _fileAbort?: FileAbortState;
  /** Pre-resolved worker-scoped fixture values (set by worker-runner). */
  workerFixtures?: Record<string, unknown>;
  /** Test file path — used by trace packager for testFile metadata and source inclusion. */
  testFilePath?: string;
  /** Project-level use options applied as a base layer under file-level test.use(). */
  projectUseOptions?: UseOptions;
  /** Project name — stamped on test results for reporter grouping. */
  projectName?: string;
  /**
   * Runtime capabilities used to resolve `appReset: 'auto'` — deliberately
   * REQUIRED, not optional. Every embedder (sequential CLI, worker-runner,
   * ui-worker, watch-run — which also serves the MCP dispatcher) must thread
   * its sticky per-device capabilities here, or `auto` silently resolves to
   * clear · file and warm resets never engage; two embedders shipped exactly
   * that bug because this field was optional. Pass an explicit `{}` only for
   * contexts with no device capability probing (unit tests).
   */
  resetCapabilities: ResetCapabilities;
  /**
   * Which run path this file executes under — deliberately REQUIRED, like
   * `resetCapabilities`. The runner reports one anonymous telemetry event per
   * file tagged with this mode; were it optional, an embedder
   * that forgot it would silently under-report its whole path. Every embedder
   * (sequential CLI, worker-runner, ui-worker, watch-run — which also serves
   * the MCP dispatcher and so takes the mode from its parent's message) must
   * name itself here.
   */
  runMode: RunMode;
  /**
   * Whether the run's test files use `route()`, `waitForRequest()`,
   * `waitForResponse()` or `on('request' | 'response')`
   * (`testFilesUseNetworkApis`) — deliberately REQUIRED, like
   * `resetCapabilities`. When true, the runner starts each device's network
   * proxy before the file's first hook if the session open has not already,
   * so the app's connections go through it before any test mocks them.
   * Every embedder scans the files its session can run (the whole run, not
   * this file: the test that sends direct traffic need not use the APIs) and
   * passes the answer here. Pass `false` only for runs with no device.
   */
  networkApisInRun: boolean;
  /**
   * @internal — per-device prepared state, keyed by device name, shared down
   * the describe tree so each device's preparation is consumed exactly once
   * per file (by whichever scope resets that device first).
   */
  _prepared?: Map<string, PreparedState>;
  /**
   * @internal — the policy most recently applied to the device within this
   * file (by any scope's entry reset or a per-test reset). Scope-entry
   * resets compare against it, not the lexical parent: after a sibling
   * describe restored its own appState, the device holds that state, and a
   * scope inheriting the parent's policy must reset back to it.
   */
  _applied?: {
    current?: AppResetPolicy;
    /**
     * Tests that have run since a reset last ran (an `appReset: 'none'` policy
     * resets nothing and leaves it alone). A failing test that is not the first
     * since the reset gets {@link SAME_FILE_STATE_HINT}.
     */
    testsSinceReset?: number;
  };
  /**
   * @internal — the start route (`appResetRoute`) the most recent reset left
   * the device on, until the next test starts. The embedder's own readiness
   * check (`beforeEachTest`) can relaunch the app in between, putting it back
   * on its launch screen; the runner then opens the route again.
   */
  _startRoute?: { pending?: string };
  /**
   * @internal — the most recent reset left the app on screens that kept their
   * React state (an in-app reset in an app whose hooks do not remount it),
   * until the next test attempt starts. That attempt, if it fails, gets
   * {@link KEPT_SCREENS_HINT}.
   */
  _keptScreens?: { pending?: boolean };
  /** @internal Warnings from preflight notices, waiting for the next test result. */
  _preflightWarnings?: string[];
  /**
   * @internal The builds this file's devices run that are older than the
   * app's source, found when the file starts. A failed test's
   * error then says so.
   */
  _staleBuilds?: StaleBuild[];
  /** @internal The session key of each stale-build warning waiting in `_preflightWarnings`, by its text. */
  _staleBuildWarningKeys?: Map<string, string>;
  /**
   * Run only tests whose fullName contains this value (case-insensitive
   * substring match). All other tests are left out of the run, unreported.
   * May match several tests.
   */
  testFilter?: string;
  /**
   * Run only tests whose fullName is exactly one of these — UI mode's Run all
   * over a filtered tree sends the visible tests this way. All
   * other tests are left out of the run, unreported, as with `testFilter`.
   */
  fullNames?: readonly string[];
  /**
   * Regular expressions matched against each test's fullName. When set, only
   * tests with a fullName matching at least one pattern are run; the rest are
   * left out of the run, unreported. Mirrors Playwright's `--grep` / `config.grep`.
   */
  grep?: RegExp[];
  /**
   * Per-project grep filter, intersected with `grep`. A test must match at
   * least one pattern in this set AND at least one pattern in `grep` (when
   * either is set). Mirrors Playwright's per-project `grep`, which AND-s
   * with the root `grep`.
   */
  projectGrep?: RegExp[];
  /**
   * Regular expressions matched against each test's fullName. When set, tests
   * whose fullName matches any of these patterns are left out of the run.
   * Mirrors Playwright's `--grep-invert` / `config.grepInvert`.
   */
  grepInvert?: RegExp[];
  /**
   * Per-project grep-invert filter, unioned with `grepInvert`. A test that
   * matches any pattern in either set is left out of the run.
   */
  projectGrepInvert?: RegExp[];
  /**
   * Full snapshots during a test and after its final drain. Enables live
   * polling in UI mode. `networkCaptureRoute` is how this attempt's capture
   * reached the proxy — `ios-system-proxy` (host-wide, may include other apps'
   * traffic) whenever any device used it.
   */
  onNetworkEntries?: (
    entries: NetworkEntry[],
    networkCaptureEnabled?: boolean,
    networkCaptureRoute?: NetworkCaptureRoute,
    /** A routed device did not trust Tapsmith's CA, so its HTTPS passed through uncaptured. */
    networkHttpsPassthrough?: boolean,
  ) => void;
  /** When aborted, skip remaining tests but still run afterEach/afterAll hooks. */
  abortSignal?: AbortSignal;
  /**
   * Asked before each test and each describe: true leaves the rest of the
   * file out of the run, unreported (`maxFailures`). Unlike `abortSignal` it
   * interrupts nothing, so `afterAll` hooks still drive the device.
   */
  stopRequested?: () => boolean | Promise<boolean>;
}

/**
 * Capture a screenshot from every device of the run. The primary's path is
 * returned (and linked on the result); the other devices' files carry their
 * group name as a suffix so a two-user failure shows both screens.
 */
async function captureFailureScreenshots(
  opts: RunOptions,
  screenshotDir: string | undefined,
  testName: string,
): Promise<string | undefined> {
  if (opts.devices.length === 0 || !screenshotDir) return undefined;
  const paths = await Promise.all(opts.devices.map((rd, i) => captureFailureScreenshot(
    rd.device,
    screenshotDir,
    opts.devices.length > 1 && i > 0 ? `${testName}-${rd.name}` : testName,
  )));
  for (const p of paths) if (p) recordOutputFile(opts.config, p);
  return paths[0];
}

async function captureFailureScreenshot(
  device: Device | undefined,
  screenshotDir: string | undefined,
  testName: string,
): Promise<string | undefined> {
  if (!device || !screenshotDir) return undefined;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(screenshotDir, { recursive: true });
    let screenshotTimer: ReturnType<typeof setTimeout>;
    const res = await Promise.race([
      device.takeScreenshot().finally(() => clearTimeout(screenshotTimer)),
      new Promise<never>((_, reject) => {
        screenshotTimer = setTimeout(() => reject(new Error('Screenshot timed out')), 10_000);
      }),
    ]);
    if (res.success && res.data) {
      const safeName = testName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const filePath = path.join(screenshotDir, `${safeName}-${Date.now()}.png`);
      fs.writeFileSync(filePath, res.data);
      return filePath;
    }
  } catch {
    // screenshot capture is best-effort
  }
  return undefined;
}

/**
 * Whether a test's fullName passes all configured selection filters
 * (`testFilter`, `grep`, `grepInvert`). A test that doesn't pass is left
 * out of the run: no result, not counted as skipped (PILOT-569).
 *
 * - `testFilter`: case-insensitive substring match against the fullName
 *   (subsumes exact-name and describe-prefix matches; may match several tests).
 * - `grep` / `projectGrep`: each set must have at least one matching regex
 *   (intersected: root AND project).
 * - `grepInvert` / `projectGrepInvert`: no regex in the union may match.
 */
function passesTestFilter(fullName: string, opts: RunOptions): boolean {
  return passesSelectionFilters(fullName, opts);
}

// Dispatch based on Function.length (parameter count). Note: fn.length does
// not count parameters with default values or rest parameters, so hooks like
// `async ({ device } = {}) => …` would be mis-classified as zero-arg. In
// practice this is fine because hooks are simple `async ({ device }) => …`.
//
// Each hook runs under its own budget equal to the test timeout (PILOT-583;
// as Playwright gives every beforeAll/afterAll), with the test body's
// machinery (run-bounded.ts). A hook that runs out of it rejects with an
// error naming the hook; it is fenced like a timed-out test body, so device
// calls it still makes are refused.
interface HookBound {
  kind: HookKind;
  timeoutMs: number;
  traceCollector: TraceCollector | null;
  /** Before-hooks only: after-hooks must still run after a stop. */
  abortSignal?: AbortSignal;
}

/**
 * Whether a hook of the file running in this async context has failed, for
 * the file's telemetry event (`hook_failed`). Set by
 * {@link invokeHook} for any hook kind, including an after-hook whose error
 * is only logged; a skip or a stop is not a failure.
 */
const hookFailureScope = new AsyncLocalStorage<{ failed: boolean }>();

async function invokeHook(
  entry: HookEntry,
  fixtures: Record<string, unknown>,
  bound: HookBound,
): Promise<void> {
  const where = entry.location
    ? ` at ${path.basename(entry.location.file)}:${entry.location.line}`
    : '';
  try {
    await runBounded(async () => {
      if (entry.fn.length > 0) {
        await (entry.fn as (fixtures: Record<string, unknown>) => void | Promise<void>)(fixtures);
      } else {
        await (entry.fn as () => void | Promise<void>)();
      }
    }, {
      subject: `"${bound.kind}" hook${where}`,
      timeoutMs: bound.timeoutMs,
      token: { closed: false },
      closeOnSettle: false,
      traceCollector: bound.traceCollector,
      fallbackStack: entry.location ? [entry.location] : undefined,
      abortSignal: bound.abortSignal,
    });
  } catch (err) {
    // The traced action the hook was stuck in ends failed in the trace.
    if (isRunnerTimeoutError(err)) bound.traceCollector?.failPendingOperation(err.message);
    if (!isTestSkip(err) && !isAbortError(err) && !bound.abortSignal?.aborted) {
      const scope = hookFailureScope.getStore();
      if (scope) scope.failed = true;
    }
    throw labelHookError(err, bound, where);
  }
}

/**
 * Errors already prefixed with their hook: the hook label each carries and the
 * message it was thrown with. One thrown again by the same hook is not
 * labelled twice; one thrown by another hook gets a copy with that hook's label.
 */
const labelledHookErrors = new WeakMap<Error, { label: string; original: string }>();

/**
 * A setup hook's (beforeEach/beforeAll) error, its message prefixed with the
 * hook and where it was registered: the error is reported under the test's
 * name, and an SDK error's stack may hold no frame of the hook. A skip, a
 * stop and a hook timeout (whose message already names the hook) pass through.
 */
function labelHookError(err: unknown, bound: HookBound, where: string): unknown {
  if (bound.kind !== 'beforeEach' && bound.kind !== 'beforeAll') return err;
  if (isTestSkip(err) || isAbortError(err) || isRunnerTimeoutError(err) || bound.abortSignal?.aborted) return err;
  const error = err instanceof Error ? err : new Error(String(err));
  const label = `"${bound.kind}" hook${where}`;
  const earlier = labelledHookErrors.get(error);
  if (earlier?.label === label) return error;
  const original = earlier ? earlier.original : error.message;
  const message = `${label} failed: ${original}`;
  let labelled: Error = error;
  if (earlier) {
    // Thrown again by another hook (a shared or memoized error): a copy, so the
    // test the first hook failed keeps its own label.
    labelled = hookErrorCopy(error, message);
  } else {
    try {
      // An own property: a DOMException's `message` is a getter-only accessor.
      Object.defineProperty(error, 'message', { value: message, writable: true, configurable: true });
    } catch {
      // A frozen error cannot take one: report a copy, with the hook's stack.
      labelled = hookErrorCopy(error, message);
    }
  }
  labelledHookErrors.set(labelled, { label, original });
  return labelled;
}

/** A plain Error carrying `message`, with `error`'s name and stack and `error` as its cause. */
function hookErrorCopy(error: Error, message: string): Error {
  const copy = new Error(message, { cause: error });
  copy.name = error.name;
  copy.stack = error.stack;
  return copy;
}

/**
 * Invoke a suite-level hook (beforeAll/afterAll) with its own short-lived
 * test-fixture scope, then tear that scope down — even if the hook throws.
 *
 * Mirrors Playwright's `_runAllHooksForSuite`: each beforeAll/afterAll gets a
 * fresh test-fixture scope on top of the suite/worker fixtures. This lets these
 * hooks destructure test-scoped fixtures (e.g. page objects) without forcing
 * them to worker scope, where a single instance would be shared across every
 * test in the file.
 */
async function invokeHookWithTestScope(
  hook: HookEntry,
  suiteFixtures: Record<string, unknown>,
  suiteRegistry: FixtureRegistry,
  routeScope: RouteScope,
  bound: HookBound,
): Promise<void> {
  // Routes the hook registers belong to its describe scope, not to the next
  // test: they stay until the scope ends (PILOT-534).
  await runInRouteScope(routeScope, () => invokeSuiteHook(hook, suiteFixtures, suiteRegistry, bound));
}

async function invokeSuiteHook(
  hook: HookEntry,
  suiteFixtures: Record<string, unknown>,
  suiteRegistry: FixtureRegistry,
  bound: HookBound,
): Promise<void> {
  // A hook that takes no fixtures parameter needs no test-scoped setup.
  if (!functionHasParameters(hook.fn)) {
    await invokeHook(hook, suiteFixtures, bound);
    return;
  }
  const registry = hook.registry ?? suiteRegistry;
  // Lazily resolve only the fixtures the hook destructures. If it takes a
  // non-destructured fixtures parameter we can't tell what it needs, so fall
  // back to resolving every test-scoped fixture (matches the test-body path).
  const names = fixtureParameterNames(hook.fn);
  const resolved = await resolveFixtures(
    registry, 'test', suiteFixtures, names.length > 0 ? names : undefined,
  );
  // Only the hook itself is bounded: its fixtures' teardown still runs
  // after it times out.
  try {
    await invokeHook(hook, resolved.fixtures, bound);
  } finally {
    await resolved.teardown();
  }
}

const builtinFixtureNames = new Set(['device', 'devices', 'request', 'projectName', 'platform']);

function validateHookFixtures(
  hook: HookEntry,
  testRegistry: FixtureRegistry,
  hookType: string,
): void {
  if (!hook.registry || hook.registry === testRegistry) return;
  for (const name of fixtureParameterNames(hook.fn)) {
    if (!testRegistry.has(name) && !builtinFixtureNames.has(name)) {
      process.stderr.write(
        `[tapsmith] ${hookType} hook expects fixture "${name}" which is not available in this test's fixture registry. ` +
        `The hook was registered with a different test.extend() than the test it is running against.\n`,
      );
    }
  }
}

/**
 * Replay saved beforeAll trace events into a test's trace.
 *
 * Events are recorded into the test's collector so they land in the packaged
 * trace archive (headless runs included), and — when `stream` is set — also
 * forwarded through the collector's event callback so UI mode shows them
 * live. Screenshots are read from the beforeAll collector's temp dir, which
 * outlives per-test packaging (it is cleaned up after the suite finishes).
 */
/**
 * Full name of the first test that will actually run in this scope, searching
 * nested describes depth-first with the same skip / `.only` / filter
 * predicates the run loops use. `undefined` means nothing in the scope runs —
 * in which case the scope's hooks and app reset must not run either (they
 * would cost seconds and have no test to be attributed to).
 */
// ─── UI-mode run policy (PILOT-1175) ───

/**
 * How many times a failed test is retried in this run: the scope's resolved
 * `retries` (config, project `use`, `test.use()`, `describe.configure()`),
 * except in UI mode, which never retries — as Playwright's UI runner
 * overrides `retries` to 0. A failure stays on screen to inspect, and the
 * user reruns it explicitly, which replaces it. Session recovery
 * (`abortFileOnError`, the UI worker's file recovery) and auto-waiting are
 * separate mechanisms and unaffected. Keyed on `runMode`, which is required
 * and set to 'ui' by the UI worker alone, so every UI entry point (single
 * test, file, Run all, UI watch, the UI server's MCP) gets the same policy.
 */
function testRetries(opts: RunOptions): number {
  return opts.runMode === 'ui' ? 0 : opts.config.retries;
}

/**
 * The trace config a scope records with: in UI mode a retry-only mode
 * records as `on` (`uiModeTraceMode`), as the UI worker already turns `off`
 * into `on`, since the live view is built from the trace.
 */
function runTraceConfig(opts: RunOptions): TraceConfig {
  const config = resolveTraceConfig(opts.config.trace);
  return opts.runMode === 'ui' ? { ...config, mode: uiModeTraceMode(config.mode) } : config;
}

/**
 * Apply a scope's `test.use()` overrides. `timeout` is handled separately: it
 * sets the device's action/assertion timeout and raises the scope's test and
 * hook budget (see runSuiteContext), and a nested scope that declares none
 * inherits its parent's (`parentScopeTimeout`); `appState` is folded into the reset policy and cascades
 * through it (Playwright `test.use` semantics), so a nested describe that
 * declares nothing keeps its parent's restored state instead of resetting to
 * clear on entry — an explicit `appState: ''` still overrides.
 */
function resolveScope(
  useOptions: SuiteContext['useOptions'],
  parentOpts: RunOptions,
  parentPolicy: AppResetPolicy | undefined,
  parentScopeTimeout?: number,
): { opts: RunOptions; policy: AppResetPolicy; scopeTimeout: number | undefined } {
  const { timeout: ownTimeout, appState: scopeAppState, ...configOverrides } = useOptions ?? {};
  const opts: RunOptions = Object.keys(configOverrides).length > 0
    ? { ...parentOpts, config: { ...parentOpts.config, ...configOverrides } }
    : parentOpts;
  const policy = resolveAppResetPolicy(
    { appState: scopeAppState ?? parentPolicy?.appState },
    opts.config,
    opts.resetCapabilities,
  );
  return { opts, policy, scopeTimeout: ownTimeout ?? parentScopeTimeout };
}

/**
 * The first test that will run in this scope (possibly inside a nested
 * describe), with the policy it runs under — the enclosing scope announces
 * that test ahead of its beforeAll, and the announcement must describe the
 * test's own isolation, not the announcing scope's.
 */
function firstRunnableTest(
  ctx: SuiteContext,
  prefix: string,
  opts: RunOptions,
  policy: AppResetPolicy,
): { fullName: string; policy: AppResetPolicy } | undefined {
  if (ctx.skipped) return undefined;
  const focused = holdsFocus(ctx);
  for (const t of ctx.tests) {
    if (t.skip || (focused && !t.only)) continue;
    const fullName = prefix ? `${prefix} > ${t.name}` : t.name;
    if (passesTestFilter(fullName, opts)) return { fullName, policy };
  }
  for (const s of ctx.suites) {
    if (s.skip || (focused && !suiteFocused(s))) continue;
    const childPrefix = prefix ? `${prefix} > ${s.name}` : s.name;
    const child = materializeSuiteEntry(s);
    const scoped = resolveScope(child.useOptions, opts, policy);
    const found = firstRunnableTest(child, childPrefix, scoped.opts, scoped.policy);
    if (found) return found;
  }
  return undefined;
}

/** Recorded scope setup (app reset + beforeAll) replayed into every test's trace. */
interface ScopeSetupRecording {
  events: readonly AnyTraceEvent[];
  /** Where the events' action screenshots are on disk (by action index). */
  screenshotDir: string | null;
  hierarchies: Map<number, { before?: string; after?: string }>;
  actionCount: number;
  /** The test whose live stream already carried these events, so it is not streamed them twice. */
  announced?: string;
}

/**
 * The setup a scope's tests replay into their traces: what built the app
 * state they start from. Shared with the scopes below that add no setup of
 * their own, and replaced when a fresh start (a retry, or the test after a
 * failure) builds that state again — so later tests replay the setup that
 * actually preceded them, not the one the file began with.
 */
interface SetupView {
  recs: ScopeSetupRecording[];
}

/** A collector's recording so far, ready to replay into another trace. */
function setupRecording(collector: TraceCollector, announced: string | undefined): ScopeSetupRecording {
  // Hierarchies are in memory, not on disk: index them by action for replay.
  const hierarchies = new Map<number, { before?: string; after?: string }>();
  for (const h of collector.hierarchies) {
    const match = h.archivePath.match(/action-(\d+)-(before|after)\.xml/);
    if (!match) continue;
    const idx = parseInt(match[1]);
    const entry = hierarchies.get(idx) ?? {};
    if (match[2] === 'before') entry.before = h.xml;
    else entry.after = h.xml;
    hierarchies.set(idx, entry);
  }
  // Screenshots replayed into this collector from an enclosing scope's
  // recording live elsewhere on disk: bring them beside its own, so the
  // whole recording replays from one directory.
  const screenshotDir = path.join(collector.tempDir, 'screenshots');
  for (const shot of collector.screenshots) {
    const destination = path.join(screenshotDir, path.basename(shot.archivePath));
    if (shot.diskPath === destination) continue;
    try { fs.copyFileSync(shot.diskPath, destination); } catch { /* best-effort */ }
  }
  return {
    events: collector.events.slice(), screenshotDir, hierarchies,
    actionCount: collector.currentActionIndex, announced,
  };
}

/**
 * The setup a fresh start just recorded into `collector` (from event
 * `fromEvent` / action `fromIndex` on: its resets and beforeAll hooks, not
 * the teardown before them), as recordings later tests can replay — one per
 * cut point, each covering the setup up to it. Renumbered from 0, without
 * the device and daemon log lines the collector also streamed, and with
 * its screenshots copied out: the collector may be a test's own, whose
 * packaging moves them into its archive. The copies are removed when the
 * file ends.
 */
function snapshotSetup(
  collector: TraceCollector,
  fromEvent: number,
  fromIndex: number,
  cuts: ReadonlyArray<{ events: number; actions: number }>,
  announced: string | undefined,
  state: RetryState,
): ScopeSetupRecording[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-trace-setup-'));
  state.snapshotDirs.push(dir);
  const sourceDir = path.join(collector.tempDir, 'screenshots');
  const sourceHierarchies = setupRecording(collector, announced).hierarchies;
  const hierarchies = new Map<number, { before?: string; after?: string }>();
  const kept: Array<{ position: number; event: AnyTraceEvent }> = [];
  collector.events.forEach((event, position) => {
    if (position < fromEvent) return;
    const replayable = event.type === 'action' || event.type === 'assertion'
      || event.type === 'group-start' || event.type === 'group-end' || event.type === 'error'
      || (event.type === 'console' && event.source === 'test');
    if (!replayable) return;
    const index = Math.max(0, event.actionIndex - fromIndex);
    kept.push({ position, event: { ...event, actionIndex: index } });
    if (event.type !== 'action' && event.type !== 'assertion') return;
    for (const at of ['before', 'after'] as const) {
      try {
        fs.copyFileSync(path.join(sourceDir, screenshotFileName(event.actionIndex, at)), path.join(dir, screenshotFileName(index, at)));
      } catch {
        // No screenshot for this action.
      }
    }
    const h = sourceHierarchies.get(event.actionIndex);
    if (h) hierarchies.set(index, h);
  });
  return cuts.map((cut) => ({
    events: kept.filter((k) => k.position < cut.events).map((k) => k.event),
    screenshotDir: dir, hierarchies,
    actionCount: Math.max(0, cut.actions - fromIndex), announced,
  }));
}

/**
 * A standalone collector for setup that runs outside any test's own trace
 * (scope setup, a fresh start): `_startManaged` fires the monkey-patch
 * through which UI mode streams events live, and its callback moves to the
 * standalone collector before the managed one is cleared.
 */
function startSetupCollector(primary: Device, traceConfig: TraceConfig, prefix: string, origin: number): TraceCollector {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const managedCollector = primary.tracing._startManaged(traceConfig, tempDir);
  const collector = new TraceCollector(traceConfig, tempDir);
  collector.setTimelineOrigin(origin);
  const cb = managedCollector.getEventCallback();
  if (cb) collector.setEventCallback(cb);
  primary.tracing._stopManaged();
  return collector;
}

/**
 * Setup inherited from enclosing scopes: the recordings to replay into each
 * test (outermost first) and the test whose live stream already carried the
 * setup events, so it is not streamed twice — nor announced twice.
 */
interface InheritedScopeSetup {
  announced?: string;
  /** The enclosing scope's setup view (see SetupView), read when needed. */
  view: SetupView;
  /**
   * Scope setup time (app reset + beforeAll) not yet attributed to a test.
   * Shared down the tree so the first test to run anywhere below consumes
   * it — a file whose tests all live inside describes still counts the root
   * reset in its first test's duration, the way Playwright counts fixtures.
   */
  setup?: { pendingMs: number };
  /**
   * The serial group (`describe.serial` / `describe.configure({ mode:
   * 'serial' })`) this scope belongs to, shared down the tree: once any test
   * in it fails, every later test of the group is skipped, nested describes
   * included (Playwright semantics).
   */
  serialGroup?: { failed: boolean };
  /**
   * The setup each enclosing scope ran, outermost first — what a retry has
   * to run again to start where the first attempt started.
   */
  retrySetup?: ScopeRetryStep[];
  /** File-wide state of the fresh starts retries and failures need. */
  retryState?: RetryState;
  /**
   * The enclosing scope's effective `test.use({ timeout })`, which a nested
   * describe that declares none keeps, as Playwright's cascade does.
   */
  scopeTimeout?: number;
}

/**
 * File-wide state shared by every scope of a file: what the next test (or
 * the next scope's setup) has to rebuild before it starts.
 */
interface RetryState {
  /**
   * Set while a retry's setup has torn the old setup down but not finished
   * building the new one (a reset or beforeAll failed). The next test then
   * runs the setup again before it starts, as Playwright gives it a fresh
   * worker, instead of running on torn-down state.
   */
  setupBroken: boolean;
  /**
   * Set when a test failed for the last time (or a scope's setup failed):
   * the app is wherever the failure left it. Playwright discards a worker
   * after a failure, so the rest of the file starts in a fresh one; the next
   * scope to enter, or the next test, runs the setup again first instead of
   * inheriting the failed test's screen.
   */
  freshStartPending: boolean;
  /** Screenshot copies the refreshed setup views replay from; removed when the file ends. */
  snapshotDirs: string[];
}

/**
 * One scope's setup as a retry re-runs it: Playwright retries a failed test
 * in a fresh worker, which tears the old one down (afterAll hooks) and sets
 * every enclosing scope up again (beforeAll hooks). The app reset a scope ran
 * on entry is the device-side half of that fresh start.
 */
interface ScopeRetryStep {
  /** The policy of the reset this scope ran on entry, if it ran one. */
  resetPolicy?: AppResetPolicy;
  beforeAll: HookEntry[];
  afterAll: HookEntry[];
  suiteFixtures: Record<string, unknown>;
  suiteRegistry: FixtureRegistry;
  routeScope: RouteScope;
  hookTimeoutMs: number;
  /** The view of this scope's setup, refreshed when a fresh start rebuilds it. */
  view: SetupView;
}

/**
 * Whether a retry of a test in this scope re-runs the file's setup: the test
 * runs under a per-file policy that actually resets (a per-test policy
 * already resets before every attempt; `appReset: 'none'` opts out of
 * isolation altogether), and it is not in a serial group, whose later tests
 * depend on state the earlier ones built (PILOT-590).
 */
function retryReplaysSetup(
  policy: AppResetPolicy,
  chain: ReadonlyArray<Pick<ScopeRetryStep, 'resetPolicy'>>,
  serialGroup: { failed: boolean } | undefined,
): boolean {
  return policy.scope === 'file' && !serialGroup
    && appResetAction(policy).kind !== 'none'
    && chain.some((s) => s.resetPolicy !== undefined && appResetAction(s.resetPolicy).kind !== 'none');
}

/**
 * Bring the app back to where the test's first attempt started, the way
 * Playwright's fresh worker does for a retry (and for the rest of a file
 * after a failure, PILOT-739): the enclosing scopes' afterAll hooks
 * (innermost first, `runRetryTeardown`), then each scope's entry reset —
 * forced cold where the platform can deliver cold (iOS), never satisfied by
 * an earlier preparation — and beforeAll hooks, outermost first
 * (`runRetryRebuild`). Everything records live into the attempt's trace, so
 * its APP RESET row describes this reset rather than the one that preceded
 * attempt 1.
 */
async function runRetrySetup(
  chain: readonly ScopeRetryStep[],
  collector: TraceCollector | null,
  opts: RunOptions,
  phase: string,
  state: RetryState,
  announced: string | undefined,
): Promise<ScopeSetupRecording | undefined> {
  await runRetryTeardown(chain, collector, opts, state);
  return runRetryRebuild(chain, collector, opts, phase, state, announced);
}

/**
 * The old worker's teardown: the chain's afterAll hooks, innermost first
 * (skipped when a previous rebuild broke part-way: there is no completed
 * setup left to tear down), and the routes its hooks registered. A failing
 * afterAll is logged, as at the end of a scope.
 */
async function runRetryTeardown(
  chain: readonly ScopeRetryStep[],
  collector: TraceCollector | null,
  opts: RunOptions,
  state: RetryState,
): Promise<void> {
  const teardown = state.setupBroken ? [] : [...chain].reverse();
  state.setupBroken = true;
  // Whatever happens next, this is the fresh start a failure asked for; if
  // it breaks part-way, `setupBroken` makes the next test redo it.
  state.freshStartPending = false;
  if (teardown.some((s) => s.afterAll.length > 0)) {
    collector?.startGroup('afterAll Hooks');
    try {
      for (const step of teardown) {
        for (const hook of step.afterAll) {
          try {
            await invokeHookWithTestScope(hook, step.suiteFixtures, step.suiteRegistry, step.routeScope, {
              kind: 'afterAll', timeoutMs: step.hookTimeoutMs, traceCollector: collector, abortSignal: opts.abortSignal,
            });
          } catch (err) {
            if (isAbortError(err) || opts.abortSignal?.aborted) throw err;
            process.stderr.write(`[tapsmith] afterAll hook error: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
      }
    } finally {
      collector?.endGroup();
    }
  }
  // The old setup's routes go with it; the beforeAll hooks register theirs
  // again.
  await forEachDeviceBestEffort(opts, async (d) => {
    const manager = d._routeManager;
    if (!manager) return;
    for (const step of chain) {
      if (manager.hasRoutes) await manager.removeScopeRoutes(step.routeScope);
      manager.removeScopeListeners?.(step.routeScope);
    }
  });
}

/**
 * The new worker's setup, after `runRetryTeardown`: each scope's reset and
 * beforeAll hooks, outermost first. A failing reset or beforeAll throws (it
 * fails the attempt, or the scope being entered) and leaves
 * `state.setupBroken` set, so the next test sets up again.
 *
 * Once it succeeds, each scope's setup view is refreshed with what was just
 * recorded up to and including that scope, so the tests after it replay
 * this setup rather than the one the file began with; the full recording is
 * returned (none without a collector: there is nothing true to replay).
 */
async function runRetryRebuild(
  chain: readonly ScopeRetryStep[],
  collector: TraceCollector | null,
  opts: RunOptions,
  phase: string,
  state: RetryState,
  announced: string | undefined,
): Promise<ScopeSetupRecording | undefined> {
  const fromEvent = collector?.events.length ?? 0;
  const fromIndex = collector?.currentActionIndex ?? 0;
  // Where each step's setup ends in the collector, to snapshot it at the end.
  const cuts: Array<{ events: number; actions: number }> = [];
  for (const step of chain) {
    if (step.resetPolicy) {
      // Nothing prepared survives a failed attempt.
      opts._prepared?.clear();
      await runTracedAppReset(collector, opts, step.resetPolicy, {
        phase,
        forceCold: true,
      });
      if (opts._applied) opts._applied.current = step.resetPolicy;
    }
    if (step.beforeAll.length > 0) {
      opts._prepared?.clear();
      collector?.startGroup('beforeAll Hooks');
      try {
        for (const hook of step.beforeAll) {
          await invokeHookWithTestScope(hook, step.suiteFixtures, step.suiteRegistry, step.routeScope, {
            kind: 'beforeAll', timeoutMs: step.hookTimeoutMs, traceCollector: collector, abortSignal: opts.abortSignal,
          });
        }
      } finally {
        collector?.endGroup();
      }
    }
    if (collector) cuts.push({ events: collector.events.length, actions: collector.currentActionIndex });
  }
  state.setupBroken = false;
  if (!collector) {
    for (const step of chain) step.view.recs = [];
    return undefined;
  }
  // The last actions' screenshots land asynchronously.
  await collector.flushPendingCaptures();
  const recs = snapshotSetup(collector, fromEvent, fromIndex, cuts, announced, state);
  chain.forEach((step, i) => { step.view.recs = [recs[i]]; });
  return recs[recs.length - 1];
}

function replayBeforeAllEvents(
  testCollector: TraceCollector,
  events: readonly AnyTraceEvent[],
  screenshotDir: string | null,
  hierarchies: Map<number, { before?: string; after?: string }>,
  announced: boolean,
): void {
  // The test the setup was recorded for already received it live.
  const cb = announced ? undefined : testCollector.getEventCallback();
  // Any other test runs after that one, on the state it left.
  const end = announced ? -1 : events.map((e) => e.type).lastIndexOf('group-end');

  for (const [i, recorded] of events.entries()) {
    const event: AnyTraceEvent = i === end ? { ...recorded, otherTestsFollow: true } as GroupTraceEvent : recorded;
    if ((event.type === 'action' || event.type === 'assertion') && screenshotDir) {
      const beforePath = path.join(screenshotDir, screenshotFileName(event.actionIndex, 'before'));
      const afterPath = path.join(screenshotDir, screenshotFileName(event.actionIndex, 'after'));
      const hier = hierarchies.get(event.actionIndex);
      let hasBefore = false;
      let hasAfter = false;
      try { hasBefore = fs.existsSync(beforePath); } catch { /* best-effort */ }
      try { hasAfter = fs.existsSync(afterPath); } catch { /* best-effort */ }
      testCollector.ingestReplayedEvent(event, {
        screenshotBefore: hasBefore ? beforePath : undefined,
        screenshotAfter: hasAfter ? afterPath : undefined,
        hierarchyBefore: hier?.before,
        hierarchyAfter: hier?.after,
      });
      if (cb) {
        const captures: {
          before?: Buffer; after?: Buffer;
          hierarchyBefore?: string; hierarchyAfter?: string;
        } = {};
        try { if (hasBefore) captures.before = fs.readFileSync(beforePath); } catch { /* best-effort */ }
        try { if (hasAfter) captures.after = fs.readFileSync(afterPath); } catch { /* best-effort */ }
        if (hier?.before) captures.hierarchyBefore = hier.before;
        if (hier?.after) captures.hierarchyAfter = hier.after;
        cb(event, captures);
      }
    } else {
      testCollector.ingestReplayedEvent(event);
      cb?.(event);
    }
  }
}

/** Trace group that holds the declared app reset (rendered as APP RESET). */
const APP_RESET_GROUP = 'App reset';

/**
 * Execute the declared app reset as a traced fixture step, in its own
 * top-level "App reset" group that precedes the hooks group (BEFORE ALL /
 * BEFORE EACH). The hooks groups then contain only the user's own hook code,
 * and the isolation cost stays visible per test. Inline device work
 * (resetApp, clearAppData, restartApp, …) records its own action rows; when
 * the reset was satisfied by a prepared device, skipped by policy, or fell
 * back to another mode, a summary `appReset` row carries the explanation so
 * the trace stays honest. Callers must invoke this before opening the hooks
 * group — the actions panel renders groups as flat sections, so nesting would
 * swallow the hook actions that follow.
 */
async function runTracedAppReset(
  collector: TraceCollector | null,
  opts: RunOptions,
  policy: AppResetPolicy,
  options: Omit<ExecuteAppResetOptions, 'prepared'>,
): Promise<Map<string, AppResetReport>> {
  if (opts._applied && appResetAction(policy).kind !== 'none') opts._applied.testsSinceReset = 0;
  collector?.startGroup(APP_RESET_GROUP);
  const started = Date.now();
  const reports = new Map<string, AppResetReport>();
  try {
    // Every device of the group resets concurrently — the devices are
    // independent and a serial reset would double the isolation cost of every
    // two-user test. Each device consumes its own prepared state. A failure on
    // any device fails the reset (the group is atomic: a test cannot start
    // with one user ready and the other not).
    const resets = resettableDevices(opts).map(async (rd) => {
      const prepared = opts._prepared?.get(rd.name);
      const report = await executeAppReset(
        { ...rd.sessionContext, config: { ...opts.config, device: rd.serial ?? opts.config.device } },
        policy,
        { ...options, prepared },
      );
      reports.set(rd.name, report);
      // `appReset: 'none'` does nothing worth a row (the policy is in the trace
      // metadata); prepared / fallback outcomes get a summary row per device,
      // and so does an `appState` reset that explains itself (a restore kept
      // warm, or why a warm reset was skipped).
      const isNone = appResetAction(policy).kind === 'none';
      const explainsAppState = policy.appState !== undefined && report.reason !== undefined;
      if (collector && !isNone && (report.origin !== 'inline' || report.fellBack || explainsAppState)) {
        collector.addActionEvent({
          category: 'device',
          action: 'appReset',
          duration: report.durationMs,
          startTime: started,
          endTime: started + report.durationMs,
          success: true,
          detail: report.reason ?? describeAction(policy),
          origin: report.origin,
          log: report.steps.map((s) => `${s.name}: ${s.durationMs}ms${s.ok ? '' : ` — failed: ${s.detail ?? 'unknown error'}`}`),
          hasScreenshotBefore: false,
          hasScreenshotAfter: false,
          hasHierarchyBefore: false,
          hasHierarchyAfter: false,
          ...(rd.device._traceDeviceId ? { deviceId: rd.device._traceDeviceId } : {}),
        });
      }
    });
    // Settle every device before propagating a failure: with `Promise.all`
    // the other devices' terminate/clear/relaunch RPCs would still be in
    // flight while the caller moved on to screenshots, teardown or the
    // file-abort recovery, and could land after them.
    const settled = await Promise.allSettled(resets);
    const failure = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    // On failure the notices stay on the session contexts: a file retry, or
    // the failed scope's results, pick them up (the scope's per-file warning
    // holder would be discarded with a rethrown infra error).
    if (failure) throw failure.reason;
    drainPreflightNotices(opts, collector);
    if (opts._startRoute) {
      opts._startRoute.pending = policy.route !== undefined && appResetAction(policy).kind !== 'none' ? policy.route : undefined;
    }
    if (opts._keptScreens) {
      const kept = resetKeptScreens(resettableDevices(opts).flatMap((rd) => {
        const report = reports.get(rd.name);
        return report ? [{ report, capabilities: rd.sessionContext.capabilities }] : [];
      }));
      // A reset satisfied by an earlier one leaves that one's answer standing.
      if (kept !== undefined) opts._keptScreens.pending = kept;
    }
    return reports;
  } finally {
    collector?.endGroup();
  }
}

/**
 * Whether a nested scope's policy asks for nothing beyond `earlier` (its
 * parent's, or the one applied last). The same `auto` policy resolves to a
 * clear (`clearUntilHooks`) before the session has seen the app's hooks and
 * to warm once it has: when that happens mid-file, the earlier clear already
 * satisfies the warm, and a reset on entry would wipe what the parent's
 * `beforeAll` set up.
 */
function sameIsolation(policy: AppResetPolicy, earlier: AppResetPolicy | undefined, config: TapsmithConfig): boolean {
  if (appResetPolicyEquals(policy, earlier)) return true;
  return (config.appReset ?? 'auto') === 'auto' && policy.mode === 'warm' && earlier?.clearUntilHooks === true
    && appResetPolicyEquals({ ...policy, mode: 'clear' }, earlier);
}

function relaunchCounts(opts: RunOptions): Map<string, number> {
  return new Map(resettableDevices(opts).map((rd) => [rd.name, rd.sessionContext.relaunches.count]));
}

/**
 * Set (or clear) the readiness-check skip of each device whose reset `reports`
 * say ended on the screen an acknowledged in-app reset rendered
 * (`endsOnFreshRender`): the embedder's readiness check that follows then skips
 * its idle settle there (PILOT-1554).
 */
function markFreshInAppResets(opts: RunOptions, reports: ReadonlyMap<string, AppResetReport>, pending: boolean): void {
  for (const rd of resettableDevices(opts)) {
    if (reports.get(rd.name)?.endsOnFreshRender) rd.sessionContext.freshInAppReset.pending = pending;
  }
}

/**
 * The devices the embedder's readiness check (`beforeEachTest`) has just
 * settled: on Android its session check waits for the app to go idle before
 * it reads the screen (or, right after an acknowledged in-app reset, knows the
 * screen is freshly rendered), and nothing acts on the app after that — unless the
 * check relaunched it, which starts a fresh launch the pre-test idle wait
 * still covers. iOS's session check does not wait for idle.
 */
function settledByReadinessCheck(opts: RunOptions, relaunchesBefore: Map<string, number>): Set<Device> {
  return new Set(resettableDevices(opts)
    .filter((rd) => rd.sessionContext.config.platform !== 'ios'
      && rd.sessionContext.relaunches.count === relaunchesBefore.get(rd.name))
    .map((rd) => rd.device));
}

/**
 * The reset left the app on its start route, then the embedder's readiness
 * check (`beforeEachTest`) relaunched it — onto its launch screen. Open the
 * route again on each device that was relaunched, so the test still starts
 * where the scope declared.
 */
async function reopenStartRouteAfterRelaunch(opts: RunOptions, before: Map<string, number>): Promise<void> {
  const route = opts._startRoute?.pending;
  if (route === undefined) return;
  await Promise.all(resettableDevices(opts)
    .filter((rd) => rd.sessionContext.relaunches.count !== before.get(rd.name))
    .map((rd) => reopenStartRoute(
      { ...rd.sessionContext, config: { ...opts.config, device: rd.serial ?? opts.config.device } },
      route,
    )));
}


/**
 * After a scope-entry reset: every device now holds exactly this policy's
 * state, and nothing has touched the app since — so the reset doubles as
 * preparation for the next reset in the file. A reset that was itself
 * satisfied by a prepared device carries the original preparation forward, so
 * the trace keeps naming its source.
 */
function recordPreparedAfterReset(
  opts: RunOptions,
  policy: AppResetPolicy,
  reports: Map<string, AppResetReport>,
  source: string,
): void {
  if (!opts._prepared) return;
  for (const [name, report] of reports) {
    if (appResetAction(policy).kind === 'none') {
      opts._prepared.delete(name);
      continue;
    }
    // The policy the device's reset actually ran: a per-test `auto` clear runs
    // warm once the session has seen the app's hooks.
    opts._prepared.set(name, report.satisfiedBy ?? {
      policy: report.policy,
      preparedAt: Date.now(),
      durationMs: report.durationMs,
      source,
    });
  }
}

async function runSuiteContext(
  ctx: SuiteContext,
  parentPrefix: string,
  parentBeforeEach: HookEntry[],
  parentAfterEach: HookEntry[],
  parentOpts: RunOptions,
  parentPolicy?: AppResetPolicy,
  inherited: InheritedScopeSetup = { view: { recs: [] } },
): Promise<SuiteResult> {
  // Apply test.use() overrides for this scope (cascading from parent) and
  // resolve the isolation policy it declares — see resolveScope.
  const { opts, policy, scopeTimeout } = resolveScope(ctx.useOptions, parentOpts, parentPolicy, inherited.scopeTimeout);
  // Safety timeout for a test body, and the budget each of the scope's hooks
  // gets of its own (PILOT-583): 3× the action timeout, or the scope-level
  // override (test.use({ timeout })) when it exceeds that, so tests and
  // hooks that need more time actually get it.
  const defaultTestTimeoutMs = opts.config.timeout * 3;
  const testTimeoutMs = scopeTimeout ? Math.max(defaultTestTimeoutMs, scopeTimeout) : defaultTestTimeoutMs;
  const isRoot = parentPrefix === '';
  if (isRoot) {
    _fileRunStartedAtMs = Date.now();
    _loopbackWarnings = new TlsRejectWarnings();
  }
  // A serial scope inside another serial group stays part of that group.
  const serialGroup = inherited.serialGroup ?? (ctx.mode === 'serial' ? { failed: false } : undefined);
  const canReset = !!opts.config.package && resettableDevices(opts).length > 0;
  const retryState: RetryState = inherited.retryState ?? { setupBroken: false, freshStartPending: false, snapshotDirs: [] };
  // File-scope policies reset on entering the file and whenever a nested
  // describe declares a different policy (e.g. test.use({ appState })).
  // Test-scope policies reset before every test instead, so a scope only
  // needs an entry reset when it has beforeAll hooks that expect the state.
  // Nothing runnable in this scope (all skipped / filtered / not `.only`) →
  // no setup at all: Playwright semantics, and it keeps a filtered-out
  // describe's beforeAll from streaming trace events onto whichever test
  // happened to run last.
  const firstRunnable = firstRunnableTest(ctx, parentPrefix, opts, policy);
  const scopeHasRunnable = firstRunnable !== undefined;
  // A fresh worker resets on entering a scope whose policy differs from its
  // lexical parent's — not, as `needsScopeReset` does, from whatever an
  // earlier sibling left on the device: a describe that shares a sibling's
  // `appState` skipped its own entry reset, but its retry must restore it.
  const freshWorkerReset = canReset && (
    policy.scope === 'file'
      ? (isRoot || !sameIsolation(policy, parentPolicy, opts.config))
      : ctx.beforeAll.length > 0
  );
  // An earlier test failed and nothing has started fresh since: before this
  // scope sets itself up, its enclosing scopes' setup runs again from a
  // fresh app (PILOT-739), as it would in Playwright's new worker — this
  // scope's own beforeAll must not run on the failed test's screen. Not for
  // a scope that opts out of the replay (appReset: 'none', per-test scope).
  // Its own reset counts: under a root that does not reset, a describe
  // declaring a reset of its own is the fresh start.
  const parentChain = inherited.retrySetup ?? [];
  const freshStartAtEntry = !isRoot && scopeHasRunnable && canReset && retryState.freshStartPending
    && retryReplaysSetup(policy, freshWorkerReset ? [...parentChain, { resetPolicy: policy }] : parentChain, inherited.serialGroup);
  // Compare against what the device actually holds (the last policy applied
  // in this file), falling back to the lexical parent before anything ran.
  // A fresh start leaves the parent's policy applied (or, under a chain that
  // does not reset, has this scope's own reset run as its fresh start).
  const appliedPolicy = freshStartAtEntry ? parentPolicy : (opts._applied?.current ?? parentPolicy);
  const policyChanged = !isRoot && !sameIsolation(policy, appliedPolicy, opts.config);
  // A test-scoped policy resets before every test, so its scope only needs an
  // entry reset when beforeAll hooks expect the declared state first; a mere
  // policy change is covered by the first per-test reset.
  const needsScopeReset = scopeHasRunnable && canReset && (
    policy.scope === 'file'
      ? (isRoot || policyChanged)
      : ctx.beforeAll.length > 0
  );
  const inheritedActionCount = inherited.view.recs.reduce((n, r) => n + r.actionCount, 0);
  const devices = allDevices(opts);
  const primary = primaryDevice(opts);
  // A manual `device.tracing` archive records paths relative to the project
  // root like the runner's own traces, and names the test file they came
  // from; Tracing has no config of its own. (Guarded: embedders' test doubles
  // stand in for Device without one.)
  for (const d of devices) {
    if (!d.tracing) continue;
    d.tracing._rootDir = opts.config.rootDir;
    d.tracing._testFile = opts.testFilePath;
  }

  // Propagate timeout override to every device so assertion auto-wait uses it
  const prevDeviceTimeouts = scopeTimeout
    ? devices.map((d) => d._getDefaultTimeout())
    : undefined;
  if (scopeTimeout) {
    for (const d of devices) d._setDefaultTimeout(scopeTimeout);
  }
  // Likewise `appResetColdEvery`: the runner's own resets read it from
  // `opts.config`, but a mid-test `device.resetApp()` reads the device's copy,
  // which was set once at construction — without this a scope's override
  // would reach the policy path and silently miss explicit resets.
  const scopeColdEvery = ctx.useOptions?.appResetColdEvery;
  const prevDeviceColdEvery = scopeColdEvery !== undefined
    ? devices.map((d) => d._getAppResetColdEvery())
    : undefined;
  if (scopeColdEvery !== undefined) {
    for (const d of devices) d._setAppResetColdEvery(scopeColdEvery);
  }

  const result: SuiteResult = { name: parentPrefix, tests: [], suites: [], durationMs: 0 };
  const suiteStart = Date.now();
  // Tags the routes this scope's beforeAll/afterAll hooks register, so the
  // per-test cleanup leaves them alone and the scope's end removes them.
  const routeScope: RouteScope = { label: parentPrefix || path.basename(opts.testFilePath ?? '') };

  // try/finally ensures device timeout is restored even if a hook
  // throws. Body intentionally not re-indented.
  try {

  // A `.only` anywhere in this scope's tree leaves out what is not focused.
  const focused = holdsFocus(ctx);

  // Run beforeAll hooks with tracing. We create a standalone collector
  // (via setActiveTraceCollector) that Device._traceCollector falls back to.
  // This is simpler than managing the Tracing-managed collector lifecycle.
  //
  // After beforeAll completes, we save the recorded events so they can be
  // replayed into each test's trace. This ensures beforeAll actions are
  // visible for every test in the suite (UI mode + trace viewer).
  let beforeAllCollector: TraceCollector | null = null;
  let beforeAllFirstFullName: string | undefined;
  if (scopeHasRunnable && (ctx.beforeAll.length > 0 || needsScopeReset || freshStartAtEntry) && primary) {
    const traceConfig = runTraceConfig(opts);
    if (shouldRecord(traceConfig.mode, 0)) {
      // Tag beforeAll trace events with the first test that will run in
      // this scope — possibly inside a nested describe. An enclosing scope
      // may already have announced that same test; announcing it again
      // would make the UI reset the test's trace.
      beforeAllFirstFullName = firstRunnable.fullName;
      if (beforeAllFirstFullName !== inherited.announced) {
        // Both listeners: the per-test loop skips its own announcement for
        // this test (it would reset the UI trace), so the reporter must hear
        // about it here or never.
        if (opts.onTestStart) await opts.onTestStart(beforeAllFirstFullName, { policy: firstRunnable.policy });
        opts.reporter?.onTestStart?.(beforeAllFirstFullName, opts.testFilePath, { project: opts.projectName });
      }
      beforeAllCollector = startSetupCollector(primary, traceConfig, 'tapsmith-trace-ba-', suiteStart);
      // Continue numbering after any enclosing scope's setup actions — unless
      // that setup runs again live below (a fresh start).
      if (inheritedActionCount > 0 && !freshStartAtEntry) beforeAllCollector.setActionIndexOffset(inheritedActionCount);

      // Fold the enclosing scopes' setup into this collector first, so this
      // scope's recording is chronological (root reset → root hooks → this
      // scope's reset → its hooks) and the UI sees it in that order as well.
      // Streamed unless the announced test already received it live. A fresh
      // start records the enclosing setup live instead: the original one did
      // not just run.
      for (const rec of freshStartAtEntry ? [] : inherited.view.recs) {
        replayBeforeAllEvents(
          beforeAllCollector, rec.events, rec.screenshotDir, rec.hierarchies,
          beforeAllFirstFullName === rec.announced,
        );
      }
    }
  }
  const suiteFixtures: Record<string, unknown> = {
    ...(primary ? { device: primary, devices } : {}),
    ...(opts.projectName != null ? { projectName: opts.projectName } : {}),
    platform: resolvePlatformFixture(opts.config),
    ...(opts.workerFixtures ?? {}),
  };

  const suiteRegistry = getFixtureRegistry();

  // Set when the file-entry reset itself (not a user hook) threw. A
  // recoverable infrastructure error there is the embedder's to handle —
  // see the catch below.
  let fileEntryResetError: Error | undefined;
  // Set when a beforeAll hook called test.skip(): the scope runs on with
  // every test skipped, so its afterAll hooks still run (PILOT-546).
  let skippedByBeforeAll = false;

  try {
    const runScopeSetup = async (): Promise<void> => {
      if (freshStartAtEntry) {
        // After the teardown (above, untraced): the setup this scope's tests
        // replay starts from here.
        const fresh = await runRetryRebuild(
          parentChain, beforeAllCollector, opts,
          `fresh start after a failure, before ${parentPrefix}`, retryState, beforeAllFirstFullName,
        );
        // The enclosing scope's later children start from this setup too.
        inherited.view.recs = fresh ? [fresh] : [];
      }
      if (needsScopeReset) {
        // The declared app reset is fixture setup: it runs first, in its own
        // APP RESET group ahead of BEFORE ALL, so the trace shows exactly
        // what the scope paid for isolation. A prepared device (startup
        // launch, background preparation) that already satisfies the policy
        // is consumed here — by whichever scope resets first. The prepared
        // state is cleared by the first reset of the file (any scope), so a
        // nested describe reached before anything touched the app can use it
        // just as the root scope would; later scopes find it already spent.
        let reports: Map<string, AppResetReport>;
        try {
          reports = await runTracedAppReset(beforeAllCollector, opts, policy, {
            phase: isRoot
              ? `file reset for ${path.basename(opts.testFilePath ?? '')}`
              : `reset for ${parentPrefix}`,
            // Cold vs warm delivery of the hook is the daemon's policy
            // (appResetColdEvery); only retries force it from here.
            forceCold: false,
          });
        } catch (err) {
          if (isRoot) fileEntryResetError = err instanceof Error ? err : new Error(String(err));
          throw err;
        }
        if (opts._applied) opts._applied.current = policy;
        // Without this, `test.use({ appResetScope: 'test' })` inside a
        // describe pays twice at file entry: the root's file-scoped reset,
        // then the first per-test reset a moment later. `satisfies()` turns
        // that second reset into a summary row instead.
        recordPreparedAfterReset(
          opts, policy, reports,
          isRoot ? 'the file-entry reset' : `the entry reset for ${parentPrefix}`,
        );
      }
      // User hooks may touch the app: whatever state the entry reset left is
      // no longer known-good for a later reset to reuse.
      if (ctx.beforeAll.length > 0) opts._prepared?.clear();
      // The hooks group holds only the user's beforeAll code.
      beforeAllCollector?.startGroup('beforeAll Hooks');
      // A promise the hooks leave behind that rejects unhandled while they
      // run fails the scope as a throwing hook would (PILOT-543).
      const hookErrors = openErrorScope();
      try {
        for (const hook of ctx.beforeAll) {
          await invokeHookWithTestScope(hook, suiteFixtures, suiteRegistry, routeScope, {
            kind: 'beforeAll', timeoutMs: testTimeoutMs, traceCollector: beforeAllCollector, abortSignal: opts.abortSignal,
          });
        }
      } finally {
        closeErrorScope(hookErrors);
      }
      if (hookErrors.errors.length > 0) throw mergeUnhandledErrors(undefined, hookErrors.errors);
    };
    // A fresh start at entry tears the enclosing scopes down first, outside
    // this scope's recording: that teardown ends the failed test's setup and
    // is no part of the setup this scope's tests start from (the trace would
    // otherwise replay an AFTER ALL section into every one of them).
    if (freshStartAtEntry) {
      await runRetryTeardown(parentChain, null, opts, retryState);
      // The untraced teardown's time is not the first reset's.
      beforeAllCollector?.setTimelineOrigin(Date.now());
    }
    if (beforeAllCollector) {
      await withActiveTraceCollector(beforeAllCollector, runScopeSetup);
      beforeAllCollector.endGroup();
    } else if (scopeHasRunnable) {
      await runScopeSetup();
    }
  } catch (err) {
    // A user stop that lands during scope setup (app reset, beforeAll) is not
    // a failure: leave the untouched tests with whatever status they had,
    // mirroring the test loop's abort semantics (PILOT-222).
    if (isAbortError(err) || opts.abortSignal?.aborted) {
      beforeAllCollector?.cleanup();
      result.durationMs = Date.now() - suiteStart;
      return result;
    }

    // The file-entry reset hit a recoverable infrastructure error (agent
    // socket drop, ADB hiccup) before any test ran. Embedders that opt into
    // recovery (`abortFileOnError`) recover the session and re-run the file;
    // surfacing it as failed results here would record a failed attempt and
    // then flag every test in the file as flaky — main's between-file reset
    // recovered transparently, and so does this.
    // On the embedder's last attempt nothing re-runs the file: the reset
    // error fails every test below, as any failed scope setup does
    // (PILOT-1383).
    if (fileEntryResetError && opts.abortFileOnError?.(fileEntryResetError) && !opts.finalFileAttempt) {
      beforeAllCollector?.cleanup();
      throw fileEntryResetError;
    }

    // test.skip() in a beforeAll hook skips every test of the scope, the way
    // Playwright does (PILOT-546): carry on with the scope marked skipped, so
    // its tests are reported skipped and its afterAll hooks still clean up
    // after the beforeAll hooks that did run.
    if (isTestSkip(err)) {
      beforeAllCollector?.endGroup();
      skippedByBeforeAll = true;
    } else {
      // beforeAll failed — mark all tests in this context as failed and bail out.
      // This prevents a single beforeAll error from crashing the entire runner.
      const beforeAllError = err instanceof Error ? err : new Error(String(err));

      // Capture a screenshot so the user can see the device state at the time
      // of failure — otherwise beforeAll errors are text-only with no visual
      // context for debugging.
      let beforeAllScreenshot: string | undefined;
      if (opts.config.screenshot !== 'never') {
        const label = parentPrefix ? `beforeAll_${parentPrefix}` : 'beforeAll';
        beforeAllScreenshot = await captureFailureScreenshots(opts, opts.screenshotDir, label);
      }

      // Package whatever the beforeAll collector recorded into a trace ZIP.
      // The trace captures every action that ran before the failure — invaluable
      // for debugging why beforeAll couldn't find an element or timed out.
      hintStaleBuild(beforeAllError, opts);
      let beforeAllTrace: string | undefined;
      if (beforeAllCollector) {
        try {
          beforeAllCollector.endGroup();
          const outputDir = path.resolve(opts.config.rootDir, opts.config.outputDir, 'traces');
          const label = parentPrefix || 'beforeAll';
          beforeAllTrace = packageTrace(beforeAllCollector, {
            testFile: opts.testFilePath ?? '',
            testName: label,
            testStatus: 'failed',
            testDuration: Date.now() - suiteStart,
            startTime: suiteStart,
            endTime: Date.now(),
            ...(await traceDeviceMetadata(opts)),
            tapsmithVersion: getPackageVersion(),
            error: beforeAllError.message,
            outputDir,
            rootDir: opts.config.rootDir,
            project: opts.projectName,
            appState: policy.appState || undefined,
            appReset: policy.mode,
            appResetScope: policy.scope,
          });
          recordOutputFile(opts.config, beforeAllTrace);
        } catch {
          // Trace packaging is best-effort
        }
        beforeAllCollector.cleanup();
      }

      // The failed setup left the app wherever it stopped.
      if (canReset) retryState.freshStartPending = true;
      const failed = failAll(ctx, parentPrefix, beforeAllError, opts, beforeAllScreenshot, beforeAllTrace);
      // A dialog the scope-entry reset closed may be why the scope failed.
      drainPreflightNotices(opts, null);
      const scopeWarnings = [...(opts._preflightWarnings?.splice(0) ?? []), ...takeDeviceActionWarnings(opts)];
      noteWarningsShown(opts, scopeWarnings);
      dropWarningsTheErrorCarries(opts, scopeWarnings, beforeAllError);
      for (const tr of collectResults(failed)) {
        if (scopeWarnings.length > 0) tr.warnings = [...scopeWarnings];
        result.tests.push(tr);
        opts.reporter?.onTestEnd?.(tr);
      }
      result.durationMs = Date.now() - suiteStart;
      return result;
    }
  }

  // What a retry of a test in this scope (or below it) re-runs to start
  // where its first attempt started.
  const retryChain: ScopeRetryStep[] = [...(inherited.retrySetup ?? [])];
  // A scope with a recording of its own gets a step even with nothing to
  // replay, so a fresh start below it refreshes the view its later
  // children read.
  const hasRetryStep = freshWorkerReset || ctx.beforeAll.length > 0 || ctx.afterAll.length > 0 || !!beforeAllCollector;
  // This scope's recording already contains the inherited setup (folded in
  // above), so it replaces the inherited view rather than extending it. A
  // scope that adds no setup shares its parent's view, so a refresh of that
  // view reaches it too.
  const ownRecording = beforeAllCollector ? setupRecording(beforeAllCollector, beforeAllFirstFullName) : undefined;
  const view: SetupView = ownRecording || hasRetryStep
    ? { recs: ownRecording ? [ownRecording] : inherited.view.recs }
    : inherited.view;
  if (hasRetryStep) {
    retryChain.push({
      ...(freshWorkerReset ? { resetPolicy: policy } : {}),
      beforeAll: ctx.beforeAll,
      afterAll: ctx.afterAll,
      suiteFixtures,
      suiteRegistry,
      routeScope,
      hookTimeoutMs: testTimeoutMs,
      view,
    });
  }
  const replaySetupOnRetry = canReset && retryReplaysSetup(policy, retryChain, serialGroup);

  // Scope setup time (app reset + beforeAll) is attributed to the first test
  // that runs in this scope, the way Playwright counts fixture setup.
  const setupHolder = inherited.setup ?? { pendingMs: 0 };
  setupHolder.pendingMs += Date.now() - suiteStart;

  // All beforeEach hooks (inherited + local)
  const allBeforeEach = [...parentBeforeEach, ...ctx.beforeEach];
  const allAfterEach = [...ctx.afterEach, ...parentAfterEach];

  // Run tests
  for (const entry of ctx.tests) {
    const fullName = parentPrefix ? `${parentPrefix} > ${entry.name}` : entry.name;

    // Abort: stop running remaining tests. A user-initiated stop leaves
    // untouched tests with whatever prior status they had, not overwritten
    // with a synthetic result. A file abort reports each of them as not run
    // (PILOT-1383): they would otherwise drop out of every report.
    if (opts.abortSignal?.aborted) {
      const notRunError = fileAbortNotRunError(opts);
      if (!notRunError) break;
      if (passesTestFilter(fullName, opts)) {
        const skipped = entry.skip || !!ctx.skipped || skippedByBeforeAll || (focused && !entry.only);
        recordNotRun(result, { tests: [notRunResult(entry.name, fullName, skipped ? undefined : notRunError, opts)], suites: [] }, opts);
      }
      continue;
    }

    if (await opts.stopRequested?.()) break;

    // A test the selection filters exclude is not part of the run at all —
    // neither reported nor counted as skipped, as Playwright filters it out
    // (PILOT-569). testFilter is a case-insensitive substring match against
    // the fullName; grep / grepInvert match it as regular expressions.
    if (!passesTestFilter(fullName, opts)) continue;

    // Determine if this test should be skipped.
    const shouldSkip = entry.skip || !!ctx.skipped || skippedByBeforeAll || (focused && !entry.only) || !!serialGroup?.failed;

    if (shouldSkip) {
      const skippedResult: TestResult = {
        name: entry.name,
        fullName,
        status: 'skipped',
        durationMs: 0,
        project: opts.projectName,
        filePath: opts.testFilePath,
      };
      result.tests.push(skippedResult);
      opts.reporter?.onTestEnd?.(skippedResult);
      continue;
    }

    const testStart = Date.now();
    let status: TestStatus = 'passed';
    let error: Error | undefined;
    let screenshotPath: string | undefined;
    let tracePath: string | undefined;
    let videoPath: string | undefined;
    const maxRetries = testRetries(opts);
    let lastAttempt = 0;
    let attemptStart = testStart;
    // First failed attempt's error + artifacts. When the test ultimately
    // passes on retry (flaky), the FAILURE is what needs debugging — its
    // trace/screenshot/video are linked on the final result (shipping
    // pipelines like the blob reporter only pack linked files) and its
    // error is surfaced via `firstAttemptError`.
    let firstFailure: {
      error: Error;
      tracePath?: string;
      screenshotPath?: string;
      videoPath?: string;
    } | undefined;
    // Whether the attempts whose errors the result can report started on
    // screens a warm reset left holding their React state: the first failed
    // attempt (a flaky pass reports it) and the last attempt (a hard failure
    // reports its error). The result says so (KEPT_SCREENS_HINT).
    let firstFailureOnKeptScreens: boolean | undefined;
    let lastAttemptOnKeptScreens = false;
    let lastAttemptCarriedOverState = false;
    let firstFailureCarriedOverState: boolean | undefined;
    // What the actions of those same two attempts warned about: it may be why
    // they failed. A passing attempt's warnings are only in its trace.
    let firstFailureActionWarnings: string[] = [];
    let lastAttemptActionWarnings: string[] = [];
    const traceConfig = runTraceConfig(opts);
    const videoConfig = resolveVideoConfig(opts.config.video);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0 && opts.abortSignal?.aborted) break;
      attemptStart = Date.now();
      let onKeptScreens = false;
      let carriedOverState = false;
      // Retry attempts force every deep link cold. The first attempt failed
      // for an unknown reason — a cold terminate + relaunch is the recovery
      // path for simulator states that warm in-process delivery would carry
      // straight into the retry (e.g. a display that stopped updating while
      // the a11y tree stayed healthy, observed on CI July 2026). Attempt 0
      // resets the flag so a previous test's retry doesn't leak into it.
      for (const d of devices) d._setForceColdDeepLinks?.(attempt > 0);
      // From a beforeAll, or a UI-mode or MCP tool call between tests.
      takeDeviceActionWarnings(opts);
      // A retry re-runs the file's setup (PILOT-715), as does any test after
      // a failed test (PILOT-739) or after a retry whose setup failed
      // part-way. Either way this attempt's trace shows the setup that just
      // ran. Otherwise a first attempt replays the scope's current setup (the
      // last one that built its state); a retry in place replays none: it
      // did not just run, so showing it would claim a reset that preceded it.
      const retrySetupRuns = replaySetupOnRetry
        && (attempt > 0 || retryState.setupBroken || retryState.freshStartPending);
      // Reset per-attempt state. Only the final attempt's artifacts are
      // reported — prior attempt traces/videos are retained on disk via
      // shouldRetain() but not linked from the TestResult.
      status = 'passed';
      error = undefined;
      screenshotPath = undefined;
      tracePath = undefined;
      videoPath = undefined;
      lastAttempt = attempt;
      // Unhandled errors raised from here until the attempt's cleanup fail
      // this attempt, and the network waiters it creates end with it
      // (PILOT-543).
      const attemptErrors = openErrorScope();
      const waiterMark = pendingWaiterMark();
      // A turn made outside any test (a UI-mode or MCP tool call) is not this
      // test's to undo (PILOT-1253). Optional call: lifecycle mocks.
      for (const d of allDevices(opts)) d._forgetTestOrientation?.();

      // Trace recording — start if configured
      const recording = shouldRecord(traceConfig.mode, attempt);

      // A fresh start records live into this attempt's own trace (below);
      // anything else on a first attempt replays the scope's current setup.
      const setupRecs = attempt === 0 && !retrySetupRuns ? view.recs : [];
      const setupActionCount = setupRecs.reduce((n, r) => n + r.actionCount, 0);
      let traceCollector: TraceCollector | null = null;
      // Devices whose network capture the daemon confirmed this attempt.
      // Draining covers these plus any device whose proxy is still up from
      // an earlier test (`keepRunning: true`) even though this attempt's
      // start failed — otherwise its entries sit in the daemon until the
      // next start discards them, and this test's trace shows no network.
      // A device whose proxy never came up is skipped: stopping a capture
      // that never started prints a "not running" warning on every test.
      const networkCapturingDevices = new Set<Device>();
      const networkDrainDevices = (): Device[] =>
        devices.filter((d) => networkCapturingDevices.has(d) || d._networkProxyRunning);
      // UI mode's live view builds its own metadata, so it is told this
      // attempt's route directly (the trace records it per device in
      // metadata.json): the host-wide one if any device used it, since that
      // is what the Network tab must warn about, else the primary's.
      // Same device set as the packaged metadata (`routedDevices`), so the
      // live view and the saved trace always agree.
      const routedDevices = (): Set<Device> =>
        (traceConfig.network ? new Set(networkDrainDevices()) : new Set<Device>());
      const captureRoute = (): NetworkCaptureRoute | undefined => {
        const routed = routedDevices();
        if ([...routed].some((d) => d._networkCaptureRoute === 'ios-system-proxy')) return 'ios-system-proxy';
        return primary && routed.has(primary) ? primary._networkCaptureRoute : undefined;
      };
      // Same device set as the packaged metadata's `networkHttpsPassthrough`.
      const httpsPassthrough = (): boolean =>
        [...routedDevices()].some((d) => d._networkHttpsPassthrough);

      // Devices where this test registered routes and none of them fired
      // (true when the proxy came up on demand during the test), and the
      // HTTPS hosts their proxy passed through uncaptured — the likely
      // reasons (PILOT-775).
      const unfiredRouteDevices = new Map<Device, {
        proxyStartedLate: 'mid-test' | 'after-launch' | undefined;
        registrations: RouteRegistrationRecord[];
      }>();
      const passthroughHosts = new Map<Device, Set<string>>();
      // What each drained device's proxy captured from the app (not OS
      // services) this test, for the same reasons (PILOT-1196) — with what
      // it captured before the test's capture start cleared it (the
      // daemon's summaries of an app reset's launch requests, a beforeAll).
      // A device with no entry here drained no capture, so nothing is known.
      // Summaries from before this file's run began (an idle UI-mode or
      // watch session between runs) say nothing about this test's routes.
      // Whether the app sent anything is judged on the requests that started
      // during this attempt: a drain repeats every still-open stream (an SSE
      // or gRPC stream opened at launch) with its original start time.
      const capturedAppRequests = new Map<Device, CapturedAppRequest[]>();
      const appTrafficInTest = new Map<Device, boolean>();
      // Loopback servers each device's app connected to, which its capture
      // cannot see (PILOT-320: an iOS simulator app calling localhost).
      const loopbackDestinations = new Map<Device, Set<string>>();
      // The reported servers, minus the hosts the trace's host filters
      // scope out — so `trace.networkIgnoreHosts: ['127.0.0.1']` silences
      // a local helper the user knows about, as it does TLS rejects.
      const scopedLoopback = (res: { loopbackDestinations?: string[] }): string[] =>
        filterEntriesByHosts(
          (res.loopbackDestinations ?? []).map((dest) => ({ dest, url: `http://${dest}/` })),
          { allow: traceConfig.networkHosts, deny: traceConfig.networkIgnoreHosts },
        ).map((e) => e.dest);
      const attemptStartedAtMs = Date.now();
      const noteCapture = (
        d: Device,
        res: {
          entries: RawNetworkEntries;
          entriesBeforeStart?: Array<CapturedAppRequest & { osService?: boolean }>;
          loopbackDestinations?: string[];
        },
      ): void => {
        const loopback = scopedLoopback(res);
        if (loopback.length > 0) {
          const dests = loopbackDestinations.get(d) ?? new Set<string>();
          for (const dest of loopback) dests.add(dest);
          loopbackDestinations.set(d, dests);
        }
        const seen = capturedAppRequests.get(d) ?? [];
        const since = _fileRunStartedAtMs ?? 0;
        let inTest = appTrafficInTest.get(d) ?? false;
        const before = res.entriesBeforeStart ?? [];
        for (const e of [...before, ...res.entries]) {
          if (e.osService || e.startTimeMs < since) continue;
          if (!before.includes(e) && e.startTimeMs >= attemptStartedAtMs) inTest = true;
          // A stream open across drains is named once.
          else if (seen.some((s) => s.startTimeMs === e.startTimeMs && s.url === e.url)) continue;
          seen.push({ method: e.method, url: e.url, startTimeMs: e.startTimeMs, routeAction: e.routeAction });
        }
        capturedAppRequests.set(d, seen);
        appTrafficInTest.set(d, inTest);
        notePassthrough(d, res.entries);
      };
      const notePassthrough = (d: Device, entries: RawNetworkEntries): void => {
        // Not an OS service's tunnel (PILOT-782): Google Play services passing
        // its pinned hosts through is no reason for the app's routes not firing.
        const tunneled = filterEntriesByHosts(
          entries.filter((e) => e.routeAction === 'passthrough' && e.isHttps && !e.osService),
          { allow: traceConfig.networkHosts, deny: traceConfig.networkIgnoreHosts },
        );
        if (tunneled.length === 0) return;
        const hosts = passthroughHosts.get(d) ?? new Set<string>();
        for (const e of tunneled) {
          try { hosts.add(new URL(e.url).hostname); } catch { /* unparseable: nothing to name */ }
        }
        passthroughHosts.set(d, hosts);
      };
      // Drain the proxy of a device whose capture no trace records: its
      // entries are only read for the reasons above, then dropped.
      const drainUntracedCapture = async (): Promise<void> => {
        for (const d of networkDrainDevices()) {
          try {
            const res = await d._stopNetworkCapture({ keepRunning: true });
            if (!res.success) continue;
            noteCapture(d, res);
            // Clients that rejected the MITM certificate (PILOT-712), once
            // per run per host as on the traced path.
            if (d._networkCaptureRoute === 'ios-system-proxy') continue;
            const rejected = filterEntriesByHosts(
              (res.tlsRejectedHosts ?? []).map((host) => ({ host, url: `https://${host}/` })),
              { allow: traceConfig.networkHosts, deny: traceConfig.networkIgnoreHosts },
            ).map((e) => e.host);
            const fresh = _tlsRejectWarnings.takeNew(d._traceDeviceId ?? '', rejected);
            if (fresh.length === 0) continue;
            const who = devices.length > 1 && d._traceDeviceId ? `[${d._traceDeviceId}] ` : '';
            console.warn(`[tapsmith] Network capture warning: ${who}${tlsRejectWarning(fresh)}`);
          } catch {
            // Best-effort: the next drain, or close(), clears it.
          }
        }
      };

      // Re-arm on-demand capture: a start that failed in an earlier test is
      // tried once more in this one — or not at all when the trace's own
      // start below is that try (PILOT-775).
      armOnDemandNetworkCapture(opts);
      // Once a device's proxy is up, each later test starts capture at its
      // beginning, as a trace does: that re-applies the device's routing
      // (lost to an adb restart or a reboot, say) and re-subscribes events,
      // where a start mid-test would reset what the proxy learned while the
      // app is using it.
      if (!(recording && primary && traceConfig.network)) {
        for (const d of devices) {
          if (!d._networkProxyRunning) continue;
          if (await startNetworkCaptureOn(d, devices.length > 1, traceConfig.networkHttpPorts)) {
            networkCapturingDevices.add(d);
          }
        }
      }

      if (recording && primary) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-trace-'));
        // One collector per test, owned by the primary's Tracing; the other
        // devices of the group record into it through the process-wide active
        // collector (their own Tracing holds none), tagging events by device.
        traceCollector = primary.tracing._startManaged(traceConfig, tempDir);
        traceCollector.setTimelineOrigin(attemptStart);
        setActiveTraceCollector(traceCollector);

        // Offset action index so per-test actions don't collide with the
        // replayed setup
        if (setupActionCount > 0) {
          traceCollector.setActionIndexOffset(setupActionCount);
        }

        // Start network capture if configured. PILOT-182: iOS traffic
        // routing is now fully owned by tapsmith-core via the macOS Network
        // Extension redirector, so there's no CLI-side proxy setup.
        //
        // The daemon may surface a non-fatal warning (e.g. "SE not approved
        // — run tapsmith ios network setup-simulator") via the `errorMessage` field even when
        // `success` is true and the proxy port was allocated. We log it
        // loudly (once per run — same failure applies to every test) so
        // users whose trace has no network entries know exactly why and
        // exactly what to do.
        // Every device of the group captures on its own daemon's proxy.
        //
        // Started one device at a time, deliberately. On iOS simulators each
        // daemon launches the mitmproxy redirector, and the stock launcher
        // reuses any "mitmproxy" Network Extension manager that is not yet
        // `connected` — two launchers inside that ~150ms window overwrite each
        // other's socket path and the second start is skipped. The daemons now
        // serialise launches themselves with a host-wide lock (ios_redirect.rs);
        // waiting for each start to return here keeps a group's own launches
        // apart as well. Each start returns as soon as the extension has
        // connected back; the daemon holds the lock a moment longer in the
        // background, so a following member's start may wait briefly for it.
        //
        // A group also requires per-device isolation: entries are stamped with
        // the capturing device's name, and the system-proxy fallback records
        // the whole Mac, so the daemon refuses it instead of mislabelling.
        if (traceConfig.network) {
          for (const d of devices) {
            if (await startNetworkCaptureOn(d, devices.length > 1, traceConfig.networkHttpPorts)) {
              networkCapturingDevices.add(d);
            }
          }
        }

        // Start device log streaming if configured
        if (traceConfig.deviceLogs && traceCollector) {
          for (const d of devices) {
            try {
              d._startDeviceLogStream(traceCollector);
            } catch (err) {
              _warnCaptureOnce(
                'Device log streaming failed to start',
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        }

        // Start daemon log streaming if configured
        if (traceConfig.daemonLogs && traceCollector) {
          for (const d of devices) {
            try {
              d._startDaemonLogStream(traceCollector);
            } catch (err) {
              _warnCaptureOnce(
                'Daemon log streaming failed to start',
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        }
      }

      // Video recording — bracket the test the same way `trace` does (PILOT-114).
      // Recording happens regardless of whether trace is enabled. Failures
      // here are surfaced via _warnCaptureOnce and never abort the run; the
      // daemon already returns structured errors in `errorMessage` rather
      // than throwing for missing-ffmpeg / unmatched-AVF-device cases.
      // Video is recorded on the primary device only: a multi-device test
      // would need per-device files and a shared timeline anchor to be useful.
      const videoRecording = shouldRecord(videoConfig.mode, attempt);
      if (videoRecording && primary) {
        try {
          const res = await primary._startVideoRecording(
            videoConfig.size ? { size: videoConfig.size } : undefined,
          );
          if (!res.success) {
            _warnCaptureOnce(
              'Video recording failed to start',
              res.errorMessage || 'unknown error',
            );
          }
        } catch (err) {
          _warnCaptureOnce(
            'Video recording failed to start',
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // Create request fixture outside try so it's accessible in trace finalization
      const requestContext = new APIRequestContext({
        baseURL: opts.config.baseURL,
        extraHTTPHeaders: opts.config.extraHTTPHeaders,
      });

      // Declare fixture state outside try so afterEach hooks and teardown
      // are accessible in the finally block.
      // Prefer the per-test registry (set by test.extend()) over the global one.
      const registry = entry.registry ?? getFixtureRegistry();
      const baseFixtures: Record<string, unknown> = {
        ...suiteFixtures,
        request: requestContext,
      };
      const mapNetworkEntries = createNetworkMapper(attemptStart);
      const latestByDevice = new Map<Device, NetworkSnapshots>();
      const snapshotsFor = (d: Device): NetworkSnapshots => {
        let snapshots = latestByDevice.get(d);
        if (!snapshots) { snapshots = new NetworkSnapshots(); latestByDevice.set(d, snapshots); }
        return snapshots;
      };
      const networkSnapshotEntries = (): DeviceNetworkEntries => [...latestByDevice].map(([d, snapshots]) => ({
        deviceId: d._traceDeviceId,
        entries: filterEntriesByHosts(snapshots.entries, { allow: traceConfig.networkHosts, deny: traceConfig.networkIgnoreHosts }),
      }));
      let stopLiveNetwork = async (): Promise<void> => {};
      let testFixtureTeardown: (() => Promise<void>) | undefined;
      let allFixtures: Record<string, unknown> = baseFixtures;

      try {
        // ── Setup phase (not subject to the test body's timeout) ──
          // Hooks and fixture resolution run outside the body's budget so that
          // slow operations like restartApp() under heavy load don't eat into
          // the budget for the actual test assertions. Each hook is bounded by
          // a budget of its own instead (PILOT-583).

          // Notify UI mode on first attempt only — retries re-use the same
          // test slot in the UI rather than creating duplicate entries.
          const announced = beforeAllFirstFullName ?? inherited.announced;
          if (attempt === 0 && fullName !== announced) {
            if (opts.onTestStart) await opts.onTestStart(fullName, { policy });
            opts.reporter?.onTestStart?.(fullName, opts.testFilePath, { project: opts.projectName });
          }

          opts.onNetworkEntries?.([], traceConfig.network, captureRoute(), httpsPassthrough());
          if (traceCollector && opts.onNetworkEntries) {
            const liveCollector = traceCollector;
            const unsupported = new Set<Device>();
            stopLiveNetwork = startLiveNetwork(async () => {
              if (traceConfig.network) {
                await Promise.all(networkDrainDevices().map(async (d) => {
                  if (unsupported.has(d)) return;
                  try {
                    const snapshots = snapshotsFor(d);
                    const res = await d._snapshotNetworkCapture(snapshots.knownBodies());
                    if (!res.success) throw new Error(res.errorMessage);
                    snapshots.update(res.entries);
                  } catch (err) {
                    if (isAbortError(err) || opts.abortSignal?.aborted) return;
                    if ((err as { code?: number }).code === 12) unsupported.add(d);
                    _warnCaptureOnce('Live network snapshot unavailable', err instanceof Error ? err.message : String(err));
                  }
                }));
              }
              return mapNetworkEntries(
                networkSnapshotEntries(),
                liveCollector.events, requestContext.getNetworkEntries(),
              );
            }, (entries) => opts.onNetworkEntries?.(entries, traceConfig.network, captureRoute(), httpsPassthrough()), opts.abortSignal);
          }

          // Replay beforeAll events into this test's trace so they appear in
          // the packaged archive for every test. UI streaming is skipped for
          // the first test, which already received beforeAll's live-streamed
          // events (recording them here is still needed — during beforeAll
          // the active collector was the standalone beforeAll collector, so
          // no test's own collector has these events).
          if (traceCollector) {
            for (const rec of setupRecs) {
              replayBeforeAllEvents(
                traceCollector, rec.events, rec.screenshotDir, rec.hierarchies,
                fullName === rec.announced,
              );
            }
          }

          // Open the beforeEach group before running setup work and hooks.
          // Heavy setup (session readiness, idle waits, user beforeEach hooks)
          // is captured inside this group so device actions don't appear as
          // ungrouped top-level events in the trace viewer.
          const hasTestScopedFixtures = registry.byScope('test').size > 0;
          const hasBeforeEachWork =
            !!opts.beforeEachTest || !!primary || allBeforeEach.length > 0 || hasTestScopedFixtures;
          // Per-test app reset (appResetScope: 'test'). Runs on every attempt
          // so a retry genuinely starts from the declared state. Where cold
          // delivery exists (an iOS simulator, not an expo-dev-client build)
          // a retry delivers the warm hook cold (see _setForceColdDeepLinks
          // above); elsewhere it is delivered warm.
          // It records into its own APP RESET group, ahead of BEFORE EACH,
          // so the hooks group holds only the user's code. The reset itself
          // ends with a session readiness check, so it needs no prior
          // beforeEachTest recovery — a dead app just takes the ladder's
          // restart rung, and the trace says so.
          if (retrySetupRuns) {
            const fresh = await runRetrySetup(
              retryChain, traceCollector, opts,
              attempt > 0 ? `retry of ${fullName}` : `fresh start after a failure, before ${fullName}`,
              retryState, fullName,
            );
            // This scope's later tests start from this setup, not the original.
            view.recs = fresh ? [fresh] : [];
          }
          // Devices whose per-test reset left the app on the screen its
          // acknowledged in-app reset rendered: the readiness check just below
          // skips its idle settle on them.
          let freshlyRendered: ReadonlyMap<string, AppResetReport> = new Map();
          if (policy.scope === 'test' && canReset) {
            freshlyRendered = await runTracedAppReset(traceCollector, opts, policy, {
              phase: `before test ${fullName}`,
              forceCold: attempt > 0,
            });
            opts._prepared?.clear();
            if (opts._applied) opts._applied.current = policy;
          }
          // The test (and its beforeEach hooks) is about to touch the app, so
          // an entry reset's state is no longer reusable by a later reset.
          opts._prepared?.clear();
          // With one reset per file, a test after the first starts on what the
          // previous one left; a failure that looks like that says so.
          // A serial group's tests share state on purpose.
          carriedOverState = canReset && policy.scope === 'file' && !serialGroup
            && appResetAction(policy).kind !== 'none' && (opts._applied?.testsSinceReset ?? 0) > 0;

          if (hasBeforeEachWork) {
            traceCollector?.startGroup('beforeEach Hooks');
          }

          // Setup work that may issue device actions (e.g. ensureSessionReady
          // in UI worker mode). Runs inside the beforeEach group.
          let settledByReadiness: ReadonlySet<Device> = new Set();
          if (opts.beforeEachTest) {
            const relaunchesBefore = relaunchCounts(opts);
            markFreshInAppResets(opts, freshlyRendered, true);
            try {
              await opts.beforeEachTest(fullName);
            } finally {
              // A check that never ran (an embedder's own error first) must
              // not hand the skip to a later one.
              markFreshInAppResets(opts, freshlyRendered, false);
              drainPreflightNotices(opts, traceCollector);
            }
            settledByReadiness = settledByReadinessCheck(opts, relaunchesBefore);
            await reopenStartRouteAfterRelaunch(opts, relaunchesBefore);
          }
          // The test now owns the screen: a later relaunch is not the reset's.
          if (opts._startRoute) opts._startRoute.pending = undefined;
          if (opts._keptScreens) {
            onKeptScreens = opts._keptScreens.pending === true;
            opts._keptScreens.pending = undefined;
          }

          // Give the device a moment to go idle before each test, so the
          // previous test's toasts, animations and async work settle before
          // hooks and assertions start (flakiness under load, e.g. parallel
          // workers sharing host CPU). Bounded: on a screen that never goes
          // idle the Android agent blocks for the whole budget it is given.
          // Best effort — don't fail the test if an idle wait times out. A
          // device the readiness check just settled skips it: a second settle
          // only doubled the wait on a screen that never goes idle.
          await forEachDeviceBestEffort(opts, (d) => settledByReadiness.has(d) ? undefined : d.waitForIdle(PRE_TEST_IDLE_TIMEOUT_MS));

          if (hasTestScopedFixtures) {
            // Collect the fixture names destructured by the test and its hooks.
            // If any function takes a fixtures parameter without destructuring
            // (e.g. `(fixtures) => fixtures.foo`), we can't determine which
            // fixtures it needs, so we fall back to resolving all of them.
            const requestedNames = new Set<string>();
            let canBeLazy = true;
            const fns = [entry.fn, ...allBeforeEach.map(h => h.fn), ...allAfterEach.map(h => h.fn)];
            for (const fn of fns) {
              const names = fixtureParameterNames(fn);
              if (names.length > 0) {
                for (const name of names)
                  requestedNames.add(name);
              } else if (functionHasParameters(fn)) {
                // Function takes parameters but doesn't destructure — resolve all
                canBeLazy = false;
                break;
              }
            }

            const resolved = await resolveFixtures(
              registry, 'test', baseFixtures,
              canBeLazy ? [...requestedNames] : undefined,
            );
            allFixtures = resolved.fixtures;
            testFixtureTeardown = resolved.teardown;
          }

          for (const hook of allBeforeEach) {
            validateHookFixtures(hook, registry, 'beforeEach');
            await invokeHook(hook, allFixtures, {
              kind: 'beforeEach', timeoutMs: testTimeoutMs, traceCollector, abortSignal: opts.abortSignal,
            });
          }
          if (hasBeforeEachWork) {
            traceCollector?.endGroup();
          }

          // ── Test body (subject to test timeout) ──
          const testFn = async () => {
            traceCollector?.startGroup('Test');
            try {
              // Call with fixtures if the test function expects arguments
              if (entry.fn.length > 0) {
                await (entry.fn as (fixtures: Record<string, unknown>) => void | Promise<void>)(allFixtures);
              } else {
                await (entry.fn as () => void | Promise<void>)();
              }
            } finally {
              traceCollector?.endGroup();
            }
          };

          // Bound the test body with the test timeout (run-bounded.ts: time
          // inside progress-tracked device actions is excluded, a wall-clock
          // cap backstops it, a user stop interrupts it, and once it settles
          // its attempt-fence token is closed so a zombie body's device RPCs
          // reject instead of racing the retry on the shared device). Hooks
          // each get a budget of their own (PILOT-583) rather than sharing
          // this one, so slow setup (restartApp, navigation) under load
          // doesn't eat into the budget for the test's assertions.
          const attemptToken: AttemptToken = { closed: false };
          attemptErrors.attempt = attemptToken;
          await runBounded(testFn, {
            subject: 'Test',
            timeoutMs: testTimeoutMs,
            token: attemptToken,
            closeOnSettle: true,
            traceCollector,
            abortSignal: opts.abortSignal,
          });
        } catch (err) {
          if (isTestSkip(err) && !opts.abortSignal?.aborted) {
            // test.skip() in the body, a beforeEach hook or a fixture: the
            // test stops here and is reported as skipped (PILOT-546).
            status = 'skipped';
            error = undefined;
          } else {
            status = 'failed';
            error = err instanceof Error ? err : new Error(String(err));
            if (isAbortError(error) || opts.abortSignal?.aborted) {
              error = new TestAbortedError();
            }

            // Fail any in-flight traced action/assertion so it appears in the trace
            traceCollector?.failPendingOperation(error.message);

            // If a WebView/CDP operation is the thing that hit the runner timeout,
            // close it before screenshot/network teardown so stale async work does
            // not bleed into the next test.
            if (isRunnerTimeoutError(error)) {
              await forEachDeviceBestEffort(opts, (d) => d._disposeWebViewManager?.());
            }

            // Screenshot on failure — skipped on user stop: the capture RPC
            // would be cancelled anyway, and a stop isn't a failure worth
            // documenting.
            if (opts.config.screenshot !== 'never' && !isAbortError(error)) {
              screenshotPath = await captureFailureScreenshots(
                opts,
                opts.screenshotDir,
                fullName,
              );
            }
          }
        } finally {
          try {
            // Run afterEach hooks (always, with full fixtures available)
            if (allAfterEach.length > 0) {
              traceCollector?.startGroup('afterEach Hooks');
              for (const hook of allAfterEach) {
                try {
                  validateHookFixtures(hook, registry, 'afterEach');
                  await invokeHook(hook, allFixtures, {
                    kind: 'afterEach', timeoutMs: testTimeoutMs, traceCollector,
                  });
                } catch (err) {
                  // test.skip() in afterEach: a test that passed is reported
                  // as skipped; a failure stays a failure (PILOT-546).
                  if (isTestSkip(err)) {
                    if (status === 'passed') status = 'skipped';
                    continue;
                  }
                  // A hung afterEach fails the test, as in Playwright
                  // (PILOT-583); the remaining afterEach hooks still run.
                  // After a user stop the test stays reported as stopped:
                  // UI mode and MCP recognise it by its exact message.
                  if (isRunnerTimeoutError(err) && !opts.abortSignal?.aborted) {
                    if (status === 'failed' && error) {
                      error.message += `\n\n--- Additionally ---\n${err.message}`;
                    } else {
                      status = 'failed';
                      error = err;
                    }
                    await forEachDeviceBestEffort(opts, (d) => d._disposeWebViewManager?.());
                    if (!screenshotPath && opts.config.screenshot !== 'never' && !opts.abortSignal?.aborted) {
                      screenshotPath = await captureFailureScreenshots(opts, opts.screenshotDir, fullName);
                    }
                    continue;
                  }
                  process.stderr.write(`[tapsmith] afterEach hook error: ${err instanceof Error ? err.message : String(err)}\n`);
                }
              }
              traceCollector?.endGroup();
            }

            // Tear down test-scoped fixtures after afterEach hooks have run
            if (testFixtureTeardown) {
              await testFixtureTeardown();
            }
          } finally {
            // Finish any read before draining capture or changing test attribution.
            await stopLiveNetwork();
            requestContext.dispose();
            // A waitForRequest/waitForResponse the attempt never awaited
            // (the step before `await` failed) would otherwise time out
            // later, unhandled, in whatever runs next (PILOT-543). Ending it
            // with the attempt is what Playwright does with a page's waiters.
            for (const d of devices) d._cancelPendingWaiters?.(waiterMark);
          }
        }

      // Clean up the routes this test registered (and its beforeEach /
      // afterEach hooks and fixtures) so they don't leak into the next test.
      // Routes a beforeAll registered stay until their scope ends (PILOT-534).
      await forEachDeviceBestEffort(opts, async (d) => {
        // Route handlers only ever see requests through the daemon's network
        // proxy, which only a trace recording network starts. Without one,
        // the routes this test registered — even ones it has since removed —
        // could never fire: say so instead of leaving the user guessing
        // (PILOT-517). Optional call: lifecycle mocks stand in for Device.
        const startedOnDemand = d._takeProxyStartedOnDemand?.() ?? false;
        const registered = d._takeRouteRegistrations?.() ?? 0;
        const registrations = d._takeRouteRegistrationLog?.() ?? [];
        const handled = d._takeRouteHandlerCalls?.() ?? 0;
        if (registered > 0 && !d._networkProxyRunning) {
          _warnRoutesWithoutProxy(fullName, d._traceDeviceId, recording && traceConfig.network);
        } else if ((registered > 0 || d._routeManager?.hasRoutes) && handled === 0) {
          // The test's own routes, or ones a beforeAll or worker fixture keeps
          // live for it.
          unfiredRouteDevices.set(d, {
            proxyStartedLate: startedOnDemand ? 'mid-test' : d._proxyStartedAfterLaunch ? 'after-launch' : undefined,
            registrations,
          });
        }
        if (d._routeManager?.hasTestRoutes) await d._routeManager.removeTestRoutes();
        // device.on() listeners the test added end with it too (PILOT-775).
        d._routeManager?.removeTestListeners?.();
      });

      // An unhandled rejection raised during the
      // attempt fails it — only it — as in Playwright (PILOT-543).
      const unhandledErrors = closeErrorScope(attemptErrors);
      if (unhandledErrors.length > 0) {
        status = 'failed';
        error = mergeUnhandledErrors(error, unhandledErrors);
        if (!screenshotPath && opts.config.screenshot !== 'never' && !opts.abortSignal?.aborted) {
          screenshotPath = await captureFailureScreenshots(opts, opts.screenshotDir, fullName);
        }
      }

      // Collect soft assertion failures (PILOT-43): all of the attempt's,
      // including any the test read with flushSoftErrors() (PILOT-1309).
      const softErrors = takeSoftErrors();
      if (softErrors.length > 0) {
        const messages = softErrors.map((e) => e.message).join('\n');
        const softErrorSummary = `${softErrors.length} soft assertion(s) failed:\n${messages}`;

        if (status !== 'failed') {
          status = 'failed';
          // The category of the first soft failure (an assertion, or a
          // locator that never resolved), for telemetry (PILOT-1633).
          error = carryFailureKind(softErrors[0], new Error(softErrorSummary), 'assertion');
        } else if (error) {
          error.message += `\n\n--- Additionally ---\n${softErrorSummary}`;
        }

        if (!screenshotPath && opts.config.screenshot !== 'never' && !opts.abortSignal?.aborted) {
          screenshotPath = await captureFailureScreenshots(
            opts,
            opts.screenshotDir,
            fullName,
          );
        }
      }

      // Screenshot on success if mode is "always"
      if (status === 'passed' && opts.config.screenshot === 'always') {
        screenshotPath = await captureFailureScreenshots(
          opts,
          opts.screenshotDir,
          fullName,
        );
      }

      // System dialogs the agent answered during the attempt (PILOT-977): a
      // trace row each, while the trace is still recording, and a warning on
      // this test for the app under test's own. On iOS the agent first
      // answers an alert the test left up, so it does not cover the next
      // test: after every screenshot of the attempt, which must show it.
      if (!opts.abortSignal?.aborted) {
        await Promise.all(resettableDevices(opts).map((rd) => collectAnsweredSystemDialogs(rd.sessionContext, 'test-end')));
        drainPreflightNotices(opts, traceCollector);
      }

      // Finalize trace recording
      if (traceCollector && primary) {
        // Stop device + daemon log streaming first — no async cleanup needed.
        // Stopping per-test (not just on Device.close) keeps the streams from
        // outliving the test they belong to: on a shared Device, a later test
        // with logs disabled would otherwise keep streaming into this finalized
        // collector (leak + cross-test pollution).
        for (const d of devices) {
          d._stopDeviceLogStream();
          d._stopDaemonLogStream();
        }

        // Drain per-test network entries BEFORE disposing the route manager —
        // the proxy may still have in-flight requests that need the gRPC
        // stream alive to receive route decisions. The daemon keeps the
        // proxy/routing alive here; runTestFile performs the hard teardown
        // once after the file so soft-reset tests do not churn device routing.
        // Each device's daemon runs its own proxy with its own index space,
        // so entries are collected per device and re-indexed when merged.
        // Hosts whose client rejected the MITM certificate (PILOT-712): the
        // warning goes into this test's trace now, and to the terminal once
        // per run per host after the collector stops — printing it here would
        // also land in the trace a second time through console capture.
        const tlsRejectNotices: Array<{ device: Device; hosts: string[] }> = [];
        if (traceConfig.network) {
          for (const d of networkDrainDevices()) {
            try {
              const res = await d._stopNetworkCapture({ keepRunning: true });
              // Same host filters as the entries, so hosts the user scoped out
              // are never named. Skipped on the host-wide macOS system proxy:
              // there every Mac process's rejects reach the proxy, and none
              // of them can be attributed to the app.
              const scopedHosts = (hosts: string[] | undefined): string[] =>
                res.success && d._networkCaptureRoute !== 'ios-system-proxy'
                  ? filterEntriesByHosts((hosts ?? []).map((host) => ({ host, url: `https://${host}/` })), {
                    allow: traceConfig.networkHosts,
                    deny: traceConfig.networkIgnoreHosts,
                  }).map((e) => e.host)
                  : [];
              const rejectedHosts = scopedHosts(res.tlsRejectedHosts);
              if (rejectedHosts.length > 0) {
                tlsRejectNotices.push({ device: d, hosts: rejectedHosts });
                traceCollector.addDaemonLogEntry(
                  'warn',
                  `Network capture warning: ${tlsRejectWarning(rejectedHosts)}`,
                  d._traceDeviceId,
                );
              }
              // OS services' rejects (PILOT-782): one line in the trace, so a
              // reader can see why those hosts are missing, and never the
              // terminal — they say nothing about the app.
              const osServiceHosts = scopedHosts(res.osServiceTlsRejectedHosts);
              if (osServiceHosts.length > 0) {
                traceCollector.addDaemonLogEntry('info', osServiceTlsRejectNote(osServiceHosts), d._traceDeviceId);
              }
              if (res.success) {
                // Apply user-supplied host filters, if any. On physical iOS
                // and Android emulators the proxy is system-wide and captures
                // every app's traffic — this is how users scrub system
                // services (captive portal, analytics, Google/iCloud sync)
                // out of their trace archives. iOS simulators filter per-PID
                // via the macOS Network Extension redirector, so filters are
                // usually redundant for sim runs but still honoured.
                const filtered = filterEntriesByHosts(res.entries, {
                  allow: traceConfig.networkHosts,
                  deny: traceConfig.networkIgnoreHosts,
                });
                if (
                  traceConfig.networkHosts &&
                  traceConfig.networkHosts.length > 0 &&
                  res.entries.length > 0 &&
                  filtered.length === 0
                ) {
                  console.warn(
                    `[tapsmith] trace.networkHosts allowlist matched 0 of ${res.entries.length} captured entries — trace will have no network data.`,
                  );
                }
                snapshotsFor(d).update(res.entries);
                noteCapture(d, res);
                const loopback = scopedLoopback(res);
                if (loopback.length > 0) {
                  traceCollector.addDaemonLogEntry(
                    'warn',
                    `Network capture warning: ${loopbackCaptureWarning(loopback)}`,
                    d._traceDeviceId,
                  );
                }
              } else {
                console.warn(`[tapsmith] Network capture stopped with error: ${res.errorMessage}`);
              }
            } catch (err) {
              console.warn(`[tapsmith] Failed to stop network capture: ${err instanceof Error ? err.message : err}`);
            }
          }
        } else {
          // A proxy started on demand (PILOT-775), now or in an earlier test.
          await drainUntracedCapture();
        }

        for (const d of devices) {
          // Keep the route stream installed while network capture is being
          // reused across tests. Registered routes were removed above, and the
          // file-level hard teardown disposes the stream after stopping capture.
          if (!traceConfig.network && !d._networkProxyRunning && d._disposeRouteManager && !keepsScopedRoutes(d)) {
            await d._disposeRouteManager();
          }
          // Return to the native context but keep the WebView connection cached
          // across tests — reconnecting per test churns webinspectord on iOS and
          // triggers wedged/stale page sessions (PILOT-288). A dead connection
          // is detected and re-established on next use; the file-level hard
          // teardown closes it for real.
          if (d._resetWebViewContext) {
            d._resetWebViewContext();
          }
        }

        // Capture a final screenshot so the last action has an "after" view.
        // The trace viewer uses the next action's before-screenshot as "after",
        // so this provides the terminal state. One per device (primary first);
        // each capture reserves its own index, so the frames never collide.
        if (traceCollector.config.screenshots) {
          for (const d of devices) {
            try {
              const tracing = d.tracing;
              const { actionIndex: finalIdx } = await traceCollector.captureBeforeAction(
                tracing['_getScreenshot'],
                tracing['_getHierarchy'],
              );
              traceCollector.recordTerminalCapture(finalIdx, d._traceDeviceId);
            } catch {
              // Best-effort: on a stopped run this screenshot RPC rejects with
              // TestAbortedError — letting it escape would skip the rest of
              // the finalization, including the video-recording stop below,
              // leaking the recorder on the daemon (PILOT-235).
            }
          }
        }

        const collector = primary.tracing._stopManaged();
        setActiveTraceCollector(null);

        for (const { device: d, hosts } of tlsRejectNotices) {
          const fresh = _tlsRejectWarnings.takeNew(d._traceDeviceId ?? '', hosts);
          if (fresh.length === 0) continue;
          const who = devices.length > 1 && d._traceDeviceId ? `[${d._traceDeviceId}] ` : '';
          console.warn(`[tapsmith] Network capture warning: ${who}${tlsRejectWarning(fresh)}`);
        }

        const networkEntries = await mapNetworkEntries(
          networkSnapshotEntries(), collector?.events ?? [], requestContext.getNetworkEntries(),
        );

        // Notify UI mode with the full set of network entries (device + API)
        if (networkEntries && opts.onNetworkEntries) {
          opts.onNetworkEntries(networkEntries, traceConfig.network, captureRoute(), httpsPassthrough());
        }
        // The note goes on the error first, so the packaged trace carries it too.
        if (status === 'failed') hintStaleBuild(error, opts);
        if (collector) {
          const retain = shouldRetain(traceConfig.mode, status !== 'failed', attempt);
          if (retain) {
            // Flush any pending after-action captures before packaging
            await collector.flushPendingCaptures();
            try {
              const outputDir = path.resolve(
                opts.config.rootDir,
                opts.config.outputDir,
                'traces',
              );
              const version = getPackageVersion();
              const sourceFiles = opts.testFilePath && traceConfig.sources
                ? [opts.testFilePath]
                : undefined;
              tracePath = packageTrace(collector, {
                testFile: opts.testFilePath ?? '',
                testName: fullName,
                testStatus: status,
                testDuration: Date.now() - attemptStart,
                startTime: attemptStart,
                endTime: Date.now(),
                // Every device whose entries were drained into this trace —
                // including one whose start failed this attempt while its
                // proxy kept running — records the route those entries took.
                ...(await traceDeviceMetadata(opts, routedDevices())),
                tapsmithVersion: version,
                error: error?.message,
                outputDir,
                rootDir: opts.config.rootDir,
                sourceFiles,
                networkEntries,
                project: opts.projectName,
                appState: policy.appState || undefined,
                appReset: policy.mode,
                appResetScope: policy.scope,
                retry: attempt > 0 ? attempt : undefined,
              });
              recordOutputFile(opts.config, tracePath);
            } catch {
              // Trace packaging is best-effort
            }
          }
          collector.cleanup();
        }
      } else {
        // No tracing — still need to clean up routes and reset the WebView
        // context (the connection itself stays cached across tests, see the
        // traced path above / PILOT-288). A proxy started on demand
        // (PILOT-775) is drained and keeps its route stream, as above.
        await drainUntracedCapture();
        for (const d of devices) {
          if (!d._disposeRouteManager) continue;
          if (!keepsScopedRoutes(d) && !d._networkProxyRunning) await d._disposeRouteManager();
          if (d._resetWebViewContext) {
            d._resetWebViewContext();
          }
        }
      }

      // The app talked to a server on the Mac's loopback interface, which
      // its capture cannot see (PILOT-320): a test-result warning, once per test
      // file per device and server, so every run path shows it.
      for (const [d, dests] of loopbackDestinations) {
        const fresh = _loopbackWarnings.takeNew(d._traceDeviceId ?? '', [...dests].sort());
        if (fresh.length === 0) continue;
        const who = devices.length > 1 && d._traceDeviceId ? `[${d._traceDeviceId}] ` : '';
        const pending = (opts._preflightWarnings ??= []);
        pending.push(`Network capture warning: ${who}${loopbackCaptureWarning(fresh)}`);
      }

      // A failed test whose routes were live on a running proxy and still
      // never fired: say why when the capture shows a likely reason
      // (PILOT-775). A passing test's unfired route is just a mock the app
      // did not need.
      // A user's stop is not a failure to explain, and UI mode and MCP
      // recognise it by its exact message.
      const stoppedByUser = !!error && (isAbortError(error) || error.message === STOPPED_BY_USER);
      for (const [d, { proxyStartedLate, registrations }] of status === 'failed' && !stoppedByUser ? unfiredRouteDevices : []) {
        const captured = capturedAppRequests.get(d);
        const earlyRequests = captured ? earlyRouteRequests(captured, registrations) : [];
        _warnUnfiredRoutes(fullName, d._traceDeviceId, {
          passthroughHosts: [...(passthroughHosts.get(d) ?? [])],
          proxyStartedLate,
          earlyRequests,
          // An early request already explains an empty test capture.
          appTrafficSeen: captured ? earlyRequests.length > 0 || appTrafficInTest.get(d) === true : undefined,
          loopbackDestinations: [...(loopbackDestinations.get(d) ?? [])].sort(),
          httpsPassthroughDevice: d._networkHttpsPassthrough === true,
        });
        // The failure itself says it too, not only the warning above it.
        if (d._networkHttpsPassthrough === true) {
          error = addHttpsPassthroughHint(error, devices.length > 1 ? d._traceDeviceId : undefined);
        }
      }

      // Stop video recording and decide whether to keep the MP4 (PILOT-114).
      // Always stop if we started — even when retain decides to discard, the
      // child process must be cleaned up so the next test can start fresh.
      if (videoRecording && primary) {
        try {
          const res = await primary._stopVideoRecording();
          const retainVideo = shouldRetain(
            videoConfig.mode,
            status !== 'failed',
            attempt,
          );
          if (res.success && res.videoPath && retainVideo) {
            try {
              const videoDir = path.resolve(
                opts.config.rootDir,
                opts.config.outputDir,
                'videos',
              );
              await fsPromises.mkdir(videoDir, { recursive: true });
              const safeName = fullName.replace(/[^a-zA-Z0-9_-]/g, '_');
              const filePath = path.join(
                videoDir,
                `${safeName}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp4`,
              );
              await fsPromises.copyFile(res.videoPath, filePath);
              recordOutputFile(opts.config, filePath);
              await fsPromises.unlink(res.videoPath);
              videoPath = filePath;
            } catch (err) {
              _warnCaptureOnce(
                'Video recording failed to write',
                err instanceof Error ? err.message : String(err),
              );
            }
          } else if (res.success && res.videoPath) {
            // Not retaining — clean up the temp file.
            try {
              await fsPromises.unlink(res.videoPath);
            } catch (unlinkErr) {
              _warnCaptureOnce('Video temp file cleanup failed', unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr));
            }
          } else if (!res.success && res.errorMessage) {
            _warnCaptureOnce('Video recording stopped with error', res.errorMessage);
          }
        } catch (err) {
          _warnCaptureOnce(
            'Video recording failed to stop',
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      // A device the test turned (its hooks and fixtures included) goes back
      // to the orientation the test found it in, pass or fail, so a test that
      // fails in landscape does not leave the next one turned, as each
      // Playwright test gets its own viewport (PILOT-1253). Last, after the
      // attempt's screenshots, trace and video, which show the screen the test
      // ended on; also after a stop. Best effort: a device that cannot turn
      // back fails nothing here.
      await forEachDeviceBestEffort(opts, (d) => d._restoreTestOrientation?.());

      const actionWarnings = takeDeviceActionWarnings(opts);
      lastAttemptActionWarnings = status === 'failed' ? actionWarnings : [];
      if (status === 'failed' && !firstFailure) firstFailureActionWarnings = actionWarnings;

      lastAttemptOnKeptScreens = onKeptScreens;
      lastAttemptCarriedOverState = carriedOverState;
      if (status === 'failed' && firstFailureCarriedOverState === undefined) firstFailureCarriedOverState = carriedOverState;
      if (status === 'failed' && firstFailureOnKeptScreens === undefined) firstFailureOnKeptScreens = onKeptScreens;
      if (status !== 'failed' || attempt === maxRetries || opts.abortSignal?.aborted) break;

      // A file-abort-worthy failure (e.g. "session recovered during before
      // test" — the app was relaunched by infra, destroying beforeAll-
      // established state) must NOT be consumed by per-test retries: the
      // retries would run against the recovered app without the file's
      // beforeAll navigation/setup, fail with ordinary assertion errors, and
      // erase the infra signal that makes the worker retry the whole file
      // (which re-runs beforeAll). Break so this error stays the test's
      // final error and the abort check below fires.
      if (error && opts.abortFileOnError?.(error)) break;

      if (!firstFailure && error) {
        firstFailure = { error, tracePath, screenshotPath, videoPath };
      }

      // Report the intermediate failure so reporters can show each attempt
      opts.reporter?.onTestEnd?.({
        name: entry.name,
        fullName,
        status,
        durationMs: Date.now() - attemptStart,
        error,
        screenshotPath,
        tracePath,
        videoPath,
        project: opts.projectName,
        retry: attempt,
        // Shown under the attempt the dialog interrupted; the final result
        // carries them too.
        ...(opts._preflightWarnings?.length || actionWarnings.length > 0
          ? { warnings: [...(opts._preflightWarnings ?? []), ...actionWarnings] }
          : {}),
        _willRetry: true,
        filePath: opts.testFilePath,
      });
    }

    // The attempt whose error the result reports: a hard failure's last one,
    // or the first failed one when a retry passed or skipped. A cold retry
    // that failed the same way rules the kept screens out.
    const reportedOnKeptScreens = status === 'failed'
      ? lastAttemptOnKeptScreens
      : firstFailure !== undefined && firstFailureOnKeptScreens === true;
    const reportedCarriedOverState = status === 'failed'
      ? lastAttemptCarriedOverState
      : firstFailure !== undefined && firstFailureCarriedOverState === true;
    const reportedActionWarnings = status === 'failed' ? lastAttemptActionWarnings : firstFailureActionWarnings;

    // Skipped on a retry after a failed attempt: reported as the failure, so a
    // skip never hides it. (Stricter than Playwright, which calls it flaky;
    // Tapsmith's flaky result is a pass, and this retry did not pass.)
    if (status === 'skipped' && firstFailure) {
      status = 'failed';
      ({ error, tracePath, screenshotPath, videoPath } = firstFailure);
    }

    // Flaky pass: link the first FAILED attempt's artifacts in place of the
    // passing retry's — the failure is the thing worth opening. Falls back
    // to the retry's own artifacts when the failed attempt has none (e.g.
    // trace mode 'on-first-retry' records nothing on the first attempt).
    // Provenance is recorded per artifact so reporters can label which
    // paths belong to the failure vs the passing retry.
    let failedAttemptArtifacts: TestResult['failedAttemptArtifacts'];
    if (status === 'passed' && firstFailure) {
      failedAttemptArtifacts = {
        screenshot: !!firstFailure.screenshotPath || undefined,
        trace: !!firstFailure.tracePath || undefined,
        video: !!firstFailure.videoPath || undefined,
      };
      tracePath = firstFailure.tracePath ?? tracePath;
      screenshotPath = firstFailure.screenshotPath ?? screenshotPath;
      videoPath = firstFailure.videoPath ?? videoPath;
    }

    if (status === 'failed') hintStaleBuild(error, opts);
    const setupMs = setupHolder.pendingMs;
    setupHolder.pendingMs = 0;
    // Anything the preflight handled since the last result (the startup
    // launch, a scope-entry reset, this test's own preflight) belongs here.
    drainPreflightNotices(opts, null);
    const warnings = opts._preflightWarnings?.splice(0) ?? [];
    noteWarningsShown(opts, warnings);
    if (status === 'failed') dropWarningsTheErrorCarries(opts, warnings, error);
    if (reportedOnKeptScreens && !warnings.includes(KEPT_SCREENS_HINT)) warnings.push(KEPT_SCREENS_HINT);
    // A flaky pass reports its first failed attempt's error, so it carries the hint too.
    const hintedError = status === 'failed' ? error : firstFailure?.error;
    if (reportedCarriedOverState && hintedError && suggestsLeftoverState(hintedError.message)
      && !warnings.includes(SAME_FILE_STATE_HINT)) warnings.push(SAME_FILE_STATE_HINT);
    warnings.push(...reportedActionWarnings);
    const testResult: TestResult = {
      name: entry.name,
      fullName,
      status,
      durationMs: Date.now() - attemptStart + setupMs,
      error,
      screenshotPath,
      tracePath,
      videoPath,
      project: opts.projectName,
      retry: lastAttempt > 0 ? lastAttempt : undefined,
      firstAttemptError: status === 'passed' ? firstFailure?.error : undefined,
      failedAttemptArtifacts,
      filePath: opts.testFilePath,
      ...(setupMs > 0 ? { setupMs } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    if (opts._applied && status !== 'skipped') opts._applied.testsSinceReset = (opts._applied.testsSinceReset ?? 0) + 1;
    result.tests.push(testResult);
    opts.reporter?.onTestEnd?.(testResult);
    if (status === 'failed' && serialGroup) serialGroup.failed = true;
    // The rest of the file starts fresh, not on the screen this failure left.
    if (status === 'failed' && canReset) retryState.freshStartPending = true;

    if (status === 'failed' && error && opts.abortFileOnError?.(error)) {
      // The rest of the file is reported as not run (the loop's abort check
      // above, and the child suites' below).
      opts._fileAbort?.abort(fullName, error);
      if (!opts.abortSignal?.aborted) break;
    }
  }

  // Run child suites
  for (const suiteEntry of ctx.suites) {
    // Abort: same semantics as the test loop — a user stop records nothing
    // for the remaining suites, a file abort reports their tests as not run.
    if (opts.abortSignal?.aborted) {
      const notRunError = fileAbortNotRunError(opts);
      if (!notRunError) break;
      const prefix = parentPrefix ? `${parentPrefix} > ${suiteEntry.name}` : suiteEntry.name;
      const scopeSkipped = suiteEntry.skip || (focused && !suiteFocused(suiteEntry)) || !!ctx.skipped || skippedByBeforeAll;
      const unrun = notRunAll(materializeSuiteEntry(suiteEntry), prefix, opts, scopeSkipped ? undefined : notRunError);
      recordNotRun(result, { tests: [], suites: [unrun] }, opts);
      continue;
    }

    if (await opts.stopRequested?.()) break;

    if (suiteEntry.skip || (focused && !suiteFocused(suiteEntry))
      || serialGroup?.failed || ctx.skipped || skippedByBeforeAll) {
      // A describe.skip, a describe a `.only` beside it leaves out, the rest
      // of a serial group after a failure, or a scope skipped by a
      // describe-level test.skip(): the whole describe is skipped without
      // its hooks or app reset, and — like a test the loop above skips —
      // each of its tests is reported as skipped.
      const childCtx = materializeSuiteEntry(suiteEntry);
      const prefix = parentPrefix ? `${parentPrefix} > ${suiteEntry.name}` : suiteEntry.name;
      const skippedResult = skipAll(childCtx, prefix, opts);
      for (const t of collectResults(skippedResult)) {
        t.project = opts.projectName;
        t.filePath = opts.testFilePath;
        opts.reporter?.onTestEnd?.(t);
      }
      result.suites.push(skippedResult);
      continue;
    }

    const childCtx = materializeSuiteEntry(suiteEntry);
    const prefix = parentPrefix ? `${parentPrefix} > ${suiteEntry.name}` : suiteEntry.name;
    const childInherited: InheritedScopeSetup = {
      announced: beforeAllFirstFullName ?? inherited.announced,
      setup: setupHolder,
      view,
      serialGroup,
      retrySetup: retryChain,
      retryState,
      scopeTimeout,
    };
    const childResult = await runSuiteContext(
      childCtx, prefix, allBeforeEach, allAfterEach, opts, policy, childInherited,
    );
    result.suites.push(childResult);
    // A child whose beforeAll failed marks its tests failed without running
    // them, so the test loop never saw the failure.
    if (serialGroup && !serialGroup.failed && collectResults(childResult).some((t) => t.status === 'failed')) {
      serialGroup.failed = true;
    }
  }

  // Run afterAll hooks with tracing (same pattern as beforeAll).
  // Events are streamed to the UI tagged with the last test that ran, and
  // appended to that test's already-packaged trace archive so teardown
  // actions are visible in headless runs too (the archive was written when
  // the test finished — beforeAll-style replay into a live collector is no
  // longer possible at this point).
  if (scopeHasRunnable && ctx.afterAll.length > 0 && primary) {
    const traceConfig = runTraceConfig(opts);
    // Find the last test that actually ran, to tag events. Derived from the
    // recorded results (which include nested suites, already executed by
    // this point) rather than re-deriving skip/.only/filter predicates —
    // a suite whose direct tests were all filtered out can still have run
    // tests in nested describes, and those are the right attribution target.
    const lastRunTest = shouldRecord(traceConfig.mode, 0)
      ? [...collectResults(result)].reverse().find((r) => r.status !== 'skipped' && !notRunResults.has(r))
      : undefined;
    // When no test ran at all, skip traced streaming entirely: there is no
    // test to attach the events to, and streaming them anyway would pollute
    // whichever test the UI last tagged (potentially one from an earlier
    // suite) with this suite's hook events.
    if (lastRunTest) {
      if (opts.onTestStart) {
        // attributionOnly: this test already ended — we only re-tag the
        // afterAll trace events to it, we are not starting it again.
        await opts.onTestStart(lastRunTest.fullName, { attributionOnly: true });
      }

      // The archive to amend: the trace linked on the last run test's result
      // (absent when it wasn't retained, e.g. retain-on-failure with a pass).
      //
      // The collector records with UNSHIFTED indices — UI mode's live stream
      // applies its own shift to events arriving after an attribution-only
      // re-tag (main.tsx hookShiftRef) — so the offset is applied at append
      // time instead, past the archive's steps and the terminal end-of-test
      // screenshots, which have an index but no event. That mirrors the UI's shift (highest
      // seen index including markers, +1), keeping stream and archive
      // indices aligned.
      const targetTracePath = lastRunTest.tracePath;
      let actionIndexOffset = 0;
      if (targetTracePath) {
        try {
          actionIndexOffset = hookActionIndexOffset(targetTracePath, devices.length);
        } catch {
          // Unreadable archive — skip the amendment.
        }
      }

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-trace-aa-'));
      const managedCollector = primary.tracing._startManaged(traceConfig, tempDir);
      const afterAllCollector = new TraceCollector(traceConfig, tempDir);
      afterAllCollector.setTimelineOrigin(Date.now());
      const cb = managedCollector.getEventCallback();
      if (cb) afterAllCollector.setEventCallback(cb);
      primary.tracing._stopManaged();

      try {
        afterAllCollector.startGroup('afterAll Hooks');
        await withActiveTraceCollector(afterAllCollector, async () => {
          for (const hook of ctx.afterAll) {
            try {
              await invokeHookWithTestScope(hook, suiteFixtures, suiteRegistry, routeScope, {
                kind: 'afterAll', timeoutMs: testTimeoutMs, traceCollector: afterAllCollector,
              });
            } catch (err) {
              if (isTestSkip(err)) continue;
              process.stderr.write(`[tapsmith] afterAll hook error: ${err instanceof Error ? err.message : String(err)}\n`);
            }
          }
        });
        afterAllCollector.endGroup();
        await afterAllCollector.flushPendingCaptures();
        if (targetTracePath && actionIndexOffset > 0) {
          try {
            appendEventsToTrace(targetTracePath, afterAllCollector, Date.now(), opts.config.rootDir, actionIndexOffset);
            recordOutputFile(opts.config, targetTracePath);
          } catch {
            // Trace amendment is best-effort, like packaging.
          }
        }
      } finally {
        // The temp dir must go even if something above escapes the
        // per-hook catches — a leak here also leaves screenshots behind.
        afterAllCollector.cleanup();
      }
    } else {
      for (const hook of ctx.afterAll) {
        try {
          await invokeHookWithTestScope(hook, suiteFixtures, suiteRegistry, routeScope, {
            kind: 'afterAll', timeoutMs: testTimeoutMs, traceCollector: null,
          });
        } catch (err) {
          if (isTestSkip(err)) continue;
          process.stderr.write(`[tapsmith] afterAll hook error: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
    }
  } else if (scopeHasRunnable) {
    // No test ran in this scope → no teardown either (beforeAll was skipped too).
    for (const hook of ctx.afterAll) {
      try {
        await invokeHookWithTestScope(hook, suiteFixtures, suiteRegistry, routeScope, {
          kind: 'afterAll', timeoutMs: testTimeoutMs, traceCollector: null,
        });
      } catch (err) {
        if (isTestSkip(err)) continue;
        process.stderr.write(`[tapsmith] afterAll hook error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  // Clean up beforeAll trace temp dir (screenshots are no longer needed)
  if (beforeAllCollector) {
    beforeAllCollector.cleanup();
  }

  } finally {
    // The scope is over — with every early return (failed or skipped
    // beforeAll, a user stop) — so its hooks' routes go, before the next
    // scope or file runs against the same route stream (PILOT-534).
    routeScope.ended = true;
    await forEachDeviceBestEffort(opts, async (d) => {
      if (d._routeManager?.hasRoutes) await d._routeManager.removeScopeRoutes(routeScope);
      // Its hooks' device.on() listeners end with it too (PILOT-775).
      d._routeManager?.removeScopeListeners?.(routeScope);
    });
    // Restore previous device timeouts when leaving this scope
    if (prevDeviceTimeouts) {
      devices.forEach((d, i) => d._setDefaultTimeout(prevDeviceTimeouts[i]));
    }
    if (prevDeviceColdEvery) {
      devices.forEach((d, i) => d._setAppResetColdEvery(prevDeviceColdEvery[i]));
    }
    // The file is over: nothing replays the fresh starts' recordings now.
    if (isRoot) {
      for (const dir of retryState.snapshotDirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  }

  result.durationMs = Date.now() - suiteStart;
  return result;
}

/**
 * Mark every test in a context skipped — those the selection filters keep:
 * a filtered-out test is not part of the run at all (PILOT-569).
 */
function skipAll(ctx: SuiteContext, prefix: string, opts: RunOptions): SuiteResult {
  const result: SuiteResult = { name: prefix, tests: [], suites: [], durationMs: 0 };
  for (const t of ctx.tests) {
    const fullName = prefix ? `${prefix} > ${t.name}` : t.name;
    if (!passesTestFilter(fullName, opts)) continue;
    result.tests.push({ name: t.name, fullName, status: 'skipped', durationMs: 0 });
  }
  for (const s of ctx.suites) {
    const childCtx = materializeSuiteEntry(s);
    const childPrefix = prefix ? `${prefix} > ${s.name}` : s.name;
    result.suites.push(skipAll(childCtx, childPrefix, opts));
  }
  return result;
}

/**
 * Mark all tests in a context as failed with the given error — those the
 * selection filters keep, as `skipAll` does.
 * Used when beforeAll hooks throw — individual tests never got a chance to run.
 */
function failAll(ctx: SuiteContext, prefix: string, error: Error, opts: RunOptions, screenshotPath?: string, tracePath?: string): SuiteResult {
  const project = opts.projectName;
  const result: SuiteResult = { name: prefix, tests: [], suites: [], durationMs: 0 };
  hintStaleBuild(error, opts);
  for (const t of ctx.tests) {
    const fullName = prefix ? `${prefix} > ${t.name}` : t.name;
    if (!passesTestFilter(fullName, opts)) continue;
    result.tests.push({ name: t.name, fullName, status: 'failed', durationMs: 0, error, project, filePath: opts.testFilePath, screenshotPath, tracePath });
  }
  for (const s of ctx.suites) {
    const childCtx = materializeSuiteEntry(s);
    const childPrefix = prefix ? `${prefix} > ${s.name}` : s.name;
    result.suites.push(failAll(childCtx, childPrefix, error, opts, screenshotPath, tracePath));
  }
  return result;
}

// ─── Tests a file abort left unrun (PILOT-1383) ───

/**
 * A file's abort state when its embedder recovers from infrastructure errors
 * (`abortFileOnError`): the signal that stops the rest of the file, and what
 * its unrun tests are reported with.
 */
class FileAbortState {
  private readonly _controller = new AbortController();
  /** The error each test the abort left unrun fails with. */
  notRunError?: Error;
  /** Not-run results held back on an attempt the embedder will retry. */
  readonly deferred: TestResult[] = [];

  /** `userSignal`: the embedder's own signal, a user stop. */
  constructor(readonly userSignal: AbortSignal | undefined) {}

  get signal(): AbortSignal {
    return this._controller.signal;
  }

  abort(fullName: string, error: Error): void {
    if (!this.notRunError) {
      const notRun = new Error(
        `Did not run: the file was stopped by an infrastructure error in "${fullName}" that Tapsmith could not recover from: ${error.message}`,
      );
      // Its stack would point at whatever code built it, not at the test:
      // reporters show the message alone.
      notRun.stack = `Error: ${notRun.message}`;
      this.notRunError = notRun;
    }
    this._controller.abort();
  }
}

/** Results standing in for tests a file abort left unrun: not tests that ran. */
const notRunResults = new WeakSet<TestResult>();

/** Not-run results a non-final attempt held back, by the suite it returned. */
const deferredNotRun = new WeakMap<SuiteResult, TestResult[]>();

/**
 * The error a test left unrun by a file abort is failed with — undefined when
 * nothing aborted the file or the user stopped the run (a stop leaves
 * untouched tests unreported, PILOT-222).
 */
function fileAbortNotRunError(opts: RunOptions): Error | undefined {
  const fileAbort = opts._fileAbort;
  if (!fileAbort?.notRunError || fileAbort.userSignal?.aborted) return undefined;
  return fileAbort.notRunError;
}

/** A not-run result: failed with `error`, or skipped (no error) when the test would have been skipped anyway. */
function notRunResult(name: string, fullName: string, error: Error | undefined, opts: RunOptions): TestResult {
  const result: TestResult = {
    name,
    fullName,
    status: error ? 'failed' : 'skipped',
    durationMs: 0,
    ...(error ? { error } : {}),
    project: opts.projectName,
    filePath: opts.testFilePath,
  };
  notRunResults.add(result);
  return result;
}

/** {@link notRunResult} for every test of a scope the file abort never reached. */
function notRunAll(ctx: SuiteContext, prefix: string, opts: RunOptions, error: Error | undefined): SuiteResult {
  const result: SuiteResult = { name: prefix, tests: [], suites: [], durationMs: 0 };
  const focused = holdsFocus(ctx);
  const scopeError = ctx.skipped ? undefined : error;
  for (const t of ctx.tests) {
    const fullName = prefix ? `${prefix} > ${t.name}` : t.name;
    if (!passesTestFilter(fullName, opts)) continue;
    result.tests.push(notRunResult(t.name, fullName, t.skip || (focused && !t.only) ? undefined : scopeError, opts));
  }
  for (const s of ctx.suites) {
    const childPrefix = prefix ? `${prefix} > ${s.name}` : s.name;
    const childError = s.skip || (focused && !suiteFocused(s)) ? undefined : scopeError;
    result.suites.push(notRunAll(materializeSuiteEntry(s), childPrefix, opts, childError));
  }
  return result;
}

/**
 * Record not-run results in the scope's result and report them — on the
 * embedder's last attempt. On an attempt it will retry they are held back:
 * the retry re-runs them, and the embedder takes them only when it falls
 * back to this attempt's results.
 */
function recordNotRun(result: SuiteResult, unrun: Pick<SuiteResult, 'tests' | 'suites'>, opts: RunOptions): void {
  const flat = collectResults({ name: '', durationMs: 0, ...unrun });
  if (!opts.finalFileAttempt) {
    opts._fileAbort?.deferred.push(...flat);
    return;
  }
  result.tests.push(...unrun.tests);
  result.suites.push(...unrun.suites);
  for (const tr of flat) opts.reporter?.onTestEnd?.(tr);
}

/**
 * The not-run results a file abort held back on an attempt that was not the
 * embedder's last (`finalFileAttempt` unset): for an embedder that ends up
 * reporting that attempt after all. Each suite's results are handed out once.
 */
export function takeDeferredNotRunResults(suite: SuiteResult): TestResult[] {
  const results = deferredNotRun.get(suite) ?? [];
  deferredNotRun.delete(suite);
  return results;
}

/**
 * Collect all test results flattened from a suite tree.
 */
export function collectResults(suite: SuiteResult): TestResult[] {
  const results: TestResult[] = [...suite.tests];
  for (const child of suite.suites) {
    results.push(...collectResults(child));
  }
  return results;
}

/**
 * Mark tests that failed on a discarded file-level retry attempt as flaky in
 * the retried suite's results. File-level retries (infra recovery) re-run the
 * whole file and return only the second attempt — without this, a test that
 * failed and then passed on the file retry reports as a clean pass, hiding
 * the failure from the flaky count, annotations, and reports. Mirrors what
 * the per-test retry loop records via `retry` + `firstAttemptError`.
 */
export function markFileRetryFlakes(firstAttempt: SuiteResult, retried: SuiteResult): void {
  const firstResults = collectResults(firstAttempt);
  const firstErrors = new Map(
    firstResults
      .filter((t) => t.status === 'failed' && t.error)
      .map((t) => [t.fullName, t.error]),
  );
  // The discarded attempt's warnings (e.g. the app's own ANR dialog that led
  // to the retry) are about this test too; the retry must not drop them.
  const firstWarnings = new Map(
    firstResults.filter((t) => t.warnings?.length).map((t) => [t.fullName, t.warnings!]),
  );
  if (firstErrors.size === 0 && firstWarnings.size === 0) return;
  const annotate = (suite: SuiteResult): void => {
    for (const t of suite.tests) {
      const firstError = firstErrors.get(t.fullName);
      if (firstError && t.status === 'passed') {
        t.retry = t.retry ?? 1;
        t.firstAttemptError = t.firstAttemptError ?? firstError;
      }
      const earlier = firstWarnings.get(t.fullName);
      if (earlier) t.warnings = [...new Set([...earlier, ...(t.warnings ?? [])])];
    }
    suite.suites.forEach(annotate);
  };
  annotate(retried);
}

/**
 * {@link markFileRetryFlakes} for a retry that `stopRequested` cut short: the
 * tests it did not reach keep the results of the first attempt.
 */
export function mergeStoppedRetry(firstAttempt: SuiteResult, retried: SuiteResult): void {
  markFileRetryFlakes(firstAttempt, retried);
  const reached = new Set(collectResults(retried).map((t) => t.fullName));
  retried.tests.push(...collectResults(firstAttempt).filter((t) => !reached.has(t.fullName)));
}

/**
 * Run a single test file. The file is imported (which registers tests via the
 * global `test` / `describe` functions), then executed sequentially.
 */
/**
 * The devices an embedder handed the runner must be exactly the project's
 * group: `use.devices` when the project declares one, else the run config's
 * `devices`, else a single device. Too few, and the tests destructure
 * `devices` members that do not exist and fail on the first `bob.tap()` with
 * an error that names nothing useful. Too many — a worker holding its
 * target's largest group handed all of it to a single-device project — and
 * the project silently drives a device it never declared, with a trace
 * labelled by another project's names. Every run path shares this check, so
 * an embedder that forgot to slice its sessions fails here, loudly.
 */
function assertDeviceGroupMatches(opts: RunOptions, declared: TapsmithConfig['devices']): void {
  if (opts.devices.length === 0) return;
  const effective = declared ?? opts.config.devices;
  const wanted = deviceGroupSize({ devices: effective });
  if (opts.devices.length === wanted) return;
  const subject = opts.projectName ? `Project "${opts.projectName}"` : 'The project';
  const declares = effective === undefined
    ? 'declares no device group (a single device)'
    : `declares a device group of ${wanted} (use.devices)`;
  throw new Error(
    `${subject} ${declares} but the run was given ${opts.devices.length} device(s) `
    + `(${opts.devices.map((d) => `${d.name}=${d.serial ?? '?'}`).join(', ')}). `
    + 'The embedder resolved the group from the wrong config — this is a Tapsmith bug, please report it.',
  );
}

/**
 * Name the run's devices after the project's group, position by position, for
 * the duration of the run. An embedder's sessions are named for its target's
 * largest group (`alice`, `bob`); a project on that target declaring no group
 * runs on `alice` — but its trace must not name a device it never declared,
 * so it runs as `device-1` there with events untagged, as in any
 * single-device run. Returns the restore for the embedder's own names.
 */
function applyRunDeviceNames(opts: RunOptions, declared: TapsmithConfig['devices']): () => void {
  const group = resolveDeviceGroup({ devices: declared ?? opts.config.devices, device: opts.config.device });
  const previous = opts.devices.map((rd) => ({ rd, name: rd.name, tag: rd.device._traceDeviceId }));
  opts.devices.forEach((rd, i) => {
    rd.name = group[i]?.name ?? rd.name;
    rd.device._traceDeviceId = opts.devices.length > 1 ? rd.name : undefined;
  });
  return () => {
    for (const p of previous) {
      p.rd.name = p.name;
      p.rd.device._traceDeviceId = p.tag;
    }
  };
}

export async function runTestFile(
  filePath: string,
  opts: RunOptions,
): Promise<SuiteResult> {
  // While the file runs, an unhandled rejection is
  // attributed to the test it happens in rather than killing the process —
  // every embedder runs files through here (PILOT-543).
  const releaseUnhandledErrors = ownUnhandledErrors(filePath);
  try {
    return await runTestFileOwned(filePath, opts);
  } finally {
    releaseUnhandledErrors();
  }
}

async function runTestFileOwned(
  filePath: string,
  opts: RunOptions,
): Promise<SuiteResult> {
  // Reset context and fixture registry for the new file. Registration
  // calls (test(), test.beforeEach(), etc.) sync activeFixtureRegistry
  // back to the extended test's registry, so even cached ESM imports
  // that skip test.extend() re-execution will restore the correct registry.
  setContextStack([]);
  setActiveFixtureRegistry(new FixtureRegistry());
  pushContext();

  // Import the test file — this registers tests/suites via side effects
  // and may call test.extend() to register fixtures. A file this process
  // imported before (another project, a retry, a UI rerun) is imported
  // fresh, or it would register nothing (PILOT-953).
  const fileImport = beginTestFileImport(filePath);
  const loadStartedAt = Date.now();
  let rootCtx: SuiteContext;
  // Build a merged registry from all per-test/hook registries in the file.
  // Using getFixtureRegistry() (the mutable global) would only reflect the
  // last syncRegistry() call, missing worker fixtures from earlier extends.
  let allEntryRegistries: Set<FixtureRegistry>;
  const load = async (url: string): Promise<{ ctx: SuiteContext; registries: Set<FixtureRegistry> }> => {
    asyncDescribeBodies = [];
    const registries = new Set<FixtureRegistry>();
    await import(url);
    const ctx = popContext();
    // Walking the registries runs every describe() callback, which is where
    // most of a file's registration happens — so a throw there is as much a
    // load error as one at the top level, and is caught here too.
    collectFixtureRegistries(ctx, registries);
    await settleAsyncDescribes();
    return { ctx, registries };
  };
  try {
    let loaded = await load(fileImport.url);
    const again = fileImport.reloadUrl(registeredTestFiles(loaded.ctx).length);
    if (again) {
      setContextStack([]);
      setActiveFixtureRegistry(new FixtureRegistry());
      pushContext();
      loaded = await load(again);
    }
    rootCtx = loaded.ctx;
    allEntryRegistries = loaded.registries;
    fileImport.registered(registeredTestFiles(rootCtx));
  } catch (err) {
    // A file that cannot load fails on its own; the run carries on with the
    // rest (PILOT-545). Whatever it registered before throwing is discarded —
    // a half-loaded file runs none of its tests — and the next file starts
    // from a fresh context stack (above), so a describe the throw left open
    // does not leak into it.
    return reportFileLevelFailure(
      fileLevelFailureResult({ testFilePath: filePath, projectName: opts.projectName }, err),
      opts,
      Date.now() - loadStartedAt,
    );
  }

  // Apply project-level use options as a base layer under file-level test.use()
  if (opts.projectUseOptions) {
    rootCtx.useOptions = { ...opts.projectUseOptions, ...rootCtx.useOptions };
  }
  assertDeviceGroupMatches(opts, rootCtx.useOptions?.devices);
  const restoreDeviceNames = applyRunDeviceNames(opts, rootCtx.useOptions?.devices);

  await noteStaleBuilds(opts);

  // Before the worker fixtures, which may register routes too (PILOT-775).
  armOnDemandNetworkCapture(opts);
  await startSessionNetworkCapture(opts);

  let fileRegistry = new FixtureRegistry();
  for (const r of allEntryRegistries) {
    fileRegistry = fileRegistry.merge(r);
  }

  // Resolve worker-scoped fixtures once for the entire file
  const primary = primaryDevice(opts);
  const baseFixtures: Record<string, unknown> = {
    ...(primary ? { device: primary, devices: allDevices(opts) } : {}),
    ...(opts.projectName != null ? { projectName: opts.projectName } : {}),
    platform: resolvePlatformFixture(opts.config),
  };
  let workerFixtures: Record<string, unknown> = opts.workerFixtures ?? {};
  let workerTeardown: (() => Promise<void>) | undefined;

  // A file skipped by a top-level test.skip() runs no test, so it sets up no
  // worker fixture either, as in Playwright (PILOT-546).
  // Routes and device.on() listeners a worker fixture sets up last for the
  // whole file, not just its first test (PILOT-775).
  const workerRouteScope: RouteScope = { label: `${filePath} (worker fixtures)` };
  const endWorkerRouteScope = async (): Promise<void> => {
    workerRouteScope.ended = true;
    await forEachDeviceBestEffort(opts, async (d) => {
      if (d._routeManager?.hasRoutes) await d._routeManager.removeScopeRoutes(workerRouteScope);
      d._routeManager?.removeScopeListeners?.(workerRouteScope);
    });
  };
  if (!fileRegistry.isEmpty && !rootCtx.skipped) {
    try {
      const resolved = await runInRouteScope(workerRouteScope, () => resolveFixtures(fileRegistry, 'worker', {
        ...baseFixtures,
        ...workerFixtures,
      }));
      workerFixtures = resolved.fixtures;
      workerTeardown = resolved.teardown;
    } catch (err) {
      // What the fixtures set up before the throw goes, and nothing outside
      // a test file starts capture on demand (PILOT-775).
      await endWorkerRouteScope();
      for (const d of allDevices(opts)) d._setOnDemandNetworkCapture?.(null);
      // Worker fixtures are set up for the whole file up front, not lazily per
      // test as in Playwright, so a skip here can't be scoped to the tests
      // that use the fixture: refuse it rather than skip the whole file.
      if (!isTestSkip(err)) throw err;
      throw new Error(
        'test.skip() isn\'t supported in a worker-scoped fixture yet: Tapsmith sets up worker fixtures once for the whole file. '
        + 'Call test.skip(condition) in the tests (or a beforeEach) that need the fixture, or at the top of the file to skip all of it.',
      );
    }
  }

  const fileAbort = opts.abortFileOnError ? new FileAbortState(opts.abortSignal) : undefined;
  const fileOpts: RunOptions = {
    ...opts,
    workerFixtures,
    testFilePath: filePath,
    _prepared: new Map(opts.devices.flatMap((d) => (d.prepared ? [[d.name, d.prepared] as const] : []))),
    _applied: {},
    _startRoute: {},
    _keptScreens: {},
    _fileAbort: fileAbort,
    abortSignal: fileAbort
      ? (opts.abortSignal
        ? AbortSignal.any([fileAbort.signal, opts.abortSignal])
        : fileAbort.signal)
      : opts.abortSignal,
  };

  // Arm in-flight RPC cancellation for the duration of the file: Device,
  // ElementHandle, and expect all share this client instance, so a user stop
  // (or abortFileOnError) cancels the current device call instead of riding
  // out its timeout (PILOT-222).
  for (const d of allDevices(fileOpts)) d._client._setAbortSignal(fileOpts.abortSignal);

  const fileStartedAt = Date.now();
  const hooks = { failed: false };
  try {
    const suite = await hookFailureScope.run(hooks, () => runSuiteContext(rootCtx, '', [], [], fileOpts));
    if (fileAbort && fileAbort.deferred.length > 0) deferredNotRun.set(suite, fileAbort.deferred);
    reportRunTelemetry(fileOpts, suite, Date.now() - fileStartedAt, hooks.failed);
    return suite;
  } finally {
    for (const d of allDevices(fileOpts)) {
      d._client._setAbortSignal(undefined);
      // Nothing outside a test file starts capture on demand.
      d._setOnDemandNetworkCapture?.(null);
      // Waiters a beforeAll or afterAll hook left behind end with the file.
      d._cancelPendingWaiters?.();
    }
    restoreDeviceNames();
    try {
      if (workerTeardown) {
        await workerTeardown();
      }
    } finally {
      await endWorkerRouteScope();
      for (const d of allDevices(fileOpts)) {
      // Whether a trace or an on-demand start (PILOT-775) brought it up.
      const proxyRunning = d._networkProxyRunning === true;
      if (proxyRunning) {
        try {
          // Keep the proxy (and its port) alive across files, draining only.
          // A warm reset keeps the app process between files, so its HTTP
          // keep-alive pool holds sockets to this proxy port; tearing the
          // proxy down per file (churning to a new port on the next file)
          // stranded those sockets, and the app's first requests in the next
          // file stalled ~15-25s reusing dead connections before reconnecting
          // — long enough to blow route-mock assertions. The proxy is released
          // for real at Device.close() (session end); the daemon also cleans
          // up on shutdown. Mirrors the iOS macOS system-proxy session model.
          await d._stopNetworkCapture({ keepRunning: true });
        } catch {
          // Best-effort; the daemon cleans up the proxy on shutdown regardless.
        }
      }
      // Keep the route-decision stream open across files when the proxy is
      // kept alive above: closing it at the boundary releases any request the
      // proxy is holding for a decision, so the first request of the next file
      // falls through to the real server (a ~24s stall that blows the mock
      // assertion). Routes are already removed per-test, and Device.close()
      // disposes the manager for real. When network is off, dispose here as
      // before (nothing keeps it alive).
      if (d._disposeRouteManager && !proxyRunning) {
        await d._disposeRouteManager();
      }
      // Hard teardown of the cross-test cached WebView connection (kept
      // alive between tests, see per-test teardown / PILOT-288).
      if (d._disposeWebViewManager) {
        await d._disposeWebViewManager();
      }
      }
    }
  }
}

// ─── File-level failures ───

/**
 * The failed result that stands in for a whole file whose tests never ran —
 * the file failed to load. The error keeps its own stack; for a
 * missing module, a frame at the import line is added so reporters can show
 * a code frame, which the resolver's own stack never reaches.
 */
export function fileLevelFailureResult(
  opts: Pick<RunOptions, 'testFilePath' | 'projectName'>,
  err: unknown,
): TestResult {
  return loadFailureResult(opts, loadErrorForReport(err, opts.testFilePath));
}

/**
 * {@link fileLevelFailureResult} for an error `loadErrorForReport` already
 * prepared — in the child that loaded the file before the run.
 */
export function loadFailureResult(
  opts: Pick<RunOptions, 'testFilePath' | 'projectName'>,
  error: Error,
): TestResult {
  const title = fileLoadFailureTitle(opts.testFilePath ?? '');
  return {
    name: title,
    fullName: title,
    status: 'failed',
    durationMs: 0,
    error,
    project: opts.projectName,
    filePath: opts.testFilePath,
    fileLevelFailure: true,
  };
}

/** Report a file-level failure as the file's only result and return its suite. */
function reportFileLevelFailure(result: TestResult, opts: RunOptions, durationMs: number): SuiteResult {
  const suite: SuiteResult = { name: '', tests: [result], suites: [], durationMs };
  opts.reporter?.onTestEnd?.(result);
  reportRunTelemetry(opts, suite, durationMs);
  return suite;
}

/**
 * One anonymous usage event per completed file: counts and mode only, never
 * names (PILOT-330). Fire-and-forget and fenced — telemetry can never fail a
 * run. Files with no devices (the runner's own unit tests) report nothing.
 */
function reportRunTelemetry(opts: RunOptions, suite: SuiteResult, durationMs: number, hookFailed = false): void {
  if (opts.devices.length === 0) return;
  try {
    const results = collectResults(suite);
    // Don't count an attempt that will be RETRIED because of a recoverable
    // infrastructure failure (agent disconnect, gRPC unavailable): reporting
    // the discarded attempt would emit a second event and inflate `failed` on
    // exactly the infra-flaky files (PILOT-330 review). Only the retry-capable
    // paths set `abortFileOnError` (the CLI, parallel workers, and UI workers,
    // which loop on `isRecoverableInfrastructureError`); watch and MCP run a
    // file exactly once with in-place recovery, so their single infra-degraded
    // run is the real outcome and must still be counted (PILOT-330 review 2).
    // The embedder's last attempt (`finalFileAttempt`) is the real outcome.
    if (opts.abortFileOnError && !opts.finalFileAttempt
      && results.some((r) => r.status === 'failed' && isRecoverableInfrastructureError(r.error))) {
      return;
    }
    telemetry.recordRun(opts.config, runEventFromResults(
      results,
      { mode: opts.runMode, platform: resolvePlatformFixture(opts.config), devices: opts.devices.length },
      durationMs,
      { hookFailed },
    ));
  } catch {
    // Telemetry never surfaces.
  }
}

// ─── Test discovery (UI mode) ───

/** Isolation-relevant `test.use()` options, cascaded down the describe tree. */
export interface DiscoveredUseOptions {
  appReset?: UseOptions['appReset']
  appResetScope?: UseOptions['appResetScope']
  appState?: string
}

export interface DiscoveredTest {
  name: string
  fullName: string
  only: boolean
  skip: boolean
  /** Set when a `.only` elsewhere in the file leaves this test out of the run. */
  outOfFocus?: true
  /** Where the test was declared. */
  location?: SourceLocation
  /** Effective isolation options for this test (suite cascade applied). */
  use?: DiscoveredUseOptions
}

export interface DiscoveredSuite {
  name: string
  tests: DiscoveredTest[]
  suites: DiscoveredSuite[]
  /** On a file's root: the file holds a `.only`, so only its focused tests run. */
  focused?: true
  /** Effective isolation options for this suite (parent cascade applied). */
  use?: DiscoveredUseOptions
}

function pickDiscoveredUse(
  parent: DiscoveredUseOptions | undefined,
  own: UseOptions | undefined,
): DiscoveredUseOptions | undefined {
  // `appState` is scope-local (a nested describe without it declares none);
  // `appReset` / `appResetScope` cascade like every other config key.
  const use: DiscoveredUseOptions = {};
  const appReset = own?.appReset ?? parent?.appReset;
  const appResetScope = own?.appResetScope ?? parent?.appResetScope;
  if (appReset !== undefined) use.appReset = appReset;
  if (appResetScope !== undefined) use.appResetScope = appResetScope;
  if (own?.appState !== undefined) use.appState = own.appState;
  return Object.keys(use).length > 0 ? use : undefined;
}

/**
 * Import a test file and collect its test/suite tree without executing
 * any test bodies. Used by UI mode for test discovery.
 */
export async function discoverTestFile(filePath: string): Promise<DiscoveredSuite> {
  setContextStack([]);
  setActiveFixtureRegistry(new FixtureRegistry());
  pushContext();

  // A re-discovery in a persistent process (UI workers) imports the file
  // fresh, so it picks up edits instead of the cached module (PILOT-953).
  const fileImport = beginTestFileImport(filePath);
  const load = async (url: string): Promise<{ rootCtx: SuiteContext; discovered: DiscoveredSuite; declared: Array<string | undefined> }> => {
    asyncDescribeBodies = [];
    await import(url);
    const rootCtx = popContext();
    const discovered = discoverSuiteContext(rootCtx, '', undefined);
    await settleAsyncDescribes();
    return { rootCtx, discovered, declared: registeredTestFiles(rootCtx) };
  };
  let loaded = await load(fileImport.url);
  const again = fileImport.reloadUrl(loaded.declared.length);
  if (again) {
    setContextStack([]);
    setActiveFixtureRegistry(new FixtureRegistry());
    pushContext();
    loaded = await load(again);
  }
  fileImport.registered(loaded.declared);
  const { rootCtx, discovered } = loaded;
  return holdsFocus(rootCtx) ? { ...discovered, focused: true } : discovered;
}

function discoverSuiteContext(
  ctx: SuiteContext,
  parentPrefix: string,
  parentUse: DiscoveredUseOptions | undefined,
  parentSkipped = false,
  parentOutOfFocus = false,
): DiscoveredSuite {
  const use = pickDiscoveredUse(parentUse, ctx.useOptions);
  // A describe-level test.skip() skips the scope and everything below it.
  const scopeSkipped = parentSkipped || !!ctx.skipped;
  const focused = holdsFocus(ctx);
  const tests: DiscoveredTest[] = ctx.tests.map((t) => ({
    name: t.name,
    fullName: parentPrefix ? `${parentPrefix} > ${t.name}` : t.name,
    only: t.only,
    skip: t.skip || scopeSkipped,
    ...(parentOutOfFocus || (focused && !t.only) ? { outOfFocus: true as const } : {}),
    ...(t.location ? { location: t.location } : {}),
    ...(use ? { use } : {}),
  }));

  const suites: DiscoveredSuite[] = [];
  for (const entry of ctx.suites) {
    const suitePrefix = parentPrefix ? `${parentPrefix} > ${entry.name}` : entry.name;
    const childCtx = materializeSuiteEntry(entry);
    const outOfFocus = parentOutOfFocus || (focused && !suiteFocused(entry));
    suites.push(discoverSuiteContext(childCtx, suitePrefix, use, scopeSkipped, outOfFocus));
  }

  return { name: parentPrefix, tests, suites, ...(use ? { use } : {}) };
}

/** @internal — exposed for unit testing only. */
function resetFixtureRegistry(): void { setActiveFixtureRegistry(new FixtureRegistry()); }
export const _internal = { pushContext, popContext, runSuiteContext, resolvePlatformFixture, resetFixtureRegistry, FileAbortState };
