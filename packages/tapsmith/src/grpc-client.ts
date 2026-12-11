/**
 * gRPC client that connects to the Tapsmith Rust daemon.
 *
 * Wraps all TapsmithService RPCs as typed async methods. The proto file is loaded
 * dynamically via @grpc/proto-loader so no code-gen step is required.
 */

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { type Selector, selectorToProto } from './selectors.js';
import { TestAbortedError } from './abort.js';
import { isCurrentAttemptClosed, fencedRejection } from './attempt-fence.js';
import { AgentReachability } from './agent-reachability.js';
import type { NetworkCaptureRoute } from './trace/types.js';

// ─── Types mirroring proto messages ───

/** An element as the device reported it: what `elementHandle.find()` returns. */
export interface ElementInfo {
  /** The agent's identifier for the element; it does not outlive the screen. */
  elementId: string;
  /** The native class name (Android `android.widget.Button`). */
  className: string;
  /** The element's visible text. */
  text: string;
  /** The accessibility description (Android `contentDescription`, iOS `accessibilityLabel`). */
  contentDescription: string;
  /** The native id (Android resource id, iOS `accessibilityIdentifier`). */
  resourceId: string;
  /** Whether the element is enabled. */
  enabled: boolean;
  /** Whether the element is visible. */
  visible: boolean;
  /** Whether the element is clickable. */
  clickable: boolean;
  /** Whether the element can take focus. */
  focusable: boolean;
  /** Whether the element scrolls. */
  scrollable: boolean;
  /** The element's bounding rectangle on screen. */
  bounds?: { left: number; top: number; right: number; bottom: number };
  /** A text field's placeholder (Android hint). */
  hint: string;
  /** Whether the element is checked. */
  checked: boolean;
  /** Whether the element is selected. */
  selected: boolean;
  /** Whether the element has input focus. */
  focused: boolean;
  /** The accessibility role (`button`, `textfield`, …). */
  role: string;
  /** The fraction of the element inside the viewport, 0 to 1. */
  viewportRatio: number;
  /**
   * iOS: the element is a native alert or inside one. Scoping
   * keeps an alert's contents and the app behind it apart by it. Always
   * false on Android, and absent from a daemon that predates the field.
   */
  inAlert?: boolean;
}

export interface ActionResponse {
  requestId: string;
  success: boolean;
  errorType: string;
  errorMessage: string;
  screenshot: Buffer;
  /** StartAgent only: the agent launched the app afresh at this start (after the requested wipe). */
  appLaunchedFresh?: boolean;
  /**
   * A successful tap, double tap or long press: what to know about what it may
   * have done (iOS, when the touch may only have closed the keyboard). Empty or
   * absent otherwise.
   */
  warning?: string;
}

export interface FindElementResponse {
  requestId: string;
  found: boolean;
  element?: ElementInfo;
  errorMessage: string;
}

export interface FindElementsResponse {
  requestId: string;
  elements: ElementInfo[];
  errorMessage: string;
}

/** What one scrollIntoView() step did: see {@link TapsmithGrpcClient.scrollStep}. */
export interface ScrollStepResponse {
  requestId: string;
  elements: ElementInfo[];
  errorMessage: string;
  /** Whether the list under the finger scrolled; `MOVED_UNSPECIFIED` when the device cannot tell. */
  moved: 'MOVED_UNSPECIFIED' | 'MOVED_YES' | 'MOVED_NO';
  /** The region the step dragged in, when it dragged in one. */
  region?: { left: number; top: number; right: number; bottom: number };
  /** False when `findFirst` found the element on screen and nothing was dragged. */
  swiped: boolean;
  /** The device cannot make a scroll step: nothing was done. */
  unsupported: boolean;
}

export interface ScrollStepOptions {
  /** The way the finger moves, as {@link TapsmithGrpcClient.swipe} takes it. */
  direction: string;
  /** The scroll container to drag in; without one the Android agent picks it. */
  region?: { left: number; top: number; right: number; bottom: number };
  /** The drag's length as a fraction of the region; below 0.5 a short nudge. */
  distance: number;
  /** Wait for quiet and find before dragging; no drag when the element shows. */
  findFirst?: boolean;
}

/** One selector's matches from {@link TapsmithGrpcClient.evaluateSelectors},
 *  in the agent's match order. `elementId` is empty: nothing is cached. */
export interface SelectorEvaluation {
  elements: ElementInfo[];
  errorMessage: string;
}

export interface EvaluateSelectorsResponse {
  requestId: string;
  /** One entry per requested selector, in request order; empty on error. */
  results: SelectorEvaluation[];
  errorMessage: string;
}

/** A screenshot: what `device.takeScreenshot()` returns. */
export interface ScreenshotResponse {
  /** The request's identifier, for matching it in daemon logs. */
  requestId: string;
  /** Whether the screenshot was taken; when not, `errorMessage` says why. */
  success: boolean;
  /** PNG, upright as the screen shows it. */
  data: Buffer;
  /** Why the screenshot failed; empty on success. */
  errorMessage: string;
  /**
   * iOS: how the device was turned ("portrait", "landscapeLeft",
   * "landscapeRight", "portraitUpsideDown"); empty when unknown or on
   * Android. iOS coordinate touches take native portrait points, so a point
   * on the upright image is turned back with this (ui-mode/mirror-touch-point.ts).
   */
  orientation?: string;
}

export interface UiHierarchyResponse {
  requestId: string;
  hierarchyXml: string;
  errorMessage: string;
}

export interface CaptureTraceStateResponse {
  requestId: string;
  success: boolean;
  errorMessage: string;
  screenshotData: Buffer;
  hierarchyXml: string;
  elementFound: boolean;
  element?: ElementInfo;
}

export interface DeviceInfoProto {
  serial: string;
  model: string;
  state: string;
  isEmulator: boolean;
  platform: string;
  /** Human-friendly OS version. Empty when the daemon can't determine it
   * (iOS physical, where CLI-side devicectl enrichment fills it in). */
  osVersion: string;
}

export interface ListDevicesResponse {
  requestId: string;
  devices: DeviceInfoProto[];
  /** Android devices adb lists but cannot use (unauthorized, offline,
   * `no permissions (…)`, …), with adb's whole state string as `state`.
   * Never selectable; listed only so the user can be told how to fix them.
   * Empty from a daemon that predates the field (proto-loader defaults). */
  unusableDevices: DeviceInfoProto[];
}

export interface PingResponse {
  version: string;
  agentConnected: boolean;
  /**
   * The instance id the daemon was started with (`TAPSMITH_DAEMON_INSTANCE`),
   * empty for one started by hand. Absent from a daemon that
   * predates the field, along with `pid`.
   */
  instanceId?: string;
  /** The daemon's process id; 0 or absent from a daemon that predates the field. */
  pid?: number;
}

