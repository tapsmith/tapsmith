/**
 * Device — the primary user-facing API for interacting with a mobile device.
 *
 * All methods accept a Selector and delegate to the Rust daemon via gRPC.
 * Auto-waiting is handled daemon-side; the SDK just passes the configured
 * timeout.
 */

import {
  type Selector,
  type RoleLocatorOptions,
  _text,
  _textContains,
  _role,
  _contentDesc,
  _hint,
  _testId,
  _label,
} from './selectors.js';
import * as grpc from '@grpc/grpc-js';
import {
  TapsmithGrpcClient,
  type ActionResponse,
  type ScreenshotResponse,
  type LaunchAppOptions,
  type OpenDeepLinkOptions,
  type AppState,
  type Orientation,
  type ColorScheme,
  type DeviceLogEntry,
  type CaptureTraceStateResponse,
  type DaemonLogEntry, type ResetAppRequestOptions, type ResetAppResponse } from './grpc-client.js';
import * as nodePath from 'node:path';
import { ElementHandle, locatorOptionsToSelector, type LocatorOptions } from './element-handle.js';
import { LocatorScope } from './locator-scope.js';
import type { DeviceKey, SwipeDirection } from './input-names.js';
import type { Role } from './roles.js';
import { withActionProgress } from './action-progress.js';
import { DEFAULT_APP_RESET_COLD_EVERY, reduceMotionFlag, type TapsmithConfig } from './config.js';
import { Tracing } from './trace/tracing.js';
import { type TraceCollector, getActiveTraceCollector, extractStack } from './trace/trace-collector.js';
import type { ActionCategory, ConsoleLevel, NetworkCaptureRoute } from './trace/types.js';
import { tracedAction, type TracedActionExtra } from './trace/traced-action.js';
import { appResetModeFromWire } from './grpc-client.js';
import { fencedRejection, isCurrentAttemptClosed, TestEndedError } from './attempt-fence.js';
import {
  NetworkRouteManager,
  type TapsmithRequest,
  type Route,
  type NetworkResponseEventData,
  matchUrlPattern,
  currentRouteScope,
} from './network.js';
import { WebViewHandle } from './webview-handle.js';
import { noteActionWarning } from './action-warnings.js';
import { httpsPassthroughRouteWarning, routeMayMatchHttps } from './https-passthrough-notice.js';
import { hierarchyShowsAppWebView } from './trace-viewer/components/hierarchy-utils.js';
import type { WebKitInspectorClient } from './webkit-inspector.js';
import type { Platform } from './config.js';
import { apnsPayload, fcmExtras, pushDetail, validatePush, type PushNotification } from './push.js';
import { randomUUID } from 'node:crypto';

type CaptureTraceStateOptions = {
  screenshot?: boolean;
  hierarchy?: boolean;
  elementSelector?: Selector;
};

const WEBVIEW_RPC_TIMEOUT_MS = 5_000;
const WEBVIEW_RETRY_INTERVAL_MS = 500;
/** Quick liveness probe (`1`) for a freshly connected WebView page — a dead
 * webinspectord target accepts the connection but never answers evaluates. */
const WEBVIEW_PAGE_PROBE_TIMEOUT_MS = 3_000;
const WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS = 5_000;
const WEBVIEW_CONNECT_LOG_LIMIT = 80;
/** A connect step that fails this close to the overall deadline was cut short
 * by it, and says nothing new about why the connection never came up. */
const WEBVIEW_DEADLINE_SLACK_MS = 100;
/** Bound on reading an iOS simulator app's process ids (`simctl spawn … launchctl list`). */
const WEBVIEW_PID_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * What to enable for an iOS WebView to be inspectable, per framework. Shown
 * only when no page of the app was found at all.
 */
const IOS_INSPECTABLE_HINT =
  'Make sure the WebView is inspectable: isInspectable = true on the WKWebView (iOS 16.4+); ' +
  'webviewDebuggingEnabled={true} with react-native-webview; setInspectable(true) with webview_flutter; ' +
  'Capacitor makes Debug builds inspectable (ios.webContentsDebuggingEnabled).';

/** The Android counterpart of IOS_INSPECTABLE_HINT. */
const ANDROID_DEBUGGABLE_HINT =
  'Make sure the app has a visible WebView with debugging enabled: WebView.setWebContentsDebuggingEnabled(true); ' +
  'webviewDebuggingEnabled={true} with react-native-webview; AndroidWebViewController.enableDebugging(true) with webview_flutter; ' +
  'Capacitor enables it in Debug builds (android.webContentsDebuggingEnabled).';

/** The last real failure of a WebView connect loop, which its timeout error reports. */
class WebViewConnectFailure {
  phase: string;
  error = '';

  constructor(private readonly _deadline: number, phase: string) {
    this.phase = phase;
  }

  /**
   * Record `error`, met while `phase`, and return it. A failure at the very
   * end of the budget is an attempt the deadline cut short: it keeps the
   * failure recorded before it, which explains why the connection never came
   * up, instead of reporting a second, shorter timeout.
   */
  note(phase: string, error: string): string {
    if (!this.error || remainingMs(this._deadline) > WEBVIEW_DEADLINE_SLACK_MS) {
      this.phase = phase;
      this.error = error;
    }
    return error;
  }
}

interface InspectorTarget {
  appId: string;
  bundleId: string;
  name: string;
  pages: unknown[];
}

/**
 * Whether webinspectord lists `target` without a bundle identifier. An app
 * built with CODE_SIGNING_ALLOWED=NO has none: the inspector names it
 * `process-<executable>` (or leaves the key out).
 */
function isBundlelessTarget(target: InspectorTarget): boolean {
  return !target.bundleId || target.bundleId.startsWith('process-');
}

function describeInspectorTarget(target: InspectorTarget): string {
  const pages = target.pages.length === 1 ? '1 page' : `${target.pages.length} pages`;
  return `${target.bundleId || target.name || target.appId} (pid ${inspectorAppPid(target.appId)}, ${pages})`;
}

// ─── Pending network waiters (PILOT-543) ───

/**
 * @internal — One successful `route()` call, as the runner's unfired-route
 * warning reads it.
 */
export interface RouteRegistrationRecord {
  /** The pattern as the trace shows it. */
  pattern: string;
  /** When the route took effect (host clock, like captured entries' start times). */
  registeredAtMs: number;
  matches: (url: string) => boolean;
}

/** A waitForRequest/waitForResponse still waiting, and how to end it early. */
interface PendingWaiter {
  readonly seq: number;
  cancel(): void;
}

/** Process-wide creation counter, so a mark taken by the runner orders waiters on every device. */
let waiterSeq = 0;

/**
 * @internal — A mark for {@link Device._cancelPendingWaiters}: waiters created
 * after it are the ones a test attempt that starts now owns.
 */
export function pendingWaiterMark(): number {
  return waiterSeq;
}

type WebViewInfo = Awaited<ReturnType<TapsmithGrpcClient['listWebViews']>>['webviews'][number];

function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

async function sleepUpTo(ms: number, deadline: number): Promise<void> {
  const timeout = Math.min(ms, remainingMs(deadline));
  if (timeout <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, timeout));
}