// ─── Device Management (PILOT-10) ───

export interface GetCurrentPackageResponse {
  requestId: string;
  packageName: string;
}

export interface GetCurrentActivityResponse {
  requestId: string;
  activity: string;
}

export interface GetAppStateResponse {
  requestId: string;
  state: string;
}

/** `WaitForAppReady`: whether the app drew real content in time. */
export interface WaitForAppReadyResponse {
  requestId: string;
  ready: boolean;
  /** False when the platform has no such wait; `ready` is then meaningless. */
  supported: boolean;
}

export interface GetClipboardResponse {
  requestId: string;
  text: string;
}

export interface GetOrientationResponse {
  requestId: string;
  orientation: string;
}

export interface IsKeyboardShownResponse {
  requestId: string;
  shown: boolean;
}

/**
 * A system dialog the agent answered on its own: an ANR / crash dialog on
 * Android; on iOS a leftover "Open in “App”?" prompt, or an alert still up
 * at a test boundary.
 */
export interface SystemDialogEvent {
  /** The dialog's title, e.g. `Pixel Launcher isn't responding`; empty when unknown. */
  title: string;
  /** The owning process when the window list named exactly one (or it was the app's); empty otherwise. */
  owner: string;
  /** The app under test owns it: its own ANR, answered with Wait. */
  ownedByTarget: boolean;
  /** `anr` (isn't responding) or `crash` (keeps stopping) on Android; `open-in-prompt` or `leftover-alert` on iOS. */
  kind: string;
  /** The button pressed: `Close app` or `Wait` on Android; on iOS `Cancel` for an "Open in" prompt, else e.g. `Allow`. */
  button: string;
  /** When it was answered, device wall-clock ms since the epoch. */
  timestampMs: number;
}

export interface TakeSystemDialogEventsResponse {
  requestId: string;
  events: SystemDialogEvent[];
}

/** The system alert covering the app (iOS: SpringBoard's frontmost alert). */
export interface GetSystemAlertResponse {
  requestId: string;
  /** Whether an alert is up. */
  present: boolean;
  /** Its title; empty when it has none. */
  title: string;
  /** Its buttons' labels, in screen order. */
  buttons: string[];
}

export interface GetColorSchemeResponse {
  requestId: string;
  scheme: string;
}

// ─── Video Recording (PILOT-114) ───

export interface StopVideoRecordingResponse {
  requestId: string;
  success: boolean;
  /** Host-local path to the finalised MP4. Empty when success is false. */
  videoPath: string;
  errorMessage: string;
  /** Wall-clock duration of the recording in milliseconds. */
  durationMs: number;
}

// ─── Trace Support (PILOT-85) ───

export interface GetLogcatResponse {
  requestId: string;
  logcat: string;
  errorMessage: string;
}

export interface DeviceLogEntry {
  level: string;
  message: string;
  tag: string;
  timestampMs: number;
  pid: number;
}

export interface DaemonLogEntry {
  level: string;
  message: string;
  target: string;
  requestId: string;
  timestampMs: number;
}

export interface WebViewInfo {
  socketName: string;
  pid: number;
  packageName: string;
  url: string;
  title: string;
}

export interface ListWebViewsResponse {
  requestId: string;
  webviews: WebViewInfo[];
  errorMessage: string;
}

export interface ForwardWebViewPortResponse {
  requestId: string;
  success: boolean;
  localPort: number;
  errorMessage: string;
}

/** An app's run state, as `device.getAppState()` reports it. */
export type AppState = 'not_installed' | 'stopped' | 'background' | 'foreground';
/** A screen orientation. */
export type Orientation = 'portrait' | 'landscape';
/** A system color scheme. */
export type ColorScheme = 'dark' | 'light';

/** Options for `device.launchApp()`. */
export interface LaunchAppOptions {
  /** The Activity to launch, e.g. `".settings.ProfileActivity"`. Android only. */
  activity?: string;
  /** Clear the app's data before launching it. Default `false`. */
  clearData?: boolean;
  /** Wait for the app's first screen after launch. Default `true`. */
  waitForIdle?: boolean;
}

/** Options for `device.openDeepLink()`. */
export interface OpenDeepLinkOptions {
  /**
   * Skip the warm in-process delivery attempt on iOS simulators and
   * cold-relaunch the app with the URL instead. Use when the deep link must
   * start from a fresh process (e.g. a state-clearing reset between test
   * files). No effect on Android or physical iOS, which always deliver warm.
   */
  forceColdLaunch?: boolean;
}

// ─── App reset (declared isolation) ───

export type AppResetRequestMode = 'warm' | 'restart' | 'clear';

export interface ResetAppRequestOptions {
  mode: AppResetRequestMode;
  /** Escalate warm → restart → clear when a rung fails. */
  allowFallback: boolean;
  /** Legacy explicit reset deep link (`resetAppDeepLink`). */
  resetDeepLink?: string;
  /** Deliver a warm reset cold (terminate + relaunch); set on retry attempts. */
  forceCold?: boolean;
  /** Force a cold relaunch after this many consecutive warm resets (0 = off). */
  coldEveryNResets?: number;
  waitForIdle?: boolean;
  idleTimeoutMs?: number;
  /** Route the reset should land on (default "/"). */
  targetPath?: string;
  /**
   * When warm cannot run (or land), fall back to clear instead of restart.
   * Set by the runner's declared isolation policy — its promise is
   * state-clearing, and a restart keeps persisted data. Explicit
   * `device.resetApp()` calls keep the gentler restart fallback.
   */
  fallbackToClear?: boolean;
  /**
   * Ask the in-app hook to keep the app's persisted data (reset in-memory
   * state only). Set between tests that restore the same `appState`.
   */
  keepAppData?: boolean;
}

export interface ResetAppStep {
  name: string;
  durationMs: number;
  ok: boolean;
  detail: string;
}

export interface ResetAppResponse extends ActionResponse {
  modeRequested: string;
  modeUsed: string;
  fellBack: boolean;
  coldLaunch: boolean;
  reason: string;
  durationMs: number;
  hooksDetected: boolean;
  epochBefore: number;
  epochAfter: number;
  steps: ResetAppStep[];
  /** The app ended on the requested `targetPath` (a hooks reset acknowledged there). */
  targetReached: boolean;
  /**
   * A `keepAppData` request reached the in-app hook as a keep (the reset link
   * carried the keep flag). False from a daemon that predates the field.
   */
  keptAppData?: boolean;
}

const APP_RESET_WIRE_MODE: Record<AppResetRequestMode, string> = {
  warm: 'APP_RESET_MODE_WARM',
  restart: 'APP_RESET_MODE_RESTART',
  clear: 'APP_RESET_MODE_CLEAR',
};