async function withDeadline<T>(promise: Promise<T>, deadline: number, label: string): Promise<T> {
  // Handled first: the call is already under way, and a deadline that has
  // passed must not leave its rejection unhandled (fatal in the UI server).
  promise.catch(() => undefined);
  const timeoutMs = remainingMs(deadline);
  if (timeoutMs <= 0) {
    throw new Error(`${label} timed out`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function appendWebViewConnectLog(log: string[] | undefined, message: string): void {
  if (!log) return;
  if (log.length < WEBVIEW_CONNECT_LOG_LIMIT) {
    log.push(message);
  } else if (log.length === WEBVIEW_CONNECT_LOG_LIMIT) {
    log.push('Further WebView connection logs omitted');
  }
}

function webViewMatchesPackage(webview: WebViewInfo, packageName: string): boolean {
  return webview.packageName === packageName || webview.packageName.startsWith(`${packageName}:`);
}

function describeWebView(webview: WebViewInfo): string {
  const packageName = webview.packageName || 'unknown package';
  const pid = webview.pid ? `pid ${webview.pid}` : 'unknown pid';
  return `${webview.socketName} (${pid}, ${packageName})`;
}

/** WIRApplicationIdentifierKey is "PID:<n>" — extract n for newest-first ordering. */
function inspectorAppPid(appId: string): number {
  const match = /(\d+)/.exec(appId);
  return match ? Number(match[1]) : -1;
}

// ─── Types for device-level actions ───

/** Options for `device.swipe()`. */
export interface SwipeOptions {
  /** Swipe speed in pixels/second. Default `2000`. */
  speed?: number;
  /** Fraction of the screen to swipe across, 0–1. Default `0.6`. */
  distance?: number;
  /** Per-action timeout. Defaults to the device default. */
  timeoutMs?: number;
}


/** Warnings a successful StartAgent carried, printed once per process. */
const _printedStartAgentWarnings = new Set<string>();

function warnStartAgentOnce(message: string): void {
  if (_printedStartAgentWarnings.has(message)) return;
  _printedStartAgentWarnings.add(message);
  console.warn(`[tapsmith] ${message}`);
}

/** Whether a link is a dev client's own "open this server" link, not the app's. */
function isDevClientLink(uri: string): boolean {
  return /:\/\/expo-development-client\//.test(uri) || /[?&]__expo_url=/.test(uri);
}

/**
 * The device under test: the `device` fixture every test receives.
 * Locators come from its `getBy*()` methods and auto-wait when acted on;
 * the device-level actions here (keys, swipes, app control) act at once,
 * without waiting for an element. Each has its own deadline, which is not
 * the config's `timeout` unless its doc says so.
 */
export class Device {
  /** @internal */
  readonly _client: TapsmithGrpcClient;
  private _defaultTimeoutMs: number;
  private _appResetColdEvery: number;
  private readonly defaultPackageName?: string;
  /** @internal */
  readonly _platform: Platform;
  /** @internal — Simulator UDID for iOS WebView connections. */
  readonly _simulatorUdid?: string;
  /** @internal — Serial of the explicitly selected device (for iOS simulators
   * this is the UDID). Set by setDevice(); preferred over `_simulatorUdid`
   * (usually a device NAME from config) for inspector-socket discovery. */
  private _deviceSerial?: string;

  /** Programmatic tracing API. */
  readonly tracing: Tracing;

  /**
   * @internal — Group name of this device in a multi-device test (`alice`,
   * `device-2`). Stamped as `deviceId` on every trace event it produces so a
   * shared trace can tell the devices apart. Unset for single-device runs.
   */
  _traceDeviceId?: string;

  /** @internal — Cached device info from the daemon (model, osVersion, etc.). */
  _cachedDeviceInfo: { model?: string; osVersion?: string; isEmulator?: boolean } | null = null;

  /** @internal — Network route manager (lazily created). */
  _routeManager: NetworkRouteManager | null = null;
  private _networkCaptureActive = false;
  /**
   * Whether network capture was ever started this session. The runner keeps
   * the proxy alive across files (stable port for warm-reset-persisted apps),
   * so `close()` is the point that releases it — but only when capture was
   * actually used, to avoid a wasted teardown RPC on non-network runs.
   */
  private _networkCaptureEverStarted = false;
  private _networkCaptureError: string | undefined;
  /** Successful `route()` calls since the runner last took the count. */
  private _routeRegistrations = 0;
  /**
   * The same calls' patterns and when each took effect, for the runner's
   * unfired-route warning.
   */
  private _routeRegistrationLog: RouteRegistrationRecord[] = [];
  /**
   * The runner's starter for network capture on demand: a
   * route(), waitForRequest() or waitForResponse() made while capture is not
   * running calls it, so mocking needs no config. Null outside a test file.
   */
  private _onDemandCapture: (() => Promise<void>) | null = null;
  /** Whether a capture start was tried since the last arm (one try per arm). */
  private _onDemandTried = false;
  /** The on-demand start in flight, shared by concurrent callers. */
  private _onDemandStart: Promise<void> | null = null;
  /** The proxy came up through an on-demand start since the runner last asked. */
  private _proxyStartedOnDemand = false;
  /** Whether the session-start proxy start was already tried. */
  private _sessionNetworkStartTried = false;
  /**
   * @internal — The proxy came up through the runner's start at a file, after
   * the app had been launched without it, so connections the app opened
   * before may bypass it (a reason the runner gives for unfired routes).
   * Cleared once the app's process is recreated behind the proxy.
   */
  _proxyStartedAfterLaunch = false;
  /**
   * @internal — The app was launched with the proxy already up: the session
   * that launched the app this Device adopted started it first, or this
   * Device recreated the app's process while its proxy ran. A later start at
   * a file is then not a late one.
   */
  _launchedBehindProxy = false;
  /** waitForRequest/waitForResponse calls still waiting. */
  private readonly _pendingWaiters = new Set<PendingWaiter>();
  /**
   * @internal — How the last successful capture start routed this device's
   * traffic (recorded per device in trace metadata). Undefined when capture
   * is not running or the daemon predates route reporting.
   */
  _networkCaptureRoute: NetworkCaptureRoute | undefined;
  /**
   * @internal — The last successful capture start passed this device's HTTPS
   * through uncaptured: the device does not trust Tapsmith's CA (an iOS
   * simulator whose CA install failed, an Android Play image). Recorded in
   * trace metadata and named by network waiters that time out.
   */
  _networkHttpsPassthrough = false;
  /** Set by the runner on retry attempts — see _setForceColdDeepLinks. */
  private _forceColdDeepLinks = false;
  /**
   * @internal — Set by the device session: after this device launches the
   * session's app, bring an Expo development build from its dev launcher (or
   * dev menu) to the app, as the session's own launches do.
   */
  _afterAppLaunch?: (packageName: string) => Promise<unknown>;
  /**
   * @internal — The same, after a deep link, which may have started the app
   * (a stopped one, or an iOS cold delivery). True when it had to load the app again, which drops the link.
   */
  _afterOpenLink?: () => Promise<boolean>;
  /**
   * @internal — Launches the session layer has in flight. Its launches run
   * their own readiness checks (which connect a dev client), so the hook
   * above is for a test's own calls only.
   */
  _sessionLaunches?: number;

  /** @internal — Active WebView handle, if in WebView context. */
  _activeWebView: WebViewHandle | null = null;

  /** @internal — Cached WebView handle kept alive across native()/webview() switches. */
  private _cachedWebView: WebViewHandle | null = null;
  private _webviewGeneration = 0;

  /** @internal — Active device log stream. */
  private _logStream: grpc.ClientReadableStream<DeviceLogEntry> | null = null;
  private _logStreamCollector: TraceCollector | null = null;
  private _daemonLogStream: grpc.ClientReadableStream<DaemonLogEntry> | null = null;
  private _daemonLogStreamCollector: TraceCollector | null = null;

  private _typingDelayMs: number;
  private _doubleTapIntervalMs: number;
  /** The config's `reducedMotion`, sent with every device selection. */
  private _reducedMotion: TapsmithConfig['reducedMotion'];
  /**
   * The config's Android `activity`, sent with every agent start so the
   * daemon launches it on every path: resets, restarts and recovery
   * relaunches, not only the session's first launch.
   */
  private _launchActivity: string;

  constructor(client: TapsmithGrpcClient, config?: Partial<Pick<TapsmithConfig, 'timeout' | 'package' | 'platform' | 'simulator' | 'typingDelay' | 'doubleTapInterval' | 'appResetColdEvery' | 'reducedMotion' | 'activity'>>) {
    this._client = client;
    this._reducedMotion = config?.reducedMotion;
    this._launchActivity = config?.activity ?? '';
    this._defaultTimeoutMs = config?.timeout ?? 30_000;
    this._appResetColdEvery = config?.appResetColdEvery ?? DEFAULT_APP_RESET_COLD_EVERY;
    this._typingDelayMs = config?.typingDelay ?? 0;
    this._doubleTapIntervalMs = config?.doubleTapInterval ?? 0;
    this.defaultPackageName = config?.package;
    this._platform = config?.platform ?? 'android';
    this._simulatorUdid = config?.simulator;
    this.tracing = new Tracing(
      () => this._takeScreenshotBuffer(),
      () => this._captureHierarchy(),
    );
  }

  /**
   * The platform this device is running — `'android'` or `'ios'`. Useful for
   * branching on platform-specific behaviour in tests (e.g. soft-keyboard
   * handling or native dialog labels).
   */
  get platform(): Platform {
    return this._platform;
  }

  private _ensureRouteManager(): NetworkRouteManager {
    if (!this._routeManager) {
      this._routeManager = new NetworkRouteManager(this._client);
    }
    return this._routeManager;
  }

  /**
   * @internal — Get the current default timeout. Used by the runner for test.use().
   * Not safe for concurrent use — relies on the runner's one-device-per-worker model.
   */
  _getDefaultTimeout(): number {
    return this._defaultTimeoutMs;
  }

  /** @internal — Override the default timeout. Used by the runner for test.use(). */
  _setDefaultTimeout(timeoutMs: number): void {
    this._defaultTimeoutMs = timeoutMs;
  }

  /** @internal */
  _getAppResetColdEvery(): number {
    return this._appResetColdEvery;
  }

  /**
   * @internal — the runner applies a scope's `test.use({ appResetColdEvery })`
   * here so explicit `device.resetApp()` calls inside that scope honour it
   * like the runner's own resets do.
   */
  _setAppResetColdEvery(n: number): void {
    this._appResetColdEvery = n;
  }

  /**
   * @internal — take the run settings the constructor read from a config
   * that changed since (a UI-mode config reload), as a new device would.
   */
  _applyConfigSettings(config: Partial<Pick<TapsmithConfig, 'timeout' | 'typingDelay' | 'doubleTapInterval' | 'appResetColdEvery'>>): void {
    this._defaultTimeoutMs = config.timeout ?? 30_000;
    this._appResetColdEvery = config.appResetColdEvery ?? DEFAULT_APP_RESET_COLD_EVERY;
    this._typingDelayMs = config.typingDelay ?? 0;
    this._doubleTapIntervalMs = config.doubleTapInterval ?? 0;
  }

  /** @internal — Get the active trace collector, if any. */
  private get _traceCollector(): TraceCollector | null {
    return this.tracing._currentCollector ?? getActiveTraceCollector();
  }

  /**
   * @internal — A screenshot for the trace. Rejects with the daemon's reason when the
   * device could not take one, so the trace can say why it has no images;
   * resolves `undefined` when the daemon could not be asked at all.
   */
  private async _takeScreenshotBuffer(): Promise<Buffer | undefined> {
    let res: ScreenshotResponse;
    try {
      res = await this._client.takeScreenshot();
    } catch {
      return undefined;
    }
    if (!res.success) throw new Error(res.errorMessage || 'the device returned no screenshot');
    return res.data;
  }

  /**
   * @internal — The live WebView connection this Device already holds (the
   * test session's active one, else the inspection one UI mode's picker
   * keeps), or null. Never connects: UI mode's live locators use it only
   * once the picker's connection is up, so the page never gets a second
   * inspector session.
   */
  _connectedWebView(): WebViewHandle | null {
    if (this._activeWebView) return this._activeWebView;
    return this._cachedWebView?._isAlive() ? this._cachedWebView : null;
  }

  /**
   * @internal — Best-effort WebView DOM dump for the UI-mode live element
   * picker, so picking inside a WebView suggests `webview.*` locators even
   * when no test session has called `device.webview()`. Untraced (no
   * collector events) and leaves `_activeWebView` untouched; the underlying
   * connection is cached, so repeated polls are cheap.
   *
   * Returns `undefined` when the hierarchy shows no WebView on screen
   * (cheap check, safe to call every poll) and `null` when a WebView is
   * present but connecting/dumping failed (callers should back off — the
   * connect attempt spins until the configured timeout).
   */
  async _dumpWebViewDomForInspection(hierarchyXml: string): Promise<string | null | undefined> {
    // An in-app browser's page is not the app's to connect to (PILOT-1384).
    if (!hierarchyShowsAppWebView(hierarchyXml)) return undefined;
    // _establishWebView (unlike _connectWebView) never writes _activeWebView,
    // so a poll cannot clobber a handle a concurrent test session activated.
    // Captured outside attempt() so the connected handle stays disposable even
    // if something between connect and dump throws — disposal must not depend
    // on _dumpDomHierarchy's (current) never-throws contract.
    let activeHandle: WebViewHandle | undefined;
    const attempt = async (): Promise<string | undefined> => {
      const handle = await this._establishWebView();
      activeHandle = handle;
      return handle._dumpDomHierarchy();
    };
    // Dispose a connection whose dump failed: it can be "alive" (socket open)
    // yet bound to a page that no longer exists — e.g. the WebView remounted
    // when the user navigated away and back. Never close a handle a test
    // session is actively using.
    const dispose = () => {
      const handle = activeHandle;
      activeHandle = undefined;
      if (handle && this._activeWebView !== handle && this._cachedWebView === handle) {
        this._cachedWebView = null;
        handle.close().catch(() => {});
        return true;
      }
      return false;
    };
    const debug = (msg: string) => {
      if (process.env.TAPSMITH_DEBUG_WEBVIEW) console.error(`[webview-inspect] ${msg}`);
    };
    try {
      const dom = await attempt();
      if (dom !== undefined) return dom;
      debug('first dump returned undefined');
    } catch (err) {
      debug(`first attempt threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!dispose()) return null;
    debug('disposed stale handle; retrying with a fresh connect');
    // The first attempt likely reused a stale cached connection — retry once
    // with a fresh connect (which probes pages) before reporting failure.
    try {
      const dom = await attempt();
      if (dom !== undefined) return dom;
      debug('second dump returned undefined');
    } catch (err) {
      debug(`second attempt threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    dispose();
    return null;
  }

  private async _appendActiveWebViewDom(xml: string | undefined): Promise<string | undefined> {
    if (!xml || !this._activeWebView) return xml;
    try {
      const webviewDom = await this._activeWebView._dumpDomHierarchy();
      if (webviewDom) {
        const lastClose = xml.lastIndexOf('</');
        if (lastClose !== -1) {
          return xml.slice(0, lastClose) + webviewDom + '\n' + xml.slice(lastClose);
        }
      }
    } catch { /* best-effort */ }
    return xml;
  }

  /** @internal — Capture the view hierarchy XML, including WebView DOM when active. */
  private async _captureHierarchy(): Promise<string | undefined> {
    try {
      const res = await this._client.getUiHierarchy();
      return await this._appendActiveWebViewDom(res.hierarchyXml || undefined);
    } catch {
      return undefined;
    }
  }

  /** @internal — Capture batched trace state, preserving WebView DOM hierarchy enrichment. */
  private async _captureTraceState(options: CaptureTraceStateOptions): Promise<CaptureTraceStateResponse> {
    const res = await this._client.captureTraceState(options);
    if (options.hierarchy && res.hierarchyXml) {
      return {
        ...res,
        hierarchyXml: await this._appendActiveWebViewDom(res.hierarchyXml) ?? res.hierarchyXml,
      };
    }
    return res;
  }

  /** @internal — Run an action RPC and throw on failure. */
  /**
   * @internal — Wrap an action with trace recording (before/after screenshots + hierarchy).
   */
  private async _tracedAction(
    action: string,
    category: ActionCategory,
    selector: Selector | undefined,
    fn: () => Promise<ActionResponse>,
    fallbackMsg: string,
    extra?: TracedActionExtra,
  ): Promise<void> {
    const collector = this._traceCollector;
    const ctx = collector ? {
      collector,
      deviceId: this._traceDeviceId,
      takeScreenshot: () => this._takeScreenshotBuffer(),
      captureHierarchy: () => this._captureHierarchy(),
      findElement: (sel: Selector, timeout: number) => this._client.findElement(sel, timeout),
      ...(this._platform === 'ios' ? {
        captureTraceState: (opts: CaptureTraceStateOptions) => this._captureTraceState(opts),
      } : {}),
    } : undefined;
    return tracedAction(ctx, action, category, selector, fn, fallbackMsg, extra);
  }

  // ── Locators (Playwright-style getBy* methods) ──

  /**
   * Locate an element by visible text. Case-insensitive substring match by
   * default, as in Playwright; pass `{ exact: true }` for a
   * case-sensitive, whole-text match, or a RegExp to test the element's
   * text with.
   */
  getByText(text: string | RegExp, options?: { exact?: boolean }): ElementHandle {
    return this._handle(options?.exact ? _text(text) : _textContains(text));
  }

  /**
   * Locate an element by accessibility role, optionally filtering by name or
   * state. `role` is a native role name or a React Native alias (`header`,
   * `slider`, `search`, `radio`), case-insensitive; an unknown role throws at
   * once with the supported list. Lazy: nothing is looked up until an action
   * or assertion runs, and those auto-wait.
   */
  getByRole(role: Role | (string & {}), options?: RoleLocatorOptions): ElementHandle {
    return this._handle(_role(role, options));
  }

  /**
   * Locate an element by its accessibility description (Android
   * `contentDescription`, iOS `accessibilityLabel`).
   */
  getByDescription(text: string): ElementHandle {
    return this._handle(_contentDesc(text));
  }

  /** Locate an element by placeholder text (Android hint, iOS placeholder). */
  getByPlaceholder(text: string): ElementHandle {
    return this._handle(_hint(text));
  }

  /** Locate an element by its test ID. */
  getByTestId(testId: string): ElementHandle {
    return this._handle(_testId(testId));
  }

  /**
   * Locate an input element by its associated label text. Finds form controls
   * (text fields, checkboxes, switches, etc.) whose accessible name is derived
   * from a nearby label.
   *
   * - Android: follows `labelFor`/`labeledBy` relationships, or matches inputs
   *   whose `contentDescription` equals the label text.
   * - iOS: matches input elements whose `accessibilityLabel` equals the text.
   *
   * A RegExp is tested against the label text instead.
   */
  getByLabel(text: string | RegExp): ElementHandle {
    return this._handle(_label(text));
  }

  /**
   * Escape hatch: locate an element by native id, xpath, or class name.
   * Prefer accessible getters (`getByRole`, `getByText`, `getByDescription`)
   * when possible.
   */
  locator(options: LocatorOptions): ElementHandle {
    return this._handle(locatorOptionsToSelector(options));
  }

  /**
   * Locators for the system's alert over the app, such as a permission
   * prompt: `device.systemAlert().getByRole("button", { name: "Allow",
   * exact: true }).tap()` answers it on iOS and Android alike.
   *
   * - **iOS** (simulator and device): SpringBoard's frontmost alert — a
   *   permission prompt ("… Would Like to Send You Notifications"), an
   *   "Open in “App”?" confirmation. The app's own locators cannot see it.
   * - **Android**: a dialog window of another package over the app, other
   *   than System UI's — the permission controller's runtime permission
   *   dialog, a system error dialog. (The device's own locators match these
   *   too on Android.)
   *
   * The app's own alerts (a React Native `Alert.alert`, a `UIAlertController`,
   * an `AlertDialog`) are the app's, not the system's: use the device's
   * locators for them. Locators built here auto-wait like any other, so
   * `expect(device.systemAlert().getByText(/Notifications/)).toBeVisible()`
   * waits for the alert, and `isVisible()` checks whether one is up now. On
   * iOS a system alert's elements can be tapped and read; other actions on
   * them (typing, swipes, long presses) are refused.
   */
  systemAlert(): LocatorScope {
    return new LocatorScope((selector) => this._handle(selector), 'systemAlert');
  }

  /**
   * Locators for the system's notifications: a banner on screen now, and
   * the notification list once it is open ({@link openNotifications}).
   * `await device.notifications().getByText("New message from Ada").tap()`
   * taps a notification on iOS and Android alike.
   *
   * - **iOS** (simulator and device): SpringBoard's notification banners and
   *   Notification Center. The app's own locators cannot see them.
   * - **Android**: System UI's heads-up notifications and the notification
   *   shade. The app's own locators do not match a heads-up notification;
   *   they do match the shade once it is pulled down.
   *
   * Locators built here auto-wait like any other, so
   * `expect(device.notifications().getByText("Order shipped")).toBeVisible()`
   * waits for the banner. An iOS banner goes away after about 5 seconds:
   * tap it straight after waiting for it, or open Notification Center to
   * find one that has gone. On iOS a notification's elements can be tapped
   * and read; other actions on them (typing, swipes, long presses) are
   * refused.
   */
  notifications(): LocatorScope {
    return new LocatorScope((selector) => this._handle(selector), 'notifications');
  }

  /** @internal */
  private _handle(selector: Selector): ElementHandle {
    const traceCapture = this._traceCollector ? {
      collector: this._traceCollector,
      deviceId: this._traceDeviceId,
      takeScreenshot: () => this._takeScreenshotBuffer(),
      captureHierarchy: () => this._captureHierarchy(),
      ...(this._platform === 'ios' ? {
        captureTraceState: (opts: CaptureTraceStateOptions) => this._captureTraceState(opts),
      } : {}),
    } : undefined;
    return new ElementHandle(this._client, selector, this._defaultTimeoutMs, {
      traceCapture,
      typingDelay: this._typingDelayMs,
      doubleTapInterval: this._doubleTapIntervalMs,
      platform: this._platform,
    });
  }

  // ── Device-level actions ──

  /**
   * Swipe across the screen in `direction` (the way the finger moves, so
   * `"up"` reveals what is below). Not tied to an element, so no element is
   * waited for; iOS first gives the app's UIKit animations (an alert being
   * dismissed) up to a second to end, as a tap does, and on Android it
   * returns once any scroll it started has settled. `options.timeoutMs`
   * bounds the gesture (default: the device timeout).
   */
  async swipe(direction: SwipeDirection | (string & {}), options?: SwipeOptions): Promise<void> {
    return this._tracedAction('swipe', 'swipe', undefined,
      () => this._client.swipe(direction, { ...options, timeoutMs: options?.timeoutMs ?? this._defaultTimeoutMs }),
      'Swipe failed');
  }

  /**
   * Press a device key by name (`"ENTER"`, `"HOME"`, `"BACK"`, …),
   * case-insensitive. Android also takes a numeric key code, iOS a single
   * character to type; a name the platform does not support throws. Does not
   * wait for anything first, except iOS `BACK` (see `pressBack()`).
   */
  async pressKey(key: DeviceKey | (string & {})): Promise<void> {
    return this._tracedAction('pressKey', 'press-key', undefined,
      () => this._client.pressKey(key), 'Press key failed');
  }

  /**
   * Go back: `pressKey("BACK")`. Android presses the back button; iOS taps
   * the navigation stack's own back button, and throws on a screen without
   * one. Before each screen read, iOS gives the app's UIKit animations (an
   * alert being dismissed) up to a second to end; it reads the screen anyway
   * if they have not, or if the app cannot report them.
   */
  async pressBack(): Promise<void> {
    return this.pressKey('BACK');
  }

  /**
   * Tap at raw screen coordinates (logical points). Prefer selector-based
   * `tap()` in tests; this is for coordinate-driven interaction.
   */
  async tapXY(x: number, y: number): Promise<void> {
    return this._tracedAction('tapXY', 'tap', undefined,
      () => this._client.tapXY(x, y), 'Coordinate tap failed');
  }

  /** Long-press at raw screen coordinates (logical points). */
  async longPressXY(x: number, y: number, options?: { duration?: number }): Promise<void> {
    return this._tracedAction('longPressXY', 'tap', undefined,
      () => this._client.longPressXY(x, y, options?.duration), 'Coordinate long-press failed');
  }

  /** Drag/swipe from one point to another (logical points). */
  async dragXY(from: { x: number; y: number }, to: { x: number; y: number }, options?: { duration?: number }): Promise<void> {
    return this._tracedAction('dragXY', 'swipe', undefined,
      () => this._client.dragXY(from.x, from.y, to.x, to.y, options?.duration), 'Coordinate drag failed');
  }

  /** Type text into whatever currently has focus. */
  async inputText(text: string): Promise<void> {
    return this._tracedAction('inputText', 'type', undefined,
      () => this._client.inputText(text, this._typingDelayMs), 'Input text failed', { inputValue: text });
  }

  // ── Utilities ──

  /**
   * Capture the whole screen as PNG bytes (`data`). Does not wait for anything
   * first; check `success` and `errorMessage` before using `data`.
   */
  async takeScreenshot(): Promise<ScreenshotResponse> {
    return this._client.takeScreenshot();
  }

  /**
   * Give the app's UI a moment to settle. On Android it waits for the
   * accessibility events to go quiet, up to `timeoutMs` (default: the device
   * timeout); on iOS it waits until two screenshots taken a couple of frames
   * apart match, up to `timeoutMs` or a quarter of a second, whichever is
   * shorter. It does not prove the screen is idle: wait for what you need with
   * an assertion.
   */
  async waitForIdle(timeoutMs?: number): Promise<void> {
    const res = await this._client.waitForIdle(timeoutMs ?? this._defaultTimeoutMs);
    if (!res.success) {
      throw new Error(res.errorMessage || 'Wait for idle timed out');
    }
  }

  /** Install an APK from a host path on the device. Android only. */
  async installApk(apkPath: string): Promise<void> {
    const res = await this._client.installApk(apkPath);
    if (!res.success) {
      throw new Error(res.errorMessage || 'APK install failed');
    }
  }

  /**
   * List the devices the daemon can see: `devices` it can target and, on
   * Android, `unusableDevices` adb lists but cannot use (unauthorized, offline).
   */
  async listDevices() {
    return this._client.listDevices();
  }

  /**
   * Select the device this `Device` drives by serial (an iOS simulator's UDID).
   * The runner does this for you; it does not check other sessions' device
   * claims, so switching devices mid-test is up to the test.
   */
  async setDevice(
    serial: string,
    networkTracingEnabled = false,
    networkHosts: string[] = [],
    passthroughHosts: string[] = [],
  ): Promise<void> {
    const res = await this._client.setDevice(
      serial,
      networkTracingEnabled,
      networkHosts,
      passthroughHosts,
      reduceMotionFlag(this._reducedMotion),
    );
    if (!res.success) {
      throw new Error(res.errorMessage || 'Set device failed');
    }
    // For iOS simulators the serial IS the UDID. WebView inspector-socket
    // discovery must use it: the config `simulator` field is usually a NAME,
    // and resolving by name on a multi-simulator host can land on another
    // worker's simulator — both workers then drive the SAME WebView page,
    // silently corrupting each other's tests (PILOT-288).
    if (this._deviceSerial !== undefined && this._deviceSerial !== serial) {
      // A cached WebView connection belongs to the previous device's
      // inspector socket — drop it rather than serve the wrong device.
      await this._disposeWebViewManager();
    }
    this._deviceSerial = serial;
  }

  /**
   * Start the on-device agent for the app `targetPackage`. The runner does this
   * for you; call it only when driving a `Device` outside the test runner.
   */
  async startAgent(
    targetPackage: string,
    agentApkPath?: string,
    agentTestApkPath?: string,
    iosXctestrunPath?: string,
    iosAppPath?: string,
    networkTracingEnabled = false,
  ): Promise<void> {
    await this._startAgent({
      targetPackage, agentApkPath, agentTestApkPath, iosXctestrunPath, iosAppPath, networkTracingEnabled,
    });
  }

  /**
   * @internal — {@link Device.startAgent} for the session opener: it may ask
   * for the app's data to be wiped before the agent launches it, and learns
   * whether that launch can stand as the session's clean startup launch.
   */
  async _startAgent(opts: {
    targetPackage: string
    agentApkPath?: string
    agentTestApkPath?: string
    iosXctestrunPath?: string
    iosAppPath?: string
    networkTracingEnabled?: boolean
    /** iOS simulators: wipe the app's data before the agent launches it. */
    clearAppDataFirst?: boolean
  }): Promise<{ appLaunchedFresh: boolean }> {
    return withActionProgress('startAgent', opts.targetPackage || undefined, async () => {
      const res = await this._client.startAgent(
        opts.targetPackage,
        opts.agentApkPath,
        opts.agentTestApkPath,
        opts.iosXctestrunPath,
        opts.iosAppPath,
        opts.networkTracingEnabled ?? false,
        opts.clearAppDataFirst ?? false,
        this._launchActivity,
      );
      if (!res.success) {
        throw new Error(res.errorMessage || 'Start agent failed');
      }
      // A successful start can carry a warning for the run, such as a
      // reducedMotion speed-up the daemon could not apply (PILOT-1073).
      if (res.errorMessage) warnStartAgentOnce(res.errorMessage);
      return { appLaunchedFresh: res.appLaunchedFresh === true };
    });
  }

  // ── Device Management (PILOT-10) ──

  private requirePackageName(packageName?: string): string {
    const resolved = packageName ?? this.defaultPackageName;
    if (!resolved) {
      throw new Error(
        'Package name is required. Pass one explicitly or set `package` in your Tapsmith config.',
      );
    }
    return resolved;
  }

  /**
   * Force-stop and relaunch the config's app, keeping its data on disk. Waits
   * for the app's first screen unless `waitForIdle: false`.
   */
  async restartApp(options?: { waitForIdle?: boolean }): Promise<void>;
  /**
   * Force-stop and relaunch the app `packageName`, keeping its data on disk.
   * Waits for the app's first screen unless `waitForIdle: false`.
   */
  async restartApp(packageName: string, options?: { waitForIdle?: boolean }): Promise<void>;
  async restartApp(
    packageOrOptions?: string | { waitForIdle?: boolean },
    maybeOptions?: { waitForIdle?: boolean },
  ): Promise<void> {
    const packageName = typeof packageOrOptions === 'string' ? packageOrOptions : undefined;
    const options = typeof packageOrOptions === 'string' ? maybeOptions : packageOrOptions;
    await this._restartApp(this.requirePackageName(packageName), { waitForIdle: options?.waitForIdle });
  }

  /** @internal — `restartApp()` for the runner, which can skip the trace's before-capture. */
  async _restartApp(packageName: string, options: { waitForIdle?: boolean } & RunnerTraceOptions = {}): Promise<void> {
    await this._disposeWebViewManager();
    await withActionProgress('restartApp', packageName,
      () => this._tracedAction('restartApp', 'device', undefined,
        () => this._client.restartApp(packageName, options.waitForIdle ?? true),
        'Restart app failed',
        { skipBeforeCapture: options.skipTraceCapture }).then(() => this._appProcessRecreated()));
    if (options.waitForIdle !== false && !this._sessionLaunches) await this._afterAppLaunch?.(packageName);
  }

  /**
   * Launch the app `packageName` (the mobile `page.goto()`). Waits for the app's
   * first screen (a screen that keeps animating doesn't hold it) unless
   * `waitForIdle: false`; `clearData` starts it fresh.
   */
  async launchApp(packageName: string, options?: LaunchAppOptions): Promise<void> {
    await withActionProgress('launchApp', packageName,
      () => this._tracedAction('launchApp', 'navigation', undefined,
        () => this._client.launchApp(packageName, options),
        'Launch app failed').then(() => { if (options?.clearData) this._appProcessRecreated(); }));
    if (options?.waitForIdle !== false && !this._sessionLaunches) await this._afterAppLaunch?.(packageName);
  }

  /**
   * Bring the app to a known state — the same reset the runner performs for
   * the declared `appReset` policy, callable mid-test. Runs the daemon's
   * ladder (warm in-app hook → restart → clear, when `fallback` is on) and
   * reports which rung actually ran.
   */
  async resetApp(options: AppResetOptions = {}): Promise<AppResetResult> {
    const pkg = this.requirePackageName();
    const result = await this._resetApp(pkg, options);
    // A reset that relaunched the app lands where a launch does.
    if (result.coldLaunch && !this._sessionLaunches) await this._afterAppLaunch?.(pkg);
    return result;
  }

  /** @internal — runner/preflight entry point with policy inputs. */
  async _resetApp(packageName: string, options: InternalAppResetOptions): Promise<InternalAppResetResult> {
    const mode = options.mode ?? 'warm';
    let response: ResetAppResponse | undefined;
    const request: ResetAppRequestOptions = {
      mode,
      allowFallback: options.fallback ?? true,
      resetDeepLink: options.resetDeepLink,
      // Retry attempts force cold *delivery* of the hook (see
      // _setForceColdDeepLinks). On platforms without cold delivery the
      // daemon delivers warm in place rather than downgrading to a restart,
      // so an explicit resetApp() reports the same modeUsed on every attempt.
      forceCold: (options.forceCold ?? false) || this._forceColdDeepLinks,
      // Mid-test resetApp() calls share the daemon's warm-window state with
      // the runner's resets, so they honour the same `appResetColdEvery`
      // (0 = off) — sending nothing would mean "never bound the window".
      coldEveryNResets: options.coldEveryNResets ?? this._appResetColdEvery,
      waitForIdle: options.waitForIdle,
      targetPath: options.target,
      fallbackToClear: options.fallbackToClear,
      keepAppData: options.keepAppData,
    };
    if (mode !== 'warm') await this._disposeWebViewManager();
    await withActionProgress('resetApp', packageName,
      () => this._tracedAction('resetApp', 'device', undefined,
        async () => {
          response = await this._client.resetApp(packageName, request);
          if (mode === 'warm' && response.success && appResetModeFromWire(response.modeUsed) !== 'warm') {
            // The process was recreated after all — drop cached WebView state.
            await this._disposeWebViewManager();
          }
          // A caller that recovers from a failure itself records the attempt
          // as handled (its detail still says it failed), not as an error.
          return options.recoverable && !response.success ? { ...response, success: true } : response;
        },
        'App reset failed',
        {
          detail: () => (response ? describeAppResetResponse(mode, response, options.target) : undefined),
          skipBeforeCapture: options.skipTraceCapture,
        }));
    if (options.recoverable && !response!.success) {
      throw new Error(response!.errorMessage || 'App reset failed');
    }
    const result: InternalAppResetResult = toAppResetResult(mode, response!);
    if (result.coldLaunch) this._appProcessRecreated();
    if (options.keepAppData) result.keptAppData = response!.success && response!.keptAppData === true;
    return result;
  }

  /**
   * The app's process was stopped or recreated: whatever connections it held
   * are gone, so a proxy that started after it launched no longer misses them.
   */
  private _appProcessRecreated(): void {
    this._proxyStartedAfterLaunch = false;
    if (this._networkProxyRunning) this._launchedBehindProxy = true;
  }

  /**
   * @internal — Whether the app runs behind this device's proxy, for a
   * watch-run or MCP child to hand back to its parent, whose next child
   * adopts the same app. Undefined when this Device never started the proxy,
   * so it cannot tell.
   */
  get _appBehindProxy(): boolean | undefined {
    return this._networkProxyRunning ? this._launchedBehindProxy : undefined;
  }

  /**
   * Open a deep link or app link in the app, warm when possible. Resolves once
   * the link is delivered; on an iOS simulator a warm delivery that does not
   * land in time falls back to a cold relaunch with the URL.
   */
  async openDeepLink(uri: string, options?: OpenDeepLinkOptions): Promise<void> {
    // On retry attempts the runner forces every deep link cold (see
    // _setForceColdDeepLinks); an explicit forceColdLaunch option can only
    // add to that, never override it back to warm.
    // The dev-client link is the session layer's own, and opens a build that
    // was just relaunched: it stays warm, so a route the app was cold-opened
    // with is not dropped with the process.
    const effectiveOptions = this._forceColdDeepLinks && !this._sessionLaunches
      ? { ...options, forceColdLaunch: true }
      : options;
    // Progress-tracked: delivery can legitimately run for minutes when the
    // daemon rides out re-deliveries, a trust prompt, or the black-display
    // reboot escalation — the user should see a heartbeat, and the runner's
    // test timeout excludes tracked slow-action time.
    const deliver = (opts?: OpenDeepLinkOptions): Promise<void> => withActionProgress('openDeepLink', uri,
      () => this._tracedAction('openDeepLink', 'navigation', undefined,
        () => this._client.openDeepLink(uri, opts),
        'Open deep link failed'));
    await deliver(effectiveOptions);
    // A link may have started the app to deliver itself. A development build
    // cannot take an app's own link cold: once it is in the app, again. (That
    // one can go cold too, when it changes nothing on screen.)
    if (!this._sessionLaunches && !isDevClientLink(uri) && await this._afterOpenLink?.()) {
      await deliver(options ? { ...options, forceColdLaunch: false } : undefined);
      await this._afterOpenLink?.();
    }
  }

  /**
   * @internal — When set, every openDeepLink call sends forceColdLaunch,
   * regardless of per-call options. The runner enables this for retry
   * attempts: a cold terminate + relaunch recreates the app's render
   * surface, which is the recovery path for simulators whose display has
   * stopped updating while the a11y tree stays healthy (July 2026 CI
   * finding — warm delivery verifies against the a11y tree and would
   * otherwise carry that broken state into the retry).
   */
  _setForceColdDeepLinks(force: boolean): void {
    this._forceColdDeepLinks = force;
  }

  /**
   * The package name of the app in the foreground. On iOS it is always the
   * configured app's bundle ID, whichever app is in front.
   */
  async currentPackage(): Promise<string> {
    const res = await this._client.getCurrentPackage();
    return res.packageName;
  }

  /** Return the current foreground activity name (e.g. `.MainActivity`). @platform android */
  async currentActivity(): Promise<string> {
    const res = await this._client.getCurrentActivity();
    return res.activity;
  }

  /** Force-stop an app (default: the config's app). Its data is kept. */
  async terminateApp(packageName?: string): Promise<void> {
    const pkg = packageName ?? this.requirePackageName();
    return withActionProgress('terminateApp', pkg,
      () => this._tracedAction('terminateApp', 'device', undefined,
        () => this._client.terminateApp(pkg),
        'Terminate app failed').then(() => this._appProcessRecreated()));
  }

  /**
   * Whether the config's app is `not_installed`, `stopped`, in the
   * `background` or the `foreground`. A snapshot: it does not wait for a
   * state. `timeout` bounds the query.
   */
  async getAppState(options?: { timeout?: number }): Promise<AppState>;
  /**
   * Whether the app `packageName` is `not_installed`, `stopped`, in the
   * `background` or the `foreground`. A snapshot: it does not wait for a
   * state. `timeout` bounds the query.
   */
  async getAppState(packageName: string, options?: { timeout?: number }): Promise<AppState>;
  async getAppState(
    packageOrOptions?: string | { timeout?: number },
    maybeOptions?: { timeout?: number },
  ): Promise<AppState> {
    const packageName = typeof packageOrOptions === 'string' ? packageOrOptions : undefined;
    const options = typeof packageOrOptions === 'string' ? maybeOptions : packageOrOptions;
    const res = await this._client.getAppState(this.requirePackageName(packageName), options?.timeout);
    return res.state as AppState;
  }

  /** Send the app to the background by pressing the home key. */
  async sendToBackground(): Promise<void> {
    return this.pressKey('HOME');
  }

  /**
   * Bring the app to the foreground. On Android this resumes a backgrounded
   * app (or launches it if stopped); on iOS it relaunches the app, so its
   * in-memory state is lost.
   */
  async bringToForeground(packageName: string): Promise<void> {
    return this.launchApp(packageName);
  }

  /**
   * Stop the app and save its persisted data (and, on an iOS simulator, the
   * keychain) to a tar.gz archive at `path` on the host, for `restoreAppState()`.
   * An archive is not portable across devices.
   */
  async saveAppState(packageName: string, path: string): Promise<void> {
    const pkg = this.requirePackageName(packageName);
    return withActionProgress('saveAppState', `${pkg} → ${nodePath.basename(path)}`,
      () => this._tracedAction('saveAppState', 'device', undefined,
        () => this._client.saveAppState(pkg, path),
        'Save app state failed'));
  }

  /**
   * Replace the app's persisted data with an archive `saveAppState()` wrote.
   * The app's data is cleared first; restore on the device that saved it.
   */
  async restoreAppState(packageName: string, path: string): Promise<void> {
    return this._restoreAppState(this.requirePackageName(packageName), path);
  }

  /** @internal — `restoreAppState()` for the runner, which can skip the trace's before-capture. */
  async _restoreAppState(packageName: string, path: string, options: RunnerTraceOptions = {}): Promise<void> {
    return withActionProgress('restoreAppState', `${packageName} → ${nodePath.basename(path)}`,
      () => this._tracedAction('restoreAppState', 'device', undefined,
        () => this._client.restoreAppState(packageName, path),
        'Restore app state failed',
        { skipBeforeCapture: options.skipTraceCapture }));
  }

  /** Clear app data (AsyncStorage, caches, etc.) and stop the app. */
  async clearAppData(packageName: string): Promise<void> {
    return withActionProgress('clearAppData', packageName,
      () => this._tracedAction('clearAppData', 'device', undefined,
        () => this._client.clearAppData(packageName),
        'Clear app data failed').then(() => this._appProcessRecreated()));
  }

  /** Programmatically grant a permission (Android runtime permission; iOS simulator `simctl privacy` service). */
  async grantPermission(packageName: string, permission: string): Promise<void> {
    return this._tracedAction('grantPermission', 'device', undefined,
      () => this._client.grantPermission(packageName, permission),
      'Grant permission failed');
  }

  /** Revoke a previously granted permission (same values and platforms as `grantPermission`). */
  async revokePermission(packageName: string, permission: string): Promise<void> {
    return this._tracedAction('revokePermission', 'device', undefined,
      () => this._client.revokePermission(packageName, permission),
      'Revoke permission failed');
  }

  /** Set the device clipboard's text. */
  async setClipboard(text: string): Promise<void> {
    return this._tracedAction('setClipboard', 'device', undefined,
      () => this._client.setClipboard(text),
      'Set clipboard failed');
  }

  /** Read the device clipboard's text. */
  async getClipboard(): Promise<string> {
    const res = await this._client.getClipboard();
    return res.text;
  }

  /**
   * Rotate the device to `"portrait"` or `"landscape"`. A turn made in a test,
   * its `beforeEach`/`afterEach` hooks or its fixtures is undone after the
   * test, pass or fail; a `beforeAll` or `afterAll` hook's turn is not.
   */
  async setOrientation(orientation: Orientation): Promise<void> {
    return this._tracedAction('setOrientation', 'device', undefined,
      async () => {
        await this._rememberTestOrientation();
        return this._client.setOrientation(orientation);
      },
      'Set orientation failed');
  }

  /**
   * The orientation the device had before the current test first turned it;
   * `null` once read for this test but unreadable. Undefined while the test
   * has not turned it.
   */
  private _orientationBeforeTest: Orientation | null | undefined;

  /**
   * Before a test's first turn, read what the test found: the
   * runner turns the device back after the test, so one that fails in
   * landscape does not leave the next test turned. A suite hook's turn (in a
   * route scope, as `beforeAll` runs) belongs to every test in its scope and
   * is left alone. When the orientation cannot be read, nothing is restored.
   */
  private async _rememberTestOrientation(): Promise<void> {
    if (this._orientationBeforeTest !== undefined || currentRouteScope() !== undefined) return;
    try {
      this._orientationBeforeTest = (await this._client.getOrientation()).orientation as Orientation;
    } catch {
      this._orientationBeforeTest = null;
    }
  }

  /** @internal — Forget a turn made before the current test (the runner, at each attempt's start). */
  _forgetTestOrientation(): void {
    this._orientationBeforeTest = undefined;
  }

  /**
   * @internal — Turn the device back to the orientation the test found it in,
   * if the test turned it (the runner, after each attempt). Once: the next
   * test starts from what it finds.
   */
  async _restoreTestOrientation(): Promise<void> {
    const before = this._orientationBeforeTest;
    this._orientationBeforeTest = undefined;
    if (!before) return;
    const res = await this._client.setOrientation(before, { cleanup: true });
    if (!res.success) throw new Error(res.errorMessage || `Could not turn the device back to ${before}`);
  }

  /** The device's current orientation, `"portrait"` or `"landscape"`. */
  async getOrientation(): Promise<Orientation> {
    const res = await this._client.getOrientation();
    return res.orientation as Orientation;
  }

  /**
   * Whether the soft keyboard is showing right now. Does not wait for a
   * keyboard to open; on iOS, one already sliding onto the screen gets a
   * moment to arrive.
   */
  async isKeyboardShown(): Promise<boolean> {
    const res = await this._client.isKeyboardShown();
    return res.shown;
  }

  /**
   * Dismiss the soft keyboard if it is showing; resolves at once when it is not.
   * On Android it presses BACK, and throws without pressing it if the keyboard
   * or the app stays unresponsive. On iOS it tries each way of dismissing it and
   * throws if the keyboard is still up after all of them.
   */
  async hideKeyboard(): Promise<void> {
    return this._tracedAction('hideKeyboard', 'device', undefined,
      () => this._client.hideKeyboard(),
      'Hide keyboard failed');
  }

  /** Turn the screen on if it is off. Android only: on iOS it does nothing. */
  async wake(): Promise<void> {
    return this._tracedAction('wake', 'device', undefined,
      () => this._client.wakeDevice(),
      'Wake device failed');
  }

  /**
   * Wake the screen and dismiss a lock screen with no PIN or pattern. Android
   * only: on iOS it does nothing.
   */
  async unlock(): Promise<void> {
    return this._tracedAction('unlock', 'device', undefined,
      () => this._client.unlockDevice(),
      'Unlock device failed');
  }

  /** Press the home button. */
  async pressHome(): Promise<void> {
    return this.pressKey('HOME');
  }

  /**
   * Deliver a push notification to the config's app, the way the platform's
   * push service would: to the app's handler while it is in front, as a
   * system notification while it is in the background. With neither `title`
   * nor `body` it is a background (data-only) push. Resolves once the device
   * has accepted it; the app handles it asynchronously, so assert its effect
   * with an auto-waiting `expect`. iOS simulators and Android emulators (an
   * FCM app, on an image with root); not physical iOS devices.
   */
  async sendPush(notification: PushNotification): Promise<void>;
  /** Deliver a push notification to the app `packageName` (see the overload above). */
  async sendPush(packageName: string, notification: PushNotification): Promise<void>;
  async sendPush(
    packageOrNotification: string | PushNotification,
    maybeNotification?: PushNotification,
  ): Promise<void> {
    const explicit = typeof packageOrNotification === 'string';
    const notification = (explicit ? maybeNotification : packageOrNotification) as PushNotification;
    validatePush(notification);
    const pkg = this.requirePackageName(explicit ? packageOrNotification : undefined);
    const apns = JSON.stringify(apnsPayload(notification));
    const extras = fcmExtras(notification, `tapsmith-${randomUUID()}`, Date.now());
    return this._tracedAction('sendPush', 'device', undefined,
      () => this._client.sendPush(pkg, apns, extras),
      'Send push failed', { detail: pushDetail(notification) });
  }

  /**
   * Open the notification list: the notification shade on Android, and
   * Notification Center on iOS (a swipe down from the screen's top-left
   * corner). iOS waits for it to open; Android returns once the shade is
   * told to open, so read it with auto-waiting locators. Find a
   * notification in it with {@link notifications}; tapping one closes the
   * list, or close it with {@link closeNotifications}.
   */
  async openNotifications(): Promise<void> {
    return this._tracedAction('openNotifications', 'device', undefined,
      () => this._client.openNotifications(),
      'Open notifications failed');
  }

  /**
   * Close the notification list {@link openNotifications} opened (Android:
   * the shade, or the quick settings panel; iOS: Notification Center), back
   * to the app. Does nothing when it is not open.
   */
  async closeNotifications(): Promise<void> {
    return this._tracedAction('closeNotifications', 'device', undefined,
      () => this._client.closeNotifications(),
      'Close notifications failed');
  }

  /** Open the quick settings panel. Does nothing on iOS. @platform android */
  async openQuickSettings(): Promise<void> {
    return this._tracedAction('openQuickSettings', 'device', undefined,
      () => this._client.openQuickSettings(),
      'Open quick settings failed');
  }

  /** Open the recent apps screen. @platform android */
  async pressRecentApps(): Promise<void> {
    return this.pressKey('APP_SWITCH');
  }

  /** Set the device color scheme (dark/light). Android and iOS simulators; throws on a physical iPhone. */
  async setColorScheme(scheme: ColorScheme): Promise<void> {
    return this._tracedAction('setColorScheme', 'device', undefined,
      () => this._client.setColorScheme(scheme),
      'Set color scheme failed');
  }

  /** The system color scheme, `"dark"` or `"light"`. */
  async getColorScheme(): Promise<ColorScheme> {
    const res = await this._client.getColorScheme();
    return res.scheme as ColorScheme;
  }

  /**
   * @internal — Start network capture (used by the runner).
   *
   * Returns the ephemeral proxy port and any non-fatal warning the daemon
   * surfaced (e.g. iOS NE redirector setup failed because the SE isn't
   * approved, CA install was best-effort). The runner logs `errorMessage`
   * as a visible warning so users aren't left wondering why their trace
   * has no network entries.
   */
  async _startNetworkCapture(options?: { requireIsolation?: boolean; httpPorts?: number[] }): Promise<{
    proxyPort: number
    success: boolean
    errorMessage: string
  }> {
    let res: Awaited<ReturnType<TapsmithGrpcClient['startNetworkCapture']>>;
    // Any start is this arm's try: a trace's failed start is not retried on
    // demand within the same test (PILOT-775).
    this._onDemandTried = true;
    try {
      res = await this._client.startNetworkCapture(options);
    } catch (err) {
      this._networkCaptureActive = false;
      this._networkCaptureError = err instanceof Error ? err.message : String(err);
      // The daemon's state is unknown (a timed-out start may have completed),
      // and a proxy kept running from an earlier test still routes the same
      // way; keep its route so entries drained from it stay labelled.
      if (!this._networkCaptureEverStarted) this._networkCaptureRoute = undefined;
      throw err;
    }
    // Kept across the stop that ends the test: the trace metadata is written
    // after capture has been drained.
    this._networkCaptureRoute = res.success ? res.route : undefined;
    this._networkHttpsPassthrough = res.success && res.httpsPassthrough === true;
    if (res.success) {
      this._networkCaptureActive = true;
      this._networkCaptureEverStarted = true;
      this._networkCaptureError = undefined;
      this._ensureRouteManager().ensureEventsSubscribed();
    } else {
      this._networkCaptureActive = false;
      this._networkCaptureError = res.errorMessage || 'Network capture failed to start';
    }
    return {
      proxyPort: res.proxyPort,
      success: res.success,
      errorMessage: res.errorMessage,
    };
  }

  /**
   * @internal — Arm (or clear, with null) the runner's starter for network
   * capture on demand. Each arm allows one start: a start that
   * failed is not retried on every later call — its error is what route()
   * and the network waiters report — but the runner re-arms per test.
   */
  _setOnDemandNetworkCapture(start: (() => Promise<void>) | null): void {
    this._onDemandCapture = start;
    this._onDemandTried = false;
  }

  /**
   * @internal — Claim this device's one session-start proxy start:
   * true the first time, when the proxy is not already up, so
   * the caller starts it now; false after that. The session open (before the
   * app launches) and the runner's first file (for a session that adopted a
   * running app) both ask, and whichever asks first starts it. One try: a
   * start that failed is left to the on-demand start of a test that needs it.
   */
  _claimSessionNetworkStart(): boolean {
    if (this._sessionNetworkStartTried || this._networkProxyRunning) return false;
    this._sessionNetworkStartTried = true;
    return true;
  }

  /**
   * @internal — Start the network proxy for the session, as the
   * device session opens or before the runner's first file, unless a start
   * was already tried. Never throws, and says nothing: outside a test there
   * is no one to tell on every run path (a UI worker's or MCP child's stderr
   * reaches no user). What the start warns about is told by the start at
   * each test's beginning — the daemon repeats a running proxy's first-start
   * warnings — and a start that failed is tried again, and reported, by the
   * on-demand start of a test that needs the proxy.
   */
  async _startNetworkProxyForSession(options: { requireIsolation: boolean; httpPorts?: number[]; appRunning?: boolean }): Promise<void> {
    if (!this._claimSessionNetworkStart()) return;
    try {
      const res = await this._startNetworkCapture({ requireIsolation: options.requireIsolation, httpPorts: options.httpPorts });
      if (res.success && options.appRunning && !this._launchedBehindProxy) this._proxyStartedAfterLaunch = true;
    } catch {
      // Recorded as `_networkCaptureError`; see above.
    }
  }

  /**
   * @internal — Whether the proxy came up through an on-demand start since
   * the last call, then reset. A route that never fires after
   * such a start may have missed connections the app opened before it.
   */
  _takeProxyStartedOnDemand(): boolean {
    const started = this._proxyStartedOnDemand;
    this._proxyStartedOnDemand = false;
    return started;
  }

  /** Start capture on demand if the runner allows it and it is not running. */
  private async _ensureOnDemandNetworkCapture(): Promise<void> {
    if (!this._onDemandStart) {
      const start = this._onDemandCapture;
      // A proxy already up (from an earlier test) is used as it is: restarting
      // it mid-test resets the daemon's capture state, including the hosts it
      // has learned to tunnel for clients that reject its certificate.
      if (this._networkCaptureActive || this._networkProxyRunning || !start || this._onDemandTried) return;
      this._onDemandTried = true;
      const wasRunning = this._networkProxyRunning;
      this._onDemandStart = start()
        .catch(() => {
          // The starter reports its own failure; callers read
          // `_networkCaptureError`.
        })
        .then(() => {
          if (!wasRunning && this._networkProxyRunning) this._proxyStartedOnDemand = true;
        })
        .finally(() => { this._onDemandStart = null; });
      this._client._holdForCaptureStart?.(this._onDemandStart);
    }
    await this._onDemandStart;
  }

  /**
   * @internal — Requests that reached one of this device's route handlers
   * since the last call, then reset.
   */
  _takeRouteHandlerCalls(): number {
    return this._routeManager?.takeHandlerCalls() ?? 0;
  }

  /**
   * @internal — Whether this device's daemon holds a network proxy: a start
   * succeeded at some point and nothing has released it since. Stays true
   * across `_stopNetworkCapture({ keepRunning: true })` drains.
   */
  get _networkProxyRunning(): boolean {
    return this._networkCaptureEverStarted;
  }

  /** @internal — Read live capture without ending the active capture session. */
  async _snapshotNetworkCapture(knownBodies?: Parameters<TapsmithGrpcClient['snapshotNetworkCapture']>[0]): ReturnType<TapsmithGrpcClient['snapshotNetworkCapture']> {
    return this._client.snapshotNetworkCapture(knownBodies);
  }

  /** @internal — Stop network capture and return entries (used by the runner). */
  async _stopNetworkCapture(options?: { keepRunning?: boolean }): Promise<ReturnType<TapsmithGrpcClient['stopNetworkCapture']>> {
    try {
      return await this._client.stopNetworkCapture(options);
    } finally {
      this._networkCaptureActive = false;
      this._networkCaptureError = undefined;
    }
  }

  /** @internal — Start video recording on the device (used by the runner). */
  async _startVideoRecording(options?: { size?: { width: number; height: number } }): Promise<{
    success: boolean
    errorMessage: string
  }> {
    const res = await this._client.startVideoRecording(options);
    return { success: res.success, errorMessage: res.errorMessage };
  }

  /** @internal — Stop video recording and return path to the MP4 (used by the runner). */
  async _stopVideoRecording(): Promise<{
    success: boolean
    videoPath: string
    errorMessage: string
    durationMs: number
  }> {
    const res = await this._client.stopVideoRecording();
    return {
      success: res.success,
      videoPath: res.videoPath,
      errorMessage: res.errorMessage,
      durationMs: res.durationMs,
    };
  }

  /** @internal — Fetch and cache device info from the daemon. */
  async _fetchDeviceInfo(serial: string): Promise<{ model?: string; osVersion?: string; isEmulator?: boolean }> {
    if (this._cachedDeviceInfo) return this._cachedDeviceInfo;
    try {
      const resp = await this._client.listDevices();
      const match = resp.devices?.find(d => d.serial === serial);
      this._cachedDeviceInfo = {
        model: match?.model || undefined,
        osVersion: match?.osVersion || undefined,
        isEmulator: match?.isEmulator,
      };
    } catch {
      this._cachedDeviceInfo = {};
    }
    return this._cachedDeviceInfo;
  }

  // ─── Device Log Streaming (PILOT-193) ───

  /** @internal — Start streaming device logs into the active trace collector. */
  _startDeviceLogStream(collector: TraceCollector): void {
    if (!this.defaultPackageName) return;
    if (this._logStream) {
      if (this._logStreamCollector === collector) return;
      this._stopDeviceLogStream();
    }

    const stream = this._client.deviceLogStream(this.defaultPackageName);
    this._logStream = stream;
    this._logStreamCollector = collector;

    const clearStream = () => {
      if (this._logStream === stream) {
        this._logStream = null;
        this._logStreamCollector = null;
      }
    };

    stream.on('data', (entry: DeviceLogEntry) => {
      if (this._logStream !== stream) return;
      const level = mapDeviceLogLevel(entry.level);
      const message = entry.tag
        ? `[${entry.tag}] ${entry.message}`
        : entry.message;
      collector.addLogcatEntry(level, message, this._traceDeviceId, entry.timestampMs);
    });

    stream.on('error', (err: Error) => {
      const code = (err as grpc.ServiceError).code;
      const isCleanReset = code === grpc.status.INTERNAL && err.message?.includes('RST_STREAM with code 0');
      if (code !== grpc.status.CANCELLED && !isCleanReset) {
        console.warn('[tapsmith] Device log stream error:', err.message);
      }
      clearStream();
    });

    stream.on('end', () => {
      clearStream();
    });
  }

  /** @internal — Stop streaming device logs. */
  _stopDeviceLogStream(): void {
    const stream = this._logStream;
    this._logStream = null;
    this._logStreamCollector = null;
    stream?.cancel();
  }

  /** @internal — Start streaming the daemon's own logs into the active trace collector. */
  _startDaemonLogStream(collector: TraceCollector): void {
    if (this._daemonLogStream) {
      if (this._daemonLogStreamCollector === collector) return;
      this._stopDaemonLogStream();
    }

    const stream = this._client.daemonLogStream();
    this._daemonLogStream = stream;
    this._daemonLogStreamCollector = collector;

    const clearStream = () => {
      if (this._daemonLogStream === stream) {
        this._daemonLogStream = null;
        this._daemonLogStreamCollector = null;
      }
    };

    stream.on('data', (entry: DaemonLogEntry) => {
      if (!entry || this._daemonLogStream !== stream) return;
      const level = mapDeviceLogLevel(entry.level);
      const message = entry.target
        ? `[${entry.target}] ${entry.message}`
        : entry.message;
      collector.addDaemonLogEntry(level, message, this._traceDeviceId, entry.timestampMs);
    });

    stream.on('error', (err: Error) => {
      const code = (err as grpc.ServiceError).code;
      const isCleanReset = code === grpc.status.INTERNAL && err.message?.includes('RST_STREAM with code 0');
      if (code !== grpc.status.CANCELLED && !isCleanReset) {
        console.warn('[tapsmith] Daemon log stream error:', err.message);
      }
      clearStream();
    });

    stream.on('end', () => {
      clearStream();
    });
  }

  /** @internal — Stop streaming daemon logs. */
  _stopDaemonLogStream(): void {
    const stream = this._daemonLogStream;
    this._daemonLogStream = null;
    this._daemonLogStreamCollector = null;
    stream?.cancel();
  }

  // ─── Network Route Interception ───

  /**
   * Intercept network requests matching a URL pattern. The handler receives a
   * `Route` object that can `abort()`, `continue()`, `fulfill()`, or `fetch()`
   * the request.
   *
   * Routes run on Tapsmith's network proxy. The test runner starts it as
   * the device session starts when the run's test files call `route()`,
   * `waitForRequest()`, `waitForResponse()` or `on('request' | 'response')`,
   * for a test whose trace records network traffic, and otherwise on the
   * first such call of a test; it then stays up for the rest of the session.
   * Connections the app opened before the proxy started bypass it, and a
   * route sees only requests made after it is registered, so register routes
   * before the app sends the requests they mock. Outside the test runner
   * nothing starts the proxy, route handlers never fire, and the runner
   * warns at the end of a test whose routes could not fire.
   */
  async route(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: Route) => Promise<void> | void,
    options?: { times?: number },
  ): Promise<void> {
    const start = Date.now();
    const stack = extractStack(new Error().stack ?? '');
    const source = stack[0];
    await this._ensureOnDemandNetworkCapture();
    // The start can take seconds: a test that timed out meanwhile must not
    // register its route into whatever test runs next.
    if (isCurrentAttemptClosed()) return fencedRejection<void>('route()');
    if (!this._networkCaptureActive && this._networkCaptureError) {
      const error = `Network capture disabled: ${this._networkCaptureError}`;
      this._emitNetworkAction('route', formatPattern(url), start, false, error, source, stack);
      throw new Error(error);
    }
    await this._ensureRouteManager().addRoute(url, handler, options);
    this._routeRegistrations++;
    // A device that passes HTTPS through cannot fire this route for an HTTPS
    // request, and nothing else says so until the test has failed.
    if (this._networkHttpsPassthrough && routeMayMatchHttps(url)) {
      noteActionWarning(this._client, httpsPassthroughRouteWarning(formatPattern(url)));
    }
    this._routeRegistrationLog.push({
      pattern: formatPattern(url),
      registeredAtMs: Date.now(),
      matches: (requestUrl) => matchUrlPattern(requestUrl, url),
    });
    this._emitNetworkAction('route', formatPattern(url), start, true, undefined, source, stack);
  }

  /**
   * @internal — How many routes were registered since the last call, then
   * reset. The runner reads it after each test: routes the test (or a hook
   * before it) registered, even if it unrouted them again itself.
   */
  _takeRouteRegistrations(): number {
    const n = this._routeRegistrations;
    this._routeRegistrations = 0;
    return n;
  }

  /**
   * @internal — The routes registered since the last call (pattern, when it
   * took effect, and its URL matcher), then reset. The runner reads it after
   * a test whose routes never fired, to name a matching request the app sent
   * before its route existed.
   */
  _takeRouteRegistrationLog(): RouteRegistrationRecord[] {
    const log = this._routeRegistrationLog;
    this._routeRegistrationLog = [];
    return log;
  }

  /**
   * Remove a previously registered route handler.
   * If `handler` is omitted, all handlers for the pattern are removed.
   */
  async unroute(
    url: string | RegExp | ((url: URL) => boolean),
    handler?: (route: Route) => Promise<void> | void,
  ): Promise<void> {
    if (!this._routeManager) return;
    const start = Date.now();
    const stack = extractStack(new Error().stack ?? '');
    const source = stack[0];
    await this._routeManager.removeRoute(url, handler);
    this._emitNetworkAction('unroute', formatPattern(url), start, true, undefined, source, stack);
  }

  /** Remove all registered route handlers. */
  async unrouteAll(): Promise<void> {
    if (!this._routeManager) return;
    const start = Date.now();
    const stack = extractStack(new Error().stack ?? '');
    const source = stack[0];
    await this._routeManager.removeAllRoutes();
    this._emitNetworkAction('unrouteAll', undefined, start, true, undefined, source, stack);
  }

  /**
   * Wait for a request matching the pattern.
   *
   * Sees traffic through the network proxy, which the test runner starts on
   * demand as for `route()`. Start waiting before the action that sends the
   * request. Rejects at once when network capture failed to start.
   */
  waitForRequest(
    urlOrPredicate: string | RegExp | ((request: TapsmithRequest) => boolean),
    options?: { timeout?: number },
  ): Promise<TapsmithRequest> {
    const callSite = new Error();
    return this._waitForNetworkEvent<TapsmithRequest>(
      'waitForRequest',
      (manager, listener) => {
        manager.addRequestListener(listener);
        return () => manager.removeRequestListener(listener);
      },
      (req) => (typeof urlOrPredicate === 'function'
        ? urlOrPredicate(req)
        : matchUrlPattern(req.url, urlOrPredicate)),
      options?.timeout ?? this._defaultTimeoutMs,
      callSite,
    );
  }

  /**
   * Wait for a response matching the pattern.
   *
   * Sees traffic through the network proxy, which the test runner starts on
   * demand as for `route()`. Start waiting before the action that sends the
   * request. Rejects at once when network capture failed to start.
   */
  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: NetworkResponseEventData) => boolean),
    options?: { timeout?: number },
  ): Promise<NetworkResponseEventData> {
    const callSite = new Error();
    return this._waitForNetworkEvent<NetworkResponseEventData>(
      'waitForResponse',
      (manager, listener) => {
        manager.addResponseListener(listener);
        return () => manager.removeResponseListener(listener);
      },
      (resp) => (typeof urlOrPredicate === 'function'
        ? urlOrPredicate(resp)
        : matchUrlPattern(resp.url, urlOrPredicate)),
      options?.timeout ?? this._defaultTimeoutMs,
      callSite,
    );
  }

  /**
   * A pending network waiter, tracked so the runner can end it with the test
   * that created it. Without that, a waiter a failed test never
   * awaited timed out later, unhandled, and took the whole run down.
   */
  private _waitForNetworkEvent<T>(
    method: 'waitForRequest' | 'waitForResponse',
    subscribe: (manager: NetworkRouteManager, listener: (event: T) => void) => () => void,
    matches: (event: T) => boolean,
    timeout: number,
    callSite: Error,
  ): Promise<T> {
    // A body that outlived its attempt must not leave a waiter in the next test.
    if (isCurrentAttemptClosed()) return fencedRejection<T>(`${method}()`);
    const manager = this._ensureRouteManager();
    const proxyWasRunning = this._networkProxyRunning;
    const promise: Promise<T> = new Promise<T>((resolve, reject) => {
      let unsubscribe = (): void => {};
      const finish = (): void => {
        clearTimeout(timer);
        unsubscribe();
        this._pendingWaiters.delete(waiter);
      };
      const waiter: PendingWaiter = {
        seq: ++waiterSeq,
        cancel: () => {
          finish();
          // Nobody may be listening — the test is over. One still awaiting
          // (a body that outlived its attempt) gets the reason.
          promise.catch(() => {});
          reject(new TestEndedError(`${method}()`));
        },
      };
      const fail = (message: string): void => {
        finish();
        const err = new Error(message);
        // Point at the call, not this timer: the stack is what reporters
        // draw a code frame from.
        const frames = callSite.stack?.split('\n').slice(1).join('\n');
        if (frames) err.stack = `Error: ${message}\n${frames}`;
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(`${method} timed out after ${timeout}ms${this._networkWaiterHint(proxyWasRunning)}`);
      }, timeout);
      this._pendingWaiters.add(waiter);
      unsubscribe = subscribe(manager, (event) => {
        if (matches(event)) {
          finish();
          resolve(event);
        }
      });
      // No request can arrive without capture: fail now, not at the timeout.
      void this._ensureOnDemandNetworkCapture().then(() => {
        if (this._pendingWaiters.has(waiter) && !this._networkCaptureActive && this._networkCaptureError) {
          fail(`${method}() cannot see any request: Network capture disabled: ${this._networkCaptureError}`);
        }
      });
    });
    return promise;
  }

  /**
   * Why a network waiter may have timed out, when that is down to capture
   * rather than the app: nothing was capturing, the proxy only came up
   * with this wait, after the app may have opened its connections, or the
   * device's HTTPS passes through uncaptured.
   */
  private _networkWaiterHint(proxyWasRunning: boolean): string {
    const passthrough = this._networkHttpsPassthrough
      ? '. HTTPS on this device is passed through the network proxy uncaptured because the device does not ' +
        'trust Tapsmith\'s CA (see the "Network capture warning" printed when capture started), so ' +
        'waitForRequest() and waitForResponse() can see only plain-HTTP requests'
      : '';
    return this._networkCaptureHint(proxyWasRunning) + passthrough;
  }

  private _networkCaptureHint(proxyWasRunning: boolean): string {
    if (!this._networkProxyRunning) {
      return '. No network capture was running on this device, so no request could be seen: ' +
        'waitForRequest() and waitForResponse() see traffic only through Tapsmith\'s network proxy, ' +
        'which the test runner starts with the session when the run\'s test files use these calls, ' +
        'or for a test (on its first route() or network wait, or when its trace records network). ' +
        'See https://tapsmith.dev/guides/network/#prerequisites';
    }
    if (!proxyWasRunning) {
      return '. The network proxy started on demand with this wait, and connections the app had ' +
        'already opened may bypass it: start waiting (or register a route) before the app first ' +
        'talks to that server, e.g. before launchApp(). See https://tapsmith.dev/guides/network/#prerequisites';
    }
    return '';
  }

  /**
   * @internal — End the network waiters created after `since` (a
   * {@link pendingWaiterMark}), or all of them. The runner calls it when a
   * test attempt ends, and for all of them when a file ends.
   */
  _cancelPendingWaiters(since = 0): void {
    for (const waiter of [...this._pendingWaiters]) {
      if (waiter.seq > since) waiter.cancel();
    }
  }

  /**
   * Call `handler` for each network request the app makes. Starts network
   * capture if it is not running.
   */
  on(event: 'request', handler: (request: TapsmithRequest) => void): void;
  /**
   * Call `handler` for each network response the app receives, once the
   * response arrives. Starts network capture if it is not running.
   */
  on(event: 'response', handler: (response: NetworkResponseEventData) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload implementation
  on(event: string, handler: (...args: any[]) => void): void {
    const manager = this._ensureRouteManager();
    // Events come through the proxy, which the runner starts on demand
    // (PILOT-775); a failed start is reported by the runner's warning.
    void this._ensureOnDemandNetworkCapture();
    if (event === 'request') {
      manager.addRequestListener(handler as (req: TapsmithRequest) => void);
    } else {
      manager.addResponseListener(handler as (resp: NetworkResponseEventData) => void);
    }
  }

  /** Stop calling `handler` for network requests. */
  off(event: 'request', handler: (request: TapsmithRequest) => void): void;
  /** Stop calling `handler` for network responses. */
  off(event: 'response', handler: (response: NetworkResponseEventData) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- overload implementation
  off(event: string, handler: (...args: any[]) => void): void {
    if (!this._routeManager) return;
    if (event === 'request') {
      this._routeManager.removeRequestListener(handler as (req: TapsmithRequest) => void);
    } else {
      this._routeManager.removeResponseListener(handler as (resp: NetworkResponseEventData) => void);
    }
  }

  /** @internal — Dispose the route manager (called by the runner during cleanup). */
  async _disposeRouteManager(): Promise<void> {
    if (this._routeManager) {
      await this._routeManager.dispose();
      this._routeManager = null;
    }
  }

  // ─── WebView Testing (PILOT-116) ───

  /**
   * Switch to a WebView context for hybrid app testing.
   *
   * Returns a `WebViewHandle` that supports CSS selectors, `click()`, `fill()`,
   * `textContent()`, `evaluate()`, and `locator()` for web content interaction.
   *
   * @param packageName - The app whose WebView to connect to (Android package
   *   name or iOS bundle identifier); defaults to the config's `package`. It
   *   picks the app, not one of several WebViews in it, and a connection still
   *   open from an earlier call is reused whatever it names. On iOS, when the
   *   app has no inspectable page, the newest app that has one is used.
   */
  async webview(packageName?: string): Promise<WebViewHandle> {
    return this._tracedWebViewConnect(packageName);
  }

  private async _tracedWebViewConnect(packageName?: string): Promise<WebViewHandle> {
    const collector = this._traceCollector;
    if (!collector) {
      return this._connectWebView(packageName);
    }

    const stack = extractStack(new Error().stack ?? '');
    const sourceLocation = stack[0];
    const targetPackageName = packageName ?? this.defaultPackageName;
    const selector = targetPackageName ? `package=${targetPackageName}` : undefined;
    // The capture reserves this action's index; every emit below must hand it
    // back, or the event lands one index past its own before-screenshot.
    const { actionIndex, captures: beforeCaptures } = await collector.captureBeforeAction(
      () => this._takeScreenshotBuffer(),
      () => this._captureHierarchy(),
    );
    const connectLog = [`device.webview(${packageName ? JSON.stringify(packageName) : ''})`];
    if (!packageName && targetPackageName) {
      appendWebViewConnectLog(connectLog, `Using configured app package "${targetPackageName}" as the WebView target`);
    }

    collector._emitActionStarted({
      category: 'webview',
      action: 'connect',
      deviceId: this._traceDeviceId,
      selector,
      sourceLocation,
      stack,
      log: connectLog,
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
    }, actionIndex);

    const start = Date.now();
    let failedByTimeout = false;
    let timeoutError: string | undefined;
    collector.setPendingOperation((errorMessage: string) => {
      failedByTimeout = true;
      timeoutError = errorMessage;
      collector.addActionEvent({
        category: 'webview',
        action: 'connect',
        deviceId: this._traceDeviceId,
        selector,
        duration: Date.now() - start,
        success: false,
        error: errorMessage,
        log: [`device.webview() timed out: ${errorMessage}`, ...connectLog.slice(1)],
        hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
        hasScreenshotAfter: false,
        hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
        hasHierarchyAfter: false,
        sourceLocation,
        stack,
      }, actionIndex);
    }, stack);

    let handle: WebViewHandle | undefined;
    try {
      handle = await this._connectWebView(packageName, connectLog);
    } catch (err) {
      collector.clearPendingOperation();
      if (!failedByTimeout) {
        const message = err instanceof Error ? err.message : String(err);
        collector.addActionEvent({
          category: 'webview',
          action: 'connect',
          deviceId: this._traceDeviceId,
          selector,
          duration: Date.now() - start,
          success: false,
          error: message,
          log: [`device.webview() failed: ${message}`, ...connectLog.slice(1)],
          hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
          hasScreenshotAfter: false,
          hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
          hasHierarchyAfter: false,
          sourceLocation,
          stack,
        }, actionIndex);
      }
      throw err;
    }

    collector.clearPendingOperation();
    if (failedByTimeout) {
      throw new Error(timeoutError ?? 'device.webview() timed out');
    }

    collector.addActionEvent({
      category: 'webview',
      action: 'connect',
      deviceId: this._traceDeviceId,
      selector,
      duration: Date.now() - start,
      success: true,
      log: ['device.webview() connected', ...connectLog.slice(1)],
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasScreenshotAfter: false,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
      hasHierarchyAfter: false,
      sourceLocation,
      stack,
    }, actionIndex);

    return handle;
  }

  /**
   * Establish (or reuse) a WebView connection WITHOUT promoting it to the
   * session's active WebView. The picker path uses this directly — writing
   * `_activeWebView` from a poll would race a test session that connects
   * concurrently (the poll's multi-second connect resolving after the test's
   * would clobber the test's activation).
   */
  private async _establishWebView(packageName?: string, log?: string[], appOnly = false): Promise<WebViewHandle> {
    if (this._cachedWebView?._isAlive()) {
      appendWebViewConnectLog(log, 'Reusing cached WebView connection');
      // The device timeout now, not the one it was connected under: a later
      // test's test.use({ timeout }) applies to its waits too.
      this._cachedWebView._setTimeoutMs(this._defaultTimeoutMs);
      this._applyTraceCtx(this._cachedWebView);
      return this._cachedWebView;
    }
    this._cachedWebView = null;
    const generation = this._webviewGeneration;

    if (this._platform === 'ios') {
      return this._webviewIos(packageName, generation, log, appOnly);
    }
    return this._webviewAndroid(packageName, generation, log);
  }

  private async _connectWebView(packageName?: string, log?: string[]): Promise<WebViewHandle> {
    const handle = await this._establishWebView(packageName, log);
    this._activeWebView = handle;
    return handle;
  }

  /**
   * @internal — Connect to `packageName`'s own WebView, never another app's.
   * The MCP tools act on the app the daemon reports as current; iOS's
   * connect otherwise falls back to any app with an inspectable page, which
   * would point their taps and typing at a background app. (Android's
   * connect already keeps to the package.)
   */
  async _webviewOfApp(packageName: string): Promise<WebViewHandle> {
    const handle = await this._establishWebView(packageName, undefined, true);
    this._activeWebView = handle;
    return handle;
  }

  private async _webviewAndroid(packageName: string | undefined, generation: number, log?: string[]): Promise<WebViewHandle> {
    const deadline = Date.now() + this._defaultTimeoutMs;
    const targetPackageName = packageName ?? this.defaultPackageName;

    const failure = new WebViewConnectFailure(deadline, '');
    let lastError = '';
    // Every WebView the last listing found, for the timeout error.
    let lastDiscovered: WebViewInfo[] = [];
    let sawCandidate = false;
    while (remainingMs(deadline) > 0) {
      let list: Awaited<ReturnType<TapsmithGrpcClient['listWebViews']>>;
      try {
        list = await withDeadline(
          this._client.listWebViews(Math.min(WEBVIEW_RPC_TIMEOUT_MS, remainingMs(deadline))),
          deadline,
          'Listing WebViews',
        );
      } catch (e) {
        lastError = failure.note('', e instanceof Error ? e.message : String(e));
        appendWebViewConnectLog(log, `List WebViews failed: ${lastError}`);
        await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
        continue;
      }
      if (list.errorMessage) {
        lastError = failure.note('', list.errorMessage);
        appendWebViewConnectLog(log, `List WebViews returned error: ${lastError}`);
        await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
        continue;
      }

      const discovered = list.webviews;
      lastDiscovered = discovered;
      appendWebViewConnectLog(
        log,
        discovered.length > 0
          ? `Discovered WebViews: ${discovered.map(describeWebView).join(', ')}`
          : 'Discovered no WebViews',
      );

      let candidates = discovered;
      if (targetPackageName) {
        candidates = discovered.filter(w => webViewMatchesPackage(w, targetPackageName));
      }

      if (candidates.length === 0) {
        lastError = failure.note('', targetPackageName
          ? `No WebViews found for package "${targetPackageName}"`
          : 'No WebViews found');
        appendWebViewConnectLog(log, lastError);
        await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
        continue;
      }

      sawCandidate = true;
      for (const target of candidates) {
        appendWebViewConnectLog(log, `Trying ${describeWebView(target)}`);
        let fwd: Awaited<ReturnType<TapsmithGrpcClient['forwardWebViewPort']>>;
        try {
          fwd = await withDeadline(
            this._client.forwardWebViewPort(target.socketName, Math.min(WEBVIEW_RPC_TIMEOUT_MS, remainingMs(deadline))),
            deadline,
            'Forwarding WebView debug port',
          );
        } catch (e) {
          lastError = failure.note('', e instanceof Error ? e.message : String(e));
          appendWebViewConnectLog(log, `Forwarding ${target.socketName} failed: ${lastError}`);
          continue;
        }
        if (!fwd.success) {
          lastError = failure.note('', `Failed to forward WebView port: ${fwd.errorMessage}`);
          appendWebViewConnectLog(log, `${lastError} (${target.socketName})`);
          continue;
        }

        const attemptDeadline = Date.now() + Math.min(WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS, remainingMs(deadline));
        const handle = new WebViewHandle(this._client, fwd.localPort, Math.max(1, remainingMs(attemptDeadline)));
        this._applyTraceCtx(handle);
        try {
          await withDeadline(handle._connect(), attemptDeadline, 'Connecting to WebView CDP endpoint');
          if (generation !== this._webviewGeneration) {
            await handle.close();
            throw new Error('WebView connection was disposed before it completed');
          }

          appendWebViewConnectLog(log, `Connected to ${describeWebView(target)} on local port ${fwd.localPort}`);
          // The connect had what was left of its budget; what the handle
          // does from now on gets the device timeout, as on iOS.
          handle._setTimeoutMs(this._defaultTimeoutMs);
          this._cachedWebView = handle;
          return handle;
        } catch (e) {
          await handle.close();
          // Disposed mid-connect (the session closed its WebViews): stop
          // instead of reconnecting to the page until the deadline.
          if (generation !== this._webviewGeneration) {
            throw new Error('WebView connection was disposed before it completed');
          }
          lastError = failure.note('', e instanceof Error ? e.message : String(e));
          appendWebViewConnectLog(log, `Connecting to ${target.socketName} failed: ${lastError}`);
          continue;
        }
      }

      await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
    }

    const seen = lastDiscovered.length > 0
      ? ` WebViews seen: ${lastDiscovered.map(describeWebView).join(', ')}.`
      : '';
    throw new Error(
      `Timed out waiting for WebView after ${this._defaultTimeoutMs}ms: ${failure.error || 'No WebViews found'}.${seen}` +
      // A WebView of the app was found: it is debuggable, connecting failed.
      (sawCandidate ? '' : ` ${ANDROID_DEBUGGABLE_HINT}`),
    );
  }

  private async _webviewIos(_packageName: string | undefined, generation: number, log?: string[], appOnly = false): Promise<WebViewHandle> {
    const { WebKitInspectorClient, findSimulatorInspectorSocket, findSimulatorAppPids } = await import('./webkit-inspector.js');

    // Prefer the explicitly selected device serial (= simulator UDID) over
    // the config `simulator` value, which is usually a name and cannot
    // disambiguate between multiple booted simulators (PILOT-288).
    const udid = this._deviceSerial ?? this._simulatorUdid ?? '';
    const deadline = Date.now() + this._defaultTimeoutMs;
    let lastError = '';
    let lastPhase = 'discovering the WebKit Inspector socket';
    const failure = new WebViewConnectFailure(deadline, lastPhase);
    const targetPackage = _packageName ?? this.defaultPackageName;
    // The last listing's apps, and whether any page of the app was ever
    // found — both shape the timeout error.
    let lastTargets: InspectorTarget[] = [];
    let sawCandidate = false;
    let socketPath: string | null = null;
    let inspector: WebKitInspectorClient | null = null;
    let hiddenFallback: { appId: string; pageId: number; desc: string } | undefined;

    // Every phase of connection setup is bounded and retried until the device
    // timeout: webinspectord can wedge mid-handshake (a Unix socket connect
    // that never completes, listings that never arrive), and a hung phase
    // must fail fast and retry on a fresh session — which typically succeeds —
    // instead of stalling until the caller's test timeout (PILOT-288).
    try {
      while (remainingMs(deadline) > 0) {
        // A fallback candidate is only ever used within the round that
        // discovered it — a page recorded in an earlier round may be gone.
        hiddenFallback = undefined;
        if (!socketPath) {
          lastPhase = 'discovering the WebKit Inspector socket';
          socketPath = findSimulatorInspectorSocket(udid, remainingMs(deadline));
          if (!socketPath) {
            lastError = failure.note(lastPhase, `No WebKit Inspector socket found for simulator "${udid}". ` +
              'Ensure the iOS simulator is booted; with multiple booted simulators the device must be identified by UDID');
            appendWebViewConnectLog(log, lastError);
            await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
            continue;
          }
          appendWebViewConnectLog(log, `Simulator "${udid}" → WebKit Inspector socket ${socketPath}`);
        }

        if (!inspector?.isConnected()) {
          inspector?.close();
          lastPhase = 'connecting to the WebKit Inspector service';
          inspector = new WebKitInspectorClient();
          const attemptDeadline = Math.min(Date.now() + WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS, deadline);
          try {
            await withDeadline(inspector.connect(socketPath), attemptDeadline, 'Connecting to the WebKit Inspector service');
          } catch (e) {
            lastError = failure.note(lastPhase, e instanceof Error ? e.message : String(e));
            appendWebViewConnectLog(log, `WebKit Inspector connect failed: ${lastError}`);
            inspector.close();
            inspector = null;
            // The simulator may have rebooted out from under us — rediscover.
            socketPath = null;
            await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
            continue;
          }
        }

        lastPhase = 'listing WebView targets';
        let targets: Awaited<ReturnType<WebKitInspectorClient['listTargets']>>;
        try {
          targets = await withDeadline(
            inspector.listTargets(),
            Math.min(Date.now() + WEBVIEW_RPC_TIMEOUT_MS, deadline),
            'Listing WebView targets',
          );
        } catch (e) {
          lastError = failure.note(lastPhase, e instanceof Error ? e.message : String(e));
          appendWebViewConnectLog(log, `Listing WebView targets failed: ${lastError}`);
          inspector.close();
          inspector = null;
          await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
          continue;
        }

        // Find the target app's WebView pages — prefer matching by package/name,
        // fall back to any app with inspectable pages.
        const matchesPkg = (t: { bundleId: string; name: string }) => {
          if (_packageName) return t.bundleId === _packageName || t.name === _packageName;
          if (this.defaultPackageName) return t.bundleId === this.defaultPackageName;
          return false;
        };
        lastTargets = targets;
        const withPages = targets.filter(t => t.pages.length > 0);
        let matching = withPages.filter(matchesPkg);
        // An unsigned build (CODE_SIGNING_ALLOWED=NO, common in CI) is listed
        // without its bundle ID: match it by the process ids the app runs
        // under instead. A stale entry of a previous launch has a dead pid
        // and is left out.
        if (matching.length === 0 && targetPackage && withPages.some(isBundlelessTarget)) {
          const pids = new Set(await findSimulatorAppPids(
            udid,
            targetPackage,
            Math.min(WEBVIEW_PID_LOOKUP_TIMEOUT_MS, remainingMs(deadline)),
          ));
          matching = withPages.filter(t => isBundlelessTarget(t) && pids.has(inspectorAppPid(t.appId)));
          appendWebViewConnectLog(
            log,
            matching.length > 0
              ? `Matched ${matching.map(t => t.appId).join(', ')} to ${targetPackage} by process ID (listed without a bundle ID, as an unsigned build is)`
              : `${targetPackage} runs as pid ${[...pids].join(', ') || 'none'}; no app listed without a bundle ID has that pid`,
          );
        }
        // After an app relaunch, webinspectord keeps advertising the previous
        // process's entry for tens of seconds — and its dead pages can keep
        // answering evaluates against their frozen DOM, so the responsiveness
        // probe below cannot reject them. The live page is the newest one:
        // probe apps newest-pid-first and pages newest-id-first.
        const candidates = (matching.length > 0 || appOnly ? matching : withPages)
          .slice()
          .sort((a, b) => inspectorAppPid(b.appId) - inspectorAppPid(a.appId));

        if (candidates.length === 0) {
          lastPhase = 'waiting for an inspectable WebView page';
          lastError = failure.note(lastPhase, appOnly && withPages.length > 0
            ? `No inspectable WebView page in ${_packageName} (only in other apps)`
            : 'No inspectable WebView pages found');
          appendWebViewConnectLog(log, lastError);
          await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
          continue;
        }
        sawCandidate = true;
        appendWebViewConnectLog(
          log,
          `Candidate WebView pages: ${candidates
            .map(t => `${t.appId}[${t.pages.map(p => p.id).sort((a, b) => b - a).join(',')}]`)
            .join(' ')}`,
        );

        lastPhase = 'connecting to a WebView page';
        let handle: WebViewHandle | undefined;
        outer: for (const appTarget of candidates) {
          const pages = appTarget.pages.slice().sort((a, b) => b.id - a.id);
          for (const page of pages) {
            if (!inspector) break outer;
            const pageDesc = `${page.title || page.url || page.id}`;
            appendWebViewConnectLog(log, `Connecting to iOS WebView page "${pageDesc}" (app ${appTarget.appId})`);
            let sessionReady = false;
            try {
              const attemptDeadline = Math.min(Date.now() + WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS, deadline);
              await withDeadline(
                inspector.connectToPage(appTarget.appId, page.id),
                attemptDeadline,
                'Setting up the WebView page session',
              );
              sessionReady = true;
              const candidate = WebViewHandle._createFromInspector(
                this._client, inspector, appTarget.appId, page.id, this._defaultTimeoutMs,
              );
              // Liveness probe: the page must answer AND be the rendered
              // document. After a WebView remount, the detached predecessor
              // can linger in listings and keep answering evaluates against a
              // DOM nobody sees (its state matches the previous session) —
              // only `document.visibilityState` tells the two apart. A
              // responsive-but-hidden page is remembered as a last-resort
              // fallback for apps whose WebView is legitimately off-screen.
              const visibility = await candidate._evaluate(
                'document.visibilityState',
                Math.min(WEBVIEW_PAGE_PROBE_TIMEOUT_MS, Math.max(1, remainingMs(deadline))),
              );
              if (inspector.pageReplaced) {
                lastError = failure.note(lastPhase, `Page "${pageDesc}" was replaced while connecting`);
                appendWebViewConnectLog(log, lastError);
                continue;
              }
              if (visibility !== 'visible') {
                lastError = failure.note(lastPhase, `Page "${pageDesc}" answers but is not rendered (visibilityState=${String(visibility)}) — likely a detached predecessor of the current WebView`);
                appendWebViewConnectLog(log, lastError);
                hiddenFallback ??= { appId: appTarget.appId, pageId: page.id, desc: pageDesc };
                continue;
              }
              appendWebViewConnectLog(log, `Page ${page.id} ("${pageDesc}") is responsive and visible — accepting`);
              handle = candidate;
              break outer;
            } catch (err) {
              lastError = failure.note(lastPhase, `Page "${pageDesc}" did not respond: ${err instanceof Error ? err.message : String(err)}`);
              appendWebViewConnectLog(log, lastError);
              if (!sessionReady) {
                // A timed-out page-session setup can deliver its late
                // Target.targetCreated during the NEXT setup on this
                // connection and cross-wire the session to the wrong page —
                // never reuse a connection after a failed setup. Reconnect
                // fresh so the round's remaining candidates still get tried
                // (a dead newest page must not starve a live older one).
                inspector.close();
                inspector = null;
                lastPhase = 'connecting to the WebKit Inspector service';
                const fresh = new WebKitInspectorClient();
                try {
                  await withDeadline(
                    fresh.connect(socketPath),
                    Math.min(Date.now() + WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS, deadline),
                    'Connecting to the WebKit Inspector service',
                  );
                  inspector = fresh;
                  lastPhase = 'connecting to a WebView page';
                } catch (e) {
                  fresh.close();
                  lastError = failure.note(lastPhase, e instanceof Error ? e.message : String(e));
                  appendWebViewConnectLog(log, `WebKit Inspector reconnect failed: ${lastError}`);
                  break outer;
                }
              }
            }
          }
        }

        // No visible page: once past half the budget, settle for a
        // responsive-but-hidden page rather than timing out — some apps keep
        // their WebView off-screen, and the visibility gate must not break
        // them. The detached-predecessor case resolves before this because
        // the real page gets listed within a couple of seconds of a remount.
        if (!handle && inspector && hiddenFallback && remainingMs(deadline) < this._defaultTimeoutMs / 2) {
          try {
            const attemptDeadline = Math.min(Date.now() + WEBVIEW_CONNECT_ATTEMPT_TIMEOUT_MS, deadline);
            await withDeadline(
              inspector.connectToPage(hiddenFallback.appId, hiddenFallback.pageId),
              attemptDeadline,
              'Setting up the WebView page session',
            );
            const candidate = WebViewHandle._createFromInspector(
              this._client, inspector, hiddenFallback.appId, hiddenFallback.pageId, this._defaultTimeoutMs,
            );
            await candidate._evaluate('1', Math.min(WEBVIEW_PAGE_PROBE_TIMEOUT_MS, Math.max(1, remainingMs(deadline))));
            if (!inspector.pageReplaced) {
              appendWebViewConnectLog(log, `No visible WebView page appeared — falling back to non-rendered page "${hiddenFallback.desc}"`);
              handle = candidate;
            }
          } catch (err) {
            lastError = failure.note(lastPhase, `Fallback page "${hiddenFallback.desc}" did not respond: ${err instanceof Error ? err.message : String(err)}`);
            appendWebViewConnectLog(log, lastError);
            hiddenFallback = undefined;
            // A failed fallback setup carries the same late-targetCreated
            // cross-wire risk as any failed setup.
            inspector.close();
            inspector = null;
          }
        }

        if (!handle) {
          // A page session that fails to come up can stay wedged on this
          // inspector connection for many retries while a fresh connection
          // succeeds immediately (observed in PILOT-288 traces: the next
          // test's connect works) — retry each round on a fresh session.
          inspector?.close();
          inspector = null;
          await sleepUpTo(WEBVIEW_RETRY_INTERVAL_MS, deadline);
          continue;
        }

        this._applyTraceCtx(handle);
        // The handle owns the inspector connection from here on.
        inspector = null;
        if (generation !== this._webviewGeneration) {
          await handle.close();
          throw new Error('WebView connection was disposed before it completed');
        }

        this._cachedWebView = handle;
        return handle;
      }

      throw new Error(this._iosWebViewTimeoutMessage(failure, lastTargets, targetPackage, sawCandidate));
    } finally {
      inspector?.close();
    }
  }

  private _iosWebViewTimeoutMessage(
    failure: WebViewConnectFailure,
    targets: InspectorTarget[],
    targetPackage: string | undefined,
    sawCandidate: boolean,
  ): string {
    const parts = [
      `WebView connection setup timed out after ${this._defaultTimeoutMs}ms while ${failure.phase}: ${failure.error || 'no further detail'}.`,
    ];
    const withPages = targets.filter(t => t.pages.length > 0);
    if (withPages.length > 0) {
      parts.push(`Apps with inspectable pages: ${withPages.map(describeInspectorTarget).join(', ')}.`);
    }
    // A bundle-less app with a page that was never matched (its pid did not
    // resolve to the package): the page is inspectable, so the usual advice
    // to make it so would mislead.
    const bundleless = sawCandidate || !targetPackage ? undefined : withPages.find(isBundlelessTarget);
    if (bundleless) {
      parts.push(
        `Found a debuggable page in an app with no bundle ID (${bundleless.bundleId || bundleless.name || 'unnamed'}, ` +
        `pid ${inspectorAppPid(bundleless.appId)}): is the build unsigned (CODE_SIGNING_ALLOWED=NO)? ` +
        `Tapsmith matches such an app by the process ID ${targetPackage} runs under, and found none that matched — ` +
        `check ${targetPackage} is running, or build it signed (the simulator default).`,
      );
    } else if (!sawCandidate) {
      parts.push(IOS_INSPECTABLE_HINT);
    }
    return parts.join(' ');
  }

  private _applyTraceCtx(handle: WebViewHandle): void {
    if (this._traceCollector) {
      handle._traceCtx = {
        collector: this._traceCollector,
        deviceId: this._traceDeviceId,
        takeScreenshot: () => this._takeScreenshotBuffer(),
        captureHierarchy: () => this._captureHierarchy(),
      };
    }
  }

  /** Switch back to native context. The WebView connection stays alive for reuse. */
  async native(): Promise<void> {
    this._activeWebView = null;
  }

  /**
   * @internal — Per-test reset: return to the native context but keep the
   * WebView connection cached for the next test. Re-establishing the iOS
   * inspector session per test churns webinspectord and is the main trigger
   * for wedged page sessions and stale-target connects; a dead
   * connection is detected by `_isAlive()` and reconnected on next use.
   */
  _resetWebViewContext(): void {
    this._activeWebView = null;
  }

  /** @internal — Dispose the WebView manager (called by the runner during cleanup). */
  async _disposeWebViewManager(): Promise<void> {
    this._webviewGeneration++;
    this._activeWebView = null;
    if (this._cachedWebView) {
      await this._cachedWebView.close();
      this._cachedWebView = null;
    }
  }

  /** Emit a trace event for a network management action (route/unroute). */
  private _emitNetworkAction(
    action: string,
    pattern: string | undefined,
    start: number,
    success: boolean,
    error?: string,
    sourceLocation?: import('./trace/types.js').SourceLocation,
    stack?: import('./trace/types.js').SourceLocation[],
  ): void {
    const collector = this._traceCollector;
    if (!collector) return;
    collector.addActionEvent({
      category: 'network',
      action,
      duration: Date.now() - start,
      success,
      error,
      selector: pattern,
      log: pattern ? [`${action}(${pattern})`] : [action],
      hasScreenshotBefore: false,
      hasScreenshotAfter: false,
      hasHierarchyBefore: false,
      hasHierarchyAfter: false,
      sourceLocation,
      stack,
    });
  }

  /**
   * Close this device's connection to the daemon, stopping the network
   * capture and the active WebView connection it started. The runner does
   * this for you.
   */
  async close(): Promise<void> {
    await this._close({ closeClient: true });
  }

  /**
   * @internal — `close()` for a Device whose gRPC client belongs to someone
   * else (a session adopting the CLI's shared client): tears down everything
   * this Device started but leaves the client open for its owner.
   */
  async _close(opts: { closeClient: boolean; releaseNetwork?: boolean }): Promise<void> {
    // Stop device log stream (synchronous)
    this._stopDeviceLogStream();
    this._stopDaemonLogStream();

    // Release the network proxy for real. The runner keeps it alive across
    // files (a stable port so a warm-reset-persisted app keeps valid
    // keep-alive sockets); the session ending is the point to tear it down.
    // A caller that only borrowed the daemon (a watch re-run child attached
    // to its parent's session) passes `releaseNetwork: false` so the proxy —
    // and the app's keep-alive sockets to it — survive to the next run.
    if (this._networkCaptureEverStarted && (opts.releaseNetwork ?? true)) {
      try {
        await this._stopNetworkCapture({ keepRunning: false });
      } catch {
        // Best-effort; the daemon also cleans up the proxy on shutdown.
      }
      this._networkCaptureEverStarted = false;
    }

    // Dispose the route manager (closes gRPC stream)
    if (this._routeManager) {
      await this._routeManager.dispose();
      this._routeManager = null;
    }

    // Close any active WebView handle
    if (this._activeWebView) {
      await this._activeWebView.close();
      this._activeWebView = null;
    }

    if (opts.closeClient) this._client.close();
  }
}

function mapDeviceLogLevel(level: string): ConsoleLevel {
  switch (level) {
    case 'debug': return 'debug';
    case 'info': return 'info';
    case 'warn': return 'warn';
    case 'error': return 'error';
    default: return 'log';
  }
}

function formatPattern(url: string | RegExp | ((url: URL) => boolean)): string {
  if (typeof url === 'string') return url;
  if (url instanceof RegExp) return url.toString();
  return '<predicate>';
}

// ─── App reset types ───

/** Options for `device.resetApp()`. */
export interface AppResetOptions {
  /** How far to reset. Default `'warm'` (falls back per `fallback`). */
  mode?: 'warm' | 'restart' | 'clear';
  /** Escalate warm → restart → clear when a rung fails. Default `true`. */
  fallback?: boolean;
  /**
   * Route to land on after an in-app (warm) reset — the reset deep link's
   * path. A `restart`/`clear` rung leaves the app at its launch route; check
   * `modeUsed` and navigate if the route matters. Default `'/'`.
   */
  target?: string;
}

/** @internal */
interface RunnerTraceOptions {
  /**
   * Skip the trace's before-action capture (screenshot + hierarchy) for this
   * call. The runner sets it for fixture-setup resets, where the screen before
   * the call is the previous test's leftover state or a stopped app.
   */
  skipTraceCapture?: boolean;
}

/** @internal */
export interface InternalAppResetOptions extends AppResetOptions, RunnerTraceOptions {
  resetDeepLink?: string;
  forceCold?: boolean;
  coldEveryNResets?: number;
  waitForIdle?: boolean;
  /**
   * Warm falls back to clear instead of restart. Set by the runner's declared
   * isolation policy (its promise is state-clearing; a restart keeps data);
   * public `device.resetApp()` keeps the gentler restart fallback.
   */
  fallbackToClear?: boolean;
  /**
   * Keep the app's persisted data: the in-app hook resets in-memory state
   * only (its `onReload`). Set by the runner between tests that restore the
   * same `appState`, once the hook reports no writes since the restore.
   */
  keepAppData?: boolean;
  /**
   * The caller falls back on its own when the reset fails (the runner
   * restores the archive after a failed keep-data reset): the trace records
   * the failed attempt as a handled step rather than an error, and the call
   * still throws.
   */
  recoverable?: boolean;
}

/** @internal — `_resetApp`'s result: the public one plus what only the runner needs. */
export interface InternalAppResetResult extends AppResetResult {
  /**
   * Set for a `keepAppData` request: the in-app hook reset the app keeping
   * its data. False when the daemon could not pass the request on (one that
   * predates it runs the hook's full, data-clearing reset instead).
   */
  keptAppData?: boolean;
}

/** What `device.resetApp()` did: the rung that ran, why, and how long it took. */
export interface AppResetResult {
  /** The rung that was asked for. */
  modeRequested: 'warm' | 'restart' | 'clear';
  /** The rung that actually ran. */
  modeUsed: 'warm' | 'restart' | 'clear';
  /** A lower rung ran because a higher one failed. */
  fellBack: boolean;
  /** The app process was recreated (cold delivery, restart or clear). */
  coldLaunch: boolean;
  /** Why a fallback or cold relaunch happened, when it did. */
  reason?: string;
  /** Wall time of the whole reset ladder, in milliseconds. */
  durationMs: number;
  /** `@tapsmith/react-native` reset hooks were detected in the app. */
  hooksDetected: boolean;
  /** The app's in-app reset counter before the reset (with reset hooks only). */
  epochBefore?: number;
  /** The app's in-app reset counter after the reset (with reset hooks only). */
  epochAfter?: number;
  /** Each rung tried, with its timing and outcome. */
  steps: Array<{ name: string; durationMs: number; ok: boolean; detail?: string }>;
  /**
   * The app ended on `target`: the in-app reset was acknowledged on that
   * route. False when a restart or clear rung ran (the app is at its launch
   * route), and when the target screen hid the hooks marker so the reset was
   * confirmed on `/` instead — navigate yourself then if the route matters.
   */
  targetReached: boolean;
}

function toAppResetResult(requested: 'warm' | 'restart' | 'clear', r: ResetAppResponse): AppResetResult {
  return {
    modeRequested: requested,
    modeUsed: appResetModeFromWire(r.modeUsed) ?? requested,
    fellBack: r.fellBack,
    coldLaunch: r.coldLaunch,
    ...(r.reason ? { reason: r.reason } : {}),
    durationMs: r.durationMs,
    hooksDetected: r.hooksDetected,
    targetReached: r.success && r.targetReached,
    ...(r.hooksDetected ? { epochBefore: r.epochBefore, epochAfter: r.epochAfter } : {}),
    steps: (r.steps ?? []).map((st) => ({
      name: st.name,
      durationMs: st.durationMs,
      ok: st.ok,
      ...(st.detail ? { detail: st.detail } : {}),
    })),
  };
}

function describeAppResetResponse(requested: 'warm' | 'restart' | 'clear', r: ResetAppResponse, target?: string): string {
  const used = appResetModeFromWire(r.modeUsed) ?? requested;
  const landed = r.targetReached && target !== undefined && target !== '/' ? ` → ${target}` : '';
  const via = used === 'warm'
    ? (r.hooksDetected
      ? `warm reset via @tapsmith/react-native (epoch ${r.epochBefore}→${r.epochAfter})${landed}`
      : 'warm reset via resetAppDeepLink')
    : used === 'restart' ? 'terminated and relaunched (data kept)' : 'cleared app data and relaunched';
  const secs = `${(r.durationMs / 1000).toFixed(1)}s`;
  if (!r.success) return `${via} — failed: ${r.errorMessage}`;
  return r.reason ? `${via}, ${secs} — ${r.reason}` : `${via}, ${secs}`;
}