export function appResetModeFromWire(value: string): AppResetRequestMode | undefined {
  return (Object.keys(APP_RESET_WIRE_MODE) as AppResetRequestMode[])
    .find((k) => APP_RESET_WIRE_MODE[k] === value);
}

const NETWORK_CAPTURE_ROUTE_WIRE: Record<string, NetworkCaptureRoute> = {
  NETWORK_CAPTURE_ROUTE_IOS_NETWORK_EXTENSION: 'ios-network-extension',
  NETWORK_CAPTURE_ROUTE_IOS_SYSTEM_PROXY: 'ios-system-proxy',
  NETWORK_CAPTURE_ROUTE_IOS_DEVICE_PROXY: 'ios-device-proxy',
  NETWORK_CAPTURE_ROUTE_ANDROID_TRANSPARENT: 'android-transparent',
  NETWORK_CAPTURE_ROUTE_ANDROID_HTTP_PROXY: 'android-http-proxy',
};

/** Map the wire `NetworkCaptureRoute` enum name; undefined for UNSPECIFIED or an unknown value. */
export function networkCaptureRouteFromProto(value: string | undefined): NetworkCaptureRoute | undefined {
  return value ? NETWORK_CAPTURE_ROUTE_WIRE[value] : undefined;
}

// ─── Swipe / scroll options exposed to the SDK ───

export interface SwipeOptions {
  speed?: number;
  distance?: number;
  timeoutMs?: number;
  /** Swipe inside these screen bounds instead of across the whole screen. */
  region?: { left: number; top: number; right: number; bottom: number };
  /**
   * End without momentum and return as soon as the finger lifts:
   * the Android agent rests at the end before it lifts, so nothing flings.
   * Only for a region or screen swipe; the iOS agent ignores it.
   */
  drag?: boolean;
}

export interface ScrollOptions {
  scrollUntilVisible?: Selector;
  distance?: number;
  timeoutMs?: number;
}

// ─── Client ───

const PROTO_PATH = (() => {
  const bundled = path.resolve(import.meta.dirname, 'proto/tapsmith.proto');
  if (fs.existsSync(bundled)) return bundled;
  return path.resolve(import.meta.dirname, '../../../proto/tapsmith.proto');
})();
const DEFAULT_ADDRESS = 'localhost:50051';

/** @internal — the channel options of every connection to the daemon. */
export const DAEMON_CHANNEL_OPTIONS = {
  'grpc.max_receive_message_length': 64 * 1024 * 1024,  // 64MB
  'grpc.max_send_message_length': 64 * 1024 * 1024,     // 64MB
  'grpc.keepalive_time_ms': 30_000,                      // ping every 30s
  // How long a ping may go unanswered before the connection is dropped. The
  // daemon is local, so an unanswered ping means a starved process, not a lost
  // network: on a loaded CI runner the daemon or this process can stall past
  // 10 s, and a call issued meanwhile then failed "14 UNAVAILABLE: Connection
  // dropped" before the daemon saw it (PILOT-948). The daemon waits 30 s for
  // its own pings; this side is no stricter.
  'grpc.keepalive_timeout_ms': 30_000,
  'grpc.keepalive_permit_without_calls': 1,              // ping even when idle
  // The daemon is local, so a reconnect attempt costs next to nothing.
  // grpc-js waits 1 s before its first one by default: every daemon
  // start paid that second, because the first connect is refused
  // until the daemon listens (~30 ms after it is spawned).
  'grpc.initial_reconnect_backoff_ms': 50,
  'grpc.max_reconnect_backoff_ms': 1_000,
} as const;

/**
 * Deadline for cleanup RPCs dispatched after the run has been aborted
 * (PILOT-235). Must stay under the UI server's STOP_GRACE_MS (5s) so a
 * graceful stop can finish cleanup before the SIGKILL escalation lands.
 */
const ABORTED_CLEANUP_DEADLINE_MS = 4_000;

function requestId(): string {
  return crypto.randomUUID();
}

/**
 * gRPC deadline for an element action that can block on the agent for its
 * whole action timeout — the iOS agent waits out a covered target before it
 * fails (PILOT-223). The default 60 s would cut a longer timeout short with
 * DEADLINE_EXCEEDED while the agent is still waiting, and it would then tap
 * in the middle of whatever the test does next.
 */
function actionCallDeadlineMs(timeoutMs: number | undefined): number {
  return Math.max(60_000, (timeoutMs ?? 0) + daemonReadHeadroomMs() + 25_000);
}

/** The daemon's wait for an agent command sent with no timeout. */
const DAEMON_DEFAULT_AGENT_WAIT_MS = 30_000;

/**
 * gRPC deadline for a gesture that takes time of its own after the action
 * timeout (a long press's hold, a double tap's interval): the daemon waits for
 * it on top of the timeout — or on top of its default wait, for a zero one.
 */
function gestureCallDeadlineMs(timeoutMs: number | undefined, gestureMs: number): number {
  const base = timeoutMs && timeoutMs > 0 ? timeoutMs : DAEMON_DEFAULT_AGENT_WAIT_MS;
  return actionCallDeadlineMs(base + gestureMs);
}

/**
 * The headroom the daemon adds to an action's timeout while it waits for the
 * agent (`TAPSMITH_AGENT_READ_HEADROOM_MS`, default 5 s), parsed the way the
 * daemon parses it. The daemon is spawned with this process's environment, so
 * this is the value it uses.
 */
function daemonReadHeadroomMs(): number {
  const raw = process.env.TAPSMITH_AGENT_READ_HEADROOM_MS?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  return 5_000;
}

/**
 * The low-level gRPC client `Device` wraps, one method per daemon RPC. For
 * advanced use only: its calls do not auto-wait or appear in traces. Tests
 * use `Device` and its locators instead.
 */
export class TapsmithGrpcClient {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  private client: grpc.Client & Record<string, Function>;
  private address: string;
  private _abortSignal?: AbortSignal;
  /**
   * A network capture start in flight. Every other RPC waits for
   * it: a waiter created on a cold device starts capture without blocking,
   * and the action after it (`tap()`, `launchApp()`) must not send the app's
   * request before the proxy is there to see it.
   */
  private _pendingCaptureStart: Promise<unknown> | null = null;
  /**
   * Whether locator reads have stopped reaching the on-device agent, so the
   * poll loops can fail fast on a dead agent. One per client:
   * Device, its locators and expect share this client.
   */
  private readonly _agentReachability = new AgentReachability();

  constructor(address: string = DEFAULT_ADDRESS) {
    this.address = address;
    const packageDef = protoLoader.loadSync(PROTO_PATH, {
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const proto = grpc.loadPackageDefinition(packageDef);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- proto-loader returns untyped package definitions
    const TapsmithService = (proto.tapsmith as any).TapsmithService as grpc.ServiceClientConstructor;
    this.client = new TapsmithService(
      this.address,
      grpc.credentials.createInsecure(),
      DAEMON_CHANNEL_OPTIONS,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
    ) as grpc.Client & Record<string, Function>;
  }

  // ── Helpers ──

  /**
   * @internal Set (or clear) the signal that cancels in-flight unary calls.
   * Set by the runner for the duration of a test file; one client instance
   * serves Device, ElementHandle, and expect, so this single set-point covers
   * every RPC issued by tests and hooks.
   */
  _setAbortSignal(signal: AbortSignal | undefined): void {
    this._abortSignal = signal;
  }

  /** @internal — Hold other RPCs until this capture start settles. */
  _holdForCaptureStart(start: Promise<unknown>): void {
    this._pendingCaptureStart = start;
    const release = (): void => {
      if (this._pendingCaptureStart === start) this._pendingCaptureStart = null;
    };
    start.then(release, release);
  }

  /** @internal */
  _getAbortSignal(): AbortSignal | undefined {
    return this._abortSignal;
  }

  private call<T>(
    method: string,
    request: Record<string, unknown>,
    deadlineMs?: number,
    opts?: { bypassAbort?: boolean },
  ): Promise<T> {
    const pendingStart = this._pendingCaptureStart;
    if (pendingStart && method !== 'startNetworkCapture') {
      const settle = (): Promise<T> => {
        // Released before this runs (the hold settles first), so no re-wait.
        if (this._pendingCaptureStart === pendingStart) this._pendingCaptureStart = null;
        return this.call<T>(method, request, deadlineMs, opts);
      };
      return pendingStart.then(settle, settle);
    }
    const signal = this._abortSignal;
    const bypassAbort = opts?.bypassAbort ?? false;
    if (signal?.aborted && !bypassAbort) return Promise.reject(new TestAbortedError());
    // A test body abandoned by the runner's timeout keeps executing; fence
    // its device RPCs so it cannot drive the device while the retry (or the
    // next test) is running. Cleanup RPCs (bypassAbort) are runner-issued
    // and never originate from a test attempt context, but keep the guard
    // symmetric with the abort check above.
    if (!bypassAbort && isCurrentAttemptClosed()) {
      return fencedRejection<T>(`'${method}'`);
    }
    // Cleanup RPCs (bypassAbort) must still reach the daemon after a stop —
    // they release daemon-held resources (video recorder, network capture)
    // that would otherwise leak past the run and break every later run
    // (PILOT-235). Their post-abort deadline is clamped so a wedged daemon
    // can't stall the stop: it sits under the UI server's 5s SIGKILL
    // escalation grace, giving cleanup a chance to land before the worker
    // is force-killed. (A bypass call already in flight when the abort
    // fires keeps its original deadline; the escalation backstop and the
    // daemon's stale-recording self-heal cover that window.)
    const effectiveDeadlineMs = bypassAbort && signal?.aborted
      ? Math.min(deadlineMs ?? 60_000, ABORTED_CLEANUP_DEADLINE_MS)
      : deadlineMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const deadline = new Date(Date.now() + effectiveDeadlineMs);
      // onAbort is declared before the dispatch so a callback that fires
      // synchronously can reference it without hitting the temporal dead
      // zone. Referencing grpcCall inside onAbort is safe: the abort
      // listener is only registered after grpcCall is initialized below.
      let callbackFired = false;
      const onAbort = (): void => grpcCall.cancel();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic RPC dispatch on proto-loaded client
      const grpcCall = (this.client as any)[method](request, { deadline }, (err: grpc.ServiceError | null, response: T) => {
        callbackFired = true;
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted && !bypassAbort) {
          // After an abort, no call settles successfully — even if the
          // response won the race against cancel() — and any error
          // (CANCELLED or otherwise) is normalized so callers see one
          // distinguishable type.
          reject(new TestAbortedError());
        } else if (err) {
          reject(err);
        } else {
          resolve(response);
        }
      }) as grpc.ClientUnaryCall;
      // No abort race here: AbortController.abort() can only run between
      // tasks, never midway through this synchronous block (and an
      // already-aborted signal was rejected before the Promise was built).
      // The callbackFired guard keeps a synchronously-settled call from
      // registering a listener it would never remove. Bypass calls never
      // register: an abort must not cancel cleanup.
      if (signal && !bypassAbort && !callbackFired) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private selectorProto(selector: Selector): Record<string, unknown> {
    return selectorToProto(selector);
  }

  /**
   * Target fields for an element action: by selector, or by the agent-cached
   * `elementId`. When `elementId` is set the agent acts on that exact
   * previously-found element instead of re-finding by selector — this is how a
   * positional/filtered handle addresses the specific element it resolved.
   */
  private actionTarget(selector: Selector | undefined, elementId: string | undefined): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (elementId) fields.elementId = elementId;
    if (selector) fields.selector = this.selectorProto(selector);
    return fields;
  }

  // ── RPCs ──

  /**
   * Run a locator read and pass its `errorMessage` through the agent
   * reachability tracker: after a few seconds of reads that found no agent,
   * the error becomes the final "agent stopped answering" one.
   */
  private async agentRead<T extends { errorMessage: string }>(read: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const res = await read();
    const errorMessage = this._agentReachability.observe(res.errorMessage, startedAt);
    return errorMessage === res.errorMessage ? res : { ...res, errorMessage };
  }

  async findElement(selector: Selector, timeoutMs?: number): Promise<FindElementResponse> {
    return this.agentRead(() => this.call<FindElementResponse>('findElement', {
      requestId: requestId(),
      selector: this.selectorProto(selector),
      timeoutMs: timeoutMs ?? 0,
    }));
  }

  async findElements(selector: Selector, timeoutMs?: number): Promise<FindElementsResponse> {
    return this.agentRead(() => this.call<FindElementsResponse>('findElements', {
      requestId: requestId(),
      selector: this.selectorProto(selector),
      timeoutMs: timeoutMs ?? 0,
    }));
  }

  /**
   * One scrollIntoView() step in one device call: drag the list,
   * wait for it to stop changing, then find `selector` as
   * {@link findElements} does. `timeoutMs` is the find's read budget; the
   * drag and the quiet wait come on top of it.
   */
  async scrollStep(selector: Selector, timeoutMs: number, options: ScrollStepOptions): Promise<ScrollStepResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      selector: this.selectorProto(selector),
      timeoutMs,
      direction: options.direction,
      distance: options.distance,
    };
    if (options.region) request.region = options.region;
    if (options.findFirst) request.findFirst = true;
    return this.agentRead(() => this.call<ScrollStepResponse>('scrollStep', request));
  }

  /**
   * Evaluate several selectors against one UI snapshot, without waiting:
   * the agent's own matching decides every count, so locator
   * suggestions can't drift from what a test resolves.
   */
  async evaluateSelectors(selectors: Selector[], deadlineMs?: number): Promise<EvaluateSelectorsResponse> {
    // Agents scope a find by a resolved parent element id, never by a nested
    // parent selector, so a scoped selector would be counted unscoped.
    if (selectors.some((s) => s.parent)) {
      throw new Error('evaluateSelectors does not support scoped selectors (a locator chained from another locator)');
    }
    return this.call<EvaluateSelectorsResponse>('evaluateSelectors', {
      requestId: requestId(),
      selectors: selectors.map((s) => this.selectorProto(s)),
    }, deadlineMs);
  }

  async tap(selector: Selector | undefined, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('tap', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    }, actionCallDeadlineMs(timeoutMs));
  }

  async longPress(selector: Selector | undefined, durationMs?: number, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('longPress', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      durationMs: durationMs ?? 0,
      timeoutMs: timeoutMs ?? 0,
    }, gestureCallDeadlineMs(timeoutMs, durationMs || 1_000));
  }

  async typeText(selector: Selector | undefined, text: string, timeoutMs?: number, typingDelayMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('typeText', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      text,
      timeoutMs: timeoutMs ?? 0,
      typingDelayMs: typingDelayMs ?? 0,
    }, actionCallDeadlineMs(timeoutMs));
  }

  async clearText(selector: Selector | undefined, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('clearText', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    }, actionCallDeadlineMs(timeoutMs));
  }

  async clearAndType(selector: Selector | undefined, text: string, timeoutMs?: number, typingDelayMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('clearAndType', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      text,
      timeoutMs: timeoutMs ?? 0,
      typingDelayMs: typingDelayMs ?? 0,
    }, actionCallDeadlineMs(timeoutMs));
  }

  async swipe(direction: string, options?: SwipeOptions): Promise<ActionResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      direction,
      speed: options?.speed ?? 2000,
      distance: options?.distance ?? 0.6,
    };
    if (options?.timeoutMs != null) request.timeoutMs = options.timeoutMs;
    if (options?.region) request.region = options.region;
    if (options?.drag) request.drag = true;
    return this.call<ActionResponse>('swipe', request);
  }

  async tapXY(x: number, y: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('tapCoordinates', {
      requestId: requestId(),
      x,
      y,
    });
  }

  async longPressXY(x: number, y: number, durationMs?: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('longPressCoordinates', {
      requestId: requestId(),
      x,
      y,
      durationMs: durationMs ?? 0,
    });
  }

  async dragXY(fromX: number, fromY: number, toX: number, toY: number, durationMs?: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('dragCoordinates', {
      requestId: requestId(),
      fromX,
      fromY,
      toX,
      toY,
      durationMs: durationMs ?? 0,
    });
  }

  async inputText(text: string, typingDelayMs?: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('inputText', {
      requestId: requestId(),
      text,
      typingDelayMs: typingDelayMs ?? 0,
    });
  }

  async touchDown(x: number, y: number, tMs = 0): Promise<ActionResponse> {
    return this._inTouchOrder(() => this.call<ActionResponse>('touchDown', { requestId: requestId(), x, y, tMs }));
  }

  async touchMove(x: number, y: number, tMs = 0): Promise<ActionResponse> {
    return this._inTouchOrder(() => this.call<ActionResponse>('touchMove', { requestId: requestId(), x, y, tMs }));
  }

  async touchUp(x: number, y: number, tMs = 0): Promise<ActionResponse> {
    return this._inTouchOrder(() => this.call<ActionResponse>('touchUp', { requestId: requestId(), x, y, tMs }));
  }

  async touchCancel(): Promise<ActionResponse> {
    return this._inTouchOrder(() => this.call<ActionResponse>('touchCancel', { requestId: requestId() }));
  }

  /**
   * Send a touch-stream call once the one before it has finished. Callers
   * (the UI-mode mirror) fire a quick flick's start and end without awaiting
   * either, and the daemon does not answer them in order: a touch-down first
   * starts the iOS simulator's HID helper, so the up could reach the
   * simulator before the down and leave a finger held down.
   */
  private _inTouchOrder<T>(send: () => Promise<T>): Promise<T> {
    const result = (this._touchChain ?? Promise.resolve()).then(send);
    this._touchChain = result.then(() => undefined, () => undefined);
    return result;
  }

  private _touchChain: Promise<void> | undefined;

  async scroll(
    container: Selector | undefined,
    direction: string,
    options?: ScrollOptions & { elementId?: string },
  ): Promise<ActionResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      direction,
    };
    if (options?.elementId) request.elementId = options.elementId;
    else if (container) request.container = this.selectorProto(container);
    if (options?.scrollUntilVisible) {
      request.scrollUntilVisible = this.selectorProto(options.scrollUntilVisible);
    }
    if (options?.distance != null) request.distance = options.distance;
    if (options?.timeoutMs != null) request.timeoutMs = options.timeoutMs;
    return this.call<ActionResponse>('scroll', request);
  }

  async pressKey(key: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('pressKey', {
      requestId: requestId(),
      key,
    });
  }

  async takeScreenshot(): Promise<ScreenshotResponse> {
    return this.call<ScreenshotResponse>('takeScreenshot', {
      requestId: requestId(),
    });
  }

  async getUiHierarchy(deadlineMs?: number): Promise<UiHierarchyResponse> {
    return this.call<UiHierarchyResponse>('getUiHierarchy', {
      requestId: requestId(),
    }, deadlineMs);
  }

  async captureTraceState(options: {
    screenshot?: boolean;
    hierarchy?: boolean;
    elementSelector?: Selector;
  }): Promise<CaptureTraceStateResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      screenshot: options.screenshot ?? false,
      hierarchy: options.hierarchy ?? false,
    };
    if (options.elementSelector) {
      request.elementSelector = this.selectorProto(options.elementSelector);
    }
    return this.call<CaptureTraceStateResponse>('captureTraceState', request, 5_000);
  }

  async waitForIdle(timeoutMs?: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('waitForIdle', {
      requestId: requestId(),
      timeoutMs: timeoutMs ?? 0,
      // Cold app launches on loaded CI runners legitimately exceed the 60s
      // default call deadline; keep comfortable headroom over the requested
      // idle wait so the daemon's own timeout reports first.
    }, Math.max(120_000, (timeoutMs ?? 0) + 30_000));
  }

  async installApk(apkPath: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('installApk', {
      requestId: requestId(),
      apkPath,
    }, 120_000);
  }

  async listDevices(deadlineMs?: number): Promise<ListDevicesResponse> {
    return this.call<ListDevicesResponse>('listDevices', {
      requestId: requestId(),
    }, deadlineMs);
  }

  async setDevice(
    serial: string,
    networkTracingEnabled = false,
    networkHosts: string[] = [],
    passthroughHosts: string[] = [],
    reduceMotion?: boolean,
  ): Promise<ActionResponse> {
    return this.call<ActionResponse>('setDevice', {
      requestId: requestId(),
      serial,
      networkTracingEnabled,
      networkHosts,
      passthroughHosts,
      // Optional on the wire: unset tells the daemon to change nothing.
      ...(reduceMotion !== undefined ? { reduceMotion } : {}),
    }, 120_000);
  }

  async startAgent(
    targetPackage: string,
    agentApkPath?: string,
    agentTestApkPath?: string,
    iosXctestrunPath?: string,
    iosAppPath?: string,
    networkTracingEnabled = false,
    clearAppDataFirst = false,
    /** Android: the config's `activity`, which the daemon then starts on
     *  every launch of `targetPackage`. Empty: resolve it. */
    launchActivity = '',
  ): Promise<ActionResponse> {
    const res = await this.call<ActionResponse>('startAgent', {
      requestId: requestId(),
      targetPackage,
      agentApkPath: agentApkPath ?? '',
      agentTestApkPath: agentTestApkPath ?? '',
      iosXctestrunPath: iosXctestrunPath ?? '',
      iosAppPath: iosAppPath ?? '',
      networkTracingEnabled,
      clearAppDataFirst,
      launchActivity,
      // Must comfortably exceed the daemon's internal agent-launch wait (150s
      // in agent_launch.rs) plus simulator configuration around it, so the
      // daemon's clean, retryable failure text reaches us instead of a bare
      // DEADLINE_EXCEEDED.
    }, 240_000);
    // A started agent answers: reads that fail after this are a new run.
    if (res.success) this._agentReachability.reset();
    return res;
  }

  async ping(): Promise<PingResponse> {
    return this.call<PingResponse>('ping', {});
  }

  // ── Element Actions (PILOT-2) ──

  async doubleTap(selector: Selector | undefined, timeoutMs?: number, intervalMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('doubleTap', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
      intervalMs: intervalMs ?? 0,
    }, gestureCallDeadlineMs(timeoutMs, (intervalMs || 100) + 100));
  }

  async dragAndDrop(
    source: Selector | undefined,
    target: Selector | undefined,
    timeoutMs?: number,
    ids?: { sourceElementId?: string; targetElementId?: string },
  ): Promise<ActionResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      timeoutMs: timeoutMs ?? 0,
    };
    if (ids?.sourceElementId) request.sourceElementId = ids.sourceElementId;
    else if (source) request.sourceSelector = this.selectorProto(source);
    if (ids?.targetElementId) request.targetElementId = ids.targetElementId;
    else if (target) request.targetSelector = this.selectorProto(target);
    return this.call<ActionResponse>('dragAndDrop', request);
  }

  async selectOption(
    selector: Selector | undefined,
    option: string | { index: number },
    timeoutMs?: number,
    elementId?: string,
  ): Promise<ActionResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    };
    if (typeof option === 'string') {
      request.option = option;
    } else {
      request.index = option.index;
    }
    return this.call<ActionResponse>('selectOption', request);
  }

  async pinchZoom(selector: Selector | undefined, scale: number, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('pinchZoom', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      scale,
      timeoutMs: timeoutMs ?? 0,
    });
  }

  async focus(selector: Selector | undefined, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('focus', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    }, actionCallDeadlineMs(timeoutMs));
  }

  async blur(selector: Selector | undefined, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('blur', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    });
  }

  async highlight(selector: Selector | undefined, durationMs?: number, timeoutMs?: number, elementId?: string): Promise<ActionResponse> {
    const request: Record<string, unknown> = {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    };
    if (durationMs != null) request.durationMs = durationMs;
    return this.call<ActionResponse>('highlight', request);
  }

  async takeElementScreenshot(selector: Selector | undefined, timeoutMs?: number, elementId?: string): Promise<ScreenshotResponse> {
    return this.call<ScreenshotResponse>('takeElementScreenshot', {
      requestId: requestId(),
      ...this.actionTarget(selector, elementId),
      timeoutMs: timeoutMs ?? 0,
    });
  }

  // ── Device Management (PILOT-10) ──

  async resetApp(packageName: string, options: ResetAppRequestOptions): Promise<ResetAppResponse> {
    // The daemon may walk the whole ladder (warm deep link incl. its cold
    // fallback and re-deliveries, then restart, then clear + relaunch); keep
    // the deadline above that budget so the client gets a structured answer.
    return this.call<ResetAppResponse>('resetApp', {
      requestId: requestId(),
      packageName,
      mode: APP_RESET_WIRE_MODE[options.mode],
      allowFallback: options.allowFallback,
      resetDeepLink: options.resetDeepLink ?? '',
      forceCold: options.forceCold ?? false,
      coldEveryNResets: options.coldEveryNResets ?? 0,
      waitForIdle: options.waitForIdle ?? true,
      idleTimeoutMs: options.idleTimeoutMs ?? 0,
      targetPath: options.targetPath ?? '/',
      fallbackToClear: options.fallbackToClear ?? false,
      keepAppData: options.keepAppData ?? false,
    }, 600_000);
  }

  async restartApp(packageName: string, waitForIdle = true): Promise<ActionResponse> {
    return this.call<ActionResponse>('restartApp', {
      requestId: requestId(),
      packageName,
      waitForIdle,
    }, 120_000);
  }

  async launchApp(packageName: string, options?: LaunchAppOptions): Promise<ActionResponse> {
    return this.call<ActionResponse>('launchApp', {
      requestId: requestId(),
      packageName,
      activity: options?.activity ?? '',
      clearData: options?.clearData ?? false,
      waitForIdle: options?.waitForIdle ?? true,
    }, 120_000);
  }

  async openDeepLink(uri: string, options?: OpenDeepLinkOptions): Promise<ActionResponse> {
    // iOS simulator deep links try a warm in-process delivery first (bounded
    // at 8s), then can terminate + cold-launch the app, accept the "Open in
    // <app>?" prompt, and re-deliver up to 3 times if the first cold,
    // trust-gated openurl doesn't foreground the app — that path's worst
    // case is ~148s (8s warm attempt + 3 × (terminate 4s + 28s prompt timeout
    // + 13s verify) + sleeps). On top of that, a dead-compositor detection
    // escalates once per session to a full simulator reboot + agent restart,
    // which took ~4 minutes on a CI runner with CoreSimulator under pressure
    // (every step daemon-side is individually bounded, so the call does
    // terminate). Keep this deadline above the whole recovery budget so the
    // client gets the daemon's clean retryable error — or the recovered
    // success — never a bare DEADLINE_EXCEEDED for a call the daemon is
    // still processing.
    return this.call<ActionResponse>('openDeepLink', {
      requestId: requestId(),
      uri,
      forceColdLaunch: options?.forceColdLaunch ?? false,
    }, 420_000);
  }

  async getCurrentPackage(): Promise<GetCurrentPackageResponse> {
    return this.call<GetCurrentPackageResponse>('getCurrentPackage', {
      requestId: requestId(),
    });
  }

  async getCurrentActivity(): Promise<GetCurrentActivityResponse> {
    return this.call<GetCurrentActivityResponse>('getCurrentActivity', {
      requestId: requestId(),
    });
  }

  async terminateApp(packageName: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('terminateApp', {
      requestId: requestId(),
      packageName,
    });
  }

  async getAppState(packageName: string, deadlineMs?: number): Promise<GetAppStateResponse> {
    return this.call<GetAppStateResponse>('getAppState', {
      requestId: requestId(),
      packageName,
    }, deadlineMs);
  }

  /**
   * Wait up to `timeoutMs` for a just-(re)launched app to draw real content:
   * a node of the package with text or a content description (Android).
   * Rejects with gRPC `UNIMPLEMENTED` from a daemon that predates it.
   */
  async waitForAppReady(packageName: string, timeoutMs: number, deadlineMs?: number): Promise<WaitForAppReadyResponse> {
    return this.call<WaitForAppReadyResponse>('waitForAppReady', {
      requestId: requestId(),
      packageName,
      timeoutMs,
    }, deadlineMs);
  }

  async clearAppData(packageName: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('clearAppData', {
      requestId: requestId(),
      packageName,
    });
  }

  async grantPermission(packageName: string, permission: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('grantPermission', {
      requestId: requestId(),
      packageName,
      permission,
    });
  }

  async revokePermission(packageName: string, permission: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('revokePermission', {
      requestId: requestId(),
      packageName,
      permission,
    });
  }

  async setClipboard(text: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('setClipboard', {
      requestId: requestId(),
      text,
    });
  }

  async getClipboard(): Promise<GetClipboardResponse> {
    return this.call<GetClipboardResponse>('getClipboard', {
      requestId: requestId(),
    });
  }

  /**
   * `cleanup`: the runner turning the device back after a test. It must
   * still reach the device after a stop, or a stopped test leaves it turned
   * for the next run.
   */
  async setOrientation(orientation: Orientation, opts?: { cleanup?: boolean }): Promise<ActionResponse> {
    return this.call<ActionResponse>('setOrientation', {
      requestId: requestId(),
      orientation,
    }, undefined, opts?.cleanup ? { bypassAbort: true } : undefined);
  }

  async getOrientation(): Promise<GetOrientationResponse> {
    return this.call<GetOrientationResponse>('getOrientation', {
      requestId: requestId(),
    });
  }

  async isKeyboardShown(): Promise<IsKeyboardShownResponse> {
    return this.call<IsKeyboardShownResponse>('isKeyboardShown', {
      requestId: requestId(),
    });
  }

  /**
   * The system dialogs the agent answered since the last call, oldest first.
   * `answerLeftoverAlerts` (only at a test boundary: a test has ended, or an
   * app reset is about to begin) first has the iOS agent answer any alert
   * still up.
   */
  async takeSystemDialogEvents(
    deadlineMs?: number,
    options: { answerLeftoverAlerts?: boolean } = {},
  ): Promise<TakeSystemDialogEventsResponse> {
    return this.call<TakeSystemDialogEventsResponse>('takeSystemDialogEvents', {
      requestId: requestId(),
      answerLeftoverAlerts: options.answerLeftoverAlerts ?? false,
    }, deadlineMs);
  }

  /** The system alert covering the app, which locators cannot see. Always none on Android. */
  async getSystemAlert(deadlineMs?: number): Promise<GetSystemAlertResponse> {
    return this.call<GetSystemAlertResponse>('getSystemAlert', {
      requestId: requestId(),
    }, deadlineMs);
  }

  async hideKeyboard(): Promise<ActionResponse> {
    return this.call<ActionResponse>('hideKeyboard', {
      requestId: requestId(),
    });
  }

  async sendPush(packageName: string, apnsPayloadJson: string, fcmExtras: Record<string, string>): Promise<ActionResponse> {
    return this.call<ActionResponse>('sendPush', {
      requestId: requestId(),
      packageName,
      apnsPayloadJson,
      fcmExtras,
    });
  }

  async openNotifications(): Promise<ActionResponse> {
    return this.call<ActionResponse>('openNotifications', {
      requestId: requestId(),
    });
  }

  async closeNotifications(): Promise<ActionResponse> {
    return this.call<ActionResponse>('closeNotifications', {
      requestId: requestId(),
    });
  }

  async openQuickSettings(): Promise<ActionResponse> {
    return this.call<ActionResponse>('openQuickSettings', {
      requestId: requestId(),
    });
  }

  async setColorScheme(scheme: ColorScheme): Promise<ActionResponse> {
    return this.call<ActionResponse>('setColorScheme', {
      requestId: requestId(),
      scheme,
    });
  }

  async getColorScheme(): Promise<GetColorSchemeResponse> {
    return this.call<GetColorSchemeResponse>('getColorScheme', {
      requestId: requestId(),
    });
  }

  async wakeDevice(): Promise<ActionResponse> {
    return this.call<ActionResponse>('wakeDevice', {
      requestId: requestId(),
    });
  }

  async unlockDevice(): Promise<ActionResponse> {
    return this.call<ActionResponse>('unlockDevice', {
      requestId: requestId(),
    });
  }

  // ── Trace Support (PILOT-85) ──

  async startNetworkCapture(options?: { requireIsolation?: boolean; httpPorts?: number[] }): Promise<{
    success: boolean;
    proxyPort: number;
    errorMessage: string;
    /** How traffic reaches the proxy; undefined on failure or from an older daemon. */
    route?: NetworkCaptureRoute;
    /**
     * The device does not trust Tapsmith's CA, so HTTPS passes through the
     * proxy uncaptured. False from an older daemon.
     */
    httpsPassthrough?: boolean;
  }> {
    const res = await this.call<{ success: boolean; proxyPort: number; errorMessage: string; route?: string; httpsPassthrough?: boolean }>('startNetworkCapture', {
      requestId: requestId(),
      requireIsolation: options?.requireIsolation ?? false,
      httpPorts: options?.httpPorts ?? [],
    });
    return { ...res, route: networkCaptureRouteFromProto(res.route), httpsPassthrough: res.httpsPassthrough === true };
  }

  async stopNetworkCapture(options?: { keepRunning?: boolean }): Promise<{
    success: boolean;
    entries: Array<{
      method: string;
      url: string;
      statusCode: number;
      contentType: string;
      requestSize: number;
      responseSize: number;
      startTimeMs: number;
      durationMs: number;
      requestHeadersJson: string;
      responseHeadersJson: string;
      requestBody: Buffer;
      responseBody: Buffer;
      isHttps: boolean;
      routeAction: string;
      inFlight: boolean;
      captureId?: string;
      requestBodyOmitted?: boolean;
      responseBodyOmitted?: boolean;
      /** The entry belongs to a connection an OS service opened, not an app. */
      osService?: boolean;
    }>;
    errorMessage: string;
    /**
     * Hosts whose client rejected the MITM certificate since the previous
     * stop, except those only OS services rejected.
     */
    tlsRejectedHosts?: string[];
    /** Hosts whose MITM certificate an OS service rejected; absent from older daemons. */
    osServiceTlsRejectedHosts?: string[];
    /**
     * Header- and body-less copies of the entries a capture start cleared
     * since the previous stop (what the app sent between tests); absent from
     * older daemons. Never part of the test's capture.
     */
    entriesBeforeStart?: Array<{
      method: string;
      url: string;
      startTimeMs: number;
      routeAction: string;
      osService?: boolean;
    }>;
    /**
     * Servers on the host's loopback interface (`127.0.0.1:4610`) the app was
     * seen connected to since the previous stop, which capture cannot see.
     * Only iOS simulators fill it; absent from older daemons.
     */
    loopbackDestinations?: string[];
  }> {
    // bypassAbort: stopping capture is cleanup — it must reach the daemon
    // even when the run was stopped, or the proxy keeps capturing into a
    // session nobody will drain (PILOT-235).
    return this.call('stopNetworkCapture', {
      requestId: requestId(),
      keepRunning: options?.keepRunning ?? false,
    }, 30_000, { bypassAbort: true });
  }

  async snapshotNetworkCapture(knownBodies: Array<{ captureId: string; requestBodySize: number; responseBodySize: number }> = []): ReturnType<TapsmithGrpcClient['stopNetworkCapture']> {
    return this.call('snapshotNetworkCapture', { requestId: requestId(), knownBodies, incrementalBodies: true }, 10_000);
  }

  // ── Video Recording (PILOT-114) ──

  async startVideoRecording(options?: { size?: { width: number; height: number } }): Promise<ActionResponse> {
    return this.call<ActionResponse>('startVideoRecording', {
      requestId: requestId(),
      sizeWidth: options?.size?.width ?? 0,
      sizeHeight: options?.size?.height ?? 0,
    });
  }

  async stopVideoRecording(): Promise<StopVideoRecordingResponse> {
    // Stopping a recording can take several seconds while ffmpeg / simctl
    // flushes the MOOV atom and adb pulls the file off the device. Keep
    // the deadline generous so we don't surface spurious DEADLINE_EXCEEDED
    // errors during teardown of legitimately-large recordings.
    // bypassAbort: a stopped run must still stop its recorder, or the
    // orphan blocks video for every later run until the daemon restarts
    // (PILOT-235). Post-abort the deadline is clamped instead.
    return this.call<StopVideoRecordingResponse>('stopVideoRecording', {
      requestId: requestId(),
    }, 60_000, { bypassAbort: true });
  }

  // ── Physical iOS device network profile (PILOT-185) ──

  async generateIosNetworkProfile(args: {
    udid: string
    ssid?: string
    deviceName?: string
  }): Promise<{
    success: boolean
    errorMessage: string
    profilePath: string
    hostIp: string
    port: number
    ssid: string
  }> {
    return this.call('generateIosNetworkProfile', {
      requestId: requestId(),
      udid: args.udid,
      ssid: args.ssid ?? '',
      deviceName: args.deviceName ?? '',
    });
  }

  // ── App State Snapshot (PILOT-115) ──

  async saveAppState(packageName: string, path: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('saveAppState', {
      requestId: requestId(),
      packageName,
      path,
    }, 300_000);
  }

  async restoreAppState(packageName: string, path: string): Promise<ActionResponse> {
    return this.call<ActionResponse>('restoreAppState', {
      requestId: requestId(),
      packageName,
      path,
    }, 300_000);
  }

  async getLogcat(packageName: string, sinceMs?: number, untilMs?: number): Promise<GetLogcatResponse> {
    return this.call<GetLogcatResponse>('getLogcat', {
      requestId: requestId(),
      packageName,
      sinceMs: sinceMs ?? 0,
      untilMs: untilMs ?? 0,
    });
  }

  // ── Device Log Streaming (PILOT-193) ──

  /**
   * Open a server-side streaming RPC for device log streaming.
   * Cancel the returned stream to stop.
   * @internal
   */
  deviceLogStream(packageName: string): grpc.ClientReadableStream<DeviceLogEntry> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic RPC dispatch on proto-loaded client
    return (this.client as any).streamDeviceLogs({
      requestId: requestId(),
      packageName,
    }) as grpc.ClientReadableStream<DeviceLogEntry>;
  }

  /**
   * Open a server-side streaming RPC for daemon log streaming.
   * Cancel the returned stream to stop.
   * @internal
   */
  daemonLogStream(): grpc.ClientReadableStream<DaemonLogEntry> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic RPC dispatch on proto-loaded client
    return (this.client as any).streamDaemonLogs({
      requestId: requestId(),
    }) as grpc.ClientReadableStream<DaemonLogEntry>;
  }

  // ── Network Route Interception ──

  /**
   * Open a bidirectional streaming RPC for network route interception.
   * Returns a duplex stream for sending/receiving route messages.
   * @internal
   */
  networkRouteStream(): grpc.ClientDuplexStream<unknown, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic RPC dispatch on proto-loaded client
    return (this.client as any).networkRoute() as grpc.ClientDuplexStream<unknown, unknown>;
  }

  // ── WebView Testing (PILOT-116) ──

  async listWebViews(deadlineMs?: number): Promise<ListWebViewsResponse> {
    return this.call<ListWebViewsResponse>('listWebViews', {
      requestId: requestId(),
    }, deadlineMs);
  }

  async forwardWebViewPort(socketName: string, deadlineMs?: number): Promise<ForwardWebViewPortResponse> {
    return this.call<ForwardWebViewPortResponse>('forwardWebViewPort', {
      requestId: requestId(),
      socketName,
    }, deadlineMs);
  }

  async closeWebViewPort(localPort: number, deadlineMs?: number): Promise<ActionResponse> {
    return this.call<ActionResponse>('closeWebViewPort', {
      requestId: requestId(),
      localPort,
    }, deadlineMs);
  }

  // ── Lifecycle ──

  close(): void {
    this.client.close();
  }

  /**
   * Wait until the daemon is reachable (up to `timeoutMs`).
   * Resolves `true` if connected, `false` on timeout.
   */
  async waitForReady(timeoutMs: number = 5000): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const deadline = Date.now() + timeoutMs;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- waitForReady is on grpc.Client but not in the TS type surface
      (this.client as any).waitForReady(deadline, (err: Error | null) => {
        resolve(!err);
      });
    });
  }
}
