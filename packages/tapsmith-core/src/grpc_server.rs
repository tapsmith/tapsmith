use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use serde_json::{json, Value};
use tokio::sync::RwLock;
use tokio_stream::Stream;
use tonic::{Request, Response, Status, Streaming};
use tracing::{debug, error, info, instrument, warn};

#[cfg(target_os = "macos")]
use crate::hid_injector::HidSendError;
use uuid::Uuid;

use crate::adb;
use crate::agent_comms;
use crate::agent_comms::{AgentCommand, AgentConnection, AgentResponse, ConnectionParams};
use crate::android_app_state;
use crate::android_keystore;
use crate::android_permissions;
use crate::app_reset;
use crate::device::DeviceManager;
use crate::device_logs;
use crate::ios;
use crate::mitm_ca::MitmAuthority;
use crate::network_proxy::{EmbeddedRootDefaults, NetworkProxy};
use crate::platform::Platform;
use crate::proto;
use crate::route_handler::RouteInterceptHandler;
use crate::screenshot;

mod android_backend;
mod device_backend;
#[cfg(any(target_os = "macos", test))]
mod hid_reach;
mod ios_backend;
mod scroll_step;

use device_backend::{DeviceBackend, PermissionChange};

const ANDROID_PROXY_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
const ANDROID_REVERSE_PORT_FALLBACK_BASE: u16 = 41_000;
const ANDROID_REVERSE_PORT_FALLBACK_SPAN: u16 = 20_000;
const ANDROID_REVERSE_PORT_FALLBACK_COUNT: usize = 8;
const ANDROID_REVERSE_PORT_FALLBACK_STEP: u32 = 997;
const WEBVIEW_ADB_TIMEOUT: Duration = Duration::from_secs(5);
const WEBVIEW_ADB_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);
const IOS_OPEN_URL_PROMPT_TIMEOUT: Duration = Duration::from_secs(28);
const IOS_OPEN_DIALOG_ACCEPT_TIMEOUT_MS: u64 = 300;
/// The agent's leftover-prompt check: a SpringBoard query, and when a prompt
/// is up its Cancel tap and up to 2 s waiting for it to close.
const IOS_CANCEL_LEFTOVER_PROMPT_TIMEOUT_MS: u64 = 5_000;
/// Budget for one `evaluateSelectors` batch. Evaluating never waits for a
/// match, so this only bounds the agent's work on a large batch; the SDK sends
/// a screen's candidates in small chunks. The Android agent also stops early
/// once the command is abandoned; the iOS agent matches in-process over one
/// snapshot and finishes a chunk in well under a second.
const EVALUATE_SELECTORS_TIMEOUT_MS: u64 = 15_000;
// Must exceed the agent-side cold path's worst case — `waitForDeepLinkDestination`
// (10s) followed by the hooks epoch/nav acknowledgement wait (8s) — plus gRPC
// round-trip, so each verify returns a verdict rather than tripping this
// command timeout while the agent is still (legitimately) waiting.
const IOS_OPEN_DEEP_LINK_VERIFY_TIMEOUT_MS: u64 = 21_000;
// Budget for the warm in-process delivery attempt on simulators: must exceed
// the agent's own wait — the hierarchy-change window (5s), or the hooks
// epoch/nav acknowledgement wait (8s) — plus the pre-open hierarchy snapshot,
// activate + open, and gRPC round-trip; otherwise a slow-but-successful ack
// times out daemon-side and is recorded as a warm failure. Still tight — when
// warm delivery doesn't land, this whole budget is pure overhead added in
// front of the cold terminate -> openurl path.
const IOS_OPEN_DEEP_LINK_WARM_TIMEOUT_MS: u64 = 11_000;
// How many times to (re-)deliver a real iOS simulator deep link (the whole
// terminate -> openurl -> verify cycle) before giving up. Covers BOTH failure
// modes — a transient `simctl openurl` error (e.g. NSPOSIXErrorDomain code=60)
// and openurl succeeding but the app not reaching its destination. The first
// cold, trust-gated openurl on a fresh sim intermittently fails either way; a
// warm, already-trusted re-delivery reliably lands. Real navigations (e.g. the
// auth deep link) have no fallback but the whole-test retry, so they re-deliver
// persistently.
const IOS_OPEN_DEEP_LINK_MAX_ATTEMPTS: u32 = 3;

/// How far a simulator deep-link delivery may escalate. Physical iOS and
/// Android deliver in-process only, so they treat every variant alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeepLinkDelivery {
    /// Warm in-process first; terminate → relaunch when it does not land.
    WarmThenCold,
    /// Skip the warm attempt (between-file resets, retries: `force_cold_launch`).
    Cold,
    /// Warm in-process only: a miss is reported to the caller, never
    /// escalated. For a reset onto a route that may hide the hooks marker —
    /// the caller has a cheaper recovery (re-confirm on the root route) than
    /// three relaunch cycles that cannot read the epoch there either.
    WarmOnly,
}
// Android deep-link delivery: how long to wait for the target app to be the
// resumed activity (or, for declared resets, for the in-app hook to
// acknowledge) before moving on. Same-screen links used to burn a full 10s
// waiting for a hierarchy diff that never came; navigation is now judged by
// the foreground component, like Playwright's `goto` judges commit, not paint.
const ANDROID_DEEP_LINK_SETTLE_TIMEOUT: Duration = Duration::from_secs(3);
// Declared resets wait for the in-app hook's epoch acknowledgement instead.
// Each poll is a full UIAutomator dump, which alone costs 1-3s on a cold
// software-GPU emulator, and the reset pipeline (storage clear + navigation)
// runs before the epoch bumps — 3s guaranteed a miss under load and sent
// every warm reset down the clear rung. Aligned with the iOS agent's 8s.
const ANDROID_HOOK_ACK_TIMEOUT: Duration = Duration::from_secs(8);
// Re-fire the intent once if the target still isn't resumed after this long
// — a busy Activity on a slow emulator can silently drop the first one.
const ANDROID_DEEP_LINK_REFIRE_AFTER: Duration = Duration::from_millis(1500);
const ANDROID_DEEP_LINK_POLL: Duration = Duration::from_millis(250);
const ANDROID_DEEP_LINK_IDLE_TIMEOUT_MS: u64 = 2_000;
/// After a restart/cold relaunch, how long to wait for the app to draw real
/// content before handing it back. A React Native app's window exists (and
/// `WaitForIdle` returns) seconds before the JS bundle renders or registers
/// its deep-link listener; a deep link fired into that gap is silently
/// dropped. Bounded and best-effort — a genuinely text-free first screen just
/// falls through.
const ANDROID_RENDER_READY_TIMEOUT: Duration = Duration::from_secs(10);
const ANDROID_RENDER_READY_POLL: Duration = Duration::from_millis(250);
/// How much longer than its own budget the daemon waits for the agent's
/// `waitForAppReady` answer, which arrives at the end of that budget at the
/// latest.
const ANDROID_RENDER_READY_TRANSPORT_SLACK_MS: u64 = 2_000;
/// After an iOS relaunch, how long to wait for the app to draw real content
/// before handing it back (PILOT-1058) — the iOS twin of
/// [`ANDROID_RENDER_READY_TIMEOUT`], with the same trade: a text-free first
/// screen just falls through.
const IOS_RENDER_READY_TIMEOUT: Duration = Duration::from_secs(10);
/// The render wait of a public Android launch: the caller's idle timeout
/// when it is shorter than [`ANDROID_RENDER_READY_TIMEOUT`] (0 = default).
fn android_launch_render_timeout(idle_timeout_ms: u64) -> Duration {
    match idle_timeout_ms {
        0 => ANDROID_RENDER_READY_TIMEOUT,
        ms => Duration::from_millis(ms).min(ANDROID_RENDER_READY_TIMEOUT),
    }
}
/// Transport slack over the iOS agent's own `waitForAppReady` budget: one
/// snapshot can overrun the budget on a loaded simulator, and the XCUITest
/// agent drains commands one at a time.
const IOS_RENDER_READY_TRANSPORT_SLACK_MS: u64 = 5_000;
/// Pause before re-asking an iOS agent whose `waitForAppReady` call failed.
const IOS_RENDER_READY_RETRY: Duration = Duration::from_millis(250);
/// Bound on the host-side `simctl terminate` that stops a simulator app
/// before a relaunch or a cold deep link (PILOT-1062). It normally returns in
/// about 0.3 s. Only a wedged CoreSimulator reaches the bound, and then the
/// agent's terminate runs after it with its own full budget, so that
/// (rare) path is up to this much slower than the agent terminate alone.
const IOS_SIMCTL_TERMINATE_TIMEOUT: Duration = Duration::from_secs(3);

/// How long StartAgent waits for a freshly launched Android agent to answer
/// its first ping. UIAutomator's accessibility bootstrap on a cold
/// software-GPU CI emulator can take tens of seconds; the wait returns on
/// the first pong, so a healthy agent pays nothing for the headroom.
const ANDROID_AGENT_START_READINESS: Duration = Duration::from_secs(60);

/// Where StartAgent redirects the `am instrument` output on the device, so
/// an agent that crashes before binding its socket leaves a readable trace
/// (`INSTRUMENTATION_RESULT: shortMsg=Process crashed.` and the like).
const ANDROID_AGENT_LOG_PATH: &str = "/data/local/tmp/tapsmith-agent.log";

/// Explain why a just-launched Android agent never answered: whether its
/// process is even alive, and what `am instrument` printed.
async fn android_agent_start_diagnostics(serial: &str) -> String {
    let pid = adb::shell_lenient(serial, "pidof dev.tapsmith.agent 2>/dev/null || true")
        .await
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let tail = adb::shell_lenient(
        serial,
        &format!("tail -n 20 {ANDROID_AGENT_LOG_PATH} 2>/dev/null || true"),
    )
    .await
    .map(|s| s.trim().to_string())
    .unwrap_or_default();
    let mut out = String::new();
    if pid.is_empty() {
        out.push_str("\nAgent process dev.tapsmith.agent is not running.");
    } else {
        out.push_str(&format!(
            "\nAgent process dev.tapsmith.agent is running (pid {pid}) but did not answer."
        ));
    }
    if !tail.is_empty() {
        out.push_str(&format!(
            "\n`am instrument` output ({ANDROID_AGENT_LOG_PATH}):\n{tail}"
        ));
    }
    out
}

/// The environment variable a Tapsmith session sets to a fresh value on each
/// daemon it spawns. `Ping` reports it back, so the session can tell the
/// daemon it started from another one answering on the same port (PILOT-914).
pub(crate) const DAEMON_INSTANCE_ENV: &str = "TAPSMITH_DAEMON_INSTANCE";

pub struct TapsmithServiceImpl {
    device_manager: Arc<RwLock<DeviceManager>>,
    agent: Arc<RwLock<AgentConnection>>,
    agent_stream: agent_comms::AgentStreamCache,
    network_proxy: Arc<RwLock<Option<NetworkProxy>>>,
    /// Serial/UDID of the device whose proxy settings were modified (for cleanup).
    proxy_device_serial: Arc<RwLock<Option<String>>>,
    /// Platform the proxy was started on (for platform-specific cleanup).
    proxy_platform: Arc<RwLock<Option<Platform>>>,
    /// Device-side port used for `adb reverse` (for cleanup, Android only).
    proxy_reverse_port: Arc<RwLock<Option<u16>>>,
    /// The OS-service redirect of the Android transparent route (PILOT-782):
    /// its `adb reverse` device port (for cleanup) and UID ranges (re-applied
    /// when the capture ports change).
    proxy_os_service_redirect: Arc<RwLock<Option<adb::OsServiceRedirect>>>,
    proxy_http_ports: Arc<RwLock<Vec<u16>>>,
    /// On-device path of the installed CA cert (for cleanup, Android only).
    proxy_ca_cert_path: Arc<RwLock<Option<String>>>,
    /// The device the selection-time CA install (`ensure_android_ca_installed`)
    /// went to, so cleanup can remove a CA that no capture start took over:
    /// a session that never captured has no `proxy_device_serial`.
    preinstalled_ca_serial: Arc<RwLock<Option<String>>>,
    /// Whether iptables transparent redirect is active (Android only). Used
    /// to run targeted cleanup — only remove iptables rules when they were
    /// actually installed, and only reset the system HTTP proxy when it was set.
    proxy_uses_iptables: Arc<RwLock<bool>>,
    /// iOS Network Extension redirector session (for cleanup, iOS simulators only).
    #[cfg(target_os = "macos")]
    ios_redirect: Arc<RwLock<Option<crate::ios_redirect::IosRedirect>>>,
    /// The macOS system proxy this daemon holds as a fallback when the
    /// Network Extension is unavailable (e.g. on CI). `None` when using the NE
    /// redirector or when network capture is off. Released through
    /// `system_proxy::release`, which only resets the setting while this
    /// daemon still owns it (PILOT-319).
    #[cfg(target_os = "macos")]
    ios_system_proxy: Arc<RwLock<Option<ios::system_proxy::SystemProxyLease>>>,
    /// How the running capture routes the device's traffic into the proxy,
    /// reported on every `StartNetworkCapture` response — including the
    /// per-test reuse path, which would otherwise lose it after the first test.
    proxy_route: Arc<RwLock<proto::NetworkCaptureRoute>>,
    /// The non-fatal warnings the running proxy's first start returned (an
    /// IPv6 bypass, the system HTTP proxy fallback, a CA install that failed,
    /// …), repeated on every reuse: the start that sees them first may be a
    /// process whose warnings reach nobody — the SDK now starts the proxy as
    /// the device session opens, and a watch or MCP re-run, or a UI worker,
    /// reuses it from a fresh process (PILOT-1013). The SDK prints each once.
    proxy_start_warnings: Arc<RwLock<Vec<String>>>,
    /// The last Network Extension failure. For `NE_RETRY_AFTER`, later
    /// `start_network_capture` calls skip the 10s `IosRedirect::start` timeout
    /// and go straight to the system-proxy fallback, or to "capture disabled"
    /// when the fallback is refused; after that the redirector is tried again.
    /// Without this, every per-test start/stop cycle pays the NE timeout
    /// (~10s × N tests). Cleared when the redirector connects.
    #[cfg(target_os = "macos")]
    ios_ne_unavailable: Arc<RwLock<Option<ios::system_proxy::NeFailure>>>,
    /// The redirector launch whose extension did not dial back in time, kept
    /// so the next `start_network_capture` can take a late dial-back and
    /// recover capture (`ios_redirect::PendingRedirect`). Only kept while
    /// capture is refused for want of it.
    #[cfg(target_os = "macos")]
    ios_ne_pending: Arc<RwLock<Option<crate::ios_redirect::PendingRedirect>>>,
    /// Session cache of `simctl get_app_container` results keyed by
    /// `udid\0bundle_id`. The data-container path of an installed app is
    /// stable (it changes only on reinstall) and is plain host filesystem —
    /// so when CoreSimulatorService wedges and the live lookup times out, a
    /// previously resolved path still works for tar/clear operations.
    ios_app_container_cache: Arc<RwLock<std::collections::HashMap<String, String>>>,
    /// Whether each iOS app the render wait has seen is a React Native app
    /// (PILOT-1567), keyed by `udid\0bundle_id`. Only answers that were
    /// actually read from the app's bundle are kept.
    ios_react_native_apps: Arc<RwLock<std::collections::HashMap<String, bool>>>,
    /// Simulator UDID whose trust store already has this session's MITM CA.
    /// `simctl keychain add-root-cert` talks to the sim's securityd/trustd —
    /// re-running it every capture start is wasted work and was observed
    /// hanging for minutes when CoreSimulator is under pressure. The CA is
    /// stable for the daemon session (load_or_create), so once installed on
    /// a UDID it stays trusted.
    ios_ca_cert_installed: Arc<RwLock<std::collections::HashSet<String>>>,
    /// iOS agent launch config (stored for restart on launchApp).
    ios_agent_config: Arc<RwLock<Option<IosAgentConfig>>>,
    /// Startup inputs for the currently connected agent. Used to make
    /// StartAgent idempotent when the daemon is already connected to the same
    /// live agent for the same device/configuration.
    started_agent_config: Arc<RwLock<Option<StartedAgentConfig>>>,
    /// Cached Android launcher activities (`.MainActivity`), by package. The
    /// target package's is resolved at StartAgent when the device is calm, so
    /// a clean-task relaunch never depends on a per-reset `resolve-activity`
    /// call succeeding under load; others are resolved on their first launch.
    /// Every launch then starts the component directly instead of running
    /// `monkey` (PILOT-976). Cleared on device/agent change and after an install.
    android_launcher_activity: Arc<RwLock<std::collections::HashMap<String, String>>>,
    /// Bumped (with the cache cleared) whenever an install may have changed
    /// what an app's launcher activity is. A resolution started before the
    /// bump is never cached: the agent resolves the target's launcher as soon
    /// as it connects, which can be while the session's install of a new
    /// build is still running (PILOT-1642), and the old build's answer would
    /// then outlive that install.
    android_launcher_epoch: Arc<std::sync::atomic::AtomicU64>,
    /// The `(package, activity)` the session's config names for its app
    /// (`StartAgentRequest.launch_activity`, PILOT-1402). It outranks the
    /// resolved launcher activity on every launch of that package. Set by
    /// every StartAgent (a reused agent's too) and not cleared on a device
    /// change: it is the app's, not the device's. A client that adopts a
    /// daemon with a connected agent and sends no StartAgent keeps the
    /// previous session's value until its first StartAgent.
    android_configured_activity: Arc<RwLock<Option<(String, String)>>>,
    /// Counters behind the warm/cold decision for declared app resets
    /// (`ResetApp`). Reset whenever the active device or agent session changes.
    reset_policy: Arc<RwLock<app_reset::ResetPolicyState>>,
    /// The last in-app hooks marker seen in this session. A single hierarchy
    /// read can miss the marker (mid-transition screen, keyboard, a slow
    /// dump); knowing hooks exist lets `ResetApp` re-read before concluding
    /// the app has none and falling back to a 4 s restart.
    last_hooks_marker: Arc<RwLock<Option<app_reset::HooksMarker>>>,
    /// Whether a plain-navigation deep link's nav-counter probe has already
    /// concluded the app renders no hooks marker. Skips the per-link hierarchy
    /// pre-fetch for hook-less apps (an extra agent round-trip per
    /// `openDeepLink`, seconds on a cold CI emulator). Cleared wherever
    /// `last_hooks_marker` is, and whenever the app process is (re)launched —
    /// a mid-session reinstall can newly expose hooks.
    nav_probe_found_no_marker: Arc<RwLock<bool>>,
    /// iproxy USB tunnel for the physical iOS device, if any. Held for the
    /// lifetime of the XCUITest runner session; dropped when a new agent is
    /// started or the session is torn down.
    ios_iproxy: Arc<RwLock<Option<crate::ios::iproxy::IproxyHandle>>>,
    /// Whether the current session has network tracing enabled. Set from
    /// `SetDeviceRequest.network_tracing_enabled` and re-affirmed by
    /// `StartAgentRequest.network_tracing_enabled`. Gates the
    /// `ensure_ios_physical_proxy` pre-arming on physical iOS devices —
    /// when false, the daemon skips every MITM/OCSP-passthrough code path,
    /// which eliminates the entire failure surface for users who just want
    /// to run tests on a real phone without HTTP capture. The CLI is the
    /// single source of truth for this value; the daemon never reads
    /// tapsmith.config.ts itself.
    network_tracing_enabled: Arc<RwLock<bool>>,
    /// Host globs whose TLS connections the MITM proxy tunnels end-to-end
    /// instead of intercepting (PILOT-231). Set from
    /// `SetDeviceRequest.passthrough_hosts` (the CLI sources it from
    /// `trace.networkPassthroughHosts`). Stored here because the proxy may
    /// not exist yet at set_device time — every proxy start site pushes the
    /// current value into the new proxy.
    passthrough_hosts: Arc<RwLock<Vec<String>>>,
    /// The Android device whose animation scales this daemon turned off for
    /// `reducedMotion: 'reduce'` (PILOT-971), restored when the daemon moves
    /// to another device or shuts down. A mutex, not an RwLock: selecting and
    /// restoring must not interleave.
    animation_scales: Arc<tokio::sync::Mutex<Option<crate::android_animation_scales::Applied>>>,
    /// The iOS simulator whose UIKit animations this daemon sped up for
    /// `reducedMotion: 'reduce'`, restored like `animation_scales`.
    ios_animation_speed: Arc<tokio::sync::Mutex<ios::animation_speed::SessionSpeed>>,
    /// Active route interception handler, if a `NetworkRoute` stream is open.
    /// Stored here so that `start_network_capture` can install it on newly
    /// created proxies (the stream may open before or after capture starts).
    active_route_handler: Arc<RwLock<Option<Arc<RouteInterceptHandler>>>>,
    /// Tracked WebView port forwards (host_port → socket_name) for cleanup.
    webview_forwards: Arc<RwLock<std::collections::HashMap<u16, String>>>,
    /// iOS WebKit debug proxy handle (managed child process).
    #[cfg(target_os = "macos")]
    webkit_debug_proxy: Arc<RwLock<Option<crate::ios::webkit_debug_proxy::WebkitDebugProxyHandle>>>,
    /// Active video recording, if any. Mirrors `ios_iproxy` — owned for the
    /// lifetime of one test, released by `StopVideoRecording`. Dropping the
    /// handle (e.g. on session teardown) hard-kills the underlying recorder.
    video_recording: Arc<RwLock<Option<crate::video::RecordingHandle>>>,
    /// iOS-simulator live HID touch injector (macOS only). Lazily spawns one
    /// `tapsmith-ios-hid` helper per simulator; touch handlers route iOS-sim
    /// streamed touch here, falling back to the agent if it's unavailable.
    #[cfg(target_os = "macos")]
    hid_injector: Arc<crate::hid_injector::HidInjector>,
    /// The connected iOS agent answered a `forTap` resolve without planning
    /// the tap: it predates HID taps. Later taps go straight to its own tap
    /// instead of paying for a resolve it will repeat. Cleared when
    /// StartAgent launches an agent; the reset ladder's restart relaunches the
    /// same build, so it keeps the flag.
    #[cfg(target_os = "macos")]
    agent_predates_hid_tap: Arc<std::sync::atomic::AtomicBool>,
    /// Whether each simulator's HID helper reaches its touchscreen, as the
    /// agent answered `hidTouchInput` this session (`hid_reach`). Asked
    /// before the first HID touch; cleared when StartAgent launches an agent.
    #[cfg(target_os = "macos")]
    hid_reach: Arc<tokio::sync::Mutex<std::collections::HashMap<String, hid_reach::HidReach>>>,
    /// A HID scroll-step drag has moved a list this session, so a step whose
    /// list held still is at the list's end, not a drag that never landed
    /// (`hid_reach::distrust_still_step`). Cleared with `hid_reach`.
    #[cfg(target_os = "macos")]
    hid_drag_seen_moving: Arc<std::sync::atomic::AtomicBool>,
    /// In-process broadcast of daemon `tracing` events, fanned out by the
    /// `StreamDaemonLogs` RPC so the SDK can fold daemon logs into traces.
    daemon_log_bus: crate::daemon_log_bus::DaemonLogBus,
}

/// Stored iOS agent launch config for restart.
#[derive(Clone)]
struct IosAgentConfig {
    xctestrun_path: String,
    target_package: String,
    /// Host path to the `.app` bundle. Used by `clearAppData` and
    /// `restoreAppState` to uninstall + reinstall the app for a clean
    /// data container.
    app_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct StartedAgentConfig {
    serial: String,
    platform: Platform,
    target_package: String,
    agent_apk: Option<StartupArtifactIdentity>,
    agent_test_apk: Option<StartupArtifactIdentity>,
    ios_xctestrun: Option<StartupArtifactIdentity>,
    ios_app: Option<StartupArtifactIdentity>,
    network_tracing_enabled: bool,
}

impl StartedAgentConfig {
    fn from_start_agent_request(
        serial: &str,
        platform: Platform,
        req: &proto::StartAgentRequest,
    ) -> Self {
        Self {
            serial: serial.to_string(),
            platform,
            target_package: req.target_package.clone(),
            agent_apk: StartupArtifactIdentity::from_path(&req.agent_apk_path),
            agent_test_apk: StartupArtifactIdentity::from_path(&req.agent_test_apk_path),
            ios_xctestrun: StartupArtifactIdentity::from_path(&req.ios_xctestrun_path),
            ios_app: StartupArtifactIdentity::from_path(&req.ios_app_path),
            network_tracing_enabled: req.network_tracing_enabled,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct StartupArtifactIdentity {
    path: String,
    len: Option<u64>,
    modified_unix_nanos: Option<u128>,
}

impl StartupArtifactIdentity {
    fn from_path(path: &str) -> Option<Self> {
        if path.is_empty() {
            return None;
        }

        let metadata = std::fs::metadata(path).ok();
        let modified_unix_nanos = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos());

        Some(Self {
            path: path.to_string(),
            len: metadata.as_ref().map(|m| m.len()),
            modified_unix_nanos,
        })
    }
}

/// Emit one timing line per on-device agent command (no-op unless
/// `TAPSMITH_TIMING_LOG` is set). Measures the full daemon→agent→response
/// round-trip, which is where iOS per-action latency (XCUITest ops + the
/// agent's fixed settle sleeps) accumulates.
fn log_agent_command_timing(
    command: &AgentCommand,
    started: std::time::Instant,
    result: &Result<AgentResponse>,
) {
    if !crate::timing::enabled() {
        return;
    }
    let fields = match result {
        Ok(response) => agent_timing_fields(&response.data),
        Err(_) => String::new(),
    };
    crate::timing::timing_log!(
        "kind=cmd name={} dur_ms={} ok={}{}",
        command.method_name(),
        started.elapsed().as_millis(),
        result.is_ok(),
        fields
    );
}

/// The agent's own breakdown of a command, when its response carries one
/// (the iOS agent's `openDeepLink`: `phasesMs` and `delivery`), as
/// ` delivery=<how> <phase>_ms=<n>…` for the timing line. Phases come in the
/// order they run; any others follow sorted. Values that would break the
/// line's `key=value` format are left out.
fn agent_timing_fields(data: &Value) -> String {
    const PHASE_ORDER: [&str; 6] = [
        "preSnapshot",
        "activate",
        "deliver",
        "verify",
        "displayCheck",
        "rebind",
    ];
    fn plain(text: &str) -> bool {
        !text.is_empty()
            && text
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    }
    let mut out = String::new();
    if let Some(delivery) = data.get("delivery").and_then(Value::as_str) {
        if plain(delivery) {
            out.push_str(&format!(" delivery={delivery}"));
        }
    }
    let Some(phases) = data.get("phasesMs").and_then(Value::as_object) else {
        return out;
    };
    let mut names: Vec<&String> = phases.keys().filter(|name| plain(name)).collect();
    names.sort_by_key(|name| {
        (
            PHASE_ORDER
                .iter()
                .position(|known| known == name)
                .unwrap_or(PHASE_ORDER.len()),
            name.as_str(),
        )
    });
    for name in names {
        if let Some(ms) = phases.get(name).and_then(Value::as_u64) {
            out.push_str(&format!(" {name}_ms={ms}"));
        }
    }
    out
}

impl TapsmithServiceImpl {
    pub fn new(
        device_manager: Arc<RwLock<DeviceManager>>,
        agent: Arc<RwLock<AgentConnection>>,
        daemon_log_bus: crate::daemon_log_bus::DaemonLogBus,
    ) -> Self {
        Self {
            device_manager,
            agent,
            daemon_log_bus,
            agent_stream: agent_comms::new_agent_stream_cache(),
            network_proxy: Arc::new(RwLock::new(None)),
            proxy_device_serial: Arc::new(RwLock::new(None)),
            proxy_platform: Arc::new(RwLock::new(None)),
            proxy_reverse_port: Arc::new(RwLock::new(None)),
            proxy_os_service_redirect: Arc::new(RwLock::new(None)),
            proxy_http_ports: Arc::new(RwLock::new(Vec::new())),
            proxy_ca_cert_path: Arc::new(RwLock::new(None)),
            preinstalled_ca_serial: Arc::new(RwLock::new(None)),
            proxy_uses_iptables: Arc::new(RwLock::new(false)),
            #[cfg(target_os = "macos")]
            ios_redirect: Arc::new(RwLock::new(None)),
            #[cfg(target_os = "macos")]
            ios_system_proxy: Arc::new(RwLock::new(None)),
            proxy_route: Arc::new(RwLock::new(proto::NetworkCaptureRoute::Unspecified)),
            proxy_start_warnings: Arc::new(RwLock::new(Vec::new())),
            #[cfg(target_os = "macos")]
            ios_ne_unavailable: Arc::new(RwLock::new(None)),
            #[cfg(target_os = "macos")]
            ios_ne_pending: Arc::new(RwLock::new(None)),
            ios_app_container_cache: Arc::new(RwLock::new(std::collections::HashMap::new())),
            ios_react_native_apps: Arc::new(RwLock::new(std::collections::HashMap::new())),
            ios_ca_cert_installed: Arc::new(RwLock::new(std::collections::HashSet::new())),
            ios_agent_config: Arc::new(RwLock::new(None)),
            started_agent_config: Arc::new(RwLock::new(None)),
            android_launcher_activity: Arc::new(RwLock::new(std::collections::HashMap::new())),
            android_launcher_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            android_configured_activity: Arc::new(RwLock::new(None)),
            reset_policy: Arc::new(RwLock::new(app_reset::ResetPolicyState::default())),
            last_hooks_marker: Arc::new(RwLock::new(None)),
            nav_probe_found_no_marker: Arc::new(RwLock::new(false)),
            ios_iproxy: Arc::new(RwLock::new(None)),
            network_tracing_enabled: Arc::new(RwLock::new(false)),
            passthrough_hosts: Arc::new(RwLock::new(Vec::new())),
            animation_scales: Arc::new(tokio::sync::Mutex::new(None)),
            ios_animation_speed: Arc::new(tokio::sync::Mutex::new(
                ios::animation_speed::SessionSpeed::default(),
            )),
            active_route_handler: Arc::new(RwLock::new(None)),
            webview_forwards: Arc::new(RwLock::new(std::collections::HashMap::new())),
            #[cfg(target_os = "macos")]
            webkit_debug_proxy: Arc::new(RwLock::new(None)),
            video_recording: Arc::new(RwLock::new(None)),
            #[cfg(target_os = "macos")]
            hid_injector: Arc::new(crate::hid_injector::HidInjector::new()),
            #[cfg(target_os = "macos")]
            agent_predates_hid_tap: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(target_os = "macos")]
            hid_reach: Arc::new(tokio::sync::Mutex::new(std::collections::HashMap::new())),
            #[cfg(target_os = "macos")]
            hid_drag_seen_moving: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    /// Returns `true` when the currently-selected device is a physical iOS
    /// device (i.e. iOS platform + `is_emulator == false`). Falls back to
    /// `false` when no device is selected or when the device manager cannot
    /// be queried — the existing simulator-oriented code paths remain the
    /// safe default.
    async fn is_active_ios_physical(&self) -> bool {
        let dm = self.device_manager.read().await;
        matches!(
            dm.active_device(),
            Some(d) if d.platform == Platform::Ios && !d.is_emulator
        )
    }

    /// Whether the built-in embedded-root passthrough defaults
    /// (`firestore.googleapis.com`) apply to the active device (PILOT-279).
    ///
    /// Android's Firestore runs on gRPC-Java, which validates TLS against the
    /// platform trust store, so once `adb::install_ca_cert` has put our CA
    /// there the host is MITM-able through the normal h2 pipeline — applying
    /// the default would hide capturable traffic. iOS keeps the default: its
    /// gRPC-C++ stack compiles its roots into the app binary and can never
    /// trust our CA.
    ///
    /// Defaults to `Apply` when no device is selected: that's the
    /// conservative direction (tunnel rather than break the app), and every
    /// path that starts a proxy re-derives this once a device is known.
    async fn embedded_root_defaults(&self) -> EmbeddedRootDefaults {
        let dm = self.device_manager.read().await;
        Self::embedded_root_defaults_for(dm.active_device().map(|d| d.platform))
    }

    /// Pure half of [`Self::embedded_root_defaults`], split out so the
    /// platform mapping is unit-testable and callers that already hold a
    /// platform (or a `device_manager` guard) can reuse it without a second
    /// lock acquisition.
    fn embedded_root_defaults_for(platform: Option<Platform>) -> EmbeddedRootDefaults {
        match platform {
            Some(Platform::Android) => EmbeddedRootDefaults::Skip,
            Some(Platform::Ios) | None => EmbeddedRootDefaults::Apply,
        }
    }

    /// Idempotently start the Wi-Fi MITM proxy bound to a physical iOS
    /// device's deterministic port. Needed whenever we're about to
    /// perform any operation on a physical device that might cause iOS
    /// to issue an OCSP trust-verification request to Apple — install,
    /// launch, agent start, agent restart, etc. Without a live listener
    /// at that port, the phone's Wi-Fi proxy settings route the OCSP
    /// request to a dead address and iOS rejects the app with the
    /// "Developer App Certificate is not trusted" umbrella error.
    ///
    /// Skipped if a proxy is already running. `start_network_capture`
    /// reuses the same listener, and `stop_network_capture` tears it
    /// down — we re-prime it from every physical-iOS entry point.
    #[cfg(target_os = "macos")]
    async fn ensure_ios_physical_proxy(&self, serial: &str) {
        if self.network_proxy.read().await.is_some() {
            return;
        }
        let ca = match MitmAuthority::load_or_create() {
            Ok(ca) => Arc::new(ca),
            Err(e) => {
                warn!(error = %e, "Failed to load MITM CA for Wi-Fi proxy pre-start");
                return;
            }
        };
        let port = ios::physical_device_proxy::deterministic_port(serial);
        let bind =
            std::net::SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED), port);
        match NetworkProxy::start_on(ca, bind).await {
            Ok(proxy) => {
                info!(%serial, %bind, "Pre-started Wi-Fi MITM proxy for physical iOS OCSP passthrough");
                // Clone out of the read guard before awaiting — holding a
                // RwLock guard across an await risks starving writers.
                let passthrough_hosts = self.passthrough_hosts.read().await.clone();
                // Physical iOS by construction, so the embedded-root defaults
                // always apply here.
                proxy
                    .set_passthrough_hosts(passthrough_hosts, EmbeddedRootDefaults::Apply)
                    .await;
                *self.network_proxy.write().await = Some(proxy);
                *self.proxy_route.write().await = proto::NetworkCaptureRoute::IosDeviceProxy;
            }
            Err(e) => {
                warn!(error = %e, %bind, "Failed to pre-start Wi-Fi MITM proxy; OCSP passthrough unavailable");
            }
        }
    }

    /// Install the MITM CA into the active Android device's trust store as part
    /// of device setup — *before* the app under test is first launched.
    ///
    /// On Android 14+ the CA is injected into the zygote mount namespace, so it
    /// is only trusted by app processes *forked after* the injection (a running
    /// app caches its trust store at client creation and won't pick it up).
    /// `start_network_capture` installs the CA lazily per-test, which runs after
    /// the worker has already launched the app — so on a freshly-booted device
    /// the first HTTPS host is sacrificed until the app happens to re-fork.
    /// Installing here, before the first launch, means the app forks from an
    /// already-patched zygote and trusts the cert on its very first request.
    ///
    /// Idempotent (skips if already installed this session) and best-effort:
    /// failures are non-fatal because the per-test install still runs as a
    /// fallback and the cert-reject → passthrough path keeps traffic flowing.
    async fn ensure_android_ca_installed(&self, serial: &str) {
        if self.proxy_ca_cert_path.read().await.is_some() {
            return;
        }
        let mitm_ca = match MitmAuthority::load_or_create() {
            Ok(ca) => ca,
            Err(e) => {
                warn!(%serial, "Skipping CA pre-install: failed to load MITM CA: {e}");
                return;
            }
        };
        let cert_filename = match mitm_ca.device_cert_filename() {
            Ok(f) => f,
            Err(e) => {
                warn!(%serial, "Skipping CA pre-install: {e}");
                return;
            }
        };
        let ca_pem_path = mitm_ca.ca_pem_path().to_string_lossy().to_string();
        let daemon_agent = self.android_agent_started_on(serial).await;
        match adb::install_ca_cert(serial, &ca_pem_path, &cert_filename, daemon_agent).await {
            Ok(installed) => {
                info!(%serial, store = ?installed.store, "MITM CA pre-installed during device setup (before first app launch)");
                *self.proxy_ca_cert_path.write().await = Some(installed.cleanup_path);
                *self.preinstalled_ca_serial.write().await = Some(serial.to_string());
            }
            Err(e) => {
                debug!(%serial, "CA pre-install during setup failed: {e} — will retry at capture start");
            }
        }
    }

    /// Whether this daemon has started, or holds a connection to, an Android
    /// agent on `serial`. Restarting adbd (`adb root`) under it would end the
    /// agent's instrumentation and drop its forward (PILOT-831). The record
    /// can outlive the agent (an emulator that restarted), so
    /// `adb::install_ca_cert` confirms the process on the device.
    async fn android_agent_started_on(&self, serial: &str) -> bool {
        if self
            .agent
            .read()
            .await
            .connected_host_port_for(serial, false)
            .is_some()
        {
            return true;
        }
        matches!(
            self.started_agent_config.read().await.as_ref(),
            Some(c) if c.serial == serial && c.platform == Platform::Android
        )
    }

    fn request_id(provided: &str) -> String {
        if provided.is_empty() {
            Uuid::new_v4().to_string()
        } else {
            provided.to_string()
        }
    }

    async fn active_serial(&self) -> Result<String, Status> {
        // Fast path: read lock — if an active serial is already set, return it
        // without taking the expensive write lock.
        if let Some(serial) = self.device_manager.read().await.active_serial() {
            return Ok(serial.to_string());
        }
        // Slow path: write lock for auto-discovery/selection
        self.device_manager
            .write()
            .await
            .resolve_serial()
            .await
            .map_err(|e| Status::failed_precondition(e.to_string()))
    }

    /// Whether the Android soft keyboard is currently shown. Propagates a failed
    /// read rather than defaulting to a value, so callers can distinguish "not
    /// shown" from "check failed".
    async fn android_is_keyboard_shown(&self, serial: &str) -> Result<bool, Status> {
        crate::android_keyboard::keyboard_shown(serial, &|command, timeout| {
            adb::shell_with_timeout(serial, command, timeout)
        })
        .await
        .map_err(|e| Status::internal(e.to_string()))
    }

    /// Extract connection params under a brief read lock so TCP I/O
    /// happens without holding the lock.
    #[allow(clippy::result_large_err)] // Status is tonic's standard error type
    fn agent_params(agent: &AgentConnection) -> Result<ConnectionParams, Status> {
        agent
            .connection_params()
            .map_err(|e| Status::failed_precondition(e.to_string()))
    }

    async fn can_reuse_started_agent(&self, desired: &StartedAgentConfig) -> bool {
        let has_matching_startup_config = {
            let current = self.started_agent_config.read().await;
            current.as_ref() == Some(desired)
        };
        if !has_matching_startup_config {
            return false;
        }

        let is_ios = desired.platform == Platform::Ios;
        let host_port = {
            let agent = self.agent.read().await;
            agent.connected_host_port_for(&desired.serial, is_ios)
        };
        let Some(host_port) = host_port else {
            debug!(
                serial = %desired.serial,
                platform = %desired.platform,
                "StartAgent reuse skipped: cached startup config matched but agent connection did not"
            );
            return false;
        };

        if let Err(e) = agent_comms::ping_agent_port(host_port).await {
            debug!(
                serial = %desired.serial,
                platform = %desired.platform,
                host_port,
                error = %e,
                "StartAgent reuse skipped: cached agent did not respond to ping"
            );
            return false;
        }

        true
    }

    async fn send_agent_command(&self, command: &AgentCommand) -> Result<AgentResponse, Status> {
        let params = Self::agent_params(&*self.agent.read().await)?;
        let timeout = Duration::from_secs(30);
        let started = std::time::Instant::now();
        let raw =
            agent_comms::send_with_persistent_cache(&self.agent_stream, &params, command, timeout)
                .await;
        log_agent_command_timing(command, started, &raw);
        self.recover_agent_on_timeout(command, raw).await
    }

    /// Raw agent command send — no auto-recovery wrapper. Used by the
    /// recovery path itself (`probe_ios_agent_session` after a restart) to
    /// avoid recursion if the recovery attempt's probe command also times
    /// out.
    async fn send_agent_command_raw(
        &self,
        command: &AgentCommand,
        timeout_ms: u64,
    ) -> Result<AgentResponse, Status> {
        let timeout = if timeout_ms > 0 {
            Duration::from_millis(timeout_ms)
        } else {
            DEFAULT_AGENT_COMMAND_TIMEOUT
        };
        let params = Self::agent_params(&*self.agent.read().await)?;
        agent_comms::send_with_persistent_cache(&self.agent_stream, &params, command, timeout)
            .await
            .map_err(|e| Status::internal(e.to_string()))
    }

    async fn send_agent_command_with_timeout(
        &self,
        command: &AgentCommand,
        timeout_ms: u64,
    ) -> Result<AgentResponse, Status> {
        let timeout = if timeout_ms > 0 {
            Duration::from_millis(timeout_ms)
        } else {
            DEFAULT_AGENT_COMMAND_TIMEOUT
        };
        let params = Self::agent_params(&*self.agent.read().await)?;
        let started = std::time::Instant::now();
        let raw =
            agent_comms::send_with_persistent_cache(&self.agent_stream, &params, command, timeout)
                .await;
        log_agent_command_timing(command, started, &raw);
        self.recover_agent_on_timeout(command, raw).await
    }

    async fn accept_ios_open_in_app_dialog(&self) {
        let result = self
            .send_agent_command_with_timeout(
                &AgentCommand::AcceptOpenInAppDialog {
                    timeout_ms: Some(IOS_OPEN_DIALOG_ACCEPT_TIMEOUT_MS),
                },
                IOS_OPEN_DIALOG_ACCEPT_TIMEOUT_MS + 1_000,
            )
            .await;

        match result {
            Ok(resp) if resp.success => {
                if resp
                    .data
                    .get("dismissed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    info!("Accepted iOS Open-in-app confirmation dialog");
                }
            }
            Ok(resp) => {
                debug!(
                    error = ?resp.error,
                    "iOS Open-in-app dialog accept command returned failure"
                );
            }
            Err(e) => {
                debug!(error = %e, "Failed to probe iOS Open-in-app dialog");
            }
        }
    }

    /// Cancel an "Open in" prompt left up by something outside Tapsmith
    /// before the cold path's `simctl openurl` raises Tapsmith's own: its
    /// accept loop presses Open on any such prompt, which would deliver the
    /// leftover's URL (for `npx expo run:ios`, a dev-server link). Best
    /// effort: an agent that predates the command just answers an error.
    pub(super) async fn cancel_leftover_ios_open_in_prompt(&self) {
        match self
            .send_agent_command_with_timeout(
                &AgentCommand::CancelLeftoverOpenInPrompt {},
                IOS_CANCEL_LEFTOVER_PROMPT_TIMEOUT_MS,
            )
            .await
        {
            Ok(resp) if resp.success => {
                if resp.data.get("cancelled").and_then(|v| v.as_bool()) == Some(true) {
                    info!("Cancelled a leftover iOS Open-in prompt before opening a URL");
                }
            }
            Ok(resp) => debug!(error = ?resp.error, "leftover Open-in prompt check failed"),
            Err(e) => debug!(error = %e, "leftover Open-in prompt check failed"),
        }
    }

    async fn open_ios_simulator_url_with_prompt_handling(
        &self,
        serial: &str,
        uri: &str,
    ) -> anyhow::Result<()> {
        let serial_for_open = serial.to_string();
        let uri_for_open = uri.to_string();
        let open_url = ios::device::open_url(&serial_for_open, &uri_for_open);
        tokio::pin!(open_url);
        let deadline = tokio::time::Instant::now() + IOS_OPEN_URL_PROMPT_TIMEOUT;

        let prompt_poll_interval = Duration::from_millis(500);
        let initial_prompt_poll_interval = Duration::from_millis(50);
        let mut next_poll_interval = initial_prompt_poll_interval;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                tokio::select! {
                    biased;
                    result = &mut open_url => {
                        return result;
                    }
                    _ = tokio::time::sleep(Duration::from_millis(1)) => {}
                }
                return Err(anyhow::anyhow!(
                    "Operation timed out opening URL on {serial}: {uri}"
                ));
            }

            let sleep_duration = remaining.min(next_poll_interval);
            tokio::select! {
                biased;
                result = &mut open_url => {
                    return result;
                }
                _ = tokio::time::sleep(sleep_duration) => {
                    self.accept_ios_open_in_app_dialog().await;
                    next_poll_interval = prompt_poll_interval;
                }
            }
        }
    }

    /// If the agent command failed with a "timed out" error AND the active
    /// device is a physical iOS device, the XCUITest runner's accessibility
    /// connection has most likely wedged. Restart the agent in-place and
    /// retry the command once. Transparent to callers — a successful retry
    /// returns Ok, a failed retry surfaces the underlying error.
    ///
    /// Physical-iOS only: simulator runs are fast enough that a full agent
    /// restart per stuck command would be a meaningful regression, and
    /// Android has its own proven recovery path in session-preflight.
    async fn recover_agent_on_timeout(
        &self,
        command: &AgentCommand,
        result: anyhow::Result<AgentResponse>,
    ) -> Result<AgentResponse, Status> {
        let err = match result {
            Ok(resp) => return Ok(resp),
            Err(e) => e,
        };
        let msg = err.to_string();
        let looks_like_timeout = msg.contains("timed out") || msg.contains("Timed out");
        if !looks_like_timeout || !self.is_active_ios_physical().await {
            return Err(Status::internal(msg));
        }
        let config = match self.ios_agent_config.read().await.clone() {
            Some(c) => c,
            None => return Err(Status::internal(msg)),
        };
        let serial = match self.active_serial().await {
            Ok(s) => s,
            Err(_) => return Err(Status::internal(msg)),
        };
        warn!(
            error = %msg,
            "iOS agent command timed out on physical device, restarting agent and retrying"
        );
        agent_comms::clear_stream_cache(&self.agent_stream).await;
        if let Err(e) = self
            .restart_ios_agent_for_app(&serial, &config.target_package, false, 5_000)
            .await
        {
            return Err(Status::internal(format!(
                "Agent timed out ({msg}); recovery also failed: {e}"
            )));
        }
        let params = Self::agent_params(&*self.agent.read().await)?;
        agent_comms::send_with_persistent_cache(
            &self.agent_stream,
            &params,
            command,
            Duration::from_secs(30),
        )
        .await
        .map_err(|e| {
            Status::internal(format!(
                "Agent timed out ({msg}); post-recovery retry also failed: {e}"
            ))
        })
    }

    async fn probe_ios_agent_session(
        &self,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        let timeout_ms = if wait_for_idle {
            if idle_timeout_ms > 0 {
                idle_timeout_ms.min(10_000)
            } else {
                10_000
            }
        } else {
            1_000
        };
        let idle = self
            .send_agent_command_raw(
                &AgentCommand::WaitForIdle {
                    timeout_ms: Some(timeout_ms),
                },
                timeout_ms,
            )
            .await
            .map_err(|status| status.message().to_string())?;
        if !idle.success {
            return Err(idle
                .error
                .unwrap_or_else(|| "iOS agent probe failed after relaunch".to_string()));
        }

        // Verify the accessibility tree has content — WaitForIdle on iOS
        // waits a quarter of a second at most for the screen to hold still,
        // so the app may still be loading its first screen.
        if wait_for_idle {
            let hierarchy_timeout = idle_timeout_ms.min(5_000);
            let hierarchy = self
                .send_agent_command_raw(&AgentCommand::GetUiHierarchy {}, hierarchy_timeout)
                .await
                .map_err(|status| status.message().to_string())?;
            if !hierarchy.success {
                return Err("iOS agent hierarchy fetch failed after relaunch".to_string());
            }
            let xml = hierarchy
                .data
                .get("hierarchy")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !xml.contains("<XCUIElementType") {
                return Err("iOS app hierarchy contains no elements after relaunch".to_string());
            }
        }

        Ok(())
    }

    async fn relaunch_ios_app_via_simctl(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        agent_comms::clear_stream_cache(&self.agent_stream).await;
        ios::device::relaunch_app(serial, package_name)
            .await
            .map_err(|e| e.to_string())?;
        let relaunch = self
            .send_agent_command_with_timeout(
                &AgentCommand::LaunchApp {
                    package: package_name.to_string(),
                },
                8_000,
            )
            .await
            .map_err(|status| status.message().to_string())?;
        if !relaunch.success {
            return Err(relaunch
                .error
                .unwrap_or_else(|| "iOS app activate failed after simctl relaunch".to_string()));
        }

        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return self
                    .probe_ios_agent_session(wait_for_idle, idle_timeout_ms)
                    .await;
            }
            // Cap the probe timeout so it can't exceed the outer deadline.
            let capped_idle_timeout = (idle_timeout_ms).min(remaining.as_millis() as u64);
            let err = match self
                .probe_ios_agent_session(wait_for_idle, capped_idle_timeout)
                .await
            {
                Ok(()) => return Ok(()),
                Err(err) => err,
            };
            if tokio::time::Instant::now() >= deadline {
                return Err(err);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Stop the iOS app and report whether it is confirmed dead — the step
    /// before an in-runner relaunch and before a cold `simctl openurl`, both
    /// of which misbehave against a still-running app.
    ///
    /// On a simulator this is `simctl terminate` (about 0.3 s) instead of the
    /// agent's own terminate (`XCUIApplication.terminate()` plus its state
    /// poll, about 1 s on CI): PILOT-1062. simctl's exit status is the
    /// confirmation — it exits 0 once launchd has reaped the app, and says
    /// "found nothing to terminate" when it was not running. The agent's
    /// `XCUIApplication.state` is no substitute: it misreads an app XCTest did
    /// not launch (one `simctl openurl` started) as not running. Any other
    /// simctl result, or a simctl that hangs, falls back to the agent's
    /// terminate, which verifies and retries itself. A physical device has no
    /// simctl and always uses the agent.
    pub(super) async fn terminate_ios_app_confirmed(
        &self,
        serial: &str,
        package_name: &str,
        agent_timeout_ms: u64,
    ) -> bool {
        let is_physical = self.is_active_ios_physical().await;
        self.terminate_ios_app_confirmed_with(
            is_physical,
            package_name,
            agent_timeout_ms,
            IOS_SIMCTL_TERMINATE_TIMEOUT,
            || ios::device::terminate_app_reporting(serial, package_name),
        )
        .await
    }

    /// [`Self::terminate_ios_app_confirmed`] with the simctl step injected.
    async fn terminate_ios_app_confirmed_with<F, Fut>(
        &self,
        is_physical: bool,
        package_name: &str,
        agent_timeout_ms: u64,
        simctl_timeout: Duration,
        simctl_terminate: F,
    ) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = ios::device::SimTerminate>,
    {
        let started = std::time::Instant::now();
        if !is_physical {
            let outcome = tokio::time::timeout(simctl_timeout, simctl_terminate())
                .await
                .unwrap_or_else(|_| {
                    ios::device::SimTerminate::Failed(format!(
                        "timed out after {} ms (CoreSimulator under pressure?)",
                        simctl_timeout.as_millis()
                    ))
                });
            if outcome.app_is_stopped() {
                crate::timing::timing_log!(
                    "kind=terminate name=simctl dur_ms={} ok=true",
                    started.elapsed().as_millis()
                );
                return true;
            }
            warn!(
                package_name,
                ?outcome,
                "simctl terminate did not confirm the app stopped; terminating it through the agent"
            );
        }
        let confirmed = matches!(
            self.send_agent_command_with_timeout(
                &AgentCommand::TerminateApp {
                    package: package_name.to_string(),
                },
                agent_timeout_ms,
            )
            .await,
            Ok(resp) if resp.success
        );
        crate::timing::timing_log!(
            "kind=terminate name=agent dur_ms={} ok={}",
            started.elapsed().as_millis(),
            confirmed
        );
        confirmed
    }

    async fn relaunch_ios_app_via_agent(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        // A confirmed terminate needs no pause (PILOT-976). An unconfirmed
        // one keeps the old fixed pause before the launch. The launch stays
        // the agent's own, so the runner keeps its binding to the app.
        if !self
            .terminate_ios_app_confirmed(serial, package_name, 4_000)
            .await
        {
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        let launch = self
            .send_agent_command_with_timeout(
                &AgentCommand::LaunchApp {
                    package: package_name.to_string(),
                },
                8_000,
            )
            .await
            .map_err(|status| status.message().to_string())?;
        if !launch.success {
            return Err(launch
                .error
                .unwrap_or_else(|| "iOS agent launch failed".to_string()));
        }

        // Poll for session readiness instead of a single probe — the app may
        // need a moment to render its UI after launch, especially under CI load.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return self
                    .probe_ios_agent_session(wait_for_idle, idle_timeout_ms)
                    .await;
            }
            let capped_idle_timeout = idle_timeout_ms.min(remaining.as_millis() as u64);
            match self
                .probe_ios_agent_session(wait_for_idle, capped_idle_timeout)
                .await
            {
                Ok(()) => return Ok(()),
                Err(err) => {
                    if tokio::time::Instant::now() >= deadline {
                        return Err(err);
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
    }

    async fn restart_ios_agent_for_app(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        // The restart may follow a reboot of the simulator (the SDK's session
        // recovery, the black-display escalation), and whether DeviceHub holds
        // the touchscreen is decided again with every boot.
        #[cfg(target_os = "macos")]
        self.forget_hid_reach().await;
        let config = self
            .ios_agent_config
            .read()
            .await
            .clone()
            .ok_or_else(|| "iOS agent is not configured".to_string())?;

        let is_physical = self.is_active_ios_physical().await;

        agent_comms::clear_stream_cache(&self.agent_stream).await;
        ios::agent_launch::kill_existing_agents_on(serial).await;
        // The SDK's session recovery reboots an unhealthy simulator and then
        // lands here; launchd lost the sped-up animations' flag with it.
        // No RPC answer carries a warning from here: the daemon log has it,
        // and only a later fresh StartAgent that is still owed tells the run.
        if !is_physical {
            let _ = self.ensure_ios_animation_speed(serial).await;
        }

        // Physical iOS: re-prime the Wi-Fi MITM proxy before xcodebuild so
        // iOS's OCSP query for the relaunched runner reaches our passthrough
        // path. A prior test's stop_network_capture may have torn it down.
        // Gated on `network_tracing_enabled`: when the session has tracing
        // off, iOS never routes through our proxy port anyway, so there's
        // nothing to pre-arm and we save the OCSP-race surface entirely.
        #[cfg(target_os = "macos")]
        if is_physical && *self.network_tracing_enabled.read().await {
            self.ensure_ios_physical_proxy(serial).await;
        }

        // On physical devices we skip the simctl-mediated pre-relaunch because
        // simctl does not work on real hardware. The XCUITest runner's own
        // `app.launch()` (inside the re-started agent) provides an equivalent
        // fresh launch — slower but correct.
        if !is_physical {
            ios::device::relaunch_app(serial, package_name)
                .await
                .map_err(|e| {
                    format!("Failed to relaunch app via simctl before agent restart: {e}")
                })?;
            tokio::time::sleep(Duration::from_millis(300)).await;
        }

        let agent_port = self.agent.read().await.port();
        let new_iproxy = match ios::agent_launch::start_agent_fresh(
            serial,
            &config.xctestrun_path,
            &config.target_package,
            agent_port,
            is_physical,
        )
        .await
        {
            Ok(handle) => handle,
            Err(e) => {
                let msg = format!("{e}");
                // Exit status 65 = simulator "Busy" (app still installing/
                // uninstalling). Retry once after letting the simulator settle.
                if msg.contains("exit status: 65") {
                    tracing::warn!("xcodebuild exited 65 (Busy), retrying after delay");
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    ios::agent_launch::start_agent_fresh(
                        serial,
                        &config.xctestrun_path,
                        &config.target_package,
                        agent_port,
                        is_physical,
                    )
                    .await
                    .map_err(|e| format!("Failed to restart iOS agent (retry): {e}"))?
                } else {
                    return Err(format!("Failed to restart iOS agent: {e}"));
                }
            }
        };
        if let Some(handle) = new_iproxy {
            // Drop the old handle (closing its tunnel) before storing the new one
            // so the host port is never owned by two iproxy instances at once.
            *self.ios_iproxy.write().await = Some(handle);
        }

        self.agent
            .write()
            .await
            .connect_ios(serial)
            .await
            .map_err(|e| format!("Failed to reconnect to agent: {e}"))?;

        self.probe_ios_agent_session(wait_for_idle, idle_timeout_ms)
            .await
    }

    async fn reset_ios_app(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        let is_physical = self.is_active_ios_physical().await;

        // PILOT-245/242: when network tracing is enabled on a simulator, force
        // gRPC-Core onto the native resolver before app launch. Its c-ares
        // resolver emits UDP DNS from the app process, which the TCP-only
        // redirector cannot proxy. Gate on the session config flag (set at
        // set_device, before any launch) rather than the live proxy because
        // the app is first launched in preflight, before per-test capture.
        #[cfg(target_os = "macos")]
        if !is_physical && *self.network_tracing_enabled.read().await {
            ios::device::prepare_grpc_trust(serial, package_name).await;
        }

        let reset_start = std::time::Instant::now();
        let t0 = std::time::Instant::now();
        match self
            .relaunch_ios_app_via_agent(serial, package_name, wait_for_idle, idle_timeout_ms)
            .await
        {
            Ok(()) => {
                info!(
                    package_name,
                    elapsed_ms = t0.elapsed().as_millis() as u64,
                    "iOS app reset completed via in-runner relaunch"
                );
                crate::timing::timing_log!(
                    "kind=reset name=in_runner dur_ms={} ok=true",
                    reset_start.elapsed().as_millis()
                );
                return Ok(());
            }
            Err(err) => {
                warn!(
                    package_name,
                    error = %err,
                    elapsed_ms = t0.elapsed().as_millis() as u64,
                    "in-runner iOS relaunch failed; trying next fallback"
                );
            }
        }

        // Physical devices skip the simctl fallback entirely — simctl targets
        // Simulator runtimes, not real hardware. Jump straight to the full
        // agent restart path, which works for both target kinds.
        if is_physical {
            let res = self
                .restart_ios_agent_for_app(serial, package_name, wait_for_idle, idle_timeout_ms)
                .await;
            crate::timing::timing_log!(
                "kind=reset name=agent_restart dur_ms={} ok={}",
                reset_start.elapsed().as_millis(),
                res.is_ok()
            );
            return res;
        }

        let t1 = std::time::Instant::now();
        match self
            .relaunch_ios_app_via_simctl(serial, package_name, wait_for_idle, idle_timeout_ms)
            .await
        {
            Ok(()) => {
                info!(
                    package_name,
                    elapsed_ms = t1.elapsed().as_millis() as u64,
                    "iOS app reset completed via simctl relaunch"
                );
                crate::timing::timing_log!(
                    "kind=reset name=simctl dur_ms={} ok=true",
                    reset_start.elapsed().as_millis()
                );
                Ok(())
            }
            Err(err) => {
                warn!(
                    package_name,
                    error = %err,
                    elapsed_ms = t1.elapsed().as_millis() as u64,
                    "simctl relaunch lost the iOS accessibility session; falling back to agent restart"
                );
                let res = self
                    .restart_ios_agent_for_app(serial, package_name, wait_for_idle, idle_timeout_ms)
                    .await;
                crate::timing::timing_log!(
                    "kind=reset name=agent_restart dur_ms={} ok={}",
                    reset_start.elapsed().as_millis(),
                    res.is_ok()
                );
                res
            }
        }
    }

    /// Get the platform of the active device.
    /// Returns None when no device has been selected yet — callers must
    /// not assume a default platform.
    async fn active_platform(&self) -> Option<Platform> {
        self.device_manager
            .read()
            .await
            .active_device()
            .map(|d| d.platform)
    }

    /// An agent that honours `ackEpochGreaterThan` always reports the epoch it
    /// verified as `epochAfter` in its data (warm and cold paths alike). A
    /// successful response without it means the agent build predates the ack
    /// parameter and delivered without verifying — downgrade it to a failure
    /// so the reset ladder escalates instead of trusting a reset that may
    /// never have run.
    fn require_epoch_ack_echo(
        ack_epoch_gt: Option<u64>,
        result: Result<AgentResponse, Status>,
    ) -> Result<AgentResponse, Status> {
        match (ack_epoch_gt, result) {
            (Some(_), Ok(resp)) if resp.success && resp.data.get("epochAfter").is_none() => {
                Ok(AgentResponse {
                    success: false,
                    error: Some(
                        "agent did not report epochAfter for an epoch-acknowledged deep link \
                         (agent build predates ackEpochGreaterThan?)"
                            .to_string(),
                    ),
                    error_type: Some("ACTION_FAILED".to_string()),
                    data: resp.data,
                })
            }
            (_, result) => result,
        }
    }

    /// Deliver a deep link on the active device. Shared by the `OpenDeepLink`
    /// RPC (plain navigation, `ack_epoch_gt = None`) and the `ResetApp`
    /// ladder (declared in-app reset, acknowledged by the hooks marker's
    /// epoch advancing past `ack_epoch_gt`).
    async fn deliver_deep_link(
        &self,
        request_id: String,
        uri: &str,
        delivery: DeepLinkDelivery,
        ack_epoch_gt: Option<u64>,
        mut ack_boot_before: Option<String>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let backend = self.backend().await?;
        // Plain navigation links (no reset-epoch ack) can still be positively
        // acknowledged when the app mounts `@tapsmith/react-native` with a
        // `nav` counter: the app bumps it for every URL it receives, so even a
        // link to the screen already showing — which the hierarchy-change
        // heuristic can never verify, costing the full warm window plus a cold
        // fallback — verifies in one marker read.
        // The pre-fetch is an agent round-trip per link, so it is skipped once
        // a probe has concluded this app renders no marker (the conclusion is
        // dropped on device/agent change and on every app (re)launch); a
        // session that has seen the marker always re-reads — the nav value
        // must be fresh, and hooks compiled into an app cannot vanish.
        let mut ack_nav_gt: Option<u64> = None;
        // A development build's link to its server loads the app anew: there is
        // no hook to acknowledge it.
        if ack_epoch_gt.is_none() && !is_dev_client_link(uri) {
            let hooks_seen = self.last_hooks_marker.read().await.is_some();
            let known_absent = *self.nav_probe_found_no_marker.read().await;
            if hooks_seen || !known_absent {
                match self.current_hooks_marker(5_000).await {
                    Some(marker) => {
                        if let Some(nav) = marker.nav {
                            ack_nav_gt = Some(nav);
                            ack_boot_before = marker.boot.clone();
                        }
                        *self.last_hooks_marker.write().await = Some(marker);
                    }
                    None if !hooks_seen => {
                        *self.nav_probe_found_no_marker.write().await = true;
                    }
                    None => {}
                }
            }
        }
        // A development build's launcher (or dev menu) stands in for the app
        // until this link loads it: what an earlier link's probe missed there
        // says nothing about the app's hooks.
        if is_dev_client_link(uri) {
            *self.nav_probe_found_no_marker.write().await = false;
        }
        backend
            .deliver_deep_link(
                request_id,
                uri,
                delivery,
                ack_epoch_gt,
                ack_boot_before,
                ack_nav_gt,
            )
            .await
    }

    async fn current_hierarchy_xml(&self, timeout_ms: u64) -> Option<String> {
        let resp = self
            .send_agent_command_with_timeout(&AgentCommand::GetUiHierarchy {}, timeout_ms)
            .await
            .ok()?;
        resp.data
            .get("hierarchy")
            .and_then(|v| v.as_str())
            .map(|x| x.to_string())
    }

    /// Fetch the current UI hierarchy and parse the `@tapsmith/react-native`
    /// hooks marker from it, if present.
    async fn current_hooks_marker(&self, timeout_ms: u64) -> Option<app_reset::HooksMarker> {
        let xml = self.current_hierarchy_xml(timeout_ms).await?;
        app_reset::parse_hooks_marker(&xml)
    }

    /// Whether `package` has a live process. `None` when it cannot be told
    /// (no agent, command failure).
    async fn app_is_running(&self, package: &str) -> Option<bool> {
        self.backend().await.ok()?.app_is_running(package).await
    }

    /// Terminate + relaunch keeping data — the `restart` rung of the reset ladder.
    async fn restart_app_inner(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        // The relaunched process may render a marker an earlier probe missed
        // (see `nav_probe_found_no_marker`).
        *self.nav_probe_found_no_marker.write().await = false;
        self.backend()
            .await
            .map_err(|e| e.message().to_string())?
            .relaunch_app(serial, package_name, wait_for_idle, idle_timeout_ms)
            .await
    }

    /// Relaunch an Android app from a clean task, then wait for it to render.
    ///
    /// A restart is a reset primitive: callers expect the app back at its
    /// initial route, ready for input. `am force-stop` + a plain `LAUNCHER`
    /// intent resumes the persisted task, so Android restores the previous
    /// Activity's saved instance state — the old navigation route and even
    /// scroll positions come back. `--activity-clear-task` discards that saved
    /// state so the app starts fresh at its launcher route. When the launcher
    /// activity can't be resolved, fall back to the old force-stop + monkey
    /// path (better a stale route than no relaunch).
    ///
    /// Either way the app is handed back once it has drawn content, not once
    /// its screen goes idle ([`Self::finish_android_relaunch`]).
    async fn android_clean_relaunch(&self, serial: &str, package_name: &str) -> Result<(), String> {
        let activity = self.launcher_activity(serial, package_name).await;
        let mut clean_started = false;
        if let Some(activity) = activity {
            let cmd = format!(
                "am start -S -a android.intent.action.MAIN -c android.intent.category.LAUNCHER --activity-clear-task -n {}",
                android_component_arg(package_name, &activity)
            );
            match android_am_start(serial, &cmd).await {
                Ok(_) => clean_started = true,
                Err(reason) => {
                    // The config's activity is the user's to fix: say so
                    // rather than relaunch something else (PILOT-1402).
                    if self
                        .configured_launch_activity(package_name)
                        .await
                        .as_deref()
                        == Some(activity.as_str())
                    {
                        return Err(configured_activity_refused_message(
                            package_name,
                            &activity,
                            &reason,
                        ));
                    }
                    warn!(%activity, %reason, "clean-task relaunch refused; falling back to force-stop + launcher intent");
                }
            }
        }
        if !clean_started {
            // No resolvable activity, or the explicit start failed: the old
            // force-stop + launcher-intent path resumes the persisted task
            // (stale route possible), but a stale route beats no relaunch.
            adb::shell(serial, &format!("am force-stop {}", package_name))
                .await
                .map_err(|e| format!("force-stop failed: {e}"))?;
            // No idle wait in the launch: the render wait below hands the app back.
            let resp = self
                .launch_package(serial, Uuid::new_v4().to_string(), package_name, false, 0)
                .await
                .map_err(|e| e.message().to_string())?
                .into_inner();
            if !resp.success {
                return Err(resp.error_message);
            }
        }
        self.finish_android_relaunch(package_name).await;
        Ok(())
    }

    /// Hand a relaunched Android app back once it has drawn content, without
    /// waiting for its screen to go idle (PILOT-1553).
    ///
    /// UiAutomation calls a screen idle after 500 ms with no accessibility
    /// event. A launch screen or first screen that animates (a spinner, a
    /// Lottie splash, the Expo template's spinning logo) never gives it that,
    /// so the idle wait that used to run here held every restart and clear
    /// reset for its whole 10 s cap. The render wait is the readiness that
    /// matters for what comes next (a deep link sent into a still-booting app
    /// is lost); the SDK's session check settles the screen briefly
    /// afterwards, and every action and assertion waits for its own target.
    ///
    /// An agent that is gone ends the wait at once, without failing the
    /// rung: the SDK's readiness check that follows every reset restarts the
    /// agent, where a failed restart rung would fall through to clearing the
    /// app's data and fail the reset.
    async fn finish_android_relaunch(&self, package_name: &str) {
        if let Err(e) = self
            .wait_for_android_rendered_content(package_name, ANDROID_RENDER_READY_TIMEOUT)
            .await
        {
            warn!(error = %e, "relaunched app's render wait ended: the agent is unreachable");
        }
    }

    /// Wait until the app has drawn real content (a node of its own package
    /// carrying text or a content description), so a deep link or
    /// interaction issued right after a relaunch isn't lost into a booting RN
    /// app. Bounded and best-effort: returns whether the content appeared
    /// within `timeout`.
    ///
    /// The agent's `waitForAppReady` polls the live window roots and stops at
    /// the first such node (PILOT-976), or at a screen without any that has
    /// stopped changing (PILOT-1564); an agent that predates it gets the old
    /// full-dump polling. A failed agent call is retried within the budget,
    /// as the dump polling ignored a failed dump, unless the agent no longer
    /// answers a ping: then the agent's error is returned at once, as there
    /// is nothing left to wait for.
    pub(super) async fn wait_for_android_rendered_content(
        &self,
        package_name: &str,
        timeout: Duration,
    ) -> Result<bool, String> {
        let started = tokio::time::Instant::now();
        let deadline = started + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let remaining_ms = remaining.as_millis() as u64;
            let result = self
                .send_agent_command_with_timeout(
                    &AgentCommand::WaitForAppReady {
                        package: package_name.to_string(),
                        timeout_ms: remaining_ms,
                        still_screen: None,
                    },
                    remaining_ms + ANDROID_RENDER_READY_TRANSPORT_SLACK_MS,
                )
                .await;
            let answer = classify_agent_ready_answer(&result);
            let ready = match answer {
                AgentReadyAnswer::Ready => true,
                AgentReadyAnswer::NotReady => false,
                AgentReadyAnswer::Unsupported => {
                    self.poll_hierarchy_for_rendered_content(package_name, deadline)
                        .await
                }
                AgentReadyAnswer::Failed => {
                    if let Err(status) = &result {
                        if let Some(gone) = self.android_agent_gone(status).await {
                            return Err(gone);
                        }
                    }
                    if tokio::time::Instant::now() < deadline {
                        tokio::time::sleep(ANDROID_RENDER_READY_POLL.min(remaining)).await;
                        continue;
                    }
                    false
                }
            };
            crate::timing::timing_log!(
                "kind=app_ready name={:?} reason={} dur_ms={} ready={}",
                answer,
                agent_ready_reason(&result),
                started.elapsed().as_millis(),
                ready
            );
            return Ok(ready);
        }
    }

    /// After the agent connection failed with `status`: the error to report
    /// when the agent is gone (it does not answer a ping either), `None` when
    /// it still answers and the failure was the connection's. A timed-out
    /// call is not asked about: the agent was busy, not gone, and the wait's
    /// budget is spent by then.
    async fn android_agent_gone(&self, status: &Status) -> Option<String> {
        let message = status.message();
        if message.contains("timed out") || message.contains("Timed out") {
            return None;
        }
        let params = Self::agent_params(&*self.agent.read().await).ok()?;
        match agent_comms::ping_agent_port(params.host_port).await {
            Ok(()) => None,
            Err(ping) => {
                debug!(error = %ping, "agent did not answer a ping after a failed render wait");
                Some(format!(
                    "The Tapsmith agent on the device stopped answering ({message}). It may have \
                     crashed or been stopped; a test run restarts it before the next test."
                ))
            }
        }
    }

    /// Wait until the iOS app has drawn real content (PILOT-1058): the
    /// agent's `waitForAppReady` reads the app's snapshot with the warm
    /// deep-link path's own content test. Right after a launch a React
    /// Native app is a bare shell (application, window, empty containers)
    /// until its bundle renders; a warm deep link sent then finds no content
    /// and falls back to a cold relaunch, and the hooks marker is not there
    /// to read.
    ///
    /// A first screen with no content at all (a canvas, a game, an empty
    /// screen) also ends the wait once it has held still (PILOT-1567), except
    /// in a React Native app ([`Self::ios_still_screen_counts`]).
    ///
    /// `Some(ready)` is the agent's answer (`false` when the budget passed
    /// first, or every call failed); `None` means the agent predates the
    /// command, and the caller uses its own readiness check. Bounded and
    /// best-effort: never an error.
    pub(super) async fn wait_for_ios_rendered_content(
        &self,
        package_name: &str,
        timeout: Duration,
    ) -> Option<bool> {
        let started = tokio::time::Instant::now();
        let deadline = started + timeout;
        let still_screen =
            still_screen_within(deadline, self.ios_still_screen_counts(package_name)).await;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let remaining_ms = remaining.as_millis() as u64;
            let result = self
                .send_agent_command_with_timeout(
                    &AgentCommand::WaitForAppReady {
                        package: package_name.to_string(),
                        timeout_ms: remaining_ms,
                        still_screen: Some(still_screen),
                    },
                    remaining_ms + IOS_RENDER_READY_TRANSPORT_SLACK_MS,
                )
                .await;
            let answer = classify_agent_ready_answer(&result);
            let ready = match answer {
                AgentReadyAnswer::Ready => Some(true),
                AgentReadyAnswer::NotReady => Some(false),
                AgentReadyAnswer::Unsupported => None,
                AgentReadyAnswer::Failed => {
                    if tokio::time::Instant::now() < deadline {
                        tokio::time::sleep(IOS_RENDER_READY_RETRY.min(remaining)).await;
                        continue;
                    }
                    Some(false)
                }
            };
            crate::timing::timing_log!(
                "kind=app_ready name={:?} reason={} still_screen={} dur_ms={} ready={:?}",
                answer,
                agent_ready_reason(&result),
                still_screen,
                started.elapsed().as_millis(),
                ready
            );
            return ready;
        }
    }

    /// Whether a still, text-free screen may end the iOS render wait for
    /// `bundle_id` (PILOT-1567): not in a React Native app, which shows a
    /// bare, still shell while its bundle loads, before it can take a deep
    /// link or show the hooks marker. An app whose bundle cannot be read is
    /// taken as native, as the Android agent does.
    async fn ios_still_screen_counts(&self, bundle_id: &str) -> bool {
        !self
            .ios_app_is_react_native(bundle_id)
            .await
            .unwrap_or(false)
    }

    /// Store the iOS agent's launch config, and forget which apps are React
    /// Native: a new config may name a different `.app` for the same bundle
    /// id, and the reinstalls that follow (clearAppData, restoreAppState on a
    /// physical device) install that one.
    async fn set_ios_agent_config(&self, config: IosAgentConfig) {
        *self.ios_agent_config.write().await = Some(config);
        self.ios_react_native_apps.write().await.clear();
    }

    /// Whether `bundle_id` is a React Native app, read from its installed
    /// `.app` bundle and remembered until the agent is next started
    /// ([`Self::set_ios_agent_config`]); `None` when no bundle could be
    /// found.
    async fn ios_app_is_react_native(&self, bundle_id: &str) -> Option<bool> {
        let serial = self
            .device_manager
            .read()
            .await
            .active_device()
            .map(|d| d.serial.clone())
            .unwrap_or_default();
        let key = format!("{serial}\u{0}{bundle_id}");
        if let Some(known) = self.ios_react_native_apps.read().await.get(&key) {
            return Some(*known);
        }
        let bundle = self.ios_app_bundle_path(&serial, bundle_id).await?;
        let react_native = ios_bundle_is_react_native(std::path::Path::new(&bundle));
        debug!(
            bundle_id,
            bundle, react_native, "read whether the iOS app is React Native"
        );
        self.ios_react_native_apps
            .write()
            .await
            .insert(key, react_native);
        Some(react_native)
    }

    /// The `.app` bundle of `bundle_id`: the session's `app` when it is that
    /// app, else on a simulator the installed one.
    async fn ios_app_bundle_path(&self, serial: &str, bundle_id: &str) -> Option<String> {
        let configured = self
            .ios_agent_config
            .read()
            .await
            .as_ref()
            .filter(|c| c.target_package == bundle_id)
            .and_then(|c| c.app_path.clone())
            .filter(|p| std::path::Path::new(p).is_dir());
        if configured.is_some() {
            return configured;
        }
        if serial.is_empty() || self.is_active_ios_physical().await {
            return None;
        }
        match ios::device::get_app_bundle_path(serial, bundle_id).await {
            Ok(path) => Some(path),
            Err(e) => {
                debug!(bundle_id, error = %e, "could not find the iOS app's bundle");
                None
            }
        }
    }

    /// [`Self::wait_for_android_rendered_content`] for an agent without
    /// `waitForAppReady`: a full hierarchy dump per poll. Each dump gets only
    /// what is left of the budget (at most 5 s), so a stalled dump cannot
    /// carry the wait past its deadline.
    async fn poll_hierarchy_for_rendered_content(
        &self,
        package_name: &str,
        deadline: tokio::time::Instant,
    ) -> bool {
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let dump_timeout_ms = (remaining.as_millis() as u64).clamp(1, 5_000);
            if let Some(xml) = self.current_hierarchy_xml(dump_timeout_ms).await {
                if android_hierarchy_has_rendered_content(&xml, package_name) {
                    return true;
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            tokio::time::sleep(ANDROID_RENDER_READY_POLL.min(remaining)).await;
        }
    }

    /// Wipe app data — the `clear` rung of the reset ladder, without the
    /// relaunch. Mirrors the `ClearAppData` RPC's platform behaviour.
    async fn clear_app_data_inner(&self, serial: &str, package_name: &str) -> Result<(), String> {
        self.backend()
            .await
            .map_err(|e| e.message().to_string())?
            .wipe_app_data(serial, package_name)
            .await
    }

    /// Require the active device's platform, returning a gRPC error if
    /// no device has been selected.
    async fn require_platform(&self) -> Result<Platform, Status> {
        self.active_platform()
            .await
            .ok_or_else(|| Status::failed_precondition("No device selected. Call SetDevice first."))
    }

    /// The active device's platform backend. Fails like [`Self::require_platform`]
    /// when no device is selected.
    async fn backend(&self) -> Result<Box<dyn DeviceBackend + '_>, Status> {
        let platform = self.require_platform().await?;
        Ok(device_backend::for_platform(self, platform))
    }

    async fn error_screenshot(&self) -> Vec<u8> {
        let dm = self.device_manager.read().await;
        let serial = dm.active_serial().map(String::from);
        let platform = dm.active_device().map(|d| d.platform);
        drop(dm);
        match (serial.as_deref(), platform) {
            (Some(s), Some(p)) => screenshot::capture_for_error(Some(s), p).await,
            _ => Vec::new(), // No device selected — can't capture
        }
    }

    async fn action_error(
        &self,
        request_id: String,
        error_type: &str,
        error_message: String,
    ) -> Response<proto::ActionResponse> {
        let screenshot = self.error_screenshot().await;
        Response::new(proto::ActionResponse {
            request_id,
            success: false,
            error_type: error_type.to_string(),
            error_message,
            screenshot,
            app_launched_fresh: false,
            warning: String::new(),
        })
    }

    /// Apply `reducedMotion` to the device just selected (PILOT-971): restore
    /// the previous device's scales if this daemon moved off one it had
    /// turned off, then turn this one's off, or undo or recover them, as
    /// `want` and any owner record say. Never fails selection. The iOS
    /// simulator half is `select_ios_animation_speed`.
    async fn select_animation_scales(&self, serial: &str, want: Option<bool>) {
        self.select_ios_animation_speed(serial, want).await;
        let mut applied = self.animation_scales.lock().await;
        let host = crate::android_animation_scales::RealHost;
        if let Some(previous) = applied.as_ref().filter(|a| a.serial != serial) {
            crate::android_animation_scales::restore(
                &host,
                previous,
                crate::android_animation_scales::SELECT_TIMEOUT,
            )
            .await;
            *applied = None;
        }
        if self.active_platform().await != Some(Platform::Android) {
            return;
        }
        let Some(dir) = crate::android_animation_scales::records_dir() else {
            return;
        };
        *applied =
            crate::android_animation_scales::on_select(&host, &dir, serial, want, applied.as_ref())
                .await;
    }

    /// Put back the Android animation scales and the iOS simulator animation
    /// speed this daemon changed. Called at graceful shutdown.
    pub async fn restore_animation_scales(&self) {
        let android = async {
            if let Some(applied) = self.animation_scales.lock().await.take() {
                crate::android_animation_scales::restore(
                    &crate::android_animation_scales::RealHost,
                    &applied,
                    crate::android_animation_scales::SHUTDOWN_TIMEOUT,
                )
                .await;
            }
        };
        let ios = async {
            if let Some(applied) = self.ios_animation_speed.lock().await.take_applied() {
                ios::animation_speed::restore(
                    &ios::animation_speed::RealHost,
                    &applied,
                    ios::animation_speed::SHUTDOWN_TIMEOUT,
                )
                .await;
            }
        };
        tokio::join!(android, ios);
    }

    /// The iOS half of `reducedMotion` on device selection: restore the
    /// previous simulator if this daemon moved off one it had sped up, then
    /// speed this one up, or undo or recover it, as `want` and any owner
    /// record say. Simulators only; never fails selection.
    async fn select_ios_animation_speed(&self, serial: &str, want: Option<bool>) {
        let mut speed = self.ios_animation_speed.lock().await;
        let host = ios::animation_speed::RealHost;
        if let Some(previous) = speed.applied().filter(|a| a.udid != serial).cloned() {
            ios::animation_speed::restore(&host, &previous, ios::animation_speed::SELECT_TIMEOUT)
                .await;
            speed.take_applied();
        }
        speed.leave();
        if self.active_platform().await != Some(Platform::Ios) {
            return;
        }
        if self.is_active_ios_physical().await {
            if want == Some(true) {
                info!(
                    %serial,
                    "reducedMotion is not applied on physical iOS devices; animations run at normal speed"
                );
            }
            return;
        }
        let Some(dir) = ios::animation_speed::records_dir() else {
            return;
        };
        speed.select(&host, &dir, serial, want).await;
    }

    /// Before a fresh iOS agent start (StartAgent, or the daemon's own agent
    /// restart): try again a speed-up that selection could not put in place
    /// (PILOT-1073), or set the sped-up animations' flag again if the
    /// simulator lost it, as a reboot by the SDK's session recovery does.
    /// One `simctl spawn` read when nothing was lost; nothing at all without
    /// the option. Returns the warning for the run when the speed-up is still
    /// owed afterwards.
    async fn ensure_ios_animation_speed(&self, serial: &str) -> Option<String> {
        let mut speed = self.ios_animation_speed.lock().await;
        if speed.owed().is_none() && speed.applied().is_none_or(|a| a.udid != serial) {
            return None;
        }
        let dir = ios::animation_speed::records_dir()?;
        speed
            .before_agent_start(&ios::animation_speed::RealHost, &dir, serial)
            .await
    }

    /// Clean up network proxy state: revert device proxy settings, remove CA
    /// cert, and stop the proxy. Called during graceful shutdown to ensure the
    /// device isn't left with a dangling proxy configuration.
    pub async fn cleanup_network_proxy(&self) {
        // Take the iOS redirect handle out of its slot now so we can
        // deterministically drop it BEFORE `proxy.stop()` runs below.
        // Dropping the handle closes the SE control channel (removing
        // this worker's PID filter), aborts the accept/refresh/launcher
        // tasks, and aborts any in-flight per-flow handlers. Without
        // this ordering, those background tasks would keep dispatching
        // new flows into the proxy state we're about to tear down.
        //
        // Note: `let _ios_redirect = ...` would drop at end-of-scope
        // (after `proxy.stop()`) because Rust drops locals in reverse
        // declaration order. We rely on an explicit `drop()` call below
        // to get the right ordering.
        //
        // The `network_proxy` write guard is held across every slot take below
        // — the same guard `start_network_capture` holds while it fills them —
        // so a start can neither be half-way through filling the slots nor
        // begin between our takes. Otherwise a lease stored around our take is
        // orphaned (host proxy pointing at a stopped listener) or released
        // under a capture that has just started.
        let mut proxy_guard = self.network_proxy.write().await;
        let proxy = proxy_guard.take();
        #[cfg(target_os = "macos")]
        let ios_redirect = self.ios_redirect.write().await.take();
        #[cfg(target_os = "macos")]
        let system_proxy = self.ios_system_proxy.write().await.take();
        let serial = self.proxy_device_serial.write().await.take();
        let platform = self.proxy_platform.write().await.take();
        let reverse_ports = capture_reverse_ports(
            self.proxy_reverse_port.write().await.take(),
            self.proxy_os_service_redirect.write().await.take(),
        );
        let ca_cert_path = self.proxy_ca_cert_path.write().await.take();
        let preinstalled_ca_serial = self.preinstalled_ca_serial.write().await.take();
        self.proxy_http_ports.write().await.clear();
        let used_iptables = std::mem::replace(&mut *self.proxy_uses_iptables.write().await, false);
        *self.proxy_route.write().await = proto::NetworkCaptureRoute::Unspecified;
        self.proxy_start_warnings.write().await.clear();
        drop(proxy_guard);

        // Reset macOS system proxy if we set it as a fallback.
        #[cfg(target_os = "macos")]
        if let Some(lease) = system_proxy {
            ios::system_proxy::release(lease).await;
        }

        // A CA put in when the device was selected, which no capture start
        // took over (the session never captured): remove it the way a capture
        // stop would.
        if let (None, Some(cert_path), Some(ca_serial)) =
            (&serial, &ca_cert_path, &preinstalled_ca_serial)
        {
            if let Err(e) = adb::shell_with_timeout(
                ca_serial,
                &format!("rm -f {cert_path}"),
                ANDROID_PROXY_CLEANUP_TIMEOUT,
            )
            .await
            {
                warn!(serial = %ca_serial, "Failed to remove pre-installed CA cert on shutdown: {e}");
            }
        }

        if let Some(serial) = &serial {
            // A capture with no recorded platform is reverted the Android way, as before.
            device_backend::for_platform(self, platform.unwrap_or(Platform::Android))
                .release_capture_route_on_shutdown(
                    serial,
                    reverse_ports,
                    ca_cert_path,
                    used_iptables,
                )
                .await;
        }

        // Explicit drop BEFORE `proxy.stop()` — see comment above. On
        // non-macOS this no-ops because `ios_redirect` doesn't exist.
        #[cfg(target_os = "macos")]
        drop(ios_redirect);

        if let Some(proxy) = proxy {
            let _ = proxy.stop().await;
        }
    }

    /// Clean up WebView port forwards and proxy processes on shutdown.
    pub async fn cleanup_webview_state(&self) {
        // Clean up Android ADB port forwards
        let forwards: Vec<u16> = self.webview_forwards.read().await.keys().copied().collect();
        if !forwards.is_empty() {
            if let Some(serial) = self.device_manager.read().await.active_serial() {
                let serial = serial.to_string();
                for port in forwards {
                    if let Err(e) =
                        adb::remove_forward_with_timeout(&serial, port, WEBVIEW_ADB_TIMEOUT).await
                    {
                        warn!(
                            port,
                            "Failed to remove WebView port forward on shutdown: {e}"
                        );
                    }
                }
            }
            self.webview_forwards.write().await.clear();
        }

        // Drop the iOS webkit debug proxy (kills the child process)
        #[cfg(target_os = "macos")]
        {
            let _ = self.webkit_debug_proxy.write().await.take();
        }
    }

    async fn make_action_response(
        &self,
        request_id: String,
        result: Result<AgentResponse, Status>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        match result {
            Ok(resp) if resp.success => Ok(Response::new(proto::ActionResponse {
                request_id,
                success: true,
                error_type: String::new(),
                error_message: String::new(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            })),
            Ok(resp) => {
                let screenshot = self.error_screenshot().await;
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: resp.error_type.unwrap_or_default(),
                    error_message: resp.error.unwrap_or_else(|| "Unknown error".to_string()),
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
            Err(status) => {
                let screenshot = self.error_screenshot().await;
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "INTERNAL".to_string(),
                    error_message: status.message().to_string(),
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
        }
    }

    /// Check an app id (an Android package name or an iOS bundle id) before it
    /// reaches adb, simctl or the agent, by the active device's platform rules
    /// — see [`validate_app_id`].
    #[allow(clippy::result_large_err)] // Status is tonic's standard error type
    async fn check_app_id(&self, name: &str) -> Result<(), Status> {
        validate_app_id(name, self.active_platform().await)
    }

    /// Validate that a string looks like a valid Android permission (e.g. `android.permission.CAMERA`).
    #[allow(clippy::result_large_err)]
    fn validate_permission(perm: &str) -> Result<(), Status> {
        if perm.is_empty() {
            return Err(Status::invalid_argument("permission is required"));
        }
        if !perm
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
        {
            return Err(Status::invalid_argument(format!(
                "invalid permission: {perm:?} — must contain only alphanumeric characters, dots, and underscores"
            )));
        }
        Ok(())
    }

    /// Validate that a string looks like a valid Android activity name (e.g. `.MainActivity`).
    #[allow(clippy::result_large_err)]
    fn validate_activity(activity: &str) -> Result<(), Status> {
        if !activity
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '$')
        {
            return Err(Status::invalid_argument(format!(
                "invalid activity name: {activity:?}"
            )));
        }
        Ok(())
    }

    /// Run an ADB shell command and return a success/failure ActionResponse.
    async fn adb_action(
        &self,
        request_id: String,
        command: &str,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let serial = self.active_serial().await?;
        self.adb_action_on(request_id, &serial, command).await
    }

    /// [`Self::adb_action`] on `serial` rather than the active device.
    async fn adb_action_on(
        &self,
        request_id: String,
        serial: &str,
        command: &str,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        match adb::shell(serial, command).await {
            Ok(_) => Ok(Response::new(proto::ActionResponse {
                request_id,
                success: true,
                error_type: String::new(),
                error_message: String::new(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            })),
            Err(e) => {
                let screenshot = self.error_screenshot().await;
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "ADB_COMMAND_FAILED".to_string(),
                    error_message: e.to_string(),
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
        }
    }

    /// A HID touch's success, with the warning the agent gave for it, if any.
    #[cfg(target_os = "macos")]
    fn touch_response(
        request_id: String,
        warning: Option<String>,
    ) -> Response<proto::ActionResponse> {
        let mut response = Self::success_action_response(request_id);
        response.get_mut().warning = warning.unwrap_or_default();
        response
    }

    /// The answer for a touch the agent made, with the warning it gives for
    /// it, if any.
    async fn make_touch_response(
        &self,
        request_id: String,
        result: Result<AgentResponse, Status>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let asked = matches!(&result, Ok(resp) if resp.success && keyboard_stayed_up(resp));
        let mut response = self.make_action_response(request_id, result).await?;
        if let Some(warning) = self.keyboard_after_touch(asked).await {
            response.get_mut().warning = warning;
        }
        Ok(response)
    }

    /// The warning for a touch just made, when the agent asked to be asked
    /// about the keyboard after it. The touch was made, so a check that fails
    /// or runs out of time is no warning, never an error. Sent raw: a timed
    /// out check is no reason to restart a physical device's agent.
    async fn keyboard_after_touch(&self, keyboard_stayed_up: bool) -> Option<String> {
        if !keyboard_stayed_up {
            return None;
        }
        let result = self
            .send_agent_command_raw(
                &AgentCommand::KeyboardAfterTouch {},
                KEYBOARD_AFTER_TOUCH_TIMEOUT_MS,
            )
            .await;
        match result {
            Ok(resp) => agent_warning(&resp),
            Err(e) => {
                debug!(error = %e, "could not check the keyboard after the touch");
                None
            }
        }
    }

    fn success_action_response(request_id: String) -> Response<proto::ActionResponse> {
        Response::new(proto::ActionResponse {
            request_id,
            success: true,
            error_type: String::new(),
            error_message: String::new(),
            screenshot: Vec::new(),
            app_launched_fresh: false,
            warning: String::new(),
        })
    }

    /// End a public Android launch (`launchApp()` / `restartApp()`): with
    /// `wait_for_idle`, hand the app back once it has drawn content
    /// (PILOT-1559), or settled on a still screen without any, as the reset
    /// ladder's relaunches do ([`Self::finish_android_relaunch`]). Bounded:
    /// a screen that never gets there is handed back as it is. Only an agent
    /// that is gone fails the launch, with its error (PILOT-1564).
    ///
    /// The launch used to end in an idle wait. UiAutomation calls a screen
    /// idle after 500 ms with no accessibility event, which a screen that
    /// animates (a spinner, a Lottie splash, the Expo template's spinning
    /// logo) never gives it, so such a launch took the wait's whole 10 s cap,
    /// or failed when the answer came back after the transport's deadline.
    /// Like `page.goto()` waiting for `load` rather than network idle, the
    /// first content is the readiness. A short settle after it was measured
    /// and left out: on an animating screen it added its whole cap to the
    /// launch and brought the test's next assertion no sooner, since every
    /// action and assertion waits for its own target.
    async fn finish_launch(
        &self,
        request_id: String,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        if wait_for_idle {
            if let Err(e) = self
                .wait_for_android_rendered_content(
                    package_name,
                    android_launch_render_timeout(idle_timeout_ms),
                )
                .await
            {
                let screenshot = self.error_screenshot().await;
                return Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "AGENT_CONNECTION_FAILED".to_string(),
                    error_message: format!("App launched, but waiting for it to draw failed: {e}"),
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }));
            }
        }

        Ok(Self::success_action_response(request_id))
    }

    /// Launch an app via ADB shell command, optionally wait for it
    /// ([`Self::finish_launch`]), and return a success/failure ActionResponse.
    /// Shared by `launch_app` and `restart_app`.
    async fn launch_and_idle(
        &self,
        serial: &str,
        request_id: String,
        package_name: &str,
        launch_cmd: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        match android_am_start(serial, launch_cmd).await {
            Ok(_) => {
                self.finish_launch(request_id, package_name, wait_for_idle, idle_timeout_ms)
                    .await
            }
            Err(reason) => Ok(self
                .launch_failed(
                    request_id,
                    format!(
                        "Failed to launch app: {reason}. Check the activity name (`activity` in \
                         tapsmith.config.ts, or launchApp's `activity` option)."
                    ),
                )
                .await),
        }
    }

    /// The activity the session's config names for `package_name`, if any.
    async fn configured_launch_activity(&self, package_name: &str) -> Option<String> {
        self.android_configured_activity
            .read()
            .await
            .as_ref()
            .filter(|(pkg, _)| pkg == package_name)
            .map(|(_, activity)| activity.clone())
    }

    /// Record the config's activity for its app from a StartAgent request
    /// (empty fields clear it).
    async fn set_configured_launch_activity(&self, req: &proto::StartAgentRequest) {
        let configured = (!req.target_package.is_empty() && !req.launch_activity.trim().is_empty())
            .then(|| {
                (
                    req.target_package.clone(),
                    req.launch_activity.trim().to_string(),
                )
            });
        *self.android_configured_activity.write().await = configured;
    }

    /// The cached launcher activity of `package_name`, if any.
    async fn cached_launcher_activity(&self, package_name: &str) -> Option<String> {
        self.android_launcher_activity
            .read()
            .await
            .get(package_name)
            .cloned()
    }

    /// The launcher-cache epoch to pass to [`Self::cache_launcher_activity`],
    /// read before the resolution it guards starts.
    fn launcher_epoch(&self) -> u64 {
        self.android_launcher_epoch
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Record what resolving `package_name`'s launcher activity found
    /// (`None` forgets it), unless an install landed since `epoch` was read:
    /// the answer may then be the replaced build's.
    async fn cache_launcher_activity(
        &self,
        package_name: &str,
        activity: Option<String>,
        epoch: u64,
    ) {
        let mut cache = self.android_launcher_activity.write().await;
        if self.launcher_epoch() != epoch {
            return;
        }
        match activity {
            Some(activity) => {
                cache.insert(package_name.to_string(), activity);
            }
            None => {
                cache.remove(package_name);
            }
        }
    }

    /// Forget every cached launcher activity, including any resolution still
    /// in flight: an install may have changed them.
    async fn forget_launcher_activities(&self) {
        let mut cache = self.android_launcher_activity.write().await;
        self.android_launcher_epoch
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        cache.clear();
    }

    /// The launcher activity of `package_name`: cached, or resolved now and
    /// cached. `None` when it cannot be resolved.
    async fn launcher_activity(&self, serial: &str, package_name: &str) -> Option<String> {
        if let Some(activity) = self.configured_launch_activity(package_name).await {
            return Some(activity);
        }
        if let Some(activity) = self.cached_launcher_activity(package_name).await {
            return Some(activity);
        }
        let epoch = self.launcher_epoch();
        let resolved = self
            .resolve_launcher_activity(serial, package_name)
            .await
            .ok()
            .flatten()?;
        self.cache_launcher_activity(package_name, Some(resolved.clone()), epoch)
            .await;
        Some(resolved)
    }

    async fn resolve_launcher_activity(
        &self,
        serial: &str,
        package_name: &str,
    ) -> Result<Option<String>, Status> {
        // Every MAIN/LAUNCHER activity of the package first: with two (a
        // debug build's LeakCanary), `resolve-activity` answers the system
        // chooser instead of either (PILOT-1402). The resolve commands stay
        // for Android versions without `query-activities`.
        let commands = [
            format!(
                "cmd package query-activities --brief {ANDROID_LAUNCHER_INTENT_ARGS} {package_name}"
            ),
            format!(
                "cmd package resolve-activity --brief {ANDROID_LAUNCHER_INTENT_ARGS} {package_name}"
            ),
            format!("pm resolve-activity --brief {package_name}"),
        ];

        for command in commands {
            let output = adb::shell_lenient(serial, &command)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;

            let activities = parse_launcher_activities(&output, package_name);
            if let Some(activity) = pick_launcher_activity(&activities) {
                if activities.len() > 1 {
                    debug!(package = %package_name, ?activities, %activity, "several launcher activities; picked the app's own");
                }
                return Ok(Some(activity));
            }
        }

        Ok(None)
    }

    async fn launch_package(
        &self,
        serial: &str,
        request_id: String,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        // The relaunched process may render a marker an earlier probe missed
        // (see `nav_probe_found_no_marker`).
        *self.nav_probe_found_no_marker.write().await = false;

        // Start the launcher component directly, with the intent a launcher
        // tap sends (PILOT-976). `monkey` starts a VM of its own for the same
        // intent; it stays the last resort for a package whose launcher
        // activity cannot be resolved or started.
        //
        // The config's activity first: a refusal there is the user's to fix,
        // so it fails loudly instead of launching something else (PILOT-1402).
        if let Some(activity) = self.configured_launch_activity(package_name).await {
            return match self
                .android_launcher_start(serial, package_name, &activity)
                .await
            {
                Ok(()) => {
                    self.finish_launch(request_id, package_name, wait_for_idle, idle_timeout_ms)
                        .await
                }
                Err(LauncherStartError::Refused(reason)) => Ok(self
                    .launch_failed(
                        request_id,
                        configured_activity_refused_message(package_name, &activity, &reason),
                    )
                    .await),
                Err(LauncherStartError::AppDidNotStart(message)) => {
                    Ok(self.launch_failed(request_id, message).await)
                }
            };
        }

        // Then the resolved one. A refused cached entry (the app was
        // reinstalled with another launcher activity) is resolved again, once.
        let mut refused: Option<(String, String)> = None;
        for _ in 0..2 {
            let Some(activity) = self.launcher_activity(serial, package_name).await else {
                break;
            };
            if refused
                .as_ref()
                .is_some_and(|(tried, _)| *tried == activity)
            {
                break;
            }
            match self
                .android_launcher_start(serial, package_name, &activity)
                .await
            {
                Ok(()) => {
                    return self
                        .finish_launch(request_id, package_name, wait_for_idle, idle_timeout_ms)
                        .await;
                }
                Err(LauncherStartError::AppDidNotStart(message)) => {
                    return Ok(self.launch_failed(request_id, message).await);
                }
                Err(LauncherStartError::Refused(reason)) => {
                    self.android_launcher_activity
                        .write()
                        .await
                        .remove(package_name);
                    warn!(%activity, %reason, "launcher intent refused");
                    refused = Some((activity, reason));
                }
            }
        }

        let monkey = adb::shell_lenient(
            serial,
            &format!("{} 2>&1", android_monkey_launch_cmd(package_name)),
        )
        .await
        .map_err(|e| e.to_string())
        .and_then(|out| monkey_launch_result(&out));
        match monkey {
            Ok(()) => {
                self.finish_launch(request_id, package_name, wait_for_idle, idle_timeout_ms)
                    .await
            }
            Err(monkey_reason) => {
                let installed = android_package_installed(serial, package_name).await;
                let message = unresolved_launcher_message(
                    package_name,
                    installed,
                    refused
                        .as_ref()
                        .map(|(activity, reason)| (activity.as_str(), reason.as_str())),
                    &monkey_reason,
                );
                Ok(self.launch_failed(request_id, message).await)
            }
        }
    }

    /// Send `package_name`'s launcher intent for `activity`, as a launcher
    /// tap does: a running app's task comes back as it was (PILOT-976).
    ///
    /// A task can outlive its app: stopping an app while a permission prompt
    /// is up leaves the prompt, the permission controller's activity, alone
    /// in the app's task. The launcher intent brings that task back and
    /// starts nothing, so the app never runs behind the prompt (PILOT-1562).
    /// When `am start` reused a task, the app is not running and another
    /// app's screen is on top ([`android_task_without_app`]), the app is
    /// started again on a cleared task, as the reset rungs start it. Ordinary
    /// launches pay nothing for this: a cold start creates its task, and a
    /// running app answers the one `pidof` (or, when its activities run in
    /// a process of another name, the activity manager's process list).
    async fn android_launcher_start(
        &self,
        serial: &str,
        package_name: &str,
        activity: &str,
    ) -> Result<(), LauncherStartError> {
        let output = android_am_start(serial, &android_launcher_intent_cmd(package_name, activity))
            .await
            .map_err(LauncherStartError::Refused)?;
        if !am_start_reused_task(&output) {
            return Ok(());
        }
        let running =
            android_app_has_process(serial, package_name, ANDROID_APP_PROCESS_PROBE_TIMEOUT).await;
        let resumed = if running == Some(false) {
            android_resumed_component(serial).await
        } else {
            None
        };
        let Some(on_screen) = android_task_without_app(package_name, running, resumed.as_ref())
        else {
            return Ok(());
        };
        info!(
            package = %package_name, %on_screen,
            "the app's task holds only another app's screen; starting the app on a cleared task"
        );
        let cmd = android_launcher_intent_cmd_clearing_task(package_name, activity);
        let reason = match android_am_start(serial, &cmd).await {
            // Wait for the process, so that the launch's render wait reads
            // the app's screen, not the old prompt on its way out.
            Ok(output) if !am_start_reused_task(&output) => {
                if android_app_process_started(serial, package_name).await {
                    return Ok(());
                }
                format!(
                    "its process did not start within {} s",
                    ANDROID_APP_PROCESS_START_TIMEOUT.as_secs()
                )
            }
            Ok(output) => output
                .lines()
                .map(str::trim)
                .find(|line| line.starts_with("Warning:"))
                .unwrap_or("am start started no activity")
                .to_string(),
            Err(reason) => reason,
        };
        Err(LauncherStartError::AppDidNotStart(
            app_did_not_start_message(package_name, &on_screen, &reason),
        ))
    }

    /// A failed launch's answer, with a screenshot of the device.
    async fn launch_failed(
        &self,
        request_id: String,
        error_message: String,
    ) -> Response<proto::ActionResponse> {
        let screenshot = self.error_screenshot().await;
        Response::new(proto::ActionResponse {
            request_id,
            success: false,
            error_type: "LAUNCH_FAILED".to_string(),
            error_message,
            screenshot,
            app_launched_fresh: false,
            warning: String::new(),
        })
    }

    /// Query dumpsys for the current resumed activity and return `(package, activity)`.
    async fn get_current_component(&self) -> Result<Option<(String, String)>, Status> {
        let serial = self.active_serial().await?;
        let output = adb::shell_lenient(&serial, ANDROID_RESUMED_ACTIVITY_CMD)
            .await
            .map_err(|e| Status::internal(e.to_string()))?;

        Ok(parse_component_name(&output))
    }

    /// Start (or reuse) `udid`'s HID helper, and make sure its touches reach
    /// the simulator's touchscreen: once a session, before the first HID
    /// touch, the agent is asked (`hid_reach`). Err — the caller uses the
    /// agent's touch — when the helper cannot start, or when its touches
    /// would be dropped (said once a session).
    #[cfg(target_os = "macos")]
    async fn ensure_hid(&self, udid: &str) -> anyhow::Result<()> {
        self.hid_injector.ensure(udid).await?;
        let mut known = self.hid_reach.lock().await;
        let reach = match known.get(udid) {
            Some(reach) => reach.clone(),
            None => {
                let answer = self
                    .send_agent_command_with_timeout(
                        &AgentCommand::HidTouchInput {},
                        HID_REACH_QUESTION_MS,
                    )
                    .await;
                let Some(reach) = hid_reach::reach_from_answer(&answer) else {
                    debug!(
                        udid,
                        "the agent could not say whether HID touches land; using HID"
                    );
                    return Ok(());
                };
                if let hid_reach::HidReach::Unreachable(why) = &reach {
                    let instead =
                        if hid_required_from(std::env::var(REQUIRE_IOS_HID_ENV).ok().as_deref()) {
                            format!("{REQUIRE_IOS_HID_ENV} is set, so they fail instead")
                        } else {
                            "Taps, double taps, long presses and scroll drags use the agent's \
                         synthesized touches for this session instead"
                                .to_string()
                        };
                    warn!(
                        udid,
                        "iOS simulator HID touches would not reach the app: {why}. {instead}"
                    );
                }
                known.insert(udid.to_string(), reach.clone());
                reach
            }
        };
        match reach {
            hid_reach::HidReach::Reachable => Ok(()),
            hid_reach::HidReach::Unreachable(why) => Err(anyhow::anyhow!(why)),
        }
    }

    /// Forget what the agent said about the HID helper's reach, and whether a
    /// HID drag has moved a list: both hold for one boot of the simulator, so
    /// they are asked and learned again after an agent start or restart.
    #[cfg(target_os = "macos")]
    async fn forget_hid_reach(&self) {
        self.hid_reach.lock().await.clear();
        self.hid_drag_seen_moving
            .store(false, std::sync::atomic::Ordering::Relaxed);
    }

    /// Whether a HID scroll step's answer is to be distrusted
    /// (`hid_reach::distrust_still_step`), noting a step that moved a list.
    #[cfg(target_os = "macos")]
    fn distrust_hid_scroll_step(
        &self,
        step: &proto::ScrollStepResponse,
        hid_required: bool,
    ) -> bool {
        use std::sync::atomic::Ordering;
        if step.moved == proto::scroll_step_response::Moved::Yes as i32 {
            self.hid_drag_seen_moving.store(true, Ordering::Relaxed);
            return false;
        }
        hid_reach::distrust_still_step(
            step,
            self.hid_drag_seen_moving.load(Ordering::Relaxed),
            hid_required,
        )
    }

    /// The agent said this session that `udid`'s HID touches would be
    /// dropped (`ensure_hid`).
    #[cfg(target_os = "macos")]
    async fn hid_known_unreachable(&self, udid: &str) -> bool {
        matches!(
            self.hid_reach.lock().await.get(udid),
            Some(hid_reach::HidReach::Unreachable(_))
        )
    }

    /// Try to handle a streamed-touch event via the iOS-simulator HID path.
    /// Returns true if it was injected via HID; false means the caller should
    /// fall back to the agent command. `is_down` ensures the helper is spawned
    /// before the first event of a gesture.
    ///
    /// Fallback is per-event: if the helper dies mid-gesture, the failing event
    /// (and the rest of the gesture) routes to the agent. A gesture that started
    /// on HID and finishes on the agent could in theory leave a dangling HID
    /// touch, but in practice `ensure` only fails at `down` (before any contact)
    /// and a live helper does not die mid-drag — so a split gesture is a
    /// degenerate case, not the normal path.
    #[cfg(target_os = "macos")]
    async fn try_hid_touch(&self, line: &str, is_down: bool) -> bool {
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return false,
            }
        };
        if is_down {
            if let Err(e) = self.ensure_hid(&udid).await {
                // Said once a session when DeviceHub holds the touchscreen
                // (`ensure_hid`); a helper that cannot start is worth a warning.
                if self.hid_known_unreachable(&udid).await {
                    debug!(%udid, error = %e, "iOS HID route unavailable; using the agent's touch");
                } else {
                    warn!(%udid, error = %e, "iOS HID helper unavailable; falling back to agent");
                }
                return false;
            }
        } else if self.hid_known_unreachable(&udid).await {
            // The gesture's down went to the agent (`ensure_hid` refused it
            // with the helper running), so the rest of it goes there too.
            return false;
        }
        // A gesture's down may move to a new helper if the old one's stdin
        // broke; the rest of the gesture may not.
        let sent = if is_down {
            self.hid_injector.send_gesture_start(&udid, line).await
        } else {
            self.hid_injector.send(&udid, line).await
        };
        match sent {
            Ok(()) => true,
            Err(e) => {
                warn!(%udid, error = %e, "iOS HID send failed; falling back to agent");
                false
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    async fn try_hid_touch(&self, _line: &str, _is_down: bool) -> bool {
        false
    }

    /// `simctl get_app_container` with a session-cache fallback (see
    /// `ios_app_container_cache`). Live lookup first keeps freshness; the
    /// cache serves only when the lookup fails — e.g. a wedged
    /// CoreSimulatorService timing out — so app-state save/clear keep
    /// working through the wedge instead of failing the test.
    async fn get_app_container_cached(
        &self,
        udid: &str,
        bundle_id: &str,
    ) -> anyhow::Result<String> {
        self.app_container_from(
            udid,
            bundle_id,
            ios::device::get_app_container(udid, bundle_id),
        )
        .await
    }

    /// The container `lookup` answers with, or the cached one when it fails.
    ///
    /// Nothing in a cached directory can stand in for the lookup, not even the
    /// container manager's record of whose it is: a simulator rebooted soon
    /// after an install can give the app a new container and leave the old
    /// directory behind still naming the app. State restored to that directory
    /// never reaches the app, and state saved from it is not the app's.
    async fn app_container_from(
        &self,
        udid: &str,
        bundle_id: &str,
        lookup: impl std::future::Future<Output = anyhow::Result<String>>,
    ) -> anyhow::Result<String> {
        let key = format!("{udid}\u{0}{bundle_id}");
        match lookup.await {
            Ok(path) => {
                self.ios_app_container_cache
                    .write()
                    .await
                    .insert(key, path.clone());
                Ok(path)
            }
            Err(e) => {
                if let Some(cached) = self.ios_app_container_cache.read().await.get(&key) {
                    warn!(
                        %udid, bundle_id, error = %e,
                        "get_app_container failed; using session-cached container path"
                    );
                    return Ok(cached.clone());
                }
                Err(e)
            }
        }
    }

    /// Double-tap via the iOS-simulator HID helper: resolve an uncovered
    /// point on the element through the agent (which owns waiting, matching,
    /// and occlusion — PILOT-223), then inject two real down/up pairs. Real
    /// HID input enters below XCTest, so the iOS 26.x synthesized-tap
    /// coalescing (which swallows the second tap of every XCTest-level
    /// double-tap route) does not apply. `Refused` when the agent reports the
    /// element covered or gone, or its check failed or timed out; `NotHandled`
    /// — caller falls back to the agent route — when the active device isn't
    /// an iOS simulator, the helper is unavailable, the agent asks for its own
    /// gesture (or predates resolveActionPoint), or an injection fails.
    #[cfg(target_os = "macos")]
    async fn try_hid_double_tap(
        &self,
        selector: &Value,
        element_id: &Option<String>,
        timeout_ms: u64,
        interval_ms: u64,
    ) -> HidOutcome {
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return HidOutcome::NotHandled,
            }
        };
        if let Err(e) = self.ensure_hid(&udid).await {
            return hid_unavailable(&udid, "double-tap", &e);
        }
        let (x, y, hold_ms, keyboard_stayed_up) = match self
            .resolve_hid_point(selector, element_id, timeout_ms, false)
            .await
        {
            HidTarget::Point {
                x,
                y,
                hold_ms,
                keyboard_stayed_up,
                ..
            } => (x, y, hold_ms, keyboard_stayed_up),
            HidTarget::Refuse(resp) => return HidOutcome::Refused(resp),
            // Only a resolve `for_tap` is answered with a tap already made.
            HidTarget::AgentRoute | HidTarget::Tapped { .. } => return HidOutcome::NotHandled,
        };
        // One wire command: the helper owns the press/gap timing in-process
        // (each press held as the agent chose for the element, ~120ms gap:
        // a press longer than a display frame is cancelled by React Native
        // when a scroll view beside it moves), so the inter-tap gap stays inside the
        // app's double-tap recognizer window regardless of daemon-side load.
        // Host-paced down/up pairs were observed stretching the gap past the
        // window on loaded CI runners (both taps delivered, classified as
        // two single taps). `interval_ms` is intentionally not forwarded —
        // fixed real-input timing is the point.
        let _ = interval_ms;
        if self
            .hid_injector
            .send_gesture_start(&udid, &hid_double_tap_line(x, y, hold_ms))
            .await
            .is_err()
        {
            return HidOutcome::NotHandled;
        }
        info!(%udid, x, y, ?hold_ms, "double-tap injected via HID");
        HidOutcome::Injected {
            warning: self.keyboard_after_touch(keyboard_stayed_up).await,
        }
    }

    /// Tap via the iOS-simulator HID helper: the agent plans the touch as its
    /// own tap would (the uncovered point, the PILOT-791 settle, the hold for
    /// the element's type) and does that tap's text-input bookkeeping, then
    /// the helper presses, holds and lifts in-process. Skips the agent's
    /// XCTest touch synthesis, which costs a few hundred milliseconds a tap.
    /// The tap returns once the helper reports the touch lifted, plus
    /// [`HID_TAP_BARRIER`].
    ///
    /// `Refused` when the agent reports the element covered or gone, or its
    /// check failed or timed out; also when the helper took the tap but failed
    /// to deliver it (part of it may have landed, so the agent's tap would
    /// risk pressing twice), and when the helper is required
    /// ([`REQUIRE_IOS_HID_ENV`]) but unavailable. `NotHandled` — caller falls
    /// back to the agent's tap — when the device isn't an iOS simulator, the
    /// helper is unavailable, or the agent asks for its own gesture or
    /// predates HID taps (remembered for the agent session, so each later
    /// tap skips the resolve that agent's own tap would repeat).
    #[cfg(target_os = "macos")]
    async fn try_hid_tap(
        &self,
        selector: &Value,
        element_id: &Option<String>,
        timeout_ms: u64,
    ) -> HidOutcome {
        use std::sync::atomic::Ordering;
        const AGENT_TOO_OLD: &str = "the iOS agent predates HID taps (rebuild it)";
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return HidOutcome::NotHandled,
            }
        };
        if self.agent_predates_hid_tap.load(Ordering::Relaxed) {
            return hid_unavailable(&udid, "tap", &AGENT_TOO_OLD);
        }
        if let Err(e) = self.ensure_hid(&udid).await {
            return hid_unavailable(&udid, "tap", &e);
        }
        let (x, y, hold_ms, keyboard_stayed_up) = match self
            .resolve_hid_point(selector, element_id, timeout_ms, true)
            .await
        {
            HidTarget::Point {
                x,
                y,
                hold_ms,
                tap_ready: true,
                keyboard_stayed_up,
            } => (x, y, hold_ms, keyboard_stayed_up),
            HidTarget::Point { .. } => {
                self.agent_predates_hid_tap.store(true, Ordering::Relaxed);
                return hid_unavailable(&udid, "tap", &AGENT_TOO_OLD);
            }
            HidTarget::Refuse(resp) => return HidOutcome::Refused(resp),
            HidTarget::AgentRoute => return HidOutcome::NotHandled,
            HidTarget::Tapped { keyboard_stayed_up } => {
                debug!(%udid, "tap made by the agent: a rotated screen it could not map");
                return HidOutcome::Injected {
                    warning: self.keyboard_after_touch(keyboard_stayed_up).await,
                };
            }
        };
        match self
            .hid_injector
            .send_and_wait(
                &udid,
                &hid_tap_line(x, y, hold_ms),
                hid_tap_reply_deadline(hold_ms),
            )
            .await
        {
            Ok(()) => {}
            // Nothing reached the helper, so nothing was touched.
            Err(HidSendError::NotSent(e)) => return hid_unavailable(&udid, "tap", &e),
            Err(HidSendError::Failed(msg)) => {
                // Lift whatever may be down before reporting it. A helper
                // that stopped answering has been evicted instead, and its
                // replacement lifts first (PILOT-1036); the tap is not
                // retried there, since part of it may have landed.
                let _ = self.hid_injector.send(&udid, "c").await;
                warn!(%udid, x, y, error = %msg, "HID tap not delivered");
                return HidOutcome::Refused(AgentResponse {
                    success: false,
                    error: Some(format!(
                        "The tap could not be delivered through the iOS simulator's HID input: {msg}"
                    )),
                    error_type: Some("ACTION_FAILED".to_string()),
                    data: Value::Null,
                });
            }
        }
        tokio::time::sleep(HID_TAP_BARRIER).await;
        debug!(%udid, x, y, ?hold_ms, "tap injected via HID");
        HidOutcome::Injected {
            warning: self.keyboard_after_touch(keyboard_stayed_up).await,
        }
    }

    /// Ask the agent where a HID touch on `selector` can land without hitting
    /// something drawn over the element (PILOT-223). A raw HID press lands on
    /// whatever is on top, so the element's bounds center is not enough.
    /// `element_id` addresses the exact element a positional or filtered
    /// handle resolved (the agent honours it ahead of the selector).
    #[cfg(target_os = "macos")]
    async fn resolve_hid_point(
        &self,
        selector: &Value,
        element_id: &Option<String>,
        timeout_ms: u64,
        for_tap: bool,
    ) -> HidTarget {
        let resolve = AgentCommand::ResolveActionPoint {
            selector: selector.clone(),
            timeout_ms: opt_timeout(timeout_ms),
            element_id: element_id.clone(),
            for_tap,
        };
        hid_target(
            self.send_agent_command_with_timeout(&resolve, timeout_ms)
                .await,
        )
    }

    /// Long-press via the iOS-simulator HID helper: resolve an uncovered
    /// point on the element through the agent (PILOT-223), then inject a real
    /// touch-down, hold, and lift. XCTest-synthesized presses share the
    /// injection pipeline that simulator input outages break — the runner
    /// acks the press but the app never receives it (and the synthesis IPC
    /// has been observed wedging for minutes) — while HID events enter below
    /// XCTest. `Refused` when the agent reports the element covered or gone,
    /// or its check failed or timed out; `NotHandled` — caller falls back to
    /// the agent route — when the active device isn't an iOS simulator, the
    /// helper is unavailable, the agent asks for its own gesture (or predates
    /// resolveActionPoint), or an injection fails.
    #[cfg(target_os = "macos")]
    async fn try_hid_long_press(
        &self,
        selector: &Value,
        timeout_ms: u64,
        duration_ms: u64,
    ) -> HidOutcome {
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return HidOutcome::NotHandled,
            }
        };
        if let Err(e) = self.ensure_hid(&udid).await {
            return hid_unavailable(&udid, "long-press", &e);
        }
        let (x, y, keyboard_stayed_up) = match self
            .resolve_hid_point(
                selector,
                &None,
                long_press_resolve_budget(timeout_ms, duration_ms),
                false,
            )
            .await
        {
            // A long press holds for its duration, not a tap's hold.
            HidTarget::Point {
                x,
                y,
                keyboard_stayed_up,
                ..
            } => (x, y, keyboard_stayed_up),
            HidTarget::Refuse(resp) => return HidOutcome::Refused(resp),
            // Only a resolve `for_tap` is answered with a tap already made.
            HidTarget::AgentRoute | HidTarget::Tapped { .. } => return HidOutcome::NotHandled,
        };
        if self
            .hid_long_press_at(&udid, x as f32, y as f32, duration_ms)
            .await
        {
            HidOutcome::Injected {
                warning: self.keyboard_after_touch(keyboard_stayed_up).await,
            }
        } else {
            HidOutcome::NotHandled
        }
    }

    /// An iOS scroll step's drag through the simulator's HID helper
    /// (PILOT-998): the samples of [`scroll_step::hid_drag_path`] on their
    /// timeline, then the lift. `NotHandled` when the active device is not a
    /// simulator or the helper is unavailable (nothing was touched);
    /// `Refused` when the helper failed mid-drag (the touch is cancelled) or
    /// is required (`TAPSMITH_REQUIRE_IOS_HID`) but unavailable.
    #[cfg(target_os = "macos")]
    async fn hid_scroll_drag(&self, path: &[scroll_step::DragSample]) -> HidOutcome {
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return HidOutcome::NotHandled,
            }
        };
        if let Err(e) = self.ensure_hid(&udid).await {
            return hid_unavailable(&udid, "scroll drag", &e);
        }
        let Some((first, rest)) = path.split_first() else {
            return HidOutcome::NotHandled;
        };
        let Some(last) = rest.last().copied() else {
            return HidOutcome::NotHandled;
        };
        let line = |op: &str, s: &scroll_step::DragSample| format!("{op} {:.1} {:.1}", s.x, s.y);
        if let Err(e) = self
            .hid_injector
            .send_gesture_start(&udid, &line("d", first))
            .await
        {
            return hid_unavailable(&udid, "scroll drag", &e);
        }
        let started = tokio::time::Instant::now();
        let failed = |e: anyhow::Error| {
            HidOutcome::Refused(AgentResponse {
                success: false,
                error: Some(format!(
                    "scrollIntoView: the iOS simulator's HID helper failed mid-drag: {e}"
                )),
                error_type: Some("ACTION_FAILED".to_string()),
                data: Value::Null,
            })
        };
        for sample in rest {
            tokio::time::sleep_until(
                started + Duration::from_micros((sample.at_ms * 1000.0) as u64),
            )
            .await;
            if let Err(e) = self.hid_injector.send(&udid, &line("m", sample)).await {
                let _ = self.hid_injector.send(&udid, "c").await;
                return failed(e);
            }
        }
        // The lift waits for the helper's answer, and then for the app to have
        // it, as a HID tap does: the step's find must not read the list while
        // the finger is still down, or before the helper has caught up.
        if let Err(e) = self
            .hid_injector
            .send_and_wait(&udid, &line("u", &last), hid_tap_reply_deadline(None))
            .await
        {
            let _ = self.hid_injector.send(&udid, "c").await;
            return failed(anyhow::anyhow!("{e}"));
        }
        tokio::time::sleep(HID_TAP_BARRIER).await;
        debug!(
            ms = started.elapsed().as_millis() as u64,
            "scroll step: HID drag injected"
        );
        HidOutcome::Injected { warning: None }
    }

    /// An iOS scroll step (PILOT-998): the HID drag, then the agent's
    /// `scrollStepFind`. Unsupported — the SDK scrolls the old way — without
    /// a region, off a simulator, or when the helper is unavailable.
    async fn ios_scroll_step(
        &self,
        request_id: String,
        req: &proto::ScrollStepRequest,
        selector: Value,
        deadline_ms: u64,
    ) -> proto::ScrollStepResponse {
        let Some(region) = req.region.filter(|b| b.right > b.left && b.bottom > b.top) else {
            return scroll_step::unsupported(request_id);
        };
        #[cfg(target_os = "macos")]
        {
            let on_simulator = matches!(
                self.device_manager.read().await.active_device(),
                Some(d) if d.platform == Platform::Ios && d.is_emulator
            );
            if !on_simulator {
                return scroll_step::unsupported(request_id);
            }
            let Some(path) = scroll_step::hid_drag_path(&req.direction, &region, req.distance)
            else {
                return scroll_step::unsupported(request_id);
            };
            // The helper places points in the device's native portrait space;
            // the region is in the app's interface space. The agent maps them
            // as it maps a tap's point, before anything is touched, so an agent
            // that predates scroll steps answers before a drag is made.
            let mapped = self
                .send_agent_command_with_timeout(
                    &AgentCommand::ScrollStepPoints {
                        points: scroll_step::drag_points(&path),
                    },
                    deadline_ms,
                )
                .await;
            let path = match mapped {
                Ok(resp) if resp.success => match scroll_step::native_path(&path, &resp.data) {
                    Some(native) => native,
                    // The way the screen is turned cannot be told.
                    None => return scroll_step::unsupported(request_id),
                },
                other => {
                    return scroll_step::step_response(request_id, "scrollStepPoints", other, None)
                }
            };
            match self.hid_scroll_drag(&path).await {
                HidOutcome::Injected { .. } => {}
                HidOutcome::NotHandled => return scroll_step::unsupported(request_id),
                HidOutcome::Refused(resp) => {
                    return scroll_step::step_response(request_id, "scrollStepFind", Ok(resp), None)
                }
            }
            let command = AgentCommand::ScrollStepFind {
                selector,
                region: json!({
                    "left": region.left, "top": region.top,
                    "right": region.right, "bottom": region.bottom,
                }),
            };
            let result = self
                .send_agent_command_with_timeout(&command, deadline_ms)
                .await;
            let step =
                scroll_step::step_response(request_id, "scrollStepFind", result, Some(region));
            if self.distrust_hid_scroll_step(
                &step,
                hid_required_from(std::env::var(REQUIRE_IOS_HID_ENV).ok().as_deref()),
            ) {
                debug!(
                    "scroll step: the list held still after a HID drag, and no HID drag has \
                     moved a list yet this session; scrolling the old way"
                );
                return scroll_step::unsupported(step.request_id);
            }
            step
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (selector, deadline_ms, region);
            scroll_step::unsupported(request_id)
        }
    }

    /// Coordinate-addressed variant of [`try_hid_long_press`]: same device
    /// and helper gating, no element resolution.
    #[cfg(target_os = "macos")]
    async fn try_hid_long_press_coords(&self, x: f32, y: f32, duration_ms: u64) -> bool {
        // Client-supplied floats: `strtod` in the helper happily parses a
        // formatted "NaN"/"inf", which would poison the injection math —
        // route non-finite coordinates to the agent, which validates them.
        if !x.is_finite() || !y.is_finite() {
            return false;
        }
        let udid = {
            let dm = self.device_manager.read().await;
            match dm.active_device() {
                Some(d) if d.platform == Platform::Ios && d.is_emulator => d.serial.clone(),
                _ => return false,
            }
        };
        if let Err(e) = self.ensure_hid(&udid).await {
            debug!(%udid, error = %e, "iOS HID helper unavailable for long-press; using agent route");
            return false;
        }
        self.hid_long_press_at(&udid, x, y, duration_ms).await
    }

    /// Inject down / hold / up through the HID helper. The helper consumes
    /// stdin lines sequentially, so the up can never overtake the down and
    /// the daemon-side sleep bounds the hold from BELOW — host scheduling
    /// jank can only stretch it, and a long press has no upper bound (unlike
    /// the double-tap gap, which is why `t2` is paced in-process instead).
    /// No move event between down and up: a move can cancel the press
    /// recognizer state in React Native's Pressability.
    #[cfg(target_os = "macos")]
    async fn hid_long_press_at(&self, udid: &str, x: f32, y: f32, duration_ms: u64) -> bool {
        let hold =
            std::time::Duration::from_millis(if duration_ms == 0 { 1000 } else { duration_ms });
        if self
            .hid_injector
            .send_gesture_start(udid, &format!("d {x} {y}"))
            .await
            .is_err()
        {
            return false;
        }
        tokio::time::sleep(hold).await;
        if self
            .hid_injector
            .send(udid, &format!("u {x} {y}"))
            .await
            .is_err()
        {
            // The down already landed; cancel it best-effort so the app isn't
            // left with a stuck touch before the agent-route fallback presses
            // again cleanly.
            let _ = self.hid_injector.send(udid, "c").await;
            return false;
        }
        info!(%udid, x, y, duration_ms, "long-press injected via HID");
        true
    }

    /// Build a synthetic success ActionResponse (used when a touch event was
    /// handled out-of-band by the HID injector, bypassing the agent).
    #[allow(clippy::result_large_err)] // Status is tonic's standard error type
    fn hid_ok_response(request_id: String) -> Result<Response<proto::ActionResponse>, Status> {
        Ok(Response::new(proto::ActionResponse {
            request_id,
            success: true,
            error_type: String::new(),
            error_message: String::new(),
            screenshot: Vec::new(),
            app_launched_fresh: false,
            warning: String::new(),
        }))
    }
}

/// Whether `uri` asks an Expo development build to load its bundle from a
/// server, rather than being the app's own link.
fn is_dev_client_link(uri: &str) -> bool {
    uri.contains("://expo-development-client/")
        || uri.contains("?__expo_url=")
        || uri.contains("&__expo_url=")
}

/// A getBy* RegExp (PILOT-520) as the agents read it: the SDK-translated
/// pattern, its `i` flag, and the literal for messages.
fn text_regex_to_json(re: &proto::TextRegex) -> Value {
    json!({
        "pattern": re.pattern,
        "ignoreCase": re.ignore_case,
        "display": re.display,
    })
}

/// A swipe region as the agents take it, or `None` for an empty one (no
/// width or height), which leaves the swipe screen-wide.
fn swipe_region_to_json(b: &proto::Bounds) -> Option<Value> {
    if b.right <= b.left || b.bottom <= b.top {
        return None;
    }
    Some(json!({"left": b.left, "top": b.top, "right": b.right, "bottom": b.bottom}))
}

/// Convert a protobuf Selector into a JSON value for the agent protocol.
pub(crate) fn selector_to_json(selector: &proto::Selector) -> Value {
    let mut obj = json!({});

    if let Some(ref sel) = selector.selector {
        match sel {
            proto::selector::Selector::Role(role_sel) => {
                obj["role"] = json!({
                    "role": role_sel.role,
                    "name": role_sel.name,
                });
                // getByRole `{ exact: true }` (PILOT-549). Absent means the
                // Playwright default: case-insensitive substring.
                if role_sel.exact {
                    obj["role"]["exact"] = json!(true);
                }
                // getByRole `{ name: RegExp }` (PILOT-520).
                if let Some(ref re) = role_sel.name_regex {
                    obj["role"]["nameRegex"] = text_regex_to_json(re);
                }
                if let Some(checked) = role_sel.checked {
                    obj["checked"] = json!(checked);
                }
                if let Some(disabled) = role_sel.disabled {
                    obj["enabled"] = json!(!disabled);
                }
                if let Some(selected) = role_sel.selected {
                    obj["selected"] = json!(selected);
                }
                if let Some(expanded) = role_sel.expanded {
                    obj["expanded"] = json!(expanded);
                }
            }
            proto::selector::Selector::Text(t) => {
                obj["text"] = json!(t);
            }
            proto::selector::Selector::TextContains(t) => {
                obj["textContains"] = json!(t);
            }
            proto::selector::Selector::ContentDesc(t) => {
                obj["contentDesc"] = json!(t);
            }
            proto::selector::Selector::Hint(t) => {
                obj["hint"] = json!(t);
            }
            proto::selector::Selector::ClassName(t) => {
                obj["className"] = json!(t);
            }
            proto::selector::Selector::TestId(t) => {
                obj["testId"] = json!(t);
            }
            proto::selector::Selector::ResourceId(t) => {
                obj["resourceId"] = json!(t);
            }
            proto::selector::Selector::Xpath(t) => {
                obj["xpath"] = json!(t);
            }
            proto::selector::Selector::Label(t) => {
                obj["label"] = json!(t);
            }
            proto::selector::Selector::TextRegex(re) => {
                obj["textRegex"] = text_regex_to_json(re);
            }
            proto::selector::Selector::LabelRegex(re) => {
                obj["labelRegex"] = text_regex_to_json(re);
            }
        }
    }

    if let Some(ref parent) = selector.parent {
        obj["parent"] = selector_to_json(parent);
    }
    // `device.systemAlert()` (PILOT-1379): the agent searches the system's
    // alert instead of the app. Absent for the app, so older agents' selectors
    // are unchanged.
    if !selector.scope.is_empty() {
        obj["scope"] = json!(selector.scope);
    }

    obj
}

pub(crate) fn opt_timeout(ms: u64) -> Option<u64> {
    if ms > 0 {
        Some(ms)
    } else {
        None
    }
}

/// Clear a field and type into it as one action, reaching the same field for
/// both (PILOT-848). The agent clears and types as two commands, and a
/// selector re-resolved for the typing can miss a field it found by the
/// text the clear removed (`getByText("old value")`), leaving it empty.
///
/// On Android the field is found once and both commands act on its element
/// id (a live UiObject2 that survives the clear). iOS element ids are lazy
/// queries (some selector shapes get none), so iOS keeps both commands on the
/// selector; its agent cannot yet clear a field matched by its own value.
/// A pinned step whose node went stale falls back to the selector.
///
/// `send` delivers one agent command with its timeout.
pub(crate) async fn run_clear_and_type<F, Fut>(
    platform: Option<Platform>,
    selector: Value,
    element_id: Option<String>,
    text: String,
    timeout_ms: u64,
    typing_delay_ms: Option<u32>,
    mut send: F,
) -> Result<AgentResponse, Status>
where
    F: FnMut(AgentCommand, u64) -> Fut,
    Fut: std::future::Future<Output = Result<AgentResponse, Status>>,
{
    // Each step uses only what is left of the budget, not the full timeout
    // again (which would double the wall-clock). No timeout (0) leaves every
    // step to the agent's own default, as before.
    let start = std::time::Instant::now();
    let remaining = || {
        if timeout_ms == 0 {
            0
        } else {
            timeout_ms
                .saturating_sub(start.elapsed().as_millis() as u64)
                .max(1000)
        }
    };

    // Android: find the field once and pin both steps to its element id.
    let mut pinned: Option<String> = None;
    if element_id.is_none() && platform == Some(Platform::Android) {
        let found = send(
            AgentCommand::FindElement {
                selector: selector.clone(),
                timeout_ms: opt_timeout(timeout_ms),
            },
            timeout_ms,
        )
        .await?;
        if !found.success {
            return Ok(found);
        }
        pinned = parse_element_info(&found.data)
            .map(|e| e.element_id)
            .filter(|id| !id.is_empty());
    }
    // A pinned step whose node went stale (the clear re-rendered the field)
    // falls back to the selector, as both steps went before.
    let target = |by_selector: bool| match (&pinned, by_selector) {
        (Some(id), false) => (json!({}), Some(id.clone())),
        _ => (selector.clone(), element_id.clone()),
    };

    let mut by_selector = false;
    let cleared = loop {
        let (sel, eid) = target(by_selector);
        let budget = remaining();
        let resp = send(
            AgentCommand::ClearText {
                selector: sel,
                timeout_ms: opt_timeout(budget),
                element_id: eid,
            },
            budget,
        )
        .await?;
        if pinned.is_some() && !by_selector && is_stale_id_failure(&resp) {
            by_selector = true;
            continue;
        }
        break resp;
    };
    if !cleared.success {
        return Ok(cleared);
    }

    loop {
        let (sel, eid) = target(by_selector);
        let budget = remaining();
        let resp = send(
            AgentCommand::TypeText {
                selector: sel,
                text: text.clone(),
                timeout_ms: opt_timeout(budget),
                typing_delay_ms,
                element_id: eid,
            },
            budget,
        )
        .await?;
        if pinned.is_some() && !by_selector && is_stale_id_failure(&resp) {
            by_selector = true;
            continue;
        }
        return Ok(resp);
    }
}

/// An id-addressed agent command that failed because its element is gone.
fn is_stale_id_failure(resp: &AgentResponse) -> bool {
    !resp.success
        && (resp.error_type.as_deref() == Some("ELEMENT_NOT_FOUND")
            || resp
                .error
                .as_deref()
                .is_some_and(|e| e.to_ascii_lowercase().contains("stale")))
}

/// Resolve an element-targeting action's request into the (selector_json,
/// element_id) pair the AgentCommand needs. When `element_id` is non-empty the
/// agent acts on that exact previously-found element (how positional/filtered
/// handles target the element they resolved); otherwise it finds by selector.
/// At least one of the two must be provided.
#[allow(clippy::result_large_err)] // Status is tonic's standard error type
pub(crate) fn action_target(
    selector: Option<&proto::Selector>,
    element_id: &str,
) -> Result<(Value, Option<String>), Status> {
    let element_id = (!element_id.is_empty()).then(|| element_id.to_string());
    match (selector, element_id) {
        (Some(sel), eid) => Ok((selector_to_json(sel), eid)),
        (None, Some(eid)) => Ok((json!({}), Some(eid))),
        (None, None) => Err(Status::invalid_argument(
            "selector or element_id is required",
        )),
    }
}

/// Extract the reserved keychain member from an app-state archive and put it
/// back into the simulator's device-level keychain (see
/// [`ios::device::restore_keychain`]).
async fn restore_simulator_keychain(
    udid: &str,
    container: &str,
    archive_path: &str,
) -> Result<ios::device::KeychainRestore> {
    use anyhow::{bail, Context};

    let keychain_dir = ios::device::simulator_keychain_dir(container).ok_or_else(|| {
        anyhow::anyhow!("Could not derive simulator keychain dir from container path {container}")
    })?;
    let scratch = tempfile::tempdir().context("Failed to create keychain scratch dir")?;
    // We write the member as `./.tapsmith-keychain` on save, but tolerate the
    // bare form too so detection, exclusion, and extraction stay consistent
    // regardless of how the archive recorded it. Pass the scratch path as a
    // Path (not a lossy string) so non-UTF-8 temp dirs work.
    let bare = ios::device::KEYCHAIN_ARCHIVE_MEMBER;
    let mut out = tokio::process::Command::new("tar")
        .arg("xzf")
        .arg(archive_path)
        .arg("-C")
        .arg(scratch.path())
        .arg(format!("./{bare}"))
        .output()
        .await
        .context("Failed to run tar")?;
    if !out.status.success() {
        out = tokio::process::Command::new("tar")
            .arg("xzf")
            .arg(archive_path)
            .arg("-C")
            .arg(scratch.path())
            .arg(bare)
            .output()
            .await
            .context("Failed to run tar")?;
    }
    if !out.status.success() {
        bail!(
            "tar extract of keychain member failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let src_dir = scratch.path().join(ios::device::KEYCHAIN_ARCHIVE_MEMBER);
    ios::device::restore_keychain(udid, &keychain_dir, &src_dir).await
}

#[tonic::async_trait]
impl proto::tapsmith_service_server::TapsmithService for TapsmithServiceImpl {
    #[instrument(skip_all, fields(request_id))]
    async fn find_element(
        &self,
        request: Request<proto::FindElementRequest>,
    ) -> Result<Response<proto::FindElementResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let selector = req
            .selector
            .as_ref()
            .ok_or_else(|| Status::invalid_argument("selector is required"))?;

        let command = AgentCommand::FindElement {
            selector: selector_to_json(selector),
            timeout_ms: opt_timeout(req.timeout_ms),
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;

        match result {
            Ok(resp) if resp.success => {
                let element = parse_element_info(&resp.data);
                Ok(Response::new(proto::FindElementResponse {
                    request_id,
                    found: true,
                    element,
                    error_message: String::new(),
                }))
            }
            Ok(resp) => Ok(Response::new(proto::FindElementResponse {
                request_id,
                found: false,
                element: None,
                error_message: resp
                    .error
                    .unwrap_or_else(|| "Element not found".to_string()),
            })),
            Err(status) => Ok(Response::new(proto::FindElementResponse {
                request_id,
                found: false,
                element: None,
                error_message: status.message().to_string(),
            })),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn find_elements(
        &self,
        request: Request<proto::FindElementsRequest>,
    ) -> Result<Response<proto::FindElementsResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let selector = req
            .selector
            .as_ref()
            .ok_or_else(|| Status::invalid_argument("selector is required"))?;

        let command = AgentCommand::FindElements {
            selector: selector_to_json(selector),
            timeout_ms: opt_timeout(req.timeout_ms),
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;

        match result {
            Ok(resp) if resp.success => {
                let elements = parse_element_list(&resp.data);
                Ok(Response::new(proto::FindElementsResponse {
                    request_id,
                    elements,
                    error_message: String::new(),
                }))
            }
            Ok(resp) => Ok(Response::new(proto::FindElementsResponse {
                request_id,
                elements: Vec::new(),
                error_message: resp.error.unwrap_or_default(),
            })),
            Err(status) => Ok(Response::new(proto::FindElementsResponse {
                request_id,
                elements: Vec::new(),
                error_message: status.message().to_string(),
            })),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn scroll_step(
        &self,
        request: Request<proto::ScrollStepRequest>,
    ) -> Result<Response<proto::ScrollStepResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let selector = selector_to_json(
            req.selector
                .as_ref()
                .ok_or_else(|| Status::invalid_argument("selector is required"))?,
        );
        let deadline_ms = req.timeout_ms + scroll_step::SCROLL_STEP_WORK_MS;
        let platform = self
            .device_manager
            .read()
            .await
            .active_device()
            .map(|d| d.platform);
        if platform == Some(Platform::Ios) {
            return Ok(Response::new(
                self.ios_scroll_step(request_id, &req, selector, deadline_ms)
                    .await,
            ));
        }
        let command = AgentCommand::ScrollStep {
            selector,
            direction: req.direction.clone(),
            region: req.region.as_ref().and_then(swipe_region_to_json),
            distance: req.distance,
            find_first: req.find_first,
        };
        let result = self
            .send_agent_command_with_timeout(&command, deadline_ms)
            .await;
        Ok(Response::new(scroll_step::step_response(
            request_id,
            "scrollStep",
            result,
            None,
        )))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn evaluate_selectors(
        &self,
        request: Request<proto::EvaluateSelectorsRequest>,
    ) -> Result<Response<proto::EvaluateSelectorsResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let error = |request_id: String, message: String| {
            Ok(Response::new(proto::EvaluateSelectorsResponse {
                request_id,
                results: Vec::new(),
                error_message: message,
            }))
        };

        if req.selectors.is_empty() {
            return Ok(Response::new(proto::EvaluateSelectorsResponse {
                request_id,
                results: Vec::new(),
                error_message: String::new(),
            }));
        }

        let command = AgentCommand::EvaluateSelectors {
            selectors: req.selectors.iter().map(selector_to_json).collect(),
        };

        match self
            .send_agent_command_with_timeout(&command, EVALUATE_SELECTORS_TIMEOUT_MS)
            .await
        {
            Ok(resp) if resp.success => {
                match parse_selector_evaluations(&resp.data, req.selectors.len()) {
                    Ok(results) => Ok(Response::new(proto::EvaluateSelectorsResponse {
                        request_id,
                        results,
                        error_message: String::new(),
                    })),
                    Err(message) => error(request_id, message),
                }
            }
            Ok(resp) => error(request_id, resp.error.unwrap_or_default()),
            Err(status) => error(request_id, status.message().to_string()),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn tap(
        &self,
        request: Request<proto::TapRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        // iOS simulators: press through the HID helper once the agent has
        // planned the touch, instead of the agent's XCTest touch synthesis
        // (a few hundred milliseconds a tap). Physical devices, a missing
        // helper and the agent's own-gesture cases take the agent's tap.
        #[cfg(target_os = "macos")]
        match self
            .try_hid_tap(&selector, &element_id, req.timeout_ms)
            .await
        {
            HidOutcome::Injected { warning } => {
                return Ok(Self::touch_response(request_id, warning))
            }
            HidOutcome::Refused(resp) => {
                return self.make_action_response(request_id, Ok(resp)).await
            }
            HidOutcome::NotHandled => {}
        }

        let command = AgentCommand::Tap {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_touch_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn long_press(
        &self,
        request: Request<proto::LongPressRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        // iOS simulators: prefer real HID input for the press when the helper
        // is available. XCTest-synthesized presses are acked by the runner but
        // silently dropped during simulator input-injection outages (observed
        // on loaded CI runners even straight after a simulator reboot), and
        // the synthesis IPC can wedge for minutes. Selector-addressed targets
        // only — cached-element-id bounds are agent-internal; those (and any
        // HID failure) fall through to the agent route.
        #[cfg(target_os = "macos")]
        if element_id.is_none() {
            match self
                .try_hid_long_press(&selector, req.timeout_ms, req.duration_ms)
                .await
            {
                HidOutcome::Injected { warning } => {
                    return Ok(Self::touch_response(request_id, warning))
                }
                HidOutcome::Refused(resp) => {
                    return self.make_action_response(request_id, Ok(resp)).await
                }
                HidOutcome::NotHandled => {}
            }
        }

        let command = AgentCommand::LongPress {
            selector,
            duration_ms: opt_timeout(req.duration_ms),
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(
                &command,
                agent_wait_with_gesture_ms(req.timeout_ms, hold_ms(req.duration_ms)),
            )
            .await;
        self.make_touch_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn type_text(
        &self,
        request: Request<proto::TypeTextRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::TypeText {
            selector,
            text: req.text,
            timeout_ms: opt_timeout(req.timeout_ms),
            typing_delay_ms: if req.typing_delay_ms > 0 {
                Some(req.typing_delay_ms)
            } else {
                None
            },
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn clear_text(
        &self,
        request: Request<proto::ClearTextRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::ClearText {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn clear_and_type(
        &self,
        request: Request<proto::ClearAndTypeRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (sel_json, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;
        let platform = self
            .device_manager
            .read()
            .await
            .active_device()
            .map(|d| d.platform);
        let typing_delay_ms = (req.typing_delay_ms > 0).then_some(req.typing_delay_ms);
        let result = run_clear_and_type(
            platform,
            sel_json,
            element_id,
            req.text,
            req.timeout_ms,
            typing_delay_ms,
            |command, timeout_ms| async move {
                self.send_agent_command_with_timeout(&command, timeout_ms)
                    .await
            },
        )
        .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn swipe(
        &self,
        request: Request<proto::SwipeRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let start_element = req.start_element.as_ref().map(selector_to_json);

        let command = AgentCommand::Swipe {
            direction: req.direction,
            start_element,
            speed: if req.speed > 0.0 {
                Some(req.speed)
            } else {
                None
            },
            distance: if req.distance > 0.0 {
                Some(req.distance)
            } else {
                None
            },
            timeout_ms: opt_timeout(req.timeout_ms),
            region: req.region.as_ref().and_then(swipe_region_to_json),
            drag: req.drag,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn scroll(
        &self,
        request: Request<proto::ScrollRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let container = req.container.as_ref().map(selector_to_json);
        let scroll_until_visible = req.scroll_until_visible.as_ref().map(selector_to_json);

        let command = AgentCommand::Scroll {
            container,
            direction: req.direction,
            scroll_until_visible,
            distance: if req.distance > 0.0 {
                Some(req.distance)
            } else {
                None
            },
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id: (!req.element_id.is_empty()).then_some(req.element_id),
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn press_key(
        &self,
        request: Request<proto::PressKeyRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let command = AgentCommand::PressKey { key: req.key };

        let result = self.send_agent_command(&command).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn take_screenshot(
        &self,
        request: Request<proto::ScreenshotRequest>,
    ) -> Result<Response<proto::ScreenshotResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let backend = self.backend().await?;

        // On iOS, route through the agent (XCUIScreen.main.screenshot()) which
        // is much faster than spawning `xcrun simctl io screenshot` per call.
        backend.take_screenshot(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_ui_hierarchy(
        &self,
        request: Request<proto::UiHierarchyRequest>,
    ) -> Result<Response<proto::UiHierarchyResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let command = AgentCommand::GetUiHierarchy {};

        match self.send_agent_command(&command).await {
            Ok(resp) if resp.success => {
                let xml = resp
                    .data
                    .get("hierarchy")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                Ok(Response::new(proto::UiHierarchyResponse {
                    request_id,
                    hierarchy_xml: xml,
                    error_message: String::new(),
                }))
            }
            Ok(resp) => Ok(Response::new(proto::UiHierarchyResponse {
                request_id,
                hierarchy_xml: String::new(),
                error_message: resp.error.unwrap_or_default(),
            })),
            Err(status) => Ok(Response::new(proto::UiHierarchyResponse {
                request_id,
                hierarchy_xml: String::new(),
                error_message: status.message().to_string(),
            })),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn capture_trace_state(
        &self,
        request: Request<proto::CaptureTraceStateRequest>,
    ) -> Result<Response<proto::CaptureTraceStateResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let selector_json = req.element_selector.as_ref().map(selector_to_json);

        let command = AgentCommand::CaptureTraceState {
            screenshot: req.screenshot,
            hierarchy: req.hierarchy,
            selector: selector_json,
        };

        match self.send_agent_command_with_timeout(&command, 5000).await {
            Ok(resp) if resp.success => {
                let screenshot_data = resp
                    .data
                    .get("screenshotData")
                    .and_then(|v| v.as_str())
                    .map(|b64| {
                        use base64::Engine;
                        base64::engine::general_purpose::STANDARD
                            .decode(b64)
                            .unwrap_or_default()
                    })
                    .unwrap_or_default();

                let hierarchy_xml = resp
                    .data
                    .get("hierarchyXml")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                let element_found = resp
                    .data
                    .get("elementFound")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let element = if element_found {
                    resp.data.get("element").and_then(parse_element_info)
                } else {
                    None
                };

                Ok(Response::new(proto::CaptureTraceStateResponse {
                    request_id,
                    success: true,
                    error_message: String::new(),
                    screenshot_data,
                    hierarchy_xml,
                    element_found,
                    element,
                }))
            }
            Ok(resp) => Ok(Response::new(proto::CaptureTraceStateResponse {
                request_id,
                success: false,
                error_message: resp.error.unwrap_or_default(),
                screenshot_data: Vec::new(),
                hierarchy_xml: String::new(),
                element_found: false,
                element: None,
            })),
            Err(status) => Ok(Response::new(proto::CaptureTraceStateResponse {
                request_id,
                success: false,
                error_message: status.message().to_string(),
                screenshot_data: Vec::new(),
                hierarchy_xml: String::new(),
                element_found: false,
                element: None,
            })),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn wait_for_idle(
        &self,
        request: Request<proto::WaitForIdleRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let command = AgentCommand::WaitForIdle {
            timeout_ms: opt_timeout(req.timeout_ms),
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn install_apk(
        &self,
        request: Request<proto::InstallApkRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let serial = self.active_serial().await?;

        info!(apk_path = %req.apk_path, "Installing APK");

        // No signature-mismatch auto-recovery here: this RPC installs user
        // apps, and the recovery path uninstalls the existing package (wiping
        // its app data) — too destructive to do silently on someone's app.
        let installed = adb::install_apk(&serial, &req.apk_path, false).await;
        // The new build may launch another activity. Whatever the outcome
        // (a failed install can still have replaced the app), the next launch
        // resolves it again, and a resolution that overlapped the install
        // (the agent's own, at connect, PILOT-1642) is not kept.
        self.forget_launcher_activities().await;
        match installed {
            Ok(()) => Ok(Response::new(proto::ActionResponse {
                request_id,
                success: true,
                error_type: String::new(),
                error_message: String::new(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            })),
            Err(e) => {
                error!(error = %e, "APK installation failed");
                let screenshot = self.error_screenshot().await;
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "INSTALL_FAILED".to_string(),
                    error_message: e.to_string(),
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn list_devices(
        &self,
        request: Request<proto::ListDevicesRequest>,
    ) -> Result<Response<proto::ListDevicesResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let mut dm = self.device_manager.write().await;
        dm.refresh()
            .await
            .map_err(|e| Status::internal(e.to_string()))?;

        let devices = dm
            .devices()
            .iter()
            .map(|d| proto::DeviceInfo {
                serial: d.serial.clone(),
                model: d.model.clone(),
                state: format!("{:?}", d.state),
                is_emulator: d.is_emulator,
                platform: d.platform.as_str().to_string(),
                os_version: d.os_version.clone(),
            })
            .collect();

        let unusable_devices = dm
            .unusable_devices()
            .iter()
            .map(unusable_device_to_proto)
            .collect();

        Ok(Response::new(proto::ListDevicesResponse {
            request_id,
            devices,
            unusable_devices,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn set_device(
        &self,
        request: Request<proto::SetDeviceRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        // Session-start breakdown (PILOT-1134): on a just-booted CI simulator
        // the device list alone took most of 12 s.
        let mut timer = crate::timing::PhaseTimer::new("boot", "set_device");

        let mut dm = self.device_manager.write().await;
        timer.phase("lock");

        // Refresh to make sure the device is known
        dm.refresh()
            .await
            .map_err(|e| Status::internal(e.to_string()))?;
        timer.phase("refresh");

        // Capture the previously-active serial so we can release stale
        // per-device session state once the active device switches.
        let previous_serial = dm.active_serial().map(String::from);
        let device_changed = previous_serial.as_deref() != Some(req.serial.as_str());

        match dm.set_active(&req.serial) {
            Ok(()) => {
                // Drop the device_manager lock before the async pre-start so
                // ensure_ios_physical_proxy can acquire its own locks without
                // deadlocking against our write guard.
                drop(dm);
                // Best-effort: shut down the HID helper for the device we just
                // switched away from (no-op if there wasn't one). The helper
                // also dies via kill_on_drop on daemon exit.
                #[cfg(target_os = "macos")]
                if device_changed {
                    if let Some(prev) = previous_serial.as_deref() {
                        self.hid_injector.shutdown(prev).await;
                        ios::prefs_helper::shared().stop(prev);
                    }
                }
                // Start the new simulator's HID helper now, in the background,
                // so the run's first tap does not wait for it: on a loaded
                // host CoreSimulator can take longer to hand the helper its
                // device than a tap waits (a touch that arrives meanwhile
                // waits for this start rather than spawning its own).
                #[cfg(target_os = "macos")]
                {
                    let is_ios_sim = self
                        .device_manager
                        .read()
                        .await
                        .active_device()
                        .is_some_and(|d| d.platform == Platform::Ios && d.is_emulator);
                    if is_ios_sim {
                        let hid = Arc::clone(&self.hid_injector);
                        let udid = req.serial.clone();
                        // Taken now, so a deselect that runs before the task
                        // does makes it drop its helper.
                        let epoch = hid.stop_epoch(&udid);
                        tokio::spawn(async move { hid.warm(&udid, epoch).await });
                        // Likewise the helper that app-state saves, restores
                        // and clears reach the app's UserDefaults through.
                        let udid = req.serial.clone();
                        tokio::spawn(async move {
                            ios::prefs_helper::shared().warm(&udid).await;
                        });
                    }
                }
                if device_changed {
                    self.cleanup_network_proxy().await;
                    *self.started_agent_config.write().await = None;
                    *self.ios_agent_config.write().await = None;
                    self.forget_launcher_activities().await;
                    *self.reset_policy.write().await = app_reset::ResetPolicyState::default();
                    *self.last_hooks_marker.write().await = None;
                    *self.nav_probe_found_no_marker.write().await = false;
                    // Drop the previous device's pre-installed CA marker so the
                    // Android CA pre-install below runs for the newly-selected
                    // device rather than short-circuiting on stale state. The
                    // active device can change within a daemon's lifetime (e.g.
                    // UI mode switching between devices).
                    *self.proxy_ca_cert_path.write().await = None;
                }
                agent_comms::clear_stream_cache(&self.agent_stream).await;
                // Persist the CLI's tracing flag on the server so subsequent
                // call sites (start_agent, recovery restarts) can check it
                // without re-plumbing the bool through every request. The
                // CLI is authoritative — it derives this from tapsmith.config.ts.
                *self.network_tracing_enabled.write().await = req.network_tracing_enabled;
                // Persist the passthrough-host globs (PILOT-231) and push
                // them into the live proxy if one is already running —
                // otherwise the next proxy start picks them up. Platform-
                // independent: simulators, Android, and physical iOS all
                // honor SNI-based passthrough.
                *self.passthrough_hosts.write().await = req.passthrough_hosts.clone();
                // Re-derive the embedded-root defaults here too: this is the
                // point where the active device (and so the platform) can
                // change under a proxy that is already running — UI mode
                // switching between an iOS simulator and an emulator.
                let embedded_root_defaults = self.embedded_root_defaults().await;
                if let Some(proxy) = self.network_proxy.read().await.as_ref() {
                    proxy
                        .set_passthrough_hosts(
                            req.passthrough_hosts.clone(),
                            embedded_root_defaults,
                        )
                        .await;
                }
                timer.phase("select");
                // Pre-arm network tracing on the new device (a no-op when it is
                // off), before any install or launch can race it.
                if let Ok(backend) = self.backend().await {
                    backend.prearm_network_tracing(&req).await;
                }
                timer.phase("prearm");
                // Before any install or launch, so the app starts with the
                // session's animation scales.
                self.select_animation_scales(&req.serial, req.reduce_motion)
                    .await;
                timer.phase("animation");
                timer.note("device_changed", device_changed);
                timer.succeed();
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: true,
                    error_type: String::new(),
                    error_message: String::new(),
                    screenshot: Vec::new(),
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
            Err(e) => Ok(Response::new(proto::ActionResponse {
                request_id,
                success: false,
                error_type: "DEVICE_NOT_FOUND".to_string(),
                error_message: e.to_string(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            })),
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn start_agent(
        &self,
        request: Request<proto::StartAgentRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let serial = self.active_serial().await?;
        let platform = self.require_platform().await?;
        let backend = device_backend::for_platform(self, platform);

        info!(serial = %serial, %platform, "Starting agent connection");

        info!(ios_xctestrun_path = %req.ios_xctestrun_path, "StartAgent fields");

        if let Err(resp) = backend.check_start_agent(&request_id, &req) {
            return Ok(Response::new(resp));
        }

        let desired_agent_config =
            StartedAgentConfig::from_start_agent_request(&serial, platform, &req);

        // Re-affirm the server-wide tracing flag before any reuse decision.
        // SetDevice is the primary setter, but StartAgent is called in the
        // same RPC sequence and may be invoked by future clients directly.
        *self.network_tracing_enabled.write().await = req.network_tracing_enabled;
        // Before the reuse check: a reused agent's session still launches
        // the app the way this request's config says.
        if platform == Platform::Android {
            self.set_configured_launch_activity(&req).await;
        }

        if self.can_reuse_started_agent(&desired_agent_config).await {
            backend.reuse_agent(&serial, &req).await;

            info!(serial = %serial, %platform, "Reusing existing agent connection");
            return Ok(Self::success_action_response(request_id));
        }

        *self.started_agent_config.write().await = None;
        self.forget_launcher_activities().await;
        // A fresh agent session starts a fresh warm window.
        *self.reset_policy.write().await = app_reset::ResetPolicyState::default();
        *self.last_hooks_marker.write().await = None;
        *self.nav_probe_found_no_marker.write().await = false;
        #[cfg(target_os = "macos")]
        {
            self.agent_predates_hid_tap
                .store(false, std::sync::atomic::Ordering::Relaxed);
            self.forget_hid_reach().await;
        }
        // Session-start breakdown (PILOT-1134). Not for a reused agent above,
        // which does no work worth timing.
        let mut timer = crate::timing::PhaseTimer::new("boot", "start_agent");
        timer.note("platform", platform);
        // A reducedMotion speed-up that still could not be applied: told to
        // the run in the successful answer's error_message (PILOT-1073).
        let speed_warning = if platform == Platform::Ios {
            self.ensure_ios_animation_speed(&serial).await
        } else {
            None
        };
        timer.phase("animation");

        let launched = match backend
            .launch_agent(request_id.clone(), serial.clone(), &req)
            .await
        {
            Ok(launched) => launched,
            Err(resp) => return Ok(Response::new(resp)),
        };
        timer.phase("launch");

        // Connect to the agent (iOS: direct TCP, Android: via ADB port forward)
        let mut agent = self.agent.write().await;
        let connect_result = backend.connect_agent(&mut agent, &serial).await;
        timer.phase("connect");
        match connect_result {
            Ok(()) => {
                timer.succeed();
                backend
                    .after_agent_connected(&serial, &desired_agent_config.target_package)
                    .await;
                *self.started_agent_config.write().await = Some(desired_agent_config);
                let mut response = Self::success_action_response(request_id);
                response.get_mut().app_launched_fresh = launched.app_launched_fresh;
                if let Some(warning) = speed_warning {
                    response.get_mut().error_message = warning;
                }
                Ok(response)
            }
            Err(e) => {
                error!(error = %e, "Failed to connect to agent");
                let platform = self.require_platform().await?;
                let mut error_message = e.to_string();
                error_message.push_str(
                    &device_backend::for_platform(self, platform)
                        .agent_start_diagnostics(&serial)
                        .await,
                );
                let screenshot = screenshot::capture_for_error(Some(&serial), platform).await;
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "AGENT_CONNECTION_FAILED".to_string(),
                    error_message,
                    screenshot,
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
        }
    }

    async fn ping(
        &self,
        _request: Request<proto::PingRequest>,
    ) -> Result<Response<proto::PingResponse>, Status> {
        let agent_connected = self.agent.read().await.is_connected();

        Ok(Response::new(proto::PingResponse {
            version: env!("CARGO_PKG_VERSION").to_string(),
            agent_connected,
            instance_id: std::env::var(DAEMON_INSTANCE_ENV).unwrap_or_default(),
            pid: std::process::id(),
        }))
    }

    // ── Element Actions (PILOT-2) ──

    #[instrument(skip_all, fields(request_id))]
    async fn double_tap(
        &self,
        request: Request<proto::DoubleTapRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        // iOS simulators: prefer real HID input for the double-tap when the
        // helper is available. Newer iOS 26.x runtime builds coalesce rapid
        // synthesized taps from EVERY XCTest-level route — private
        // XCSynthesizedEventRecord synthesis, sequential records at 250ms+
        // gaps, offset second taps, and the public XCUICoordinate.doubleTap()
        // alike (verified empirically on iOS 26.5: the app receives exactly
        // one tap). HID events enter below XCTest and are indistinguishable
        // from real touches, so the pair always arrives. Element-id targets
        // (`.first()`, `.nth()`, `filter()`…) take it too: the agent resolves
        // the point of that exact cached element (PILOT-795). Any HID failure
        // falls through to the agent route.
        #[cfg(target_os = "macos")]
        match self
            .try_hid_double_tap(&selector, &element_id, req.timeout_ms, req.interval_ms)
            .await
        {
            HidOutcome::Injected { warning } => {
                return Ok(Self::touch_response(request_id, warning))
            }
            HidOutcome::Refused(resp) => {
                return self.make_action_response(request_id, Ok(resp)).await
            }
            HidOutcome::NotHandled => {}
        }

        let command = AgentCommand::DoubleTap {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            interval_ms: opt_timeout(req.interval_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(
                &command,
                agent_wait_with_gesture_ms(req.timeout_ms, double_tap_ms(req.interval_ms)),
            )
            .await;
        self.make_touch_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn drag_and_drop(
        &self,
        request: Request<proto::DragAndDropRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        // Each end is addressed by its cached id (positional/filtered handle) or
        // by selector; require one per end.
        let (source_selector, source_element_id) =
            action_target(req.source_selector.as_ref(), &req.source_element_id).map_err(|_| {
                Status::invalid_argument("source_selector or source_element_id is required")
            })?;
        let (target_selector, target_element_id) =
            action_target(req.target_selector.as_ref(), &req.target_element_id).map_err(|_| {
                Status::invalid_argument("target_selector or target_element_id is required")
            })?;

        let command = AgentCommand::DragAndDrop {
            source_selector,
            target_selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            source_element_id,
            target_element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn select_option(
        &self,
        request: Request<proto::SelectOptionRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let (option, index) = match req.selection {
            Some(proto::select_option_request::Selection::Option(ref opt)) => {
                (Some(opt.clone()), None)
            }
            Some(proto::select_option_request::Selection::Index(idx)) => (None, Some(idx)),
            None => {
                return Err(Status::invalid_argument(
                    "either option or index is required",
                ));
            }
        };

        let command = AgentCommand::SelectOption {
            selector,
            option,
            index,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn pinch_zoom(
        &self,
        request: Request<proto::PinchZoomRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::PinchZoom {
            selector,
            scale: req.scale,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn focus(
        &self,
        request: Request<proto::FocusRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::Focus {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn blur(
        &self,
        request: Request<proto::BlurRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::Blur {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn highlight(
        &self,
        request: Request<proto::HighlightRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::Highlight {
            selector,
            duration_ms: opt_timeout(req.duration_ms),
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn take_element_screenshot(
        &self,
        request: Request<proto::TakeElementScreenshotRequest>,
    ) -> Result<Response<proto::ScreenshotResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let (selector, element_id) = action_target(req.selector.as_ref(), &req.element_id)?;

        let command = AgentCommand::TakeElementScreenshot {
            selector,
            timeout_ms: opt_timeout(req.timeout_ms),
            element_id,
        };

        let result = self
            .send_agent_command_with_timeout(&command, req.timeout_ms)
            .await;

        match result {
            Ok(resp) if resp.success => {
                let b64_str = resp.data.get("data").and_then(|v| v.as_str()).unwrap_or("");

                use base64::Engine;
                match base64::engine::general_purpose::STANDARD.decode(b64_str) {
                    Ok(data) => Ok(Response::new(proto::ScreenshotResponse {
                        request_id,
                        success: true,
                        data,
                        error_message: String::new(),
                        orientation: String::new(),
                    })),
                    Err(e) => {
                        error!("Failed to decode element screenshot base64: {e}");
                        Ok(Response::new(proto::ScreenshotResponse {
                            request_id,
                            success: false,
                            data: Vec::new(),
                            error_message: format!("Failed to decode screenshot data: {e}"),
                            orientation: String::new(),
                        }))
                    }
                }
            }
            Ok(resp) => Ok(Response::new(proto::ScreenshotResponse {
                request_id,
                success: false,
                data: Vec::new(),
                error_message: resp
                    .error
                    .unwrap_or_else(|| "Screenshot failed".to_string()),
                orientation: String::new(),
            })),
            Err(status) => Ok(Response::new(proto::ScreenshotResponse {
                request_id,
                success: false,
                data: Vec::new(),
                error_message: status.message().to_string(),
                orientation: String::new(),
            })),
        }
    }

    // ── Device Management (PILOT-10) ──

    #[instrument(skip_all, fields(request_id))]
    async fn launch_app(
        &self,
        request: Request<proto::LaunchAppRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let serial = self.active_serial().await?;
        let backend = self.backend().await?;

        self.check_app_id(&req.package_name).await?;

        // A (re)launched process can newly expose the hooks marker (e.g. a
        // reinstalled build) — let the next navigation link re-probe.
        *self.nav_probe_found_no_marker.write().await = false;

        backend.launch_app(request_id, serial, &req).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn open_deep_link(
        &self,
        request: Request<proto::OpenDeepLinkRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        if req.uri.is_empty() {
            return Err(Status::invalid_argument("uri is required"));
        }

        let delivery = if req.force_cold_launch {
            DeepLinkDelivery::Cold
        } else {
            DeepLinkDelivery::WarmThenCold
        };
        self.deliver_deep_link(request_id, &req.uri, delivery, None, None)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_current_package(
        &self,
        request: Request<proto::GetCurrentPackageRequest>,
    ) -> Result<Response<proto::GetCurrentPackageResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let package_name = self.backend().await?.current_package().await?;

        Ok(Response::new(proto::GetCurrentPackageResponse {
            request_id,
            package_name,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_current_activity(
        &self,
        request: Request<proto::GetCurrentActivityRequest>,
    ) -> Result<Response<proto::GetCurrentActivityResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let activity = self.backend().await?.current_activity().await?;

        Ok(Response::new(proto::GetCurrentActivityResponse {
            request_id,
            activity,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn reset_app(
        &self,
        request: Request<proto::ResetAppRequest>,
    ) -> Result<Response<proto::ResetAppResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        // Resolve the device first: it may auto-select the only one connected,
        // and the id is judged by that device's platform rules.
        let serial = self.active_serial().await?;
        self.check_app_id(&req.package_name).await?;
        let supports_cold_delivery = self.backend().await?.supports_cold_deep_link().await;
        let idle_timeout_ms = if req.idle_timeout_ms > 0 {
            req.idle_timeout_ms
        } else {
            10_000
        };
        let mode = match proto::AppResetMode::try_from(req.mode) {
            Ok(proto::AppResetMode::Warm) => app_reset::ResetMode::Warm,
            Ok(proto::AppResetMode::Restart) => app_reset::ResetMode::Restart,
            Ok(proto::AppResetMode::Clear) => app_reset::ResetMode::Clear,
            _ => return Err(Status::invalid_argument("mode is required")),
        };
        let started = std::time::Instant::now();

        // The pre-reset hierarchy tells us whether the app advertises in-app
        // reset hooks and what epoch to acknowledge against.
        let mut marker = if mode == app_reset::ResetMode::Warm {
            self.current_hooks_marker(5_000).await
        } else {
            None
        };
        // Why a warm request could not start warm, when the plan's own reason
        // ("exposes no reset hook") would be misleading.
        let mut no_hook_reason: Option<String> = None;
        // Only a marker with a URL prefix is a reset hook. A module that could
        // not determine its scheme still renders a marker (empty `url=`), and
        // remembering that one would make every later reset claim hooks the
        // ladder never uses (the nav-ack path keeps its own copy for `nav`).
        let has_hook = |m: &app_reset::HooksMarker| m.has_reset_hook();
        if mode == app_reset::ResetMode::Warm {
            if marker.as_ref().is_some_and(has_hook) {
                *self.last_hooks_marker.write().await = marker.clone();
            } else {
                let seen_before = self
                    .last_hooks_marker
                    .read()
                    .await
                    .as_ref()
                    .is_some_and(has_hook);
                if seen_before {
                    // Hooks were seen earlier in this session: one missed read
                    // is far more likely a transient hierarchy gap than a
                    // vanished hook. Re-read briefly before giving up on warm.
                    for _ in 0..2 {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        marker = self.current_hooks_marker(5_000).await;
                        if marker.as_ref().is_some_and(has_hook) {
                            *self.last_hooks_marker.write().await = marker.clone();
                            break;
                        }
                    }
                }
                if marker.is_none() && self.app_is_running(&req.package_name).await == Some(false) {
                    no_hook_reason =
                        Some(format!(
                        "warm reset requested but the app is not running (nothing to acknowledge \
                         the hook); {} instead",
                        if req.fallback_to_clear { "cleared" } else { "restarted" }
                    ));
                }
            }
        }
        // The remembered marker only stands in when the live read missed AND
        // the app is (as far as we can tell) still running — a dead app has
        // nothing to acknowledge the hook, and the plan says so instead.
        let remembered =
            if mode == app_reset::ResetMode::Warm && marker.is_none() && no_hook_reason.is_none() {
                self.last_hooks_marker.read().await.clone()
            } else {
                None
            };

        let mut plan = {
            let state = self.reset_policy.read().await;
            app_reset::decide(
                &state,
                &app_reset::PlanInput {
                    mode,
                    marker: marker.as_ref(),
                    remembered_marker: remembered.as_ref(),
                    // The legacy link resets the app however it likes; only
                    // the hooks rung can keep persisted data.
                    reset_deep_link: if req.keep_app_data {
                        ""
                    } else {
                        &req.reset_deep_link
                    },
                    force_cold: req.force_cold,
                    cold_every_n: req.cold_every_n_resets,
                    supports_cold_delivery,
                    fallback_to_clear: req.fallback_to_clear,
                    allow_fallback: req.allow_fallback,
                },
            )
        };
        // The rungs acknowledge against whichever baseline the plan used: the
        // live marker, or the remembered epoch/boot when the read missed. A
        // marker without a reset hook is dropped here so that the response's
        // `hooks_detected` / `epoch_before` describe what `decide` actually
        // planned — with an empty `url=` the plan is the legacy deep-link rung
        // (or restart/clear), and the SDK must not skip its settle wait or pin
        // the hooks capability on the strength of a marker the ladder ignored.
        let marker = marker.or(remembered).filter(has_hook);
        let epoch_before = marker.as_ref().map(|m| m.epoch).unwrap_or(0);
        if let (Some(reason), app_reset::FirstStep::Restart | app_reset::FirstStep::Clear) =
            (no_hook_reason, &plan.first)
        {
            plan.reason = Some(reason);
        }
        info!(
            %serial, package = %req.package_name, ?mode, first = ?plan.first,
            hooks = marker.is_some(), "app reset planned"
        );

        let ops = ServiceResetOps {
            svc: self,
            serial: serial.clone(),
            package: req.package_name.clone(),
            marker: marker.clone(),
            target_path: if req.target_path.is_empty() {
                "/".to_string()
            } else {
                req.target_path.clone()
            },
            keep_app_data: req.keep_app_data,
            wait_for_idle: req.wait_for_idle,
            idle_timeout_ms,
            target_reached: std::sync::atomic::AtomicBool::new(false),
        };
        let consumes_streak = plan.consumes_warm_failure_streak;
        let outcome = app_reset::run_ladder(&ops, plan, req.allow_fallback).await;

        {
            let mut state = self.reset_policy.write().await;
            if outcome
                .steps
                .iter()
                .any(|s| s.name.starts_with("warm") && !s.ok)
            {
                state.record_warm_failure();
            }
            if outcome.error.is_none() {
                state.record(&outcome);
                if consumes_streak {
                    state.consume_streak_valve();
                }
            }
        }

        let duration_ms = started.elapsed().as_millis() as u64;
        let mode_used = match outcome.mode_used {
            app_reset::ResetMode::Warm => proto::AppResetMode::Warm,
            app_reset::ResetMode::Restart => proto::AppResetMode::Restart,
            app_reset::ResetMode::Clear => proto::AppResetMode::Clear,
        };
        crate::timing::timing_log!(
            "kind=reset name=app_reset mode={:?} used={:?} dur_ms={} ok={} fell_back={} cold={}",
            mode,
            outcome.mode_used,
            duration_ms,
            outcome.error.is_none(),
            outcome.fell_back,
            outcome.cold_launch
        );

        let screenshot = if outcome.error.is_some() {
            self.error_screenshot().await
        } else {
            Vec::new()
        };
        Ok(Response::new(proto::ResetAppResponse {
            request_id,
            success: outcome.error.is_none(),
            error_type: if outcome.error.is_some() {
                "RESET_FAILED".to_string()
            } else {
                String::new()
            },
            error_message: outcome.error.clone().unwrap_or_default(),
            screenshot,
            mode_requested: req.mode,
            mode_used: mode_used as i32,
            fell_back: outcome.fell_back,
            cold_launch: outcome.cold_launch,
            reason: outcome.reason.clone().unwrap_or_default(),
            duration_ms,
            // Session-sticky: a marker seen earlier in this session still
            // proves the app has hooks even when this reset's own read missed
            // it (the SDK demoting `auto` policies off one missed read was
            // silently downgrading whole files to clear resets under load).
            // Only markers with a reset hook count — the deep-link nav probe
            // may have remembered an empty-`url=` marker.
            target_reached: outcome.error.is_none()
                && outcome.mode_used == app_reset::ResetMode::Warm
                && ops
                    .target_reached
                    .load(std::sync::atomic::Ordering::Relaxed),
            // `reset_deep_link` is blanked for a keep request (above), so a
            // successful warm rung here was the hook acknowledging a link
            // that carried the keep flag.
            kept_app_data: req.keep_app_data
                && outcome.error.is_none()
                && outcome.mode_used == app_reset::ResetMode::Warm,
            hooks_detected: marker.is_some()
                || self
                    .last_hooks_marker
                    .read()
                    .await
                    .as_ref()
                    .is_some_and(has_hook),
            epoch_before,
            epoch_after: outcome.epoch_after.unwrap_or(0),
            steps: outcome
                .steps
                .iter()
                .map(|s| proto::ResetStep {
                    name: s.name.clone(),
                    duration_ms: s.duration_ms,
                    ok: s.ok,
                    detail: s.detail.clone(),
                })
                .collect(),
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn restart_app(
        &self,
        request: Request<proto::RestartAppRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let serial = self.active_serial().await?;

        self.check_app_id(&req.package_name).await?;

        let backend = self.backend().await?;
        let resp = backend.restart_app(request_id, serial, &req).await?;
        if resp.get_ref().success {
            // A relaunch outside the reset ladder (the runner's appState
            // restore) starts a fresh warm window like one inside it.
            self.reset_policy.write().await.note_relaunch();
        }
        Ok(resp)
    }

    #[instrument(skip_all, fields(request_id))]
    async fn terminate_app(
        &self,
        request: Request<proto::TerminateAppRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        self.backend()
            .await?
            .terminate_app(request_id, &req.package_name)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_app_state(
        &self,
        request: Request<proto::GetAppStateRequest>,
    ) -> Result<Response<proto::GetAppStateResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        let state = self.backend().await?.app_state(&req.package_name).await?;
        Ok(Response::new(proto::GetAppStateResponse {
            request_id,
            state,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn wait_for_app_ready(
        &self,
        request: Request<proto::WaitForAppReadyRequest>,
    ) -> Result<Response<proto::WaitForAppReadyResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        let timeout = if req.timeout_ms > 0 {
            Duration::from_millis(req.timeout_ms)
        } else {
            ANDROID_RENDER_READY_TIMEOUT
        };
        let ready = self
            .backend()
            .await?
            .wait_for_app_ready(&req.package_name, timeout)
            .await
            .map_err(Status::unavailable)?;
        Ok(Response::new(proto::WaitForAppReadyResponse {
            request_id,
            ready: ready.unwrap_or(false),
            supported: ready.is_some(),
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn clear_app_data(
        &self,
        request: Request<proto::ClearAppDataRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        let backend = self.backend().await?;
        backend.clear_app_data(request_id, &req).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn grant_permission(
        &self,
        request: Request<proto::GrantPermissionRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        // iOS uses service names: camera, photos, location, microphone, etc.
        self.backend()
            .await?
            .change_permission(
                request_id,
                &req.package_name,
                &req.permission,
                PermissionChange::Grant,
            )
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn revoke_permission(
        &self,
        request: Request<proto::RevokePermissionRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;

        self.backend()
            .await?
            .change_permission(
                request_id,
                &req.package_name,
                &req.permission,
                PermissionChange::Revoke,
            )
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn set_clipboard(
        &self,
        request: Request<proto::SetClipboardRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend()
            .await?
            .set_clipboard(request_id, req.text)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_clipboard(
        &self,
        request: Request<proto::GetClipboardRequest>,
    ) -> Result<Response<proto::GetClipboardResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let text = self.backend().await?.get_clipboard().await?;

        Ok(Response::new(proto::GetClipboardResponse {
            request_id,
            text,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn set_orientation(
        &self,
        request: Request<proto::SetOrientationRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend()
            .await?
            .set_orientation(request_id, &req.orientation)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_orientation(
        &self,
        request: Request<proto::GetOrientationRequest>,
    ) -> Result<Response<proto::GetOrientationResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let orientation = self.backend().await?.get_orientation().await?;
        Ok(Response::new(proto::GetOrientationResponse {
            request_id,
            orientation,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn is_keyboard_shown(
        &self,
        request: Request<proto::IsKeyboardShownRequest>,
    ) -> Result<Response<proto::IsKeyboardShownResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let shown = self.backend().await?.is_keyboard_shown().await?;
        Ok(Response::new(proto::IsKeyboardShownResponse {
            request_id,
            shown,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn take_system_dialog_events(
        &self,
        request: Request<proto::TakeSystemDialogEventsRequest>,
    ) -> Result<Response<proto::TakeSystemDialogEventsResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let events = self
            .backend()
            .await?
            .take_system_dialog_events(req.answer_leftover_alerts)
            .await?;
        Ok(Response::new(proto::TakeSystemDialogEventsResponse {
            request_id,
            events,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_system_alert(
        &self,
        request: Request<proto::GetSystemAlertRequest>,
    ) -> Result<Response<proto::GetSystemAlertResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let alert = self.backend().await?.system_alert().await?;
        Ok(Response::new(match alert {
            Some(alert) => proto::GetSystemAlertResponse {
                request_id,
                present: true,
                title: alert.title,
                buttons: alert.buttons,
            },
            None => proto::GetSystemAlertResponse {
                request_id,
                present: false,
                ..Default::default()
            },
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn hide_keyboard(
        &self,
        request: Request<proto::HideKeyboardRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.hide_keyboard(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn send_push(
        &self,
        request: Request<proto::SendPushRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.check_app_id(&req.package_name).await?;
        let fcm_extras: std::collections::BTreeMap<String, String> =
            req.fcm_extras.into_iter().collect();

        self.backend()
            .await?
            .send_push(
                request_id,
                &req.package_name,
                &req.apns_payload_json,
                &fcm_extras,
            )
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn open_notifications(
        &self,
        request: Request<proto::OpenNotificationsRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.open_notifications(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn close_notifications(
        &self,
        request: Request<proto::CloseNotificationsRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.close_notifications(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn open_quick_settings(
        &self,
        request: Request<proto::OpenQuickSettingsRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.open_quick_settings(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn set_color_scheme(
        &self,
        request: Request<proto::SetColorSchemeRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend()
            .await?
            .set_color_scheme(request_id, &req.scheme)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn get_color_scheme(
        &self,
        request: Request<proto::GetColorSchemeRequest>,
    ) -> Result<Response<proto::GetColorSchemeResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let scheme = self.backend().await?.get_color_scheme().await?;
        Ok(Response::new(proto::GetColorSchemeResponse {
            request_id,
            scheme,
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn wake_device(
        &self,
        request: Request<proto::WakeDeviceRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.wake(request_id).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn unlock_device(
        &self,
        request: Request<proto::UnlockDeviceRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        self.backend().await?.unlock(request_id).await
    }

    // ─── Network Capture (PILOT-164) ───

    async fn start_network_capture(
        &self,
        request: Request<proto::StartNetworkCaptureRequest>,
    ) -> Result<Response<proto::StartNetworkCaptureResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let mut http_ports = Vec::new();
        for port in &req.http_ports {
            if *port == 0 || *port > u16::MAX as u32 {
                return Err(Status::invalid_argument(
                    "HTTP capture ports must be between 1 and 65535",
                ));
            }
            http_ports.push(*port as u16);
        }
        http_ports.sort_unstable();
        http_ports.dedup();

        // A capture kept alive on the host-wide system proxy (from an earlier
        // non-isolated start on this daemon) must not be reused by a caller
        // that needs per-device attribution: tear it down and take the fresh
        // path, which tries the redirector and otherwise refuses. Checked
        // *under* the `network_proxy` guard — a concurrent non-isolated start
        // publishes its lease inside that guard, so a check made before taking
        // it could see no lease and then reuse the one published meanwhile.
        // Cleanup takes the guard itself, so drop it, clean up, and look again.
        #[cfg(target_os = "macos")]
        let mut proxy_guard = loop {
            let guard = self.network_proxy.write().await;
            if req.require_isolation && self.ios_system_proxy.read().await.is_some() {
                drop(guard);
                info!("Isolated capture requested; releasing the host-wide system-proxy capture");
                self.cleanup_network_proxy().await;
                continue;
            }
            break guard;
        };
        // No host-wide system proxy exists off macOS.
        #[cfg(not(target_os = "macos"))]
        let mut proxy_guard = self.network_proxy.write().await;
        // If a proxy is already running (pre-started for physical iOS OCSP
        // passthrough during start_agent), reuse it instead of erroring.
        // Capture state is reset so this session starts clean.
        if let Some(existing) = proxy_guard.as_ref() {
            let existing_port = existing.port();
            let old_ports = self.proxy_http_ports.read().await.clone();
            let uses_iptables = *self.proxy_uses_iptables.read().await;
            let mut warnings: Vec<String> = Vec::new();
            let reverse_port = *self.proxy_reverse_port.read().await;
            match capture_port_update(&old_ports, &http_ports, uses_iptables, reverse_port) {
                Ok(Some(port)) => {
                    let serial = self.active_serial().await?;
                    let os_service = self.proxy_os_service_redirect.read().await.clone();
                    if !adb::setup_iptables_redirect(
                        &serial,
                        port,
                        &http_ports,
                        os_service.as_ref(),
                    )
                    .await
                    {
                        if !adb::setup_iptables_redirect(
                            &serial,
                            port,
                            &old_ports,
                            os_service.as_ref(),
                        )
                        .await
                        {
                            // The rules are now unknown. Tear down so retries
                            // cannot mistake stale bookkeeping for applied ports.
                            drop(proxy_guard);
                            self.cleanup_network_proxy().await;
                        }
                        return Err(Status::internal(
                            "Failed to update Android HTTP capture ports",
                        ));
                    }
                    *self.proxy_http_ports.write().await = http_ports;
                }
                Ok(None) => {}
                Err(message) if !uses_iptables => warnings.push(message.to_string()),
                Err(message) => return Err(Status::failed_precondition(message)),
            }
            let android_emulator = {
                let dm = self.device_manager.read().await;
                matches!(dm.active_device(), Some(d) if d.platform == Platform::Android && d.is_emulator)
            };
            existing.set_android_emulator(android_emulator).await;
            existing.reset_capture_state().await;
            // Repeat what the first start warned about, since the caller
            // may be a fresh process that never saw it (a watch or MCP re-run,
            // a UI worker); the runner dedupes. That includes still tunneling
            // all TLS because the device cannot trust the CA.
            let tunnel_warning = existing.tunnel_all_tls_warning().await;
            let https_passthrough = tunnel_warning.is_some();
            let first_start = self.proxy_start_warnings.read().await.clone();
            repeat_start_warnings(&mut warnings, &first_start, tunnel_warning);
            // Clone out of the read guard before awaiting — holding a
            // RwLock guard across an await risks starving writers.
            let passthrough_hosts = self.passthrough_hosts.read().await.clone();
            let embedded_root_defaults = self.embedded_root_defaults().await;
            existing
                .set_passthrough_hosts(passthrough_hosts, embedded_root_defaults)
                .await;
            let serial = self.active_serial().await.unwrap_or_default();
            info!(
                serial = %serial,
                port = existing_port,
                "Reusing pre-started proxy for network capture"
            );
            // The system-proxy fallback keeps its proxy across tests, so every
            // later start lands here: repeat its warning (the runner dedupes
            // it) and check nothing has re-pointed the host proxy since. The
            // check shells out to networksetup, so every lock is released
            // first: a slow configd must not stall other capture RPCs.
            #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
            let mut route = *self.proxy_route.read().await;
            #[cfg(target_os = "macos")]
            let held_lease = self.ios_system_proxy.read().await.clone();
            // A held lease IS the host-wide route, whatever `proxy_route` says:
            // a start cancelled between publishing the lease and writing the
            // route would otherwise report UNSPECIFIED here and lose the
            // trace's host-wide warning for every later test.
            #[cfg(target_os = "macos")]
            if held_lease.is_some() {
                route = proto::NetworkCaptureRoute::IosSystemProxy;
            }
            #[cfg(target_os = "macos")]
            let capture_serial = self
                .proxy_device_serial
                .read()
                .await
                .clone()
                .unwrap_or_else(|| serial.clone());
            drop(proxy_guard);
            #[cfg(target_os = "macos")]
            if let Some(lease) = held_lease {
                warnings.push(system_proxy_fallback_warning(&capture_serial));
                // Only a successful read that disagrees counts as "changed";
                // a read that fails (slow configd) says nothing.
                if ios::system_proxy::still_applied(&lease).await == Some(false) {
                    warnings.push(format!(
                        "The macOS system proxy on \"{}\" no longer points at this daemon \
                         (127.0.0.1:{}); something changed it during the run, so this device's \
                         traffic is no longer being captured",
                        lease.service, lease.port
                    ));
                }
            }
            return Ok(Response::new(proto::StartNetworkCaptureResponse {
                request_id,
                success: true,
                proxy_port: u32::from(existing_port),
                error_message: join_capture_warnings(&warnings),
                route: route.into(),
                https_passthrough,
            }));
        }

        // Load or create the MITM CA for HTTPS interception
        let mitm_ca = Arc::new(
            MitmAuthority::load_or_create()
                .map_err(|e| Status::internal(format!("Failed to create MITM CA: {e}")))?,
        );

        let serial = self.active_serial().await?;
        let platform = self.require_platform().await?;
        let backend = device_backend::for_platform(self, platform);
        let ca_pem_path = mitm_ca.ca_pem_path().to_string_lossy().to_string();
        let mut warnings: Vec<String> = Vec::new();
        // The warning, when the device cannot trust the CA and all TLS is
        // tunneled — see `android_ca_install_failure`.
        let mut tunnel_all_tls: Option<String> = None;

        if let Err(stop) = backend
            .trust_capture_ca(
                request_id.clone(),
                serial.clone(),
                &mitm_ca,
                &ca_pem_path,
                &mut warnings,
                &mut tunnel_all_tls,
            )
            .await
        {
            return stop.into_response();
        }

        let proxy = match backend
            .start_capture_proxy(request_id.clone(), serial.clone(), &mitm_ca)
            .await
        {
            Ok(proxy) => proxy,
            Err(stop) => return stop.into_response(),
        };
        // Clone out of the read guard before awaiting — holding a RwLock
        // guard across an await risks starving writers.
        let passthrough_hosts = self.passthrough_hosts.read().await.clone();
        // `platform` is already resolved above, so use it directly rather than
        // re-reading the device manager.
        proxy
            .set_passthrough_hosts(
                passthrough_hosts,
                Self::embedded_root_defaults_for(Some(platform)),
            )
            .await;
        let android_emulator = {
            let dm = self.device_manager.read().await;
            matches!(dm.active_device(), Some(d) if d.platform == Platform::Android && d.is_emulator)
        };
        proxy.set_android_emulator(android_emulator).await;
        let https_passthrough = tunnel_all_tls.is_some();
        proxy.set_tunnel_all_tls(tunnel_all_tls).await;
        let host_port = proxy.port();

        if let Err(stop) = backend
            .check_capture_reachable(request_id.clone(), host_port)
            .await
        {
            return stop.into_response();
        }

        let captured_route = match backend
            .route_capture_traffic(
                request_id.clone(),
                serial.clone(),
                &req,
                &proxy,
                &mitm_ca,
                host_port,
                &http_ports,
                &mut warnings,
            )
            .await
        {
            Ok(captured_route) => captured_route,
            Err(stop) => return stop.into_response(),
        };
        let route = captured_route.route;

        if *self.proxy_uses_iptables.read().await {
            *self.proxy_http_ports.write().await = http_ports;
        } else {
            self.proxy_http_ports.write().await.clear();
            if !http_ports.is_empty() {
                warnings.push("networkHttpPorts was not applied: Android transparent iptables capture is unavailable".to_string());
            }
        }
        // Publish the system-proxy lease and the proxy together: the slot is
        // locked first, then the lease is disarmed and both are stored with no
        // await in between, so a cancellation either releases the lease with
        // the unpublished proxy or leaves both published.
        #[cfg(target_os = "macos")]
        if let Some(pending) = captured_route.pending_lease {
            let mut lease_slot = self.ios_system_proxy.write().await;
            *lease_slot = Some(pending.disarm());
        }
        *proxy_guard = Some(proxy);

        // If a NetworkRoute stream is active, install its handler on the
        // newly created proxy so route interception works regardless of
        // whether the stream opened before or after capture started.
        if let Some(handler) = self.active_route_handler.read().await.as_ref() {
            if let Some(p) = proxy_guard.as_ref() {
                p.set_handler(Arc::clone(handler) as Arc<dyn crate::network_proxy::NetworkHandler>)
                    .await;
            }
        }

        *self.proxy_device_serial.write().await = Some(serial);
        *self.proxy_platform.write().await = Some(platform);
        *self.proxy_route.write().await = route;
        *self.proxy_start_warnings.write().await = warnings.clone();

        Ok(Response::new(proto::StartNetworkCaptureResponse {
            request_id,
            success: true,
            proxy_port: host_port as u32,
            error_message: join_capture_warnings(&warnings),
            route: route.into(),
            https_passthrough,
        }))
    }

    async fn snapshot_network_capture(
        &self,
        request: Request<proto::SnapshotNetworkCaptureRequest>,
    ) -> Result<Response<proto::SnapshotNetworkCaptureResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let guard = self.network_proxy.read().await;
        let Some(proxy) = guard.as_ref() else {
            return Ok(Response::new(proto::SnapshotNetworkCaptureResponse {
                request_id,
                success: false,
                entries: Vec::new(),
                error_message: "Network capture is not running".to_string(),
            }));
        };
        let entries = if req.incremental_bodies {
            let known = req
                .known_bodies
                .into_iter()
                .map(|v| {
                    (
                        v.capture_id,
                        (v.request_body_size as usize, v.response_body_size as usize),
                    )
                })
                .collect();
            proxy
                .snapshot_updates(&known)
                .await
                .into_iter()
                .map(|update| {
                    let mut entry = captured_entry_to_proto(update.entry, proxy.capture_session());
                    entry.request_body_omitted = update.request_body_omitted;
                    entry.response_body_omitted = update.response_body_omitted;
                    entry
                })
                .collect()
        } else {
            captured_entries_to_proto(proxy.snapshot_entries().await, proxy.capture_session())
        };
        Ok(Response::new(proto::SnapshotNetworkCaptureResponse {
            request_id,
            success: true,
            entries,
            error_message: String::new(),
        }))
    }

    async fn stop_network_capture(
        &self,
        request: Request<proto::StopNetworkCaptureRequest>,
    ) -> Result<Response<proto::StopNetworkCaptureResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        // `mut` is only exercised on macOS (the system-proxy fallback below).
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut keep_running = req.keep_running;

        // In macOS system-proxy fallback mode (NE redirector unavailable —
        // typical on CI runner images), a full per-test teardown toggles
        // `networksetup` off, kills the listener, and the next start re-toggles
        // the proxy to a NEW port and re-touches the sim's trust store. That
        // configd/network churn was observed wedging CoreSimulatorService for
        // 6–12 minutes, starving every simctl-backed RPC behind it. Keep the
        // proxy and system-proxy setting alive for the whole session instead:
        // drain entries here, reuse the listener on the next start, and leave
        // the real teardown to cleanup_network_proxy() at daemon shutdown.
        #[cfg(target_os = "macos")]
        if !keep_running && self.ios_system_proxy.read().await.is_some() {
            debug!("stop_network_capture: keeping system-proxy fallback capture alive for session");
            keep_running = true;
        }

        if keep_running {
            // Give in-flight requests a moment to complete before draining,
            // without holding the network_proxy lock during the wait.
            tokio::time::sleep(Duration::from_millis(100)).await;

            let proxy_guard = self.network_proxy.read().await;
            let Some(proxy) = proxy_guard.as_ref() else {
                return Ok(Response::new(proto::StopNetworkCaptureResponse {
                    request_id,
                    success: false,
                    entries: Vec::new(),
                    error_message: "Network capture is not running".to_string(),
                    ..Default::default()
                }));
            };

            let captured = proxy.drain_entries().await;
            let entries = captured_entries_to_proto(captured, proxy.capture_session());
            let entries_before_start = captured_entries_to_proto(
                proxy.take_entries_before_start().await,
                proxy.capture_session(),
            );
            let tls_rejects = proxy.take_tls_rejects().await;
            return Ok(Response::new(proto::StopNetworkCaptureResponse {
                request_id,
                success: true,
                entries,
                error_message: String::new(),
                tls_rejected_hosts: tls_rejects.hosts,
                os_service_tls_rejected_hosts: tls_rejects.os_service_hosts,
                entries_before_start,
                loopback_destinations: proxy.take_loopback_destinations().await,
            }));
        }

        // Every slot is taken under the `network_proxy` write guard, as in
        // `cleanup_network_proxy`, so a start that begins right after can't
        // have its fresh route, serial or system-proxy lease swept up here.
        let mut proxy_guard = self.network_proxy.write().await;
        let Some(proxy) = proxy_guard.take() else {
            return Ok(Response::new(proto::StopNetworkCaptureResponse {
                request_id,
                success: false,
                entries: Vec::new(),
                error_message: "Network capture is not running".to_string(),
                ..Default::default()
            }));
        };
        *self.proxy_route.write().await = proto::NetworkCaptureRoute::Unspecified;
        self.proxy_start_warnings.write().await.clear();
        let serial = self.proxy_device_serial.write().await.take();
        let platform = self.proxy_platform.write().await.take();
        let reverse_ports = capture_reverse_ports(
            self.proxy_reverse_port.write().await.take(),
            self.proxy_os_service_redirect.write().await.take(),
        );
        let ca_cert_path = self.proxy_ca_cert_path.write().await.take();
        let used_iptables = std::mem::replace(&mut *self.proxy_uses_iptables.write().await, false);
        #[cfg(target_os = "macos")]
        let ios_redirect = self.ios_redirect.write().await.take();
        #[cfg(target_os = "macos")]
        let system_proxy = self.ios_system_proxy.write().await.take();
        drop(proxy_guard);

        // Host-wide state first and unconditionally (as `cleanup_network_proxy`
        // does): a lease taken here must never be dropped unreleased, even if
        // a cancelled start left the serial/platform slots unset.
        #[cfg(target_os = "macos")]
        if let Some(redirect) = ios_redirect {
            drop(redirect);
            debug!("iOS redirector session torn down");
        }
        #[cfg(target_os = "macos")]
        if let Some(lease) = system_proxy {
            ios::system_proxy::release(lease).await;
        }

        // Revert proxy settings based on platform
        if let Some(serial) = &serial {
            // A capture with no recorded platform is reverted the Android way, as before.
            device_backend::for_platform(self, platform.unwrap_or(Platform::Android))
                .release_capture_route(serial, reverse_ports, ca_cert_path, used_iptables)
                .await;
        }

        let capture_session = proxy.capture_session().to_string();
        let tls_rejects = proxy.take_tls_rejects().await;
        let loopback_destinations = proxy.take_loopback_destinations().await;
        let entries_before_start =
            captured_entries_to_proto(proxy.take_entries_before_start().await, &capture_session);
        let captured = proxy.stop().await;
        let entries = captured_entries_to_proto(captured, &capture_session);

        Ok(Response::new(proto::StopNetworkCaptureResponse {
            request_id,
            success: true,
            entries,
            error_message: String::new(),
            tls_rejected_hosts: tls_rejects.hosts,
            os_service_tls_rejected_hosts: tls_rejects.os_service_hosts,
            entries_before_start,
            loopback_destinations,
        }))
    }

    // ─── Physical iOS network profile (PILOT-185) ───

    async fn generate_ios_network_profile(
        &self,
        request: Request<proto::GenerateIosNetworkProfileRequest>,
    ) -> Result<Response<proto::GenerateIosNetworkProfileResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        #[cfg(not(target_os = "macos"))]
        {
            return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                request_id,
                success: false,
                error_message: "Physical iOS network profile generation is macOS-only".to_string(),
                profile_path: String::new(),
                host_ip: String::new(),
                port: 0,
                ssid: String::new(),
            }));
        }

        #[cfg(target_os = "macos")]
        {
            if req.udid.is_empty() {
                return Err(Status::invalid_argument("udid is required"));
            }

            // Look up the device to confirm it's a physical iOS device we know
            // about AND grab its human-readable name for the payload label.
            let physical_devices = match ios::device::list_physical_devices().await {
                Ok(list) => list,
                Err(e) => {
                    return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                        request_id,
                        success: false,
                        error_message: format!("Failed to list physical iOS devices: {e}"),
                        profile_path: String::new(),
                        host_ip: String::new(),
                        port: 0,
                        ssid: String::new(),
                    }));
                }
            };
            let Some(device) = physical_devices.iter().find(|d| d.udid == req.udid) else {
                return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                    request_id,
                    success: false,
                    error_message: format!(
                        "No physical iOS device with UDID '{}' is connected. \
                         Plug the device in and re-run.",
                        req.udid
                    ),
                    profile_path: String::new(),
                    host_ip: String::new(),
                    port: 0,
                    ssid: String::new(),
                }));
            };

            let host_ip = match ios::physical_device_proxy::resolve_host_wifi_ip().await {
                Ok(ip) => ip,
                Err(e) => {
                    return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                        request_id,
                        success: false,
                        error_message: format!("Failed to resolve host Wi-Fi IP: {e}"),
                        profile_path: String::new(),
                        host_ip: String::new(),
                        port: 0,
                        ssid: String::new(),
                    }));
                }
            };

            let ssid = if req.ssid.is_empty() {
                match ios::physical_device_proxy::current_wifi_ssid().await {
                    Some(s) => s,
                    None => {
                        return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                            request_id,
                            success: false,
                            error_message:
                                "Could not auto-detect the host's current Wi-Fi SSID.\n\n\
                                 macOS 14+ redacts SSIDs from `ipconfig getsummary` output \
                                 unless the calling process has Location Services permission, \
                                 and `networksetup -getairportnetwork` has been broken since \
                                 Apple removed the `airport` private framework.\n\n\
                                 Fix: pass the SSID explicitly. Example:\n  \
                                 tapsmith ios network configure <udid> --ssid \"MyWiFiNetwork\""
                                    .to_string(),
                            profile_path: String::new(),
                            host_ip: String::new(),
                            port: 0,
                            ssid: String::new(),
                        }));
                    }
                }
            } else {
                req.ssid.clone()
            };

            let port = ios::physical_device_proxy::deterministic_port(&req.udid);
            let device_name = if req.device_name.is_empty() {
                device.name.clone()
            } else {
                req.device_name.clone()
            };

            let mitm_ca = match MitmAuthority::load_or_create() {
                Ok(ca) => ca,
                Err(e) => {
                    return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                        request_id,
                        success: false,
                        error_message: format!("Failed to load Tapsmith MITM CA: {e}"),
                        profile_path: String::new(),
                        host_ip: String::new(),
                        port: 0,
                        ssid: String::new(),
                    }));
                }
            };
            let ca_pem = match tokio::fs::read_to_string(mitm_ca.ca_pem_path()).await {
                Ok(s) => s,
                Err(e) => {
                    return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                        request_id,
                        success: false,
                        error_message: format!(
                            "Failed to read Tapsmith CA from {:?}: {e}",
                            mitm_ca.ca_pem_path()
                        ),
                        profile_path: String::new(),
                        host_ip: String::new(),
                        port: 0,
                        ssid: String::new(),
                    }));
                }
            };

            let inputs = ios::physical_device_proxy::MobileconfigInputs {
                udid: req.udid.clone(),
                device_name,
                ssid: ssid.clone(),
                host_ip,
                port,
                ca_pem,
            };

            let bytes = match ios::physical_device_proxy::generate_mobileconfig(&inputs) {
                Ok(b) => b,
                Err(e) => {
                    return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                        request_id,
                        success: false,
                        error_message: format!("Failed to generate mobileconfig: {e}"),
                        profile_path: String::new(),
                        host_ip: String::new(),
                        port: 0,
                        ssid: String::new(),
                    }));
                }
            };

            let profile_path =
                match ios::physical_device_proxy::write_mobileconfig(&inputs, &bytes).await {
                    Ok(path) => path,
                    Err(e) => {
                        return Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                            request_id,
                            success: false,
                            error_message: format!("Failed to write mobileconfig: {e}"),
                            profile_path: String::new(),
                            host_ip: String::new(),
                            port: 0,
                            ssid: String::new(),
                        }));
                    }
                };

            Ok(Response::new(proto::GenerateIosNetworkProfileResponse {
                request_id,
                success: true,
                error_message: String::new(),
                profile_path: profile_path.to_string_lossy().to_string(),
                host_ip: host_ip.to_string(),
                port: u32::from(port),
                ssid,
            }))
        }
    }

    async fn get_logcat(
        &self,
        request: Request<proto::GetLogcatRequest>,
    ) -> Result<Response<proto::GetLogcatResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let serial = self.active_serial().await?;

        // Fetch logcat with epoch timestamps for reliable filtering
        let output = match adb::shell_lenient(&serial, "logcat -d -v epoch").await {
            Ok(output) => output,
            Err(e) => {
                return Ok(Response::new(proto::GetLogcatResponse {
                    request_id,
                    logcat: String::new(),
                    error_message: format!("Failed to get logcat: {e}"),
                }));
            }
        };

        // Filter by timestamp and package in Rust for cross-device consistency.
        // Logcat `-v epoch` format: "<epoch_secs>.<fractional>  <pid> ..."
        let since_ms = req.since_ms;
        let until_ms = if req.until_ms > 0 {
            req.until_ms
        } else {
            u64::MAX
        };
        let package_name = req.package_name;

        // If package_name is set, resolve its PID(s) for filtering
        let pids: Vec<String> = if !package_name.is_empty() {
            let pid_output = adb::shell_lenient(&serial, &format!("pidof {package_name}"))
                .await
                .unwrap_or_default();
            pid_output.split_whitespace().map(String::from).collect()
        } else {
            Vec::new()
        };

        let need_filter = since_ms > 0 || until_ms < u64::MAX || !pids.is_empty();

        let logcat = if need_filter {
            let since_secs = since_ms as f64 / 1000.0;
            let until_secs = until_ms as f64 / 1000.0;

            output
                .lines()
                .filter(|line| {
                    // Parse epoch timestamp from the beginning of the line
                    let ts_ok = if since_ms > 0 || until_ms < u64::MAX {
                        // Epoch format: "1234567890.123  <pid> ..."
                        line.split_whitespace()
                            .next()
                            .and_then(|ts| ts.parse::<f64>().ok())
                            .map(|ts| ts >= since_secs && ts <= until_secs)
                            .unwrap_or(true) // keep non-parseable lines (e.g. headers)
                    } else {
                        true
                    };

                    let pid_ok = if !pids.is_empty() {
                        // PID is the second whitespace-delimited field in epoch format
                        line.split_whitespace()
                            .nth(1)
                            .map(|pid_field| pids.iter().any(|p| p == pid_field))
                            .unwrap_or(false)
                    } else {
                        true
                    };

                    ts_ok && pid_ok
                })
                .collect::<Vec<&str>>()
                .join("\n")
        } else {
            output
        };

        Ok(Response::new(proto::GetLogcatResponse {
            request_id,
            logcat,
            error_message: String::new(),
        }))
    }

    // ─── Device Log Streaming (PILOT-193) ───

    type StreamDeviceLogsStream =
        Pin<Box<dyn Stream<Item = Result<proto::DeviceLogEntry, Status>> + Send>>;

    type StreamDaemonLogsStream =
        Pin<Box<dyn Stream<Item = Result<proto::DaemonLogEntry, Status>> + Send>>;

    async fn stream_device_logs(
        &self,
        request: Request<proto::StreamDeviceLogsRequest>,
    ) -> Result<Response<Self::StreamDeviceLogsStream>, Status> {
        let req = request.into_inner();
        let serial = self.active_serial().await?;
        let platform = self.require_platform().await?;

        info!(
            serial = %serial,
            platform = %platform,
            package = %req.package_name,
            "Starting device log stream"
        );

        let handle = device_logs::start(serial, platform, req.package_name)
            .await
            .map_err(|e| Status::internal(format!("Failed to start device log stream: {e}")))?;

        let (out_tx, out_rx) =
            tokio::sync::mpsc::channel::<Result<proto::DeviceLogEntry, Status>>(256);

        tokio::spawn(async move {
            // Keep `handle` alive as a whole — dropping `_cancel_tx` kills
            // the log subprocess, so it must outlive the recv loop.
            let mut handle = handle;
            loop {
                tokio::select! {
                    entry = handle.rx.recv() => {
                        let Some(entry) = entry else { break };
                        let proto_entry = proto::DeviceLogEntry {
                            level: entry.level.to_string(),
                            message: entry.message,
                            tag: entry.tag,
                            timestamp_ms: entry.timestamp_ms,
                            pid: entry.pid,
                        };
                        if out_tx.send(Ok(proto_entry)).await.is_err() {
                            break;
                        }
                    }
                    // Client disconnected: terminate immediately instead of
                    // blocking on `handle.rx.recv()` until the next (maybe
                    // never) log line. The reader filters to the app's PIDs,
                    // so a cancelled stream against an app that has since been
                    // reset or terminated produced no wakeup at all and this
                    // task parked forever, holding its log subprocess open.
                    // Mirrors `stream_daemon_logs` below.
                    _ = out_tx.closed() => break,
                }
            }
            drop(handle);
        });

        let output_stream = tokio_stream::wrappers::ReceiverStream::new(out_rx);
        Ok(Response::new(Box::pin(output_stream)))
    }

    // ─── Daemon Log Streaming ───

    async fn stream_daemon_logs(
        &self,
        _request: Request<proto::StreamDaemonLogsRequest>,
    ) -> Result<Response<Self::StreamDaemonLogsStream>, Status> {
        let mut sub = self.daemon_log_bus.subscribe();
        let (out_tx, out_rx) =
            tokio::sync::mpsc::channel::<Result<proto::DaemonLogEntry, Status>>(256);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    res = sub.recv() => {
                        match res {
                            Ok(entry) => {
                                let proto_entry = proto::DaemonLogEntry {
                                    level: entry.level,
                                    message: entry.message,
                                    target: entry.target,
                                    request_id: entry.request_id,
                                    timestamp_ms: entry.timestamp_ms,
                                };
                                if out_tx.send(Ok(proto_entry)).await.is_err() {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                // Surface dropped entries instead of silently
                                // losing them when a slow client falls behind.
                                let now_ms = std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .map(|d| d.as_millis() as u64)
                                    .unwrap_or(0);
                                let warn_entry = proto::DaemonLogEntry {
                                    level: "warn".to_string(),
                                    message: format!(
                                        "Daemon log stream lagged; skipped {skipped} log entries"
                                    ),
                                    target: "tapsmith_core::grpc_server".to_string(),
                                    request_id: String::new(),
                                    timestamp_ms: now_ms,
                                };
                                if out_tx.send(Ok(warn_entry)).await.is_err() {
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                    // Client disconnected: terminate immediately instead of
                    // blocking on `sub.recv()` until the next (maybe never) log.
                    _ = out_tx.closed() => break,
                }
            }
        });

        let output_stream = tokio_stream::wrappers::ReceiverStream::new(out_rx);
        Ok(Response::new(Box::pin(output_stream)))
    }

    // ─── App State Snapshot (PILOT-115) ───

    #[instrument(skip_all, fields(request_id))]
    async fn save_app_state(
        &self,
        request: Request<proto::SaveAppStateRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let serial = self.active_serial().await?;

        self.check_app_id(&req.package_name).await?;
        if req.path.is_empty() {
            return Err(Status::invalid_argument("path is required"));
        }

        let backend = self.backend().await?;
        backend.save_app_state(request_id, serial, &req).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn restore_app_state(
        &self,
        request: Request<proto::RestoreAppStateRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let serial = self.active_serial().await?;

        self.check_app_id(&req.package_name).await?;
        if req.path.is_empty() {
            return Err(Status::invalid_argument("path is required"));
        }

        let local_path = &req.path;

        // Verify local archive exists
        if !std::path::Path::new(local_path).exists() {
            return Err(Status::invalid_argument(format!(
                "App state archive not found: {local_path}"
            )));
        }

        let backend = self.backend().await?;
        backend.restore_app_state(request_id, serial, &req).await
    }

    // ─── Network Route Interception ───

    type NetworkRouteStream =
        Pin<Box<dyn Stream<Item = Result<proto::NetworkRouteServerMessage, Status>> + Send>>;

    async fn network_route(
        &self,
        request: Request<Streaming<proto::NetworkRouteClientMessage>>,
    ) -> Result<Response<Self::NetworkRouteStream>, Status> {
        info!("NetworkRoute stream opened");

        let mut inbound = request.into_inner();
        let network_proxy = self.network_proxy.clone();

        // Channel for server → client messages. Buffered to avoid blocking
        // the proxy on slow SDK consumers.
        let (to_sdk_tx, mut to_sdk_rx) =
            tokio::sync::mpsc::channel::<proto::NetworkRouteServerMessage>(256);

        let handler = Arc::new(RouteInterceptHandler::new(to_sdk_tx));
        let handler_for_proxy = handler.clone();

        // Store the handler so start_network_capture can install it on
        // newly created proxies (the stream may open before capture starts).
        *self.active_route_handler.write().await = Some(handler.clone());

        // Install the handler on the proxy if one is already running.
        {
            let proxy_guard = network_proxy.read().await;
            if let Some(proxy) = proxy_guard.as_ref() {
                proxy.set_handler(handler_for_proxy.clone()).await;
            }
        }

        // The output stream sends server messages to the client.
        let (out_tx, out_rx) =
            tokio::sync::mpsc::channel::<Result<proto::NetworkRouteServerMessage, Status>>(256);

        // Task: forward to_sdk_rx → out_tx
        let out_tx_fwd = out_tx.clone();
        tokio::spawn(async move {
            while let Some(msg) = to_sdk_rx.recv().await {
                if out_tx_fwd.send(Ok(msg)).await.is_err() {
                    break;
                }
            }
        });

        // Task: read inbound client messages and dispatch
        let handler_for_read = handler.clone();
        let out_tx_read = out_tx;
        let network_proxy_cleanup = network_proxy.clone();
        let active_route_handler_cleanup = self.active_route_handler.clone();
        tokio::spawn(async move {
            while let Some(result) = inbound.message().await.transpose() {
                let msg = match result {
                    Ok(m) => m,
                    Err(e) => {
                        debug!("NetworkRoute inbound error: {e}");
                        break;
                    }
                };

                let Some(inner) = msg.msg else { continue };
                match inner {
                    proto::network_route_client_message::Msg::RegisterRoute(req) => {
                        let route_id = req.route_id.clone();
                        let result = handler_for_read
                            .register_route(route_id.clone(), &req.url_pattern)
                            .await;
                        let resp = proto::NetworkRouteServerMessage {
                            msg: Some(
                                proto::network_route_server_message::Msg::RegisterRouteResponse(
                                    proto::RegisterRouteResponse {
                                        route_id,
                                        success: result.is_ok(),
                                        error_message: result.err().unwrap_or_default(),
                                    },
                                ),
                            ),
                        };
                        if out_tx_read.send(Ok(resp)).await.is_err() {
                            break;
                        }
                    }
                    proto::network_route_client_message::Msg::UnregisterRoute(req) => {
                        let success = handler_for_read.unregister_route(&req.route_id).await;
                        let resp = proto::NetworkRouteServerMessage {
                            msg: Some(
                                proto::network_route_server_message::Msg::UnregisterRouteResponse(
                                    proto::UnregisterRouteResponse {
                                        route_id: req.route_id,
                                        success,
                                    },
                                ),
                            ),
                        };
                        if out_tx_read.send(Ok(resp)).await.is_err() {
                            break;
                        }
                    }
                    proto::network_route_client_message::Msg::RouteDecision(decision) => {
                        handler_for_read.resolve_decision(decision).await;
                    }
                    proto::network_route_client_message::Msg::SubscribeEvents(_) => {
                        handler_for_read.subscribe_events().await;
                    }
                    proto::network_route_client_message::Msg::UnsubscribeEvents(_) => {
                        handler_for_read.unsubscribe_events().await;
                    }
                }
            }

            // Stream closed — clean up
            info!("NetworkRoute stream closed, releasing pending intercepts");
            handler_for_read.release_all_pending().await;

            // Guard cleanup on Arc-pointer identity: if a newer NetworkRoute
            // stream has already installed its handler in between, we must
            // not null out its state when our (now-stale) stream closes.
            // `Arc::ptr_eq` keeps comparison Send-safe (raw `*const T` is
            // not Send, which would break the surrounding `tokio::spawn`).
            let mut stored = active_route_handler_cleanup.write().await;
            let still_ours = stored
                .as_ref()
                .map(|h| Arc::ptr_eq(h, &handler_for_read))
                .unwrap_or(false);
            if still_ours {
                *stored = None;
                drop(stored);
                let proxy_guard = network_proxy_cleanup.read().await;
                if let Some(proxy) = proxy_guard.as_ref() {
                    proxy.clear_handler().await;
                }
            } else {
                debug!("NetworkRoute cleanup: newer handler already installed, skipping clear");
            }
        });

        let output_stream = tokio_stream::wrappers::ReceiverStream::new(out_rx);
        Ok(Response::new(Box::pin(output_stream)))
    }

    // ─── WebView Testing (PILOT-116) ───

    #[instrument(skip_all, fields(request_id))]
    async fn list_web_views(
        &self,
        request: Request<proto::ListWebViewsRequest>,
    ) -> Result<Response<proto::ListWebViewsResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let dm = self.device_manager.read().await;
        let device = dm.active_device().ok_or_else(|| {
            Status::failed_precondition("No active device — call SetDevice first")
        })?;
        let serial = device.serial.clone();
        let platform = device.platform;
        drop(dm);

        device_backend::for_platform(self, platform)
            .list_web_views(request_id, serial)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn forward_web_view_port(
        &self,
        request: Request<proto::ForwardWebViewPortRequest>,
    ) -> Result<Response<proto::ForwardWebViewPortResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let dm = self.device_manager.read().await;
        let device = dm.active_device().ok_or_else(|| {
            Status::failed_precondition("No active device — call SetDevice first")
        })?;
        let serial = device.serial.clone();
        let platform = device.platform;
        drop(dm);

        device_backend::for_platform(self, platform)
            .forward_web_view_port(request_id, serial, req)
            .await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn close_web_view_port(
        &self,
        request: Request<proto::CloseWebViewPortRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let port = req.local_port as u16;

        // Only clean up ADB forwards (Android); iOS proxied ports are managed
        // by ios_webkit_debug_proxy and don't need individual cleanup.
        let removed = self.webview_forwards.write().await.remove(&port);
        if removed.is_some() {
            if let Some(serial) = self.device_manager.read().await.active_serial() {
                let serial = serial.to_string();
                if let Err(e) =
                    adb::remove_forward_with_timeout(&serial, port, WEBVIEW_ADB_CLEANUP_TIMEOUT)
                        .await
                {
                    warn!(port, "Failed to remove WebView port forward: {e}");
                }
            }
        }

        Ok(Response::new(proto::ActionResponse {
            request_id,
            success: true,
            error_type: String::new(),
            error_message: String::new(),
            screenshot: Vec::new(),
            app_launched_fresh: false,
            warning: String::new(),
        }))
    }

    #[instrument(skip_all, fields(request_id))]
    async fn start_video_recording(
        &self,
        request: Request<proto::StartVideoRecordingRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        // The write lock is intentionally held across the discard and start
        // awaits below: the recording slot must stay claimed until the old
        // recorder has fully exited, because CoreSimulator allows only one
        // host capture at a time — a racing StartVideoRecording that saw an
        // empty slot mid-discard would spawn a recorder that fails with
        // "Resource busy" and silently records nothing.
        let mut video_recording = self.video_recording.write().await;
        if let Some(stale) = video_recording.take() {
            // Self-heal instead of refusing (PILOT-235): a recording still
            // active here was orphaned by a run that died before it could
            // call StopVideoRecording (stopped run, SIGKILLed worker,
            // crashed client). Refusing would break video for every later
            // run until the daemon restarts, while the orphaned recorder
            // churns CPU/disk indefinitely.
            warn!(
                "A video recording was still active at StartVideoRecording — \
                 discarding the orphan (its owning run likely stopped before \
                 calling StopVideoRecording) and starting fresh"
            );
            crate::video::discard(stale).await;
        }

        let serial = self.active_serial().await?;
        let platform = self.require_platform().await?;
        let size = if req.size_width > 0 && req.size_height > 0 {
            Some((req.size_width, req.size_height))
        } else {
            None
        };

        match crate::video::start(&serial, platform, size).await {
            Ok(handle) => {
                *video_recording = Some(handle);
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: true,
                    error_type: String::new(),
                    error_message: String::new(),
                    screenshot: Vec::new(),
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
            Err(e) => {
                error!(error = %e, "StartVideoRecording failed");
                Ok(Response::new(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "start_failed".into(),
                    error_message: e.to_string(),
                    screenshot: Vec::new(),
                    app_launched_fresh: false,
                    warning: String::new(),
                }))
            }
        }
    }

    #[instrument(skip_all, fields(request_id))]
    async fn stop_video_recording(
        &self,
        request: Request<proto::StopVideoRecordingRequest>,
    ) -> Result<Response<proto::StopVideoRecordingResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        let handle = self.video_recording.write().await.take();
        let Some(handle) = handle else {
            return Ok(Response::new(proto::StopVideoRecordingResponse {
                request_id,
                success: false,
                video_path: String::new(),
                error_message: "No active recording — did you call StartVideoRecording?".into(),
                duration_ms: 0,
            }));
        };

        match crate::video::stop(handle).await {
            Ok((video_path, elapsed)) => Ok(Response::new(proto::StopVideoRecordingResponse {
                request_id,
                success: true,
                video_path: video_path.to_string_lossy().into_owned(),
                error_message: String::new(),
                duration_ms: elapsed.as_millis() as u64,
            })),
            Err(e) => {
                error!(error = %e, "StopVideoRecording failed");
                Ok(Response::new(proto::StopVideoRecordingResponse {
                    request_id,
                    success: false,
                    video_path: String::new(),
                    error_message: e.to_string(),
                    duration_ms: 0,
                }))
            }
        }
    }

    // ─── Coordinate gesture handlers ───

    #[instrument(skip_all, fields(request_id))]
    async fn tap_coordinates(
        &self,
        request: Request<proto::TapCoordinatesRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let command = AgentCommand::TapCoordinates { x: req.x, y: req.y };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn long_press_coordinates(
        &self,
        request: Request<proto::LongPressCoordinatesRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);

        // Same HID-first routing as `long_press` (see the rationale there).
        #[cfg(target_os = "macos")]
        if self
            .try_hid_long_press_coords(req.x, req.y, req.duration_ms)
            .await
        {
            return Ok(Self::success_action_response(request_id));
        }

        let command = AgentCommand::LongPressCoordinates {
            x: req.x,
            y: req.y,
            duration_ms: if req.duration_ms > 0 {
                req.duration_ms
            } else {
                1000
            },
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn drag_coordinates(
        &self,
        request: Request<proto::DragCoordinatesRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let command = AgentCommand::DragCoordinates {
            from_x: req.from_x,
            from_y: req.from_y,
            to_x: req.to_x,
            to_y: req.to_y,
            duration_ms: if req.duration_ms > 0 {
                req.duration_ms
            } else {
                300
            },
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn input_text(
        &self,
        request: Request<proto::InputTextRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        let command = AgentCommand::InputText {
            text: req.text,
            typing_delay_ms: if req.typing_delay_ms > 0 {
                Some(req.typing_delay_ms)
            } else {
                None
            },
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn touch_down(
        &self,
        request: Request<proto::TouchPointRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        if self
            .try_hid_touch(&format!("d {} {}", req.x, req.y), true)
            .await
        {
            return Self::hid_ok_response(request_id);
        }
        let command = AgentCommand::TouchDown {
            x: req.x,
            y: req.y,
            t_ms: req.t_ms,
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn touch_move(
        &self,
        request: Request<proto::TouchPointRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        if self
            .try_hid_touch(&format!("m {} {}", req.x, req.y), false)
            .await
        {
            return Self::hid_ok_response(request_id);
        }
        let command = AgentCommand::TouchMove {
            x: req.x,
            y: req.y,
            t_ms: req.t_ms,
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn touch_up(
        &self,
        request: Request<proto::TouchPointRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        if self
            .try_hid_touch(&format!("u {} {}", req.x, req.y), false)
            .await
        {
            return Self::hid_ok_response(request_id);
        }
        let command = AgentCommand::TouchUp {
            x: req.x,
            y: req.y,
            t_ms: req.t_ms,
        };
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }

    #[instrument(skip_all, fields(request_id))]
    async fn touch_cancel(
        &self,
        request: Request<proto::TouchCancelRequest>,
    ) -> Result<Response<proto::ActionResponse>, Status> {
        let req = request.into_inner();
        let request_id = Self::request_id(&req.request_id);
        if self.try_hid_touch("c", false).await {
            return Self::hid_ok_response(request_id);
        }
        let command = AgentCommand::TouchCancel {};
        let result = self.send_agent_command_with_timeout(&command, 0).await;
        self.make_action_response(request_id, result).await
    }
}

/// A device adb lists but cannot use, as ListDevices reports it: adb's whole
/// state string as `state`, always Android, no OS version (adb cannot ask it).
fn unusable_device_to_proto(d: &crate::device::UnusableDevice) -> proto::DeviceInfo {
    proto::DeviceInfo {
        serial: d.serial.clone(),
        model: d.model.clone(),
        state: d.state.clone(),
        is_emulator: d.is_emulator,
        platform: Platform::Android.as_str().to_string(),
        os_version: String::new(),
    }
}

/// Extract port number from a WebSocket URL like `ws://localhost:9222/devtools/page/1`
fn extract_port_from_ws_url(url: &str) -> Option<u16> {
    let url = url
        .strip_prefix("ws://")
        .or_else(|| url.strip_prefix("wss://"))?;
    let host_port = url.split('/').next()?;
    let port_str = host_port.rsplit(':').next()?;
    port_str.parse().ok()
}

/// Query a CDP-compatible endpoint's /json page to list available targets.
/// Uses a raw TCP connection + HTTP/1.1 GET to avoid adding an HTTP client dependency.
#[cfg(target_os = "macos")]
async fn query_cdp_json(port: u16) -> anyhow::Result<Vec<serde_json::Value>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    let mut stream = TcpStream::connect(format!("127.0.0.1:{port}")).await?;
    stream
        .write_all(
            format!("GET /json HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await?;

    let mut buf = Vec::with_capacity(8192);
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        stream.read_to_end(&mut buf),
    )
    .await
    .map_err(|_| anyhow::anyhow!("CDP /json read timed out after 10s"))??;
    let response = String::from_utf8_lossy(&buf);

    // Skip HTTP headers — find the first blank line separating headers from body
    let body = response
        .find("\r\n\r\n")
        .map(|pos| &response[pos + 4..])
        .unwrap_or(&response);

    let targets: Vec<serde_json::Value> = serde_json::from_str(body)?;
    Ok(targets)
}

// ─── Helper: HID touch point from the agent (PILOT-223) ───

/// What an iOS-simulator HID gesture should do with the agent's
/// `resolveActionPoint` answer.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
enum HidTarget {
    /// Press here: the agent found no cover over this point. `hold_ms`: how
    /// long each tap of a double tap holds its touch, chosen by the agent from
    /// the element's type (None: the helper's default, for an agent that
    /// names none).
    Point {
        x: f64,
        y: f64,
        hold_ms: Option<u64>,
        /// The agent planned the point as its own tap would and did that
        /// tap's bookkeeping (asked with `for_tap`; an older agent doesn't).
        tap_ready: bool,
        /// The agent could not put the keyboard away before this touch, so it
        /// is to be asked about the keyboard after it
        /// ([`AgentCommand::KeyboardAfterTouch`]).
        keyboard_stayed_up: bool,
    },
    /// Report this failure instead of pressing: the element is covered, gone,
    /// or the check failed or timed out — by then the agent may have waited
    /// out the whole budget, and the agent route would wait it all over again.
    Refuse(AgentResponse),
    /// The agent asked for its own gesture (no point to press: off screen,
    /// or hittable with no tree to choose one from), or is too old to know
    /// the method.
    AgentRoute,
    /// The agent made the tap itself (asked with `for_tap`, on a rotated
    /// screen whose turn it could not tell, so it had no point in the
    /// helper's portrait space to hand out): nothing to press.
    Tapped { keyboard_stayed_up: bool },
}

/// How long the daemon waits for the agent's answer to
/// [`AgentCommand::KeyboardAfterTouch`], which watches the keyboard for up to
/// 1.5 s and keeps 3.5 s of its read deadline for its last read of the screen.
const KEYBOARD_AFTER_TOUCH_TIMEOUT_MS: u64 = 5_000;

/// Whether the agent's answer asks for an [`AgentCommand::KeyboardAfterTouch`].
fn keyboard_stayed_up(resp: &AgentResponse) -> bool {
    resp.data.get("keyboardStayedUp").and_then(Value::as_bool) == Some(true)
}

/// The warning a successful agent answer carries for the touch it is about.
fn agent_warning(resp: &AgentResponse) -> Option<String> {
    if !resp.success {
        return None;
    }
    resp.data
        .get("warning")
        .and_then(Value::as_str)
        .filter(|w| !w.is_empty())
        .map(str::to_string)
}

/// The longest hold the HID helper accepts on a double tap's line
/// (`HID_MAX_HOLD_MS` in `native/hid_protocol.h`).
#[cfg(any(target_os = "macos", test))]
const HID_MAX_HOLD_MS: u64 = 500;

/// The HID helper's single-tap line: down at (`x`, `y`), held `hold_ms`
/// (the helper's default when None), up — timed in the helper.
#[cfg(any(target_os = "macos", test))]
fn hid_tap_line(x: f64, y: f64, hold_ms: Option<u64>) -> String {
    match hold_ms {
        Some(ms) => format!("t1 {x} {y} {ms}"),
        None => format!("t1 {x} {y}"),
    }
}

/// How long a HID tap waits for the helper to report the touch lifted: its
/// hold (the helper's 20 ms default when None), plus the helper's own 4 s
/// bound on confirming a tap's lift, plus slack for a loaded host.
#[cfg(any(target_os = "macos", test))]
fn hid_tap_reply_deadline(hold_ms: Option<u64>) -> Duration {
    Duration::from_millis(hold_ms.unwrap_or(20) + 5_000)
}

/// The environment variable that makes a missing or broken iOS simulator HID
/// helper fail the touch instead of falling back to the agent's touch. Tapsmith's
/// own iOS E2E sets it, so a build that lost the helper fails there rather
/// than passing on the slower route.
#[cfg(target_os = "macos")]
const REQUIRE_IOS_HID_ENV: &str = "TAPSMITH_REQUIRE_IOS_HID";

/// Whether `TAPSMITH_REQUIRE_IOS_HID`'s value asks for the helper.
#[cfg(any(target_os = "macos", test))]
fn hid_required_from(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), Some(v) if !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
}

/// The HID helper's double-tap line: both taps at (`x`, `y`), each held
/// `hold_ms` (the helper's default when None).
#[cfg(any(target_os = "macos", test))]
fn hid_double_tap_line(x: f64, y: f64, hold_ms: Option<u64>) -> String {
    match hold_ms {
        Some(ms) => format!("t2 {x} {y} {ms}"),
        None => format!("t2 {x} {y}"),
    }
}

#[cfg(any(target_os = "macos", test))]
fn hid_target(result: Result<AgentResponse, Status>) -> HidTarget {
    let resp = match result {
        Ok(resp) => resp,
        Err(status) => {
            return HidTarget::Refuse(AgentResponse {
                success: false,
                error: Some(status.message().to_string()),
                error_type: Some("INTERNAL".to_string()),
                data: Value::Null,
            })
        }
    };
    if !resp.success {
        // An agent from before resolveActionPoint rejects it by name.
        let unknown_method = resp.error_type.as_deref() == Some("ACTION_FAILED")
            && resp
                .error
                .as_deref()
                .is_some_and(|e| e.starts_with("Unknown method"));
        return if unknown_method {
            HidTarget::AgentRoute
        } else {
            HidTarget::Refuse(resp)
        };
    }
    if resp.data.get("useElement").and_then(Value::as_bool) == Some(true) {
        return HidTarget::AgentRoute;
    }
    if resp.data.get("tapped").and_then(Value::as_bool) == Some(true) {
        return HidTarget::Tapped {
            keyboard_stayed_up: keyboard_stayed_up(&resp),
        };
    }
    // The helper parses coordinates with strtod, so only hand it sane
    // numbers — the same bound the agent puts on cached frames.
    let coord = |key: &str| {
        resp.data
            .get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && v.abs() < 100_000.0)
    };
    // Bounded as the helper bounds it, so a hold it would refuse falls back
    // to its default instead of failing the gesture.
    let hold_ms = resp
        .data
        .get("holdMs")
        .and_then(Value::as_u64)
        .filter(|ms| *ms <= HID_MAX_HOLD_MS);
    let tap_ready = resp.data.get("tap").and_then(Value::as_bool) == Some(true);
    let keyboard_stayed_up = keyboard_stayed_up(&resp);
    match (coord("x"), coord("y")) {
        (Some(x), Some(y)) => HidTarget::Point {
            x,
            y,
            hold_ms,
            tap_ready,
            keyboard_stayed_up,
        },
        _ => HidTarget::Refuse(AgentResponse {
            success: false,
            error: Some("Agent returned no usable touch point".to_string()),
            error_type: Some("INTERNAL".to_string()),
            data: Value::Null,
        }),
    }
}

/// How long a HID long-press may wait for its target's cover to go away: the
/// action timeout minus the press itself, so the whole gesture still fits the
/// timeout — the agent route budgets its cover wait the same way.
#[cfg(any(target_os = "macos", test))]
fn long_press_resolve_budget(timeout_ms: u64, duration_ms: u64) -> u64 {
    let hold = if duration_ms == 0 { 1000 } else { duration_ms };
    timeout_ms.saturating_sub(hold)
}

/// The daemon's wait for an agent command sent with no timeout.
const DEFAULT_AGENT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// How long the daemon waits for an agent gesture that takes time of its own
/// (a long press's hold, a double tap's interval): the timeout, or the default
/// wait for a zero one, plus the gesture. The agents keep a covered target's
/// wait and the gesture inside the timeout where they can (PILOT-223,
/// PILOT-362), so this extra is for a gesture longer than what is left of the
/// timeout — without it that gesture would be cut off, and the agent refuses
/// to start one it cannot finish before the daemon gives up.
fn agent_wait_with_gesture_ms(timeout_ms: u64, gesture_ms: u64) -> u64 {
    let base = if timeout_ms > 0 {
        timeout_ms
    } else {
        u64::try_from(DEFAULT_AGENT_COMMAND_TIMEOUT.as_millis()).unwrap_or(u64::MAX)
    };
    base.saturating_add(gesture_ms)
}

/// A long press's hold; 0 means the agents' default 1 s.
fn hold_ms(duration_ms: u64) -> u64 {
    if duration_ms == 0 {
        1000
    } else {
        duration_ms
    }
}

/// A double tap's own duration: the gap between the taps (0 means the
/// agents' default 100 ms) plus the two presses.
fn double_tap_ms(interval_ms: u64) -> u64 {
    let gap = if interval_ms == 0 { 100 } else { interval_ms };
    gap.saturating_add(100)
}

/// How long a HID tap waits after the helper reports the touch lifted. The
/// helper's answer means the simulator took the events; they still go through
/// the simulator's input system to the app, as the agent's synthesized touches
/// do after their completion (its `touchBarrier` waits the same), and a command
/// sent at once (a non-waiting read, a `type()`) could otherwise run before the
/// app has the touch.
#[cfg(target_os = "macos")]
const HID_TAP_BARRIER: Duration = Duration::from_millis(60);

/// How long the agent has to say whether the HID helper's touches reach the
/// simulator's touchscreen (`hid_reach`). It reads a list of input services,
/// which takes milliseconds; a loaded simulator's agent answers far later.
#[cfg(target_os = "macos")]
const HID_REACH_QUESTION_MS: u64 = 5_000;

/// A gesture's outcome when the HID helper can't take it (`what` says why):
/// the agent's route, or — when [`REQUIRE_IOS_HID_ENV`] is set — a failure
/// naming the reason. The helper's own first start failure is already
/// reported once per device (`HidInjector::ensure`).
#[cfg(target_os = "macos")]
fn hid_unavailable(udid: &str, gesture: &str, what: &dyn std::fmt::Display) -> HidOutcome {
    hid_unavailable_when(
        hid_required_from(std::env::var(REQUIRE_IOS_HID_ENV).ok().as_deref()),
        udid,
        gesture,
        what,
    )
}

/// [`hid_unavailable`], with whether the HID route is required given.
#[cfg(target_os = "macos")]
fn hid_unavailable_when(
    required: bool,
    udid: &str,
    gesture: &str,
    what: &dyn std::fmt::Display,
) -> HidOutcome {
    if required {
        return HidOutcome::Refused(AgentResponse {
            success: false,
            error: Some(format!(
                "{REQUIRE_IOS_HID_ENV} is set, but the {gesture} could not go through the iOS simulator's HID helper: {what}"
            )),
            error_type: Some("INTERNAL".to_string()),
            data: Value::Null,
        });
    }
    debug!(%udid, error = %what, gesture, "iOS HID route unavailable; using the agent's touch");
    HidOutcome::NotHandled
}

/// Outcome of trying a gesture through the iOS-simulator HID helper.
#[cfg(target_os = "macos")]
enum HidOutcome {
    /// Injected — the gesture is done, with the agent's warning about it, if any.
    Injected { warning: Option<String> },
    /// Refused: the target is covered, gone, or could not be checked in
    /// time. Surface this response.
    Refused(AgentResponse),
    /// Not handled here; fall back to the agent route.
    NotHandled,
}

// ─── Helper: Parse ElementInfo from agent JSON ───

pub(crate) fn parse_element_info(data: &Value) -> Option<proto::ElementInfo> {
    let el = if data.get("element").is_some() {
        data.get("element")?
    } else {
        data
    };

    Some(proto::ElementInfo {
        element_id: json_str(el, "elementId"),
        class_name: json_str(el, "className"),
        text: json_str(el, "text"),
        content_description: json_str(el, "contentDescription"),
        resource_id: json_str(el, "resourceId"),
        enabled: json_bool(el, "enabled"),
        visible: json_bool(el, "visible"),
        clickable: json_bool(el, "clickable"),
        focusable: json_bool(el, "focusable"),
        scrollable: json_bool(el, "scrollable"),
        bounds: parse_bounds(el.get("bounds")),
        hint: json_str(el, "hint"),
        checked: json_bool(el, "checked"),
        selected: json_bool(el, "selected"),
        focused: json_bool(el, "focused"),
        role: json_str(el, "role"),
        viewport_ratio: json_float(el, "viewportRatio"),
        in_alert: json_bool(el, "inAlert"),
    })
}

pub(crate) fn parse_element_list(data: &Value) -> Vec<proto::ElementInfo> {
    let arr = data
        .get("elements")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    arr.iter().filter_map(parse_element_info).collect()
}

/// One result per requested selector, in request order. A result list that
/// doesn't line up with the request can't be attributed to selectors, so it
/// is an error rather than a partial answer.
pub(crate) fn parse_selector_evaluations(
    data: &Value,
    expected: usize,
) -> Result<Vec<proto::SelectorEvaluation>, String> {
    let arr = match data.get("results").and_then(|v| v.as_array()) {
        Some(arr) => arr,
        None if expected == 0 => return Ok(Vec::new()),
        None => return Err("agent returned no results for evaluateSelectors".to_string()),
    };
    if arr.len() != expected {
        return Err(format!(
            "agent returned {} result(s) for {} selector(s)",
            arr.len(),
            expected
        ));
    }
    Ok(arr
        .iter()
        .map(|entry| proto::SelectorEvaluation {
            elements: parse_element_list(entry),
            error_message: json_str(entry, "error"),
        })
        .collect())
}

pub(crate) fn parse_bounds(value: Option<&Value>) -> Option<proto::Bounds> {
    let b = value?;
    Some(proto::Bounds {
        left: b.get("left").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        top: b.get("top").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        right: b.get("right").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        bottom: b.get("bottom").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
    })
}

pub(crate) fn json_str(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

pub(crate) fn json_bool(v: &Value, key: &str) -> bool {
    v.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

pub(crate) fn json_float(v: &Value, key: &str) -> f32 {
    v.get(key).and_then(|v| v.as_f64()).unwrap_or(0.0) as f32
}

/// Parse a component name (package/activity) from `dumpsys activity` output.
///
/// The output line looks like:
///   `mResumedActivity: ActivityRecord{abcdef0 u0 com.example.app/.MainActivity t123}`
///
/// Returns `Some((package, activity))` or `None` if parsing fails.
fn parse_component_name(dumpsys_output: &str) -> Option<(String, String)> {
    // Look for a token that matches the pattern: word-chars-and-dots / word-chars-and-dots
    // Component names contain [a-zA-Z0-9._$] separated by a single '/'.
    for token in dumpsys_output.split_whitespace() {
        let token = token.trim_end_matches('}');
        if let Some(slash_pos) = token.find('/') {
            let pkg = &token[..slash_pos];
            let act = &token[slash_pos + 1..];
            // A valid component has a package with at least one dot and a non-empty activity
            if pkg.contains('.')
                && !act.is_empty()
                && pkg
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
                && act
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '$')
            {
                return Some((pkg.to_string(), act.to_string()));
            }
        }
    }
    None
}

/// `am start` of `package/activity` with the intent a launcher tap sends,
/// as `monkey -c LAUNCHER` did: MAIN + LAUNCHER, with NEW_TASK and
/// RESET_TASK_IF_NEEDED (0x10200000), so a running app's task comes to the
/// front as it was (PILOT-976).
fn android_launcher_intent_cmd(package_name: &str, activity: &str) -> String {
    format!(
        "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER \
         -f 0x10200000 -n {}",
        android_component_arg(package_name, activity)
    )
}

/// `package/activity`, single-quoted for the device shell: a nested-class
/// activity (`.Shell$HomeActivity`) would otherwise lose its `$…` part to
/// variable expansion, and the start would be refused. Package and class
/// names cannot contain a single quote.
fn android_component_arg(package_name: &str, activity: &str) -> String {
    format!("'{package_name}/{activity}'")
}

/// Why `am start` started nothing, from its output with stderr merged in:
/// its `Error…` lines ("Error type 3", "Error: Activity class … does not
/// exist") or the exception it died of (a non-exported activity's
/// SecurityException). `None` when it started something — a "Warning: …
/// brought to the front" is a launch.
fn am_start_error(output: &str) -> Option<String> {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| {
            line.starts_with("Error")
                || line.starts_with("Exception occurred")
                || line.starts_with("java.lang.")
        })
        .collect();
    (!lines.is_empty()).then(|| lines.join(" ").trim_end_matches('.').to_string())
}

/// Run an `am start` command; its output (stderr merged in), or `Err` with
/// the reason when it was refused. `am start` reports a refusal on stderr,
/// exiting 0 on Android 9 and 1 on newer versions, and `adb::shell` keeps
/// only stdout: so stderr is merged in and the exit status dropped, and the
/// output is the one signal (PILOT-1402).
async fn android_am_start(serial: &str, cmd: &str) -> Result<String, String> {
    match adb::shell(serial, &format!("{cmd} 2>&1; true")).await {
        Ok(out) => am_start_error(&out).map_or(Ok(out), Err),
        Err(e) => Err(e.to_string()),
    }
}

/// Whether `am start` (output with stderr merged in) started no activity
/// because the intent's task already existed: it brought that task to the
/// front, or handed the intent to the task's top activity. Both are
/// "Warning: Activity not started, …"; a refusal is an `Error: …` line.
fn am_start_reused_task(output: &str) -> bool {
    output
        .lines()
        .any(|line| line.trim().starts_with("Warning: Activity not started"))
}

/// The `dumpsys` lines naming the resumed activity.
const ANDROID_RESUMED_ACTIVITY_CMD: &str =
    "dumpsys activity activities | grep -E 'mResumedActivity|ResumedActivity|topResumedActivity'";

/// The resumed activity on `serial` as `(package, activity)`; `None` when
/// it can't be read.
async fn android_resumed_component(serial: &str) -> Option<(String, String)> {
    let output = adb::shell_lenient(serial, ANDROID_RESUMED_ACTIVITY_CMD)
        .await
        .ok()?;
    parse_component_name(&output)
}

/// Whether `package_name` has a process on `serial`; `None` when it can't
/// be told. `pidof` exits non-zero when nothing matches, which `adb::shell`
/// surfaces as an error, so `|| true` makes "no process" read as not running.
async fn android_app_running(serial: &str, package_name: &str) -> Option<bool> {
    let out = adb::shell(serial, &format!("pidof {package_name} 2>/dev/null || true"))
        .await
        .ok()?;
    Some(!out.trim().is_empty())
}

/// What [`android_app_process_cmd`] prints when `pidof` found the app's
/// default process.
const ANDROID_PIDOF_HIT: &str = "tapsmith-pidof-hit";

/// The command that tells whether `package_name` has a process under any
/// process name. `pidof` only finds the default one, named after the
/// package; an app whose activities run in another process
/// (`android:process=":ui"`, or a global name) has none by that name while it
/// runs. So when `pidof` finds nothing, the activity manager's process list,
/// filtered to processes hosting the package, answers instead
/// ([`dumpsys_lists_app_process`]). A running app with the default process
/// costs the one `pidof`.
fn android_app_process_cmd(package_name: &str) -> String {
    format!(
        "pidof {package_name} >/dev/null 2>&1 && echo {ANDROID_PIDOF_HIT} \
         || dumpsys activity processes {package_name}"
    )
}

/// Read [`android_app_process_cmd`]'s output: `None` when it is neither
/// `pidof`'s hit nor the activity manager's process dump.
///
/// `dumpsys activity processes <package>` lists each live process hosting the
/// package as `*APP* UID <uid> ProcessRecord{<hash> <pid>:<name>/<user>}`
/// (`*PERS*` for a persistent one). Lines it prints unfiltered, such as
/// `mHomeProcess: ProcessRecord{…}` for the launcher, don't count, nor does a
/// record whose process has no pid yet.
fn dumpsys_lists_app_process(output: &str) -> Option<bool> {
    if output.lines().any(|line| line.trim() == ANDROID_PIDOF_HIT) {
        return Some(true);
    }
    if !output.contains("ACTIVITY MANAGER RUNNING PROCESSES") {
        return None;
    }
    let listed = output.lines().map(str::trim).any(|line| {
        let Some(rest) = line.strip_prefix('*') else {
            return false;
        };
        let Some((tag, record)) = rest.split_once('*') else {
            return false;
        };
        if tag.is_empty() || !tag.chars().all(|c| c.is_ascii_alphabetic()) {
            return false;
        }
        let Some((_, after)) = record.split_once("ProcessRecord{") else {
            return false;
        };
        after
            .split_whitespace()
            .nth(1)
            .and_then(|pid_and_name| pid_and_name.split_once(':'))
            .and_then(|(pid, _)| pid.parse::<u32>().ok())
            .is_some_and(|pid| pid > 0)
    });
    Some(listed)
}

/// Whether `package_name` has a process on `serial` under any process name
/// ([`android_app_process_cmd`]), answered within `timeout`; `None` when it
/// can't be told.
async fn android_app_has_process(
    serial: &str,
    package_name: &str,
    timeout: Duration,
) -> Option<bool> {
    let output =
        adb::shell_lenient_with_timeout(serial, &android_app_process_cmd(package_name), timeout)
            .await
            .ok()?;
    dumpsys_lists_app_process(&output)
}

/// How long one [`android_app_has_process`] check may take.
const ANDROID_APP_PROCESS_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long an app started on a cleared task has to show a process.
const ANDROID_APP_PROCESS_START_TIMEOUT: Duration = Duration::from_secs(10);

/// How long to pause between checks while waiting for a process.
const ANDROID_APP_PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Wait up to [`ANDROID_APP_PROCESS_START_TIMEOUT`] for `package_name` to
/// have a process ([`wait_for_app_process`]).
async fn android_app_process_started(serial: &str, package_name: &str) -> bool {
    wait_for_app_process(ANDROID_APP_PROCESS_START_TIMEOUT, |budget| {
        android_app_has_process(serial, package_name, budget)
    })
    .await
}

/// Poll `probe` until it sees the app's process or `timeout` runs out:
/// `true` when it started, or when a check could not answer (a launch is
/// never failed on a check that can't tell); `false` when it was seen not
/// running until the end. Each check is given only what is left of the
/// wait, so a stalled `adb` can't stretch it; a check that wait cut off
/// did not see the process, so it counts as not running, not as unknown.
async fn wait_for_app_process<F, Fut>(timeout: Duration, mut probe: F) -> bool
where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = Option<bool>>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let Some(remaining) = remaining_budget(deadline, tokio::time::Instant::now()) else {
            return false;
        };
        match probe(remaining).await {
            Some(true) => return true,
            Some(false) => {}
            None if remaining_budget(deadline, tokio::time::Instant::now()).is_none() => {
                return false;
            }
            None => return true,
        }
        let Some(remaining) = remaining_budget(deadline, tokio::time::Instant::now()) else {
            return false;
        };
        tokio::time::sleep(ANDROID_APP_PROCESS_POLL_INTERVAL.min(remaining)).await;
    }
}

/// What is left of a wait ending at `deadline`, at `now`; `None` once it is
/// spent.
fn remaining_budget(deadline: tokio::time::Instant, now: tokio::time::Instant) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(now);
    (!remaining.is_zero()).then_some(remaining)
}

/// The launcher intent of [`android_launcher_intent_cmd`] on a cleared task:
/// whatever the app's task holds is discarded and the launcher activity
/// starts fresh in it.
fn android_launcher_intent_cmd_clearing_task(package_name: &str, activity: &str) -> String {
    format!(
        "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER \
         -f 0x10200000 --activity-clear-task -n {}",
        android_component_arg(package_name, activity)
    )
}

/// After a launcher intent reused `package_name`'s task: the component on
/// screen when that task holds no live app — the app has no process and
/// the resumed activity is another app's. That is what stopping an app
/// leaves behind while a permission prompt is up: the prompt is the
/// permission controller's activity in the app's task, so the task outlives
/// the app, and bringing it back shows the prompt with no app behind it
/// (PILOT-1562).
///
/// `None` when the app is running (a launcher tap brings its task back as
/// it was, whatever it opened on top), when its own activity is on top (a
/// killed app's activity that Android restarts the process for), and when
/// either can't be told.
fn android_task_without_app(
    package_name: &str,
    app_running: Option<bool>,
    resumed: Option<&(String, String)>,
) -> Option<String> {
    if app_running != Some(false) {
        return None;
    }
    let (package, activity) = resumed?;
    (package != package_name).then(|| format!("{package}/{activity}"))
}

/// The error for a launch whose app did not start: its task held only
/// `on_screen`, another app's screen, and starting it on a cleared task
/// failed for `reason`.
fn app_did_not_start_message(package_name: &str, on_screen: &str, reason: &str) -> String {
    format!(
        "Failed to launch app {package_name}: the app did not start. Its task held only \
         {on_screen}, another app's screen (a permission prompt the stopped app left behind \
         does this), and starting the app on a cleared task failed: {reason}."
    )
}

/// Why a launcher intent did not launch the app.
enum LauncherStartError {
    /// `am start` refused the intent, with its reason.
    Refused(String),
    /// The intent was accepted but the app did not start: the whole error
    /// message ([`app_did_not_start_message`]).
    AppDidNotStart(String),
}

/// Whether `monkey`, run with stderr merged into stdout, sent its launch
/// event; `Err` with its reason (its last `** …` line, else its last line)
/// when not. Android 9 prints the reason on stdout and its argument dump on
/// stderr, Android 16 the other way round.
fn monkey_launch_result(output: &str) -> Result<(), String> {
    if output.contains("Events injected:") {
        return Ok(());
    }
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let reason = lines
        .iter()
        .rev()
        .find(|line| line.starts_with("**"))
        .or_else(|| lines.last())
        .map(|line| line.trim_start_matches('*').trim().to_string())
        .unwrap_or_else(|| "no output".to_string());
    Err(reason)
}

/// The error for a configured `activity` that `am start` refused.
fn configured_activity_refused_message(package_name: &str, activity: &str, reason: &str) -> String {
    format!(
        "Failed to launch app: the configured activity {activity} of {package_name} could not \
         be started: {reason}. Check `activity` in tapsmith.config.ts: it must name an \
         exported activity of {package_name}, as '.MainActivity' or a full class name."
    )
}

/// What the Android agent's `waitForAppReady` answered (PILOT-976).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentReadyAnswer {
    /// The app shows text or a description.
    Ready,
    /// The budget passed first: an answer, not a failure.
    NotReady,
    /// The agent predates the command: poll hierarchy dumps instead.
    Unsupported,
    /// The call failed: try again within the budget.
    Failed,
}

/// `read` (whether a still screen may end the iOS render wait), or `true` if
/// it is not known by `deadline`: finding the app's bundle on a simulator
/// asks `simctl`, which can stall well past the wait's own budget, and an app
/// the wait cannot classify is taken as native, as an unreadable bundle is.
async fn still_screen_within(
    deadline: tokio::time::Instant,
    read: impl std::future::Future<Output = bool>,
) -> bool {
    tokio::time::timeout_at(deadline, read)
        .await
        .unwrap_or(true)
}

fn classify_agent_ready_answer(result: &Result<AgentResponse, Status>) -> AgentReadyAnswer {
    match result {
        Ok(resp) if resp.success => {
            if resp.data.get("ready").and_then(|v| v.as_bool()) == Some(true) {
                AgentReadyAnswer::Ready
            } else {
                AgentReadyAnswer::NotReady
            }
        }
        Ok(resp)
            if resp
                .error
                .as_deref()
                .is_some_and(|e| e.contains("Unknown method")) =>
        {
            AgentReadyAnswer::Unsupported
        }
        _ => AgentReadyAnswer::Failed,
    }
}

/// Whether the iOS `.app` bundle at `bundle` is a React Native app
/// (PILOT-1567): React Native and Hermes ship as frameworks (`React`,
/// `hermes`, `hermesvm`), a release build embeds `main.jsbundle`, and
/// React Native's pods add their resource bundles.
fn ios_bundle_is_react_native(bundle: &std::path::Path) -> bool {
    const MARKERS: [&str; 7] = [
        "Frameworks/React.framework",
        "Frameworks/hermes.framework",
        "Frameworks/hermesvm.framework",
        "main.jsbundle",
        "React-Core_privacy.bundle",
        "React-cxxreact_privacy.bundle",
        "RCTI18nStrings.bundle",
    ];
    MARKERS.iter().any(|m| bundle.join(m).exists())
}

/// Which signal ended the agent's `waitForAppReady`, for the timing log:
/// `content`, `still` (PILOT-1564), or `-` (not ready, or an older agent).
fn agent_ready_reason(result: &Result<AgentResponse, Status>) -> &str {
    match result {
        Ok(resp) => resp
            .data
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("-"),
        Err(_) => "-",
    }
}

/// Packages of Android's runtime-permission prompt. Over a launching app it
/// hides the app's own nodes, so its presence counts as the app being up.
const ANDROID_PERMISSION_PROMPT_PACKAGES: [&str; 2] = [
    "com.android.permissioncontroller",
    "com.google.android.permissioncontroller",
];

/// True when the UIAutomator hierarchy has at least one node belonging to
/// `package_name` that carries text or a content description — i.e. the app
/// has drawn real UI, not just its bare Activity/splash window.
fn android_hierarchy_has_rendered_content(xml: &str, package_name: &str) -> bool {
    let needle = format!("package=\"{package_name}\"");
    for node in xml.split("<node").skip(1) {
        let end = node.find('>').map(|i| &node[..i]).unwrap_or(node);
        // The system permission prompt hides the app's own nodes from
        // accessibility: the app is up (as the agent's `AppReadiness`).
        if ANDROID_PERMISSION_PROMPT_PACKAGES
            .iter()
            .any(|p| end.contains(&format!("package=\"{p}\"")))
        {
            return true;
        }
        if !end.contains(&needle) {
            continue;
        }
        let has_text = end
            .split_once("text=\"")
            .map(|(_, rest)| !rest.starts_with('"'))
            .unwrap_or(false);
        let has_desc = end
            .split_once("content-desc=\"")
            .map(|(_, rest)| !rest.starts_with('"'))
            .unwrap_or(false);
        if has_text || has_desc {
            return true;
        }
    }
    false
}

/// Whether `package_name` is installed, as `pm path` reports it. Unknown
/// (adb failed, the device went offline or away) counts as installed, so the
/// error does not claim otherwise.
async fn android_package_installed(serial: &str, package_name: &str) -> bool {
    adb::package_install_state(serial, package_name)
        .await
        .unwrap_or(true)
}

/// The intent arguments of a launcher tap, for `cmd package` queries.
const ANDROID_LAUNCHER_INTENT_ARGS: &str =
    "-a android.intent.action.MAIN -c android.intent.category.LAUNCHER";

/// Every `package_name/<activity>` component in `cmd package
/// query-activities --brief` (or `resolve-activity --brief`) output, in the
/// order PackageManager listed them. Components of other packages — the
/// system chooser (`android/…ResolverActivity`) that `resolve-activity`
/// answers when a package has two launcher activities — are left out
/// (PILOT-1402).
fn parse_launcher_activities(output: &str, package_name: &str) -> Vec<String> {
    let mut activities: Vec<String> = Vec::new();
    for line in output.lines() {
        if let Some((pkg, activity)) = parse_component_name(line) {
            if pkg == package_name && !activities.contains(&activity) {
                activities.push(activity);
            }
        }
    }
    activities
}

/// Activities debug-only libraries add to an app's launcher: LeakCanary 2's
/// `LeakLauncherActivity` alias and LeakCanary 1's `DisplayLeakActivity`.
const DEBUG_TOOL_LAUNCHER_PREFIXES: &[&str] = &["leakcanary.", "com.squareup.leakcanary."];

/// The launcher activity to start out of a package's MAIN/LAUNCHER
/// activities: the first that is not a debug tool's, in PackageManager's
/// order (the merged manifest's, where library activities follow the
/// app's), or the first of all when every one is a debug tool's.
fn pick_launcher_activity(activities: &[String]) -> Option<String> {
    activities
        .iter()
        .find(|activity| {
            !DEBUG_TOOL_LAUNCHER_PREFIXES
                .iter()
                .any(|prefix| activity.starts_with(prefix))
        })
        .or_else(|| activities.first())
        .cloned()
}

/// `monkey` sending one launcher intent to `package_name`: the last resort
/// when no launcher activity resolves. Without `--pct-syskeys 0`, monkey
/// refuses to run (exit 251, "SYS_KEYS has no physical keys") on emulators
/// that have no physical system keys.
fn android_monkey_launch_cmd(package_name: &str) -> String {
    format!("monkey --pct-syskeys 0 -p {package_name} -c android.intent.category.LAUNCHER 1")
}

/// The error for a package that no launcher activity and no `monkey`
/// could start: what went wrong and what to do. `refused` is the resolved
/// launcher activity that `am start` refused, with its reason;
/// `monkey_reason` is monkey's own reason (see [`monkey_launch_result`]).
fn unresolved_launcher_message(
    package_name: &str,
    installed: bool,
    refused: Option<(&str, &str)>,
    monkey_reason: &str,
) -> String {
    if !installed {
        return format!(
            "Failed to launch app: {package_name} is not installed on the device. \
             Install it first (for the config's app, set `apk` in tapsmith.config.ts to its APK \
             and Tapsmith installs it)."
        );
    }
    let what = match refused {
        Some((activity, reason)) => {
            format!("its launcher activity {activity} could not be started ({reason})")
        }
        None => "couldn't resolve the launcher activity: no activity of it handles the \
                 MAIN/LAUNCHER intent"
            .to_string(),
    };
    format!(
        "Failed to launch app {package_name}: {what}, and the monkey fallback could not start \
         it either (monkey: {monkey_reason}). Name the activity to launch: `activity` in \
         tapsmith.config.ts for the config's app, or launchApp(package, {{ activity }}), \
         e.g. '.MainActivity'."
    )
}

fn android_reverse_port_candidates(host_port: u16) -> Vec<u16> {
    let mut ports = Vec::with_capacity(ANDROID_REVERSE_PORT_FALLBACK_COUNT + 1);
    ports.push(host_port);

    let span = u32::from(ANDROID_REVERSE_PORT_FALLBACK_SPAN);
    let mut offset = (u32::from(host_port) * 37) % span;
    for _ in 0..ANDROID_REVERSE_PORT_FALLBACK_COUNT {
        let port = ANDROID_REVERSE_PORT_FALLBACK_BASE + offset as u16;
        if !ports.contains(&port) {
            ports.push(port);
        }
        offset = (offset + ANDROID_REVERSE_PORT_FALLBACK_STEP) % span;
    }

    ports
}

fn is_terminal_adb_reverse_error(error: &str) -> bool {
    let msg = error.to_ascii_lowercase();
    msg.contains("device offline")
        || msg.contains("device not found")
        || (msg.contains("device '") && msg.contains("' not found"))
        || msg.contains("no devices/emulators found")
        || msg.contains("more than one device/emulator")
        || msg.contains("multiple devices")
}

fn captured_entries_to_proto(
    entries: Vec<crate::network_proxy::CapturedEntry>,
    capture_session: &str,
) -> Vec<proto::CapturedNetworkEntry> {
    entries
        .into_iter()
        .map(|e| captured_entry_to_proto(e, capture_session))
        .collect()
}

fn captured_entry_to_proto(
    e: crate::network_proxy::CapturedEntry,
    capture_session: &str,
) -> proto::CapturedNetworkEntry {
    proto::CapturedNetworkEntry {
        method: e.method,
        url: e.url,
        status_code: e.status_code,
        content_type: e.content_type,
        request_size: e.request_size,
        response_size: e.response_size,
        start_time_ms: e.start_time_ms,
        duration_ms: e.duration_ms,
        request_headers_json: crate::network_proxy::headers_to_json_object(&e.request_headers)
            .to_string(),
        response_headers_json: crate::network_proxy::headers_to_json_object(&e.response_headers)
            .to_string(),
        request_body: e.request_body,
        response_body: e.response_body,
        is_https: e.is_https,
        route_action: e.route_action,
        in_flight: e.in_flight,
        capture_id: format!("{capture_session}:{}", e.capture_id),
        request_body_omitted: false,
        response_body_omitted: false,
        os_service: e.os_service,
    }
}

async fn setup_android_reverse_with_fallback(
    serial: &str,
    host_port: u16,
) -> std::result::Result<u16, String> {
    let candidates = android_reverse_port_candidates(host_port);
    let mut errors = Vec::new();

    for (idx, device_port) in candidates.iter().copied().enumerate() {
        match adb::reverse_port(serial, device_port, host_port).await {
            Ok(()) => {
                if idx > 0 {
                    info!(
                        %serial,
                        device_port,
                        host_port,
                        "adb reverse configured on fallback device port"
                    );
                }
                return Ok(device_port);
            }
            Err(first_err) => {
                let first_err = first_err.to_string();
                if is_terminal_adb_reverse_error(&first_err) {
                    return Err(first_err);
                }

                warn!(
                    %serial,
                    device_port,
                    host_port,
                    "adb reverse setup failed; removing any stale reverse mapping and retrying: {first_err}"
                );
                errors.push(format!("tcp:{device_port}: {first_err}"));

                if let Err(remove_err) = adb::remove_reverse_with_timeout(
                    serial,
                    device_port,
                    ANDROID_PROXY_CLEANUP_TIMEOUT,
                )
                .await
                {
                    warn!(
                        %serial,
                        device_port,
                        "Failed to remove stale adb reverse mapping before retry: {remove_err}"
                    );
                }

                match adb::reverse_port(serial, device_port, host_port).await {
                    Ok(()) => {
                        if idx > 0 {
                            info!(
                                %serial,
                                device_port,
                                host_port,
                                "adb reverse configured on fallback device port after cleanup"
                            );
                        }
                        return Ok(device_port);
                    }
                    Err(retry_err) => {
                        warn!(
                            %serial,
                            device_port,
                            host_port,
                            "adb reverse retry failed: {retry_err}"
                        );
                        errors.push(format!("tcp:{device_port} after cleanup: {retry_err}"));
                    }
                }
            }
        }
    }

    Err(format!(
        "Failed to set up adb reverse for network capture after trying device ports {}: {}",
        candidates
            .iter()
            .map(|p| p.to_string())
            .collect::<Vec<_>>()
            .join(", "),
        errors.join("; ")
    ))
}

/// Best-effort TCP connect from this process out to `host:port`, for testing
/// whether our own LAN listener is reachable from the network interface.
///
/// Used on physical iOS to catch the macOS Application Firewall stealth-mode
/// failure mode: the proxy binds cleanly on `0.0.0.0`, loopback self-tests
/// work, but unsolicited inbound packets from the LAN are silently dropped
/// by the firewall and the device never reaches the proxy.
///
/// Returns `true` if the connection establishes within 1.5 seconds, `false`
/// otherwise. We don't distinguish between "no route", "RST", and "timeout"
/// — any failure means the proxy isn't reachable as the iOS device sees it.
#[cfg(target_os = "macos")]
async fn self_probe_lan_listener(lan_ip: std::net::Ipv4Addr, port: u16) -> bool {
    use tokio::net::TcpStream;
    use tokio::time::timeout;
    let addr = std::net::SocketAddr::new(std::net::IpAddr::V4(lan_ip), port);
    matches!(
        timeout(Duration::from_millis(1_500), TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

/// Real device work behind the reset ladder — one instance per `ResetApp` call.
struct ServiceResetOps<'a> {
    svc: &'a TapsmithServiceImpl,
    serial: String,
    package: String,
    marker: Option<app_reset::HooksMarker>,
    target_path: String,
    /// Ask the in-app hook to keep the app's persisted data
    /// (`ResetAppRequest.keep_app_data`).
    keep_app_data: bool,
    wait_for_idle: bool,
    idle_timeout_ms: u64,
    /// Set when the warm-hooks rung was acknowledged on `target_path` itself,
    /// not on the root route it re-delivers to when the target hides the
    /// marker (`ResetAppResponse.target_reached`).
    target_reached: std::sync::atomic::AtomicBool,
}

impl ServiceResetOps<'_> {
    fn response_error(resp: &proto::ActionResponse) -> String {
        if resp.error_message.is_empty() {
            format!("{} failed", resp.error_type)
        } else {
            resp.error_message.clone()
        }
    }
}

#[async_trait::async_trait]
impl app_reset::ResetOps for ServiceResetOps<'_> {
    async fn warm_hooks(&self, cold: bool) -> Result<app_reset::WarmAck, String> {
        let marker = self
            .marker
            .as_ref()
            .ok_or_else(|| "no in-app reset hooks detected".to_string())?;
        let url = app_reset::build_reset_url(
            &marker.url_prefix,
            &self.target_path,
            &Uuid::new_v4().simple().to_string(),
            self.keep_app_data,
        );
        // A warm reset onto a non-root route may land on a screen that hides
        // the marker (see below), where no amount of relaunching can read the
        // epoch either — so deliver warm-only and keep the cheap root-route
        // re-confirmation as the recovery, instead of three terminate →
        // relaunch cycles (~45s) ahead of it. A cold delivery (retry attempt,
        // warm-window valve) must still relaunch, so it keeps the cold path.
        let non_root_target = self.target_path != "/" && !marker.url_prefix.is_empty();
        let delivery = if cold {
            DeepLinkDelivery::Cold
        } else if non_root_target {
            DeepLinkDelivery::WarmOnly
        } else {
            DeepLinkDelivery::WarmThenCold
        };
        // The marker's per-process `boot` token tells a relaunch apart from an
        // in-process reset — `hooks_acknowledged` already accepts either.
        let process_recreated = |after: &app_reset::HooksMarker| matches!((marker.boot.as_deref(), after.boot.as_deref()), (Some(b), Some(a)) if a != b);
        let resp = self
            .svc
            .deliver_deep_link(
                Uuid::new_v4().to_string(),
                &url,
                delivery,
                Some(marker.epoch),
                marker.boot.clone(),
            )
            .await
            .map_err(|e| e.message().to_string())?
            .into_inner();
        if !resp.success {
            // The reset was delivered but its epoch could not be read back on
            // the target screen. Some routes render an accessibility-modal that
            // hides even the always-present marker from the hierarchy — a
            // navigator's not-found screen (an unknown `target`), or a
            // full-screen modal — so the epoch is invisible although the reset
            // ran. Navigate to the app's root route (which renders a readable
            // screen) and re-read the epoch: if it advanced, the reset
            // succeeded. Only for a non-root target — root is where we would
            // land anyway. After a cold delivery the process is new and the
            // ack compares against the old boot token, so it needs epoch >= 1
            // in that process — a relaunch that dropped the reset URL (epoch
            // 0) is still not mistaken for a reset that ran.
            if non_root_target {
                // Re-deliver the reset to the root route. Its own ack-wait runs
                // on the readable Home screen, so the epoch it produces is
                // observable (the reset is idempotent — clearing state twice is
                // harmless — and landing on root is a sane outcome for a target
                // that would not render anyway).
                let root_url = app_reset::build_reset_url(
                    &marker.url_prefix,
                    "/",
                    &Uuid::new_v4().simple().to_string(),
                    self.keep_app_data,
                );
                if let Ok(retry) = self
                    .svc
                    .deliver_deep_link(
                        Uuid::new_v4().to_string(),
                        &root_url,
                        DeepLinkDelivery::WarmThenCold,
                        Some(marker.epoch),
                        marker.boot.clone(),
                    )
                    .await
                {
                    if retry.into_inner().success {
                        return match self.svc.current_hooks_marker(5_000).await {
                            Some(after)
                                if app_reset::hooks_acknowledged(
                                    marker.epoch,
                                    marker.boot.as_deref(),
                                    &after,
                                ) =>
                            {
                                let recreated = process_recreated(&after);
                                *self.svc.last_hooks_marker.write().await = Some(after.clone());
                                match after.err {
                                    Some(err) => {
                                        Err(format!("in-app reset reported an error: {err}"))
                                    }
                                    None => Ok(app_reset::WarmAck {
                                        epoch: after.epoch,
                                        process_recreated: recreated,
                                    }),
                                }
                            }
                            // Delivery's settle already enforced the epoch on
                            // root; a missed read here is just a mid-transition
                            // hierarchy — trust it and remember the advance.
                            // After a cold delivery the boot token is new and
                            // unknown: forget the baseline rather than remember
                            // the old boot (see the same arm below).
                            _ => {
                                if cold {
                                    *self.svc.last_hooks_marker.write().await = None;
                                } else {
                                    let mut remembered = marker.clone();
                                    remembered.epoch += 1;
                                    *self.svc.last_hooks_marker.write().await = Some(remembered);
                                }
                                Ok(app_reset::WarmAck {
                                    epoch: marker.epoch + 1,
                                    process_recreated: false,
                                })
                            }
                        };
                    }
                }
            }
            return Err(Self::response_error(&resp));
        }
        // Read back the acknowledged epoch (and any error the hook reported).
        // Either way the remembered marker moves to the post-reset epoch: the
        // next reset's live read can miss, and acknowledging against a
        // baseline one reset behind would pass on the epoch this reset
        // already produced — success for a reset that never ran.
        match self.svc.current_hooks_marker(5_000).await {
            Some(after)
                if app_reset::hooks_acknowledged(marker.epoch, marker.boot.as_deref(), &after) =>
            {
                let recreated = process_recreated(&after);
                *self.svc.last_hooks_marker.write().await = Some(after.clone());
                match after.err {
                    Some(err) => Err(format!("in-app reset reported an error: {err}")),
                    None => {
                        self.target_reached
                            .store(true, std::sync::atomic::Ordering::Relaxed);
                        Ok(app_reset::WarmAck {
                            epoch: after.epoch,
                            process_recreated: recreated,
                        })
                    }
                }
            }
            Some(_) => Err("in-app reset did not advance its epoch".to_string()),
            // The ack was already positively verified — Android's settle loop
            // enforces the epoch daemon-side, and an iOS success without an
            // echoed `epochAfter` is downgraded to a failure
            // (`require_epoch_ack_echo`) — so a missed read here is just a
            // mid-transition hierarchy. Trust the delivery.
            None => {
                if cold {
                    // A cold delivery relaunched the process: its boot token is
                    // new and unknown here. Remembering the old boot with a
                    // bumped epoch would make the next missed live read accept
                    // any epoch >= 1 in the new process ("boot changed") before
                    // that reset ran. Forget the baseline; the next reset's
                    // live read re-establishes it.
                    *self.svc.last_hooks_marker.write().await = None;
                } else {
                    let mut remembered = marker.clone();
                    remembered.epoch += 1;
                    *self.svc.last_hooks_marker.write().await = Some(remembered);
                }
                self.target_reached
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                // The boot token is unknown here; `cold` already says whether
                // the plan relaunched.
                Ok(app_reset::WarmAck {
                    epoch: marker.epoch + 1,
                    process_recreated: false,
                })
            }
        }
    }

    async fn warm_deep_link(&self, link: &str, cold: bool) -> Result<(), String> {
        let delivery = if cold {
            DeepLinkDelivery::Cold
        } else if self
            .svc
            .backend()
            .await
            .map_err(|e| e.message().to_string())?
            .supports_cold_deep_link()
            .await
        {
            DeepLinkDelivery::WarmThenCold
        } else {
            // An iOS development build would open on its dev launcher, which
            // reads as delivered: report the miss, for the next rung.
            DeepLinkDelivery::WarmOnly
        };
        let resp = self
            .svc
            .deliver_deep_link(Uuid::new_v4().to_string(), link, delivery, None, None)
            .await
            .map_err(|e| e.message().to_string())?
            .into_inner();
        if resp.success {
            Ok(())
        } else {
            Err(Self::response_error(&resp))
        }
    }

    async fn restart(&self) -> Result<(), String> {
        self.svc
            .restart_app_inner(
                &self.serial,
                &self.package,
                self.wait_for_idle,
                self.idle_timeout_ms,
            )
            .await
    }

    async fn clear(&self) -> Result<(), String> {
        self.svc
            .clear_app_data_inner(&self.serial, &self.package)
            .await?;
        self.svc
            .restart_app_inner(
                &self.serial,
                &self.package,
                self.wait_for_idle,
                self.idle_timeout_ms,
            )
            .await
    }
}

/// The per-device warning for a capture running on the macOS system-proxy
/// fallback. Names the device so each one is reported, and says what the
/// trace will and won't contain rather than just "not isolated".
#[cfg(target_os = "macos")]
fn system_proxy_fallback_warning(serial: &str) -> String {
    format!(
        "{serial}: capturing through the macOS system-proxy fallback (the Network Extension \
         redirector is unavailable). This is host-wide: the trace records HTTP(S) traffic from \
         every app on this Mac, not just the simulator, and requests to localhost are not \
         captured"
    )
}

/// What capture does when the Tapsmith CA could not be installed on an
/// Android device, and the warning that says so: `(tunnel_all_tls, warning)`.
///
/// Only a device without `adb root` changes how capture works, because there
/// nothing can ever install the CA. On such an emulator (a Google Play image)
/// MITM would make every HTTPS request the app makes fail, so TLS is tunneled
/// instead and only its capture is lost (PILOT-711). A physical device keeps
/// MITM: its documented setup is a CA the user installs by hand and the app
/// trusts through its `network_security_config.xml`, which `adb` cannot see.
/// Any other failure (a transient adb error) keeps MITM too: the device may
/// already trust the CA from the install during device setup. It is not
/// retried while this proxy lives — a later start reuses the proxy — so a
/// device that really lacks the CA fails HTTPS until the session ends, which
/// the warning says.
fn android_ca_install_failure(err: &anyhow::Error) -> (bool, String) {
    let cause = err.to_string();
    let cause = cause.trim().trim_end_matches('.');
    // The CA never went in, and the device is left alone so the agent keeps
    // running (PILOT-831): tunnel, so the app's HTTPS still works.
    if err.downcast_ref::<adb::AdbdRestartRefused>().is_some() {
        return (
            true,
            format!(
                "Could not install Tapsmith's CA certificate on the device: {cause}. \
                 HTTPS is passed through to its servers uncaptured, so device.route(), \
                 waitForRequest() and waitForResponse() cannot see it; plain HTTP is still \
                 captured. A Tapsmith daemon roots the device when it selects it, before \
                 starting its agent: quit Tapsmith (UI mode, watch and MCP sessions too) \
                 and start it again to capture HTTPS"
            ),
        );
    }
    match err.downcast_ref::<adb::AdbRootUnavailable>() {
        Some(root) if root.is_emulator => (
            true,
            format!(
                "Could not install Tapsmith's CA certificate on the emulator: {cause}. \
                 HTTPS is passed through to its servers uncaptured, so the app's HTTPS requests \
                 still work, but they appear in the trace only as passthrough entries, and \
                 device.route(), waitForRequest() and waitForResponse() cannot see them; \
                 plain HTTP is still captured"
            ),
        ),
        Some(_) => (
            false,
            format!(
                "Could not install Tapsmith's CA certificate on the device: {cause}. \
                 Unless the app trusts that CA, its HTTPS requests fail while network capture is on"
            ),
        ),
        None => (
            false,
            format!(
                "Could not install Tapsmith's CA certificate on the device: {cause}. \
                 HTTPS is still intercepted, so if the device does not already trust the CA, \
                 the app's HTTPS requests fail"
            ),
        ),
    }
}

/// The capture warning for a CA that went only into an Android device's user
/// trust store: unlike a CA Tapsmith could not install at all, nothing is
/// tunneled, since a build that opts in to user CAs trusts it, but every other
/// build rejects Tapsmith's certificate host by host (PILOT-1340).
fn android_user_store_ca_warning() -> String {
    "Tapsmith's CA certificate went only into the device's user certificate store, because its \
     system trust store could not be changed. Apps trust a user CA only when their \
     network_security_config.xml opts in, which release builds rarely do: their HTTPS requests \
     fail or are passed through uncaptured, and device.route(), waitForRequest() and \
     waitForResponse() cannot see them. Use a Google APIs or AOSP emulator image, or opt your \
     test build in to user CAs; see \
     https://tapsmith.dev/guides/network/#android-emulator-image-requirements"
        .to_string()
}

/// Add to a reused proxy's `warnings` what its first start warned about
/// (`first_start`) and why it still tunnels all TLS, each once (PILOT-1013).
fn repeat_start_warnings(
    warnings: &mut Vec<String>,
    first_start: &[String],
    tunnel_all_tls: Option<String>,
) {
    for warning in first_start.iter().cloned().chain(tunnel_all_tls) {
        if !warnings.contains(&warning) {
            warnings.push(warning);
        }
    }
}

/// Capture-start warnings as one line each, newline-separated. The runner
/// dedupes line by line (the set of warnings differs between a fresh start and
/// the per-test reuse of a running proxy), so a warning that embeds multi-line
/// tool output is flattened rather than split into fragments.
fn join_capture_warnings(warnings: &[String]) -> String {
    warnings
        .iter()
        .map(|w| w.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The device ports of a capture's `adb reverse` rules, for cleanup: the
/// main one and the OS-service one (PILOT-782).
fn capture_reverse_ports(
    reverse_port: Option<u16>,
    os_service: Option<adb::OsServiceRedirect>,
) -> Vec<u16> {
    reverse_port
        .into_iter()
        .chain(os_service.map(|o| o.device_port))
        .collect()
}

/// An applied port set is meaningful only while its redirect still exists.
fn capture_port_update(
    applied: &[u16],
    requested: &[u16],
    uses_iptables: bool,
    reverse_port: Option<u16>,
) -> Result<Option<u16>, &'static str> {
    if !uses_iptables {
        return if requested.is_empty() {
            Ok(None)
        } else {
            Err("networkHttpPorts was not applied: Android transparent iptables capture is unavailable")
        };
    }
    let port =
        reverse_port.ok_or("Android capture redirect has no reverse port; restart capture")?;
    Ok((applied != requested).then_some(port))
}

/// Validate an app id against the platform's character set. It is an
/// injection guard as much as a format check: the id reaches `adb shell`
/// command strings on Android and argv on iOS, so it never holds spaces,
/// quotes or shell metacharacters, and never starts with `-` (an option).
///
/// - Android package names: letters, digits, dots and underscores.
/// - iOS bundle ids: letters, digits, dots and hyphens (Apple's rule), so
///   Expo's default `com.anonymous.my-app` launches. Underscores, which
///   Apple's rule leaves out, are still accepted: an installed simulator app
///   can carry one, and earlier daemons launched it.
/// - No device selected yet: either platform's characters; the RPC then fails
///   on the missing device instead.
#[allow(clippy::result_large_err)] // Status is tonic's standard error type
fn validate_app_id(name: &str, platform: Option<Platform>) -> Result<(), Status> {
    if name.is_empty() {
        return Err(Status::invalid_argument("package_name is required"));
    }
    let hyphen_ok = platform != Some(Platform::Android);
    let valid_chars = name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || (hyphen_ok && c == '-'));
    if valid_chars && !name.starts_with('-') {
        return Ok(());
    }
    let message = match platform {
        Some(Platform::Android) => format!(
            "invalid Android package name: {name:?} — it may contain only letters, digits, dots and underscores"
        ),
        Some(Platform::Ios) => format!(
            "invalid iOS bundle identifier: {name:?} — it may contain only letters, digits, dots, hyphens and underscores, and must not start with a hyphen"
        ),
        None => format!(
            "invalid app id: {name:?} — it may contain only letters, digits, dots, hyphens and underscores, and must not start with a hyphen"
        ),
    };
    Err(Status::invalid_argument(message))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::tapsmith_service_server::TapsmithService;
    use serde_json::json;

    #[test]
    fn dev_client_links_are_told_from_the_apps_own() {
        assert!(is_dev_client_link(
            "exp+app://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081"
        ));
        assert!(is_dev_client_link(
            "exp+app://?__expo_url=http%3A%2F%2Flocalhost%3A8081"
        ));
        assert!(!is_dev_client_link("myapp://settings?url=x"));
    }

    #[test]
    fn agent_timing_fields_list_reported_phases_in_order() {
        let data = serde_json::json!({
            "success": true,
            "phasesMs": {"verify": 61, "activate": 3, "deliver": 22, "preSnapshot": 40, "bogus": "x"},
            "delivery": "daemon",
        });
        assert_eq!(
            agent_timing_fields(&data),
            " delivery=daemon preSnapshot_ms=40 activate_ms=3 deliver_ms=22 verify_ms=61"
        );
    }

    #[test]
    fn agent_timing_fields_are_empty_without_phases() {
        assert_eq!(
            agent_timing_fields(&serde_json::json!({"success": true})),
            ""
        );
        assert_eq!(agent_timing_fields(&serde_json::Value::Null), "");
        // Keys that would break the line's key=value format are dropped.
        let odd = serde_json::json!({"phasesMs": {"a b": 1, "ok": 2}, "delivery": "x y"});
        assert_eq!(agent_timing_fields(&odd), " ok_ms=2");
    }

    #[test]
    fn unusable_device_maps_to_proto_with_adb_state() {
        let d = crate::device::UnusableDevice {
            serial: "0123ABCD".into(),
            state: "no permissions (missing udev rules?); see [http://x]".into(),
            model: String::new(),
            is_emulator: false,
        };
        let p = unusable_device_to_proto(&d);
        assert_eq!(p.serial, "0123ABCD");
        assert_eq!(
            p.state,
            "no permissions (missing udev rules?); see [http://x]"
        );
        assert_eq!(p.platform, "android");
        assert_eq!(p.os_version, "");
        assert!(!p.is_emulator);
    }

    fn root_unavailable(is_emulator: bool) -> anyhow::Error {
        adb::AdbRootUnavailable::for_test(is_emulator, "hint").into()
    }

    // PILOT-711: a Play-image emulator cannot trust the CA, so HTTPS is
    // tunneled and the warning says what that costs — not that traffic
    // "will not be captured" while the app's requests actually fail.
    #[test]
    fn untrusted_ca_on_an_emulator_tunnels_https_and_says_so() {
        let (tunnel, msg) = android_ca_install_failure(&root_unavailable(true));
        assert!(tunnel);
        assert!(msg.starts_with(
            "Could not install Tapsmith's CA certificate on the emulator: Device does not support adb root — hint."
        ), "{msg}");
        assert!(msg.contains("HTTPS requests still work"), "{msg}");
        assert!(msg.contains("passthrough"), "{msg}");
        assert!(msg.contains("device.route()"), "{msg}");
        assert!(msg.contains("plain HTTP is still captured"), "{msg}");
    }

    // Physical devices keep MITM: the documented path there is a CA the user
    // installs by hand, which the app trusts via network_security_config.xml.
    #[test]
    fn untrusted_ca_on_a_physical_device_keeps_mitm_and_warns_requests_fail() {
        let (tunnel, msg) = android_ca_install_failure(&root_unavailable(false));
        assert!(!tunnel);
        assert!(
            msg.contains("on the device: Device does not support adb root"),
            "{msg}"
        );
        assert!(msg.contains("HTTPS requests fail"), "{msg}");
    }

    // A transient adb failure says nothing permanent about the device (it may
    // already trust the CA from the setup-time install), so it never tunnels.
    #[test]
    fn transient_ca_install_failure_keeps_mitm_even_on_an_emulator() {
        let err = anyhow::anyhow!("adb push failed: device offline");
        let (tunnel, msg) = android_ca_install_failure(&err);
        assert!(!tunnel);
        assert!(msg.contains("adb push failed: device offline."), "{msg}");
        assert!(msg.contains("HTTPS is still intercepted"), "{msg}");
    }

    // PILOT-831: a capture start that would have to restart adbd under the
    // running agent leaves the device alone, and tunnels so HTTPS still works.
    #[test]
    fn refused_adbd_restart_tunnels_https_and_says_why() {
        let (tunnel, msg) = android_ca_install_failure(&adb::AdbdRestartRefused.into());
        assert!(tunnel);
        assert!(msg.contains("end the Tapsmith agent"), "{msg}");
        assert!(msg.contains("start it again"), "{msg}");
        assert!(msg.contains("passed through"), "{msg}");
        assert!(msg.contains("device.route()"), "{msg}");
    }

    // PILOT-1340: a CA only in the user store is a warning that says which
    // builds reject it and what it breaks, not a silent INFO log line.
    #[test]
    fn user_store_ca_warning_says_release_builds_reject_it_and_how_to_fix() {
        let msg = android_user_store_ca_warning();
        assert!(msg.contains("user certificate store"), "{msg}");
        assert!(msg.contains("release builds"), "{msg}");
        assert!(msg.contains("device.route()"), "{msg}");
        assert!(msg.contains("waitForResponse()"), "{msg}");
        assert!(msg.contains("network_security_config.xml"), "{msg}");
        assert!(!msg.contains('\n'), "one capture-warning line: {msg}");
    }

    // PILOT-914: a session tells its own daemon from another one on the same
    // port by the instance id it started it with, echoed by Ping.
    #[tokio::test]
    async fn ping_reports_the_instance_id_it_was_started_with_and_its_pid() {
        let svc = test_service();
        std::env::set_var(DAEMON_INSTANCE_ENV, "session-nonce-1");
        let with = svc
            .ping(Request::new(proto::PingRequest {}))
            .await
            .unwrap()
            .into_inner();
        std::env::remove_var(DAEMON_INSTANCE_ENV);
        let without = svc
            .ping(Request::new(proto::PingRequest {}))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(with.instance_id, "session-nonce-1");
        assert_eq!(with.pid, std::process::id());
        assert_eq!(without.instance_id, "", "a daemon started by hand has none");
    }

    // PILOT-1314: each platform's own app-id rule.
    #[test]
    fn ios_bundle_ids_may_contain_hyphens() {
        for id in [
            "com.anonymous.priya-app",
            "com.example.my-app",
            "dev.tapsmith.testapp",
            "com.legacy.my_app",
        ] {
            assert!(validate_app_id(id, Some(Platform::Ios)).is_ok(), "{id}");
        }
    }

    #[test]
    fn android_package_names_keep_androids_rule() {
        for id in [
            "dev.tapsmith.testapp",
            "com.example.my_app",
            "com.example.App2",
        ] {
            assert!(validate_app_id(id, Some(Platform::Android)).is_ok(), "{id}");
        }
        let err = validate_app_id("com.anonymous.priya-app", Some(Platform::Android)).unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
        assert!(
            err.message().contains("Android package name") && err.message().contains("underscores"),
            "{}",
            err.message()
        );
    }

    #[test]
    fn app_ids_stay_an_injection_guard_on_every_platform() {
        let hostile = [
            "",
            "com.example app",
            "com.example;reboot",
            "com.example$(id)",
            "com.example`id`",
            "com.example'x",
            "com.example\"x",
            "com.example|sh",
            "com.example&x",
            "com.example>x",
            "com.example/x",
            "com.example\nx",
            "-com.example",
            "--help",
        ];
        for platform in [Some(Platform::Ios), Some(Platform::Android), None] {
            for id in hostile {
                let err = validate_app_id(id, platform).unwrap_err();
                assert_eq!(
                    err.code(),
                    tonic::Code::InvalidArgument,
                    "{id:?} on {platform:?}"
                );
            }
        }
    }

    #[test]
    fn app_id_errors_name_the_platforms_rule() {
        let ios = validate_app_id("com.example app", Some(Platform::Ios)).unwrap_err();
        assert!(
            ios.message().contains("iOS bundle identifier") && ios.message().contains("hyphens"),
            "{}",
            ios.message()
        );
        let none = validate_app_id("com.example app", None).unwrap_err();
        assert!(
            none.message().starts_with("invalid app id"),
            "{}",
            none.message()
        );
        assert!(validate_app_id("com.example.my-app", None).is_ok());
    }

    fn service_with_active(platform: Platform) -> TapsmithServiceImpl {
        let mut dm = DeviceManager::new();
        dm.add_device(crate::device::DeviceInfo {
            serial: "SERIAL-1".to_string(),
            model: "test".to_string(),
            is_emulator: true,
            state: crate::device::ConnectionState::Discovered,
            platform,
            os_version: String::new(),
        });
        dm.set_active("SERIAL-1").unwrap();
        TapsmithServiceImpl::new(
            Arc::new(RwLock::new(dm)),
            Arc::new(RwLock::new(AgentConnection::new())),
            crate::daemon_log_bus::DaemonLogBus::new(16),
        )
    }

    // The RPCs judge the id by the selected device's platform: a hyphenated
    // bundle id gets past the check on iOS (and fails later only because no
    // agent is connected here), and is refused up front on Android.
    #[tokio::test]
    async fn app_rpcs_judge_the_app_id_by_the_active_platform() {
        let request = || {
            Request::new(proto::GetAppStateRequest {
                package_name: "com.anonymous.priya-app".to_string(),
                ..Default::default()
            })
        };
        let ios = service_with_active(Platform::Ios)
            .get_app_state(request())
            .await;
        let ios_err = ios.expect_err("no agent is connected");
        assert_ne!(
            ios_err.code(),
            tonic::Code::InvalidArgument,
            "{}",
            ios_err.message()
        );

        let android = service_with_active(Platform::Android)
            .get_app_state(request())
            .await;
        let android_err = android.expect_err("Android refuses the hyphen");
        assert_eq!(android_err.code(), tonic::Code::InvalidArgument);
        assert!(
            android_err.message().contains("Android package name"),
            "{}",
            android_err.message()
        );
    }

    fn test_service() -> TapsmithServiceImpl {
        TapsmithServiceImpl::new(
            Arc::new(RwLock::new(DeviceManager::new())),
            Arc::new(RwLock::new(AgentConnection::new())),
            crate::daemon_log_bus::DaemonLogBus::new(16),
        )
    }

    #[tokio::test]
    async fn a_restore_stops_when_the_apps_values_could_not_be_cleared() {
        // There is no such simulator, so nothing can clear its UserDefaults.
        let svc = service_with_active(Platform::Ios);
        let container = tempfile::tempdir().unwrap();
        let path = container.path().to_str().unwrap().to_string();
        svc.app_container_from("SERIAL-1", "dev.app", async { Ok(path) })
            .await
            .unwrap();
        let saved = tempfile::tempdir().unwrap();
        std::fs::create_dir(saved.path().join("Documents")).unwrap();
        std::fs::write(saved.path().join("Documents/saved.txt"), "x").unwrap();
        let archive = saved.path().join("state.tar.gz");
        let packed = std::process::Command::new("tar")
            .arg("czf")
            .arg(&archive)
            .arg("-C")
            .arg(saved.path())
            .arg("Documents")
            .status()
            .unwrap();
        assert!(packed.success());

        let response = svc
            .restore_app_state(Request::new(proto::RestoreAppStateRequest {
                package_name: "dev.app".to_string(),
                path: archive.to_str().unwrap().to_string(),
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.error_type, "APP_STATE_RESTORE_FAILED");
        assert!(
            response.error_message.contains("clear"),
            "{}",
            response.error_message
        );
        assert!(!container.path().join("Documents/saved.txt").exists());
    }

    #[tokio::test]
    async fn a_moved_app_container_is_never_replaced_by_the_cached_one() {
        let svc = test_service();
        let old = tempfile::tempdir().unwrap();
        let old_path = old.path().to_str().unwrap().to_string();
        // The old directory is still there and still names the app.
        let mut record = plist::Dictionary::new();
        record.insert("MCMMetadataIdentifier".into(), "dev.app".into());
        plist::Value::Dictionary(record)
            .to_file_binary(
                old.path()
                    .join(".com.apple.mobile_container_manager.metadata.plist"),
            )
            .unwrap();
        let first = svc
            .app_container_from("UDID", "dev.app", async { Ok(old_path.clone()) })
            .await;
        assert_eq!(first.unwrap(), old_path);

        let moved = svc
            .app_container_from("UDID", "dev.app", async { Ok("/new".to_string()) })
            .await;
        assert_eq!(moved.unwrap(), "/new");

        // A lookup that fails falls back to the last answer, not the first.
        let wedged = svc
            .app_container_from("UDID", "dev.app", async { anyhow::bail!("timed out") })
            .await;
        assert_eq!(wedged.unwrap(), "/new");
        let never_seen = svc
            .app_container_from("UDID", "dev.other", async { anyhow::bail!("timed out") })
            .await;
        assert!(never_seen.is_err());
    }

    fn started_on(serial: &str, platform: Platform) -> StartedAgentConfig {
        StartedAgentConfig::from_start_agent_request(
            serial,
            platform,
            &proto::StartAgentRequest::default(),
        )
    }

    // PILOT-831: only an Android agent this daemon started on that serial
    // stops the CA install from restarting adbd.
    #[tokio::test]
    async fn android_agent_started_on_matches_serial_and_platform() {
        let svc = test_service();
        assert!(!svc.android_agent_started_on("emulator-5554").await);
        *svc.started_agent_config.write().await =
            Some(started_on("emulator-5554", Platform::Android));
        assert!(svc.android_agent_started_on("emulator-5554").await);
        assert!(!svc.android_agent_started_on("emulator-5556").await);
        *svc.started_agent_config.write().await = Some(started_on("emulator-5554", Platform::Ios));
        assert!(!svc.android_agent_started_on("emulator-5554").await);
    }

    #[test]
    fn embedded_root_defaults_are_skipped_only_for_android() {
        // Android's Firestore (gRPC-Java) honours the platform trust store, so
        // the built-in passthrough default would hide capturable traffic.
        assert_eq!(
            TapsmithServiceImpl::embedded_root_defaults_for(Some(Platform::Android)),
            EmbeddedRootDefaults::Skip
        );
        // iOS compiles its gRPC roots into the app binary — keep tunneling.
        assert_eq!(
            TapsmithServiceImpl::embedded_root_defaults_for(Some(Platform::Ios)),
            EmbeddedRootDefaults::Apply
        );
        // No device selected: tunnel rather than risk breaking the app.
        assert_eq!(
            TapsmithServiceImpl::embedded_root_defaults_for(None),
            EmbeddedRootDefaults::Apply
        );
    }

    #[test]
    fn android_reverse_port_candidates_start_with_host_port_then_fallbacks() {
        let host_port = 52_341;
        let ports = android_reverse_port_candidates(host_port);

        assert_eq!(ports[0], host_port);
        assert!(ports.len() > 1);
        for port in &ports[1..] {
            assert!(*port >= ANDROID_REVERSE_PORT_FALLBACK_BASE);
            assert!(
                *port < ANDROID_REVERSE_PORT_FALLBACK_BASE + ANDROID_REVERSE_PORT_FALLBACK_SPAN
            );
        }
        for (idx, port) in ports.iter().enumerate() {
            assert!(!ports[..idx].contains(port));
        }
    }

    #[test]
    fn started_agent_config_ignores_request_id_and_normalizes_empty_ios_app_artifact() {
        let mut req = proto::StartAgentRequest {
            request_id: "req-1".to_string(),
            target_package: "com.example.app".to_string(),
            agent_apk_path: "agent.apk".to_string(),
            agent_test_apk_path: "agent-test.apk".to_string(),
            ios_xctestrun_path: "Runner.xctestrun".to_string(),
            ios_app_path: String::new(),
            network_tracing_enabled: true,
            clear_app_data_first: false,
            launch_activity: String::new(),
        };
        let first = StartedAgentConfig::from_start_agent_request("device-1", Platform::Ios, &req);

        req.request_id = "req-2".to_string();
        let second = StartedAgentConfig::from_start_agent_request("device-1", Platform::Ios, &req);

        assert_eq!(first, second);
        assert_eq!(first.ios_app, None);
    }

    #[test]
    fn started_agent_config_includes_device_platform_and_startup_inputs() {
        let req = proto::StartAgentRequest {
            request_id: String::new(),
            target_package: "com.example.app".to_string(),
            agent_apk_path: "agent.apk".to_string(),
            agent_test_apk_path: "agent-test.apk".to_string(),
            ios_xctestrun_path: "Runner.xctestrun".to_string(),
            ios_app_path: "Example.app".to_string(),
            network_tracing_enabled: false,
            clear_app_data_first: false,
            launch_activity: String::new(),
        };

        let base =
            StartedAgentConfig::from_start_agent_request("device-1", Platform::Android, &req);
        let different_device =
            StartedAgentConfig::from_start_agent_request("device-2", Platform::Android, &req);
        let different_platform =
            StartedAgentConfig::from_start_agent_request("device-1", Platform::Ios, &req);

        let mut changed_req = req.clone();
        changed_req.agent_apk_path = "other-agent.apk".to_string();
        let different_startup_input = StartedAgentConfig::from_start_agent_request(
            "device-1",
            Platform::Android,
            &changed_req,
        );

        assert_ne!(base, different_device);
        assert_ne!(base, different_platform);
        assert_ne!(base, different_startup_input);
        assert_eq!(
            base.ios_app.as_ref().map(|artifact| artifact.path.as_str()),
            Some("Example.app")
        );
    }

    #[test]
    fn startup_artifact_identity_tracks_file_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.apk");
        std::fs::write(&path, b"old").unwrap();
        let path = path.to_str().unwrap();

        let first = StartupArtifactIdentity::from_path(path).unwrap();
        std::fs::write(path, b"newer").unwrap();
        let second = StartupArtifactIdentity::from_path(path).unwrap();

        assert_eq!(first.path, path);
        assert_eq!(second.path, path);
        assert_ne!(first, second);
        assert_eq!(first.len, Some(3));
        assert_eq!(second.len, Some(5));
    }

    #[test]
    fn terminal_adb_reverse_error_matches_unavailable_devices() {
        assert!(is_terminal_adb_reverse_error(
            "adb command failed (exit status: 1): adb: device offline"
        ));
        assert!(is_terminal_adb_reverse_error(
            "adb command failed (exit status: 1): error: device 'emulator-5554' not found"
        ));
        assert!(is_terminal_adb_reverse_error(
            "adb command failed (exit status: 1): error: no devices/emulators found"
        ));
        assert!(is_terminal_adb_reverse_error(
            "adb command failed (exit status: 1): error: more than one device/emulator"
        ));
    }

    #[test]
    fn terminal_adb_reverse_error_ignores_port_specific_failures() {
        assert!(!is_terminal_adb_reverse_error(
            "adb command failed (exit status: 1): cannot bind listener: Address already in use"
        ));
    }

    // ─── selector_to_json ───

    #[test]
    fn swipe_region_to_json_passes_bounds() {
        let b = proto::Bounds {
            left: 0,
            top: 300,
            right: 1080,
            bottom: 2000,
        };
        assert_eq!(
            swipe_region_to_json(&b),
            Some(json!({"left": 0, "top": 300, "right": 1080, "bottom": 2000}))
        );
    }

    #[test]
    fn swipe_region_to_json_drops_empty_bounds() {
        // An unset proto message decodes as all zeros.
        assert_eq!(swipe_region_to_json(&proto::Bounds::default()), None);
        let flat = proto::Bounds {
            left: 0,
            top: 300,
            right: 1080,
            bottom: 300,
        };
        assert_eq!(swipe_region_to_json(&flat), None);
    }

    #[test]
    fn selector_to_json_text() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Text("Login".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["text"], "Login");
    }

    #[test]
    fn selector_to_json_role_with_name() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Role(proto::RoleSelector {
                role: "button".into(),
                name: "Submit".into(),
                checked: None,
                disabled: None,
                selected: None,
                expanded: None,
                exact: false,
                name_regex: None,
            })),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["role"]["role"], "button");
        assert_eq!(j["role"]["name"], "Submit");
        // The default (substring, case-insensitive) sends no `exact` key.
        assert!(j["role"].get("exact").is_none());
    }

    #[test]
    fn selector_to_json_role_exact_name() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Role(proto::RoleSelector {
                role: "button".into(),
                name: "Sign In".into(),
                checked: None,
                disabled: None,
                selected: None,
                expanded: None,
                exact: true,
                name_regex: None,
            })),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["role"]["name"], "Sign In");
        assert_eq!(j["role"]["exact"], true);
    }

    fn text_regex(pattern: &str, ignore_case: bool, display: &str) -> proto::TextRegex {
        proto::TextRegex {
            pattern: pattern.into(),
            ignore_case,
            display: display.into(),
        }
    }

    #[test]
    fn selector_to_json_text_regex() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::TextRegex(text_regex(
                "\\Asave", true, "/^save/i",
            ))),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(
            j["textRegex"],
            json!({"pattern": "\\Asave", "ignoreCase": true, "display": "/^save/i"})
        );
        assert!(j.get("text").is_none());
    }

    #[test]
    fn selector_to_json_label_regex() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::LabelRegex(text_regex(
                "name", false, "/name/",
            ))),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(
            j["labelRegex"],
            json!({"pattern": "name", "ignoreCase": false, "display": "/name/"})
        );
    }

    #[test]
    fn selector_to_json_role_name_regex() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Role(proto::RoleSelector {
                role: "button".into(),
                name: String::new(),
                checked: None,
                disabled: None,
                selected: None,
                expanded: None,
                exact: false,
                name_regex: Some(text_regex("save", true, "/save/i")),
            })),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["role"]["role"], "button");
        assert_eq!(
            j["role"]["nameRegex"],
            json!({"pattern": "save", "ignoreCase": true, "display": "/save/i"})
        );
    }

    #[test]
    fn selector_to_json_role_with_state_filters() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Role(proto::RoleSelector {
                role: "switch".into(),
                name: "Dark Mode".into(),
                checked: Some(true),
                disabled: Some(true),
                selected: None,
                expanded: Some(false),
                exact: false,
                name_regex: None,
            })),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["role"]["role"], "switch");
        assert_eq!(j["role"]["name"], "Dark Mode");
        assert_eq!(j["checked"], true);
        assert_eq!(j["enabled"], false); // disabled=true → enabled=false
        assert!(j.get("selected").is_none());
        assert_eq!(j["expanded"], false);
    }

    #[test]
    fn selector_to_json_content_desc() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::ContentDesc("Back button".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["contentDesc"], "Back button");
    }

    #[test]
    fn selector_to_json_text_contains() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::TextContains("Welcome".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["textContains"], "Welcome");
    }

    #[test]
    fn selector_to_json_hint() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Hint("Enter email".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["hint"], "Enter email");
    }

    #[test]
    fn selector_to_json_class_name() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::ClassName(
                "android.widget.Button".into(),
            )),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["className"], "android.widget.Button");
    }

    #[test]
    fn selector_to_json_test_id() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::TestId("login-btn".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["testId"], "login-btn");
    }

    #[test]
    fn selector_to_json_resource_id() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::ResourceId(
                "com.app:id/btn".into(),
            )),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["resourceId"], "com.app:id/btn");
    }

    #[test]
    fn selector_to_json_xpath() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Xpath(
                "//button[@text='OK']".into(),
            )),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["xpath"], "//button[@text='OK']");
    }

    #[test]
    fn selector_to_json_label() {
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Label("Email".into())),
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["label"], "Email");
    }

    #[test]
    fn selector_to_json_passes_the_scope_only_when_set() {
        let mut sel = proto::Selector {
            selector: Some(proto::selector::Selector::Text("Allow".into())),
            parent: None,
            scope: String::new(),
        };
        assert!(selector_to_json(&sel).get("scope").is_none());
        sel.scope = "systemAlert".into();
        assert_eq!(selector_to_json(&sel)["scope"], "systemAlert");
    }

    #[test]
    fn selector_to_json_with_parent() {
        let parent = proto::Selector {
            selector: Some(proto::selector::Selector::ResourceId(
                "com.app:id/toolbar".into(),
            )),
            parent: None,
            scope: String::new(),
        };
        let sel = proto::Selector {
            selector: Some(proto::selector::Selector::Text("Save".into())),
            parent: Some(Box::new(parent)),
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j["text"], "Save");
        assert_eq!(j["parent"]["resourceId"], "com.app:id/toolbar");
    }

    #[test]
    fn selector_to_json_no_selector_set() {
        let sel = proto::Selector {
            selector: None,
            parent: None,
            scope: String::new(),
        };
        let j = selector_to_json(&sel);
        assert_eq!(j, json!({}));
    }

    // ─── hid_target (PILOT-223) ───

    fn agent_ok(data: Value) -> Result<AgentResponse, Status> {
        Ok(AgentResponse {
            success: true,
            error: None,
            error_type: None,
            data,
        })
    }

    fn agent_err(error_type: &str, message: &str) -> Result<AgentResponse, Status> {
        Ok(AgentResponse {
            success: false,
            error: Some(message.into()),
            error_type: Some(error_type.into()),
            data: Value::Null,
        })
    }

    #[test]
    fn agent_gesture_wait_covers_the_gesture() {
        // The agent holds the press after its cover wait, so the daemon must
        // wait the timeout plus the hold.
        assert_eq!(agent_wait_with_gesture_ms(2_000, hold_ms(5_000)), 7_000);
        // 0 means the agent's default 1 s hold.
        assert_eq!(agent_wait_with_gesture_ms(2_000, hold_ms(0)), 3_000);
        // A zero timeout is the default wait, plus the gesture.
        assert_eq!(agent_wait_with_gesture_ms(0, hold_ms(32_000)), 62_000);
        assert_eq!(agent_wait_with_gesture_ms(u64::MAX, 5_000), u64::MAX);
        // A double tap's gap (0 = default 100 ms) plus its two presses.
        assert_eq!(
            agent_wait_with_gesture_ms(2_000, double_tap_ms(3_000)),
            5_100
        );
        assert_eq!(agent_wait_with_gesture_ms(2_000, double_tap_ms(0)), 2_200);
    }

    #[test]
    fn long_press_resolve_budget_leaves_room_for_the_press() {
        assert_eq!(long_press_resolve_budget(10_000, 3_000), 7_000);
        // 0 means the default 1 s hold (hid_long_press_at).
        assert_eq!(long_press_resolve_budget(10_000, 0), 9_000);
        // A press longer than the timeout leaves no cover wait, not an
        // underflow.
        assert_eq!(long_press_resolve_budget(2_000, 5_000), 0);
    }

    #[test]
    fn hid_target_presses_the_resolved_point() {
        match hid_target(agent_ok(json!({"x": 201.0, "y": 489.5}))) {
            HidTarget::Point { x, y, hold_ms, .. } => {
                assert_eq!(x, 201.0);
                assert_eq!(y, 489.5);
                // An agent that names no hold leaves it to the helper.
                assert_eq!(hold_ms, None);
            }
            other => panic!("expected a point, got {other:?}"),
        }
    }

    #[test]
    fn hid_target_carries_the_agents_hold_for_the_element() {
        match hid_target(agent_ok(json!({"x": 1.0, "y": 2.0, "holdMs": 10}))) {
            HidTarget::Point { hold_ms, .. } => assert_eq!(hold_ms, Some(10)),
            other => panic!("expected a point, got {other:?}"),
        }
        // A hold the helper would refuse is left to the helper's default
        // rather than failing the gesture.
        for bad in [json!(-1), json!(501), json!("10"), json!(10.5)] {
            match hid_target(agent_ok(json!({"x": 1.0, "y": 2.0, "holdMs": bad}))) {
                HidTarget::Point { hold_ms, .. } => assert_eq!(hold_ms, None, "holdMs {bad}"),
                other => panic!("expected a point, got {other:?}"),
            }
        }
    }

    #[test]
    fn hid_target_says_whether_to_ask_about_the_keyboard_after_the_touch() {
        match hid_target(agent_ok(
            json!({"x": 1.0, "y": 2.0, "tap": true, "keyboardStayedUp": true}),
        )) {
            HidTarget::Point {
                keyboard_stayed_up, ..
            } => assert!(keyboard_stayed_up),
            other => panic!("expected a point, got {other:?}"),
        }
        // Any other touch is not followed by the extra command.
        match hid_target(agent_ok(json!({"x": 1.0, "y": 2.0, "tap": true}))) {
            HidTarget::Point {
                keyboard_stayed_up, ..
            } => assert!(!keyboard_stayed_up),
            other => panic!("expected a point, got {other:?}"),
        }
    }

    #[test]
    fn a_touchs_warning_comes_from_a_successful_answer_only() {
        let warned = json!({"success": true, "warning": "may only have closed the keyboard"});
        assert_eq!(
            agent_warning(&agent_ok(warned.clone()).unwrap()).as_deref(),
            Some("may only have closed the keyboard")
        );
        for data in [
            json!({"success": true}),
            json!({"warning": ""}),
            json!({"warning": 1}),
            Value::Null,
        ] {
            assert_eq!(agent_warning(&agent_ok(data).unwrap()), None);
        }
        assert_eq!(
            agent_warning(&AgentResponse {
                success: false,
                error: None,
                error_type: None,
                data: warned,
            }),
            None
        );
    }

    #[test]
    fn hid_target_says_whether_the_agent_did_a_taps_bookkeeping() {
        // Only an agent that planned the point as a tap (and recorded the
        // focus a tap leaves behind) says so; an older one's point must not
        // be tapped through HID, or that bookkeeping would be skipped.
        match hid_target(agent_ok(
            json!({"x": 1.0, "y": 2.0, "holdMs": 10, "tap": true}),
        )) {
            HidTarget::Point { tap_ready, .. } => assert!(tap_ready),
            other => panic!("expected a point, got {other:?}"),
        }
        for data in [
            json!({"x": 1.0, "y": 2.0, "holdMs": 10}),
            json!({"x": 1.0, "y": 2.0, "holdMs": 10, "tap": "yes"}),
        ] {
            match hid_target(agent_ok(data.clone())) {
                HidTarget::Point { tap_ready, .. } => assert!(!tap_ready, "{data}"),
                other => panic!("expected a point, got {other:?}"),
            }
        }
    }

    #[test]
    fn hid_target_knows_a_tap_the_agent_made_itself() {
        assert!(matches!(
            hid_target(agent_ok(json!({"tapped": true}))),
            HidTarget::Tapped { .. }
        ));
        // Anything but a true flag still needs a point.
        assert!(matches!(
            hid_target(agent_ok(json!({"tapped": "yes"}))),
            HidTarget::Refuse(_)
        ));
    }

    #[test]
    fn tap_line_holds_the_touch_as_the_agent_chose() {
        assert_eq!(hid_tap_line(201.0, 489.5, Some(10)), "t1 201 489.5 10");
        // No hold named: the helper's default (a control's hold).
        assert_eq!(hid_tap_line(201.0, 489.5, None), "t1 201 489.5");
    }

    #[test]
    fn requiring_the_hid_helper_takes_an_explicit_yes() {
        assert!(!hid_required_from(None));
        assert!(!hid_required_from(Some("")));
        assert!(!hid_required_from(Some("0")));
        assert!(!hid_required_from(Some("false")));
        assert!(hid_required_from(Some("1")));
        assert!(hid_required_from(Some("true")));
    }

    #[test]
    fn a_tap_waits_for_the_helper_past_its_hold() {
        // The helper gives a tap's lift up to 4 s to be confirmed (a loaded
        // runner confirms late); the wait covers that and the hold, so a
        // slow-but-working helper is not given up on.
        assert!(hid_tap_reply_deadline(Some(20)) > Duration::from_millis(4_020));
        assert!(hid_tap_reply_deadline(None) > Duration::from_millis(4_020));
    }

    #[test]
    fn double_tap_line_names_the_hold_only_when_known() {
        assert_eq!(hid_double_tap_line(201.0, 489.5, None), "t2 201 489.5");
        assert_eq!(
            hid_double_tap_line(201.0, 489.5, Some(10)),
            "t2 201 489.5 10"
        );
    }

    #[test]
    fn hid_target_reports_a_covered_element_instead_of_pressing() {
        // The agent already waited the whole budget for the cover to go; the
        // agent route would wait it all over again and fail the same way.
        match hid_target(agent_err(
            "ELEMENT_COVERED",
            "Element is covered by the keyboard",
        )) {
            HidTarget::Refuse(resp) => {
                assert_eq!(
                    resp.error.as_deref(),
                    Some("Element is covered by the keyboard")
                );
            }
            other => panic!("expected refuse, got {other:?}"),
        }
    }

    #[test]
    fn hid_target_refuses_every_failure_after_the_agent_may_have_waited() {
        // Gone, a check that ran out of time, an unreadable tree, a read
        // timeout, a malformed answer: falling back to the agent route here
        // would wait the budget out a second time (and could press long after
        // the client gave up).
        for result in [
            agent_err(
                "ELEMENT_NOT_FOUND",
                "Element not found any more — it may have gone stale",
            ),
            agent_err(
                "ACTION_FAILED",
                "Ran out of time checking whether the element is covered",
            ),
            agent_err(
                "ACTION_FAILED",
                "Element is not hittable, and the UI hierarchy could not be read",
            ),
            agent_ok(json!({"x": 1.0})),
            agent_ok(json!({"x": "NaN", "y": 2.0})),
            agent_ok(json!({"x": f64::MAX, "y": 2.0})),
            Err(Status::internal("Agent command timed out")),
        ] {
            assert!(
                matches!(hid_target(result), HidTarget::Refuse(_)),
                "expected refuse"
            );
        }
    }

    #[test]
    fn hid_target_uses_the_agent_route_only_when_asked_or_unknown() {
        assert!(matches!(
            hid_target(agent_ok(json!({"useElement": true}))),
            HidTarget::AgentRoute
        ));
        // An agent from before resolveActionPoint.
        assert!(matches!(
            hid_target(agent_err(
                "ACTION_FAILED",
                "Unknown method: resolveActionPoint"
            )),
            HidTarget::AgentRoute
        ));
    }

    // ─── parse_element_info ───

    #[test]
    fn parse_element_info_valid() {
        let data = json!({
            "elementId": "e1",
            "className": "android.widget.Button",
            "text": "Click me",
            "contentDescription": "A button",
            "resourceId": "com.app:id/btn",
            "enabled": true,
            "visible": true,
            "clickable": true,
            "focusable": false,
            "scrollable": false,
            "hint": "tap here",
            "checked": false,
            "selected": true,
            "focused": true,
            "role": "button",
            "viewportRatio": 0.75,
            "inAlert": true,
            "bounds": { "left": 10, "top": 20, "right": 100, "bottom": 60 }
        });
        let el = parse_element_info(&data).unwrap();
        assert_eq!(el.element_id, "e1");
        assert_eq!(el.class_name, "android.widget.Button");
        assert_eq!(el.text, "Click me");
        assert_eq!(el.content_description, "A button");
        assert_eq!(el.resource_id, "com.app:id/btn");
        assert!(el.enabled);
        assert!(el.visible);
        assert!(el.clickable);
        assert!(!el.focusable);
        assert!(!el.scrollable);
        assert_eq!(el.hint, "tap here");
        assert!(!el.checked);
        assert!(el.selected);
        assert!(el.focused);
        assert_eq!(el.role, "button");
        assert!((el.viewport_ratio - 0.75).abs() < 0.01);
        assert!(el.in_alert);
        let b = el.bounds.unwrap();
        assert_eq!((b.left, b.top, b.right, b.bottom), (10, 20, 100, 60));
    }

    #[test]
    fn parse_element_info_missing_fields() {
        let data = json!({});
        let el = parse_element_info(&data).unwrap();
        assert_eq!(el.element_id, "");
        assert_eq!(el.text, "");
        assert!(!el.enabled);
        assert!(!el.focused);
        assert_eq!(el.role, "");
        assert_eq!(el.viewport_ratio, 0.0);
        // An Android agent, or an iOS agent that predates PILOT-862.
        assert!(!el.in_alert);
        assert!(el.bounds.is_none());
    }

    #[test]
    fn parse_element_info_nested_element_key() {
        let data = json!({
            "element": {
                "elementId": "nested-1",
                "text": "Nested",
                "enabled": true
            }
        });
        let el = parse_element_info(&data).unwrap();
        assert_eq!(el.element_id, "nested-1");
        assert_eq!(el.text, "Nested");
        assert!(el.enabled);
    }

    // ─── parse_element_list ───

    #[test]
    fn parse_element_list_empty() {
        let data = json!({"elements": []});
        let list = parse_element_list(&data);
        assert!(list.is_empty());
    }

    #[test]
    fn parse_element_list_multiple() {
        let data = json!({
            "elements": [
                {"elementId": "a", "text": "First"},
                {"elementId": "b", "text": "Second"}
            ]
        });
        let list = parse_element_list(&data);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].element_id, "a");
        assert_eq!(list[1].element_id, "b");
        assert_eq!(list[0].text, "First");
        assert_eq!(list[1].text, "Second");
    }

    // ─── run_clear_and_type (PILOT-848) ───

    /// Run clear-and-type against a scripted agent; returns each command sent
    /// as (method, params) and the result.
    fn clear_and_type_with(
        platform: Platform,
        selector: Value,
        element_id: Option<&str>,
        replies: Vec<AgentResponse>,
    ) -> (Vec<(String, Value)>, Result<AgentResponse, Status>) {
        let (sent, _, result) =
            clear_and_type_full(Some(platform), selector, element_id, 5000, replies);
        (sent, result)
    }

    /// As clear_and_type_with, also returning each command's transport timeout.
    fn clear_and_type_full(
        platform: Option<Platform>,
        selector: Value,
        element_id: Option<&str>,
        timeout_ms: u64,
        replies: Vec<AgentResponse>,
    ) -> (
        Vec<(String, Value)>,
        Vec<u64>,
        Result<AgentResponse, Status>,
    ) {
        let timeouts = std::sync::Mutex::new(Vec::new());
        let sent = std::sync::Mutex::new(Vec::new());
        let replies = std::sync::Mutex::new(std::collections::VecDeque::from(replies));
        let result = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(run_clear_and_type(
                platform,
                selector,
                element_id.map(String::from),
                "new".to_string(),
                timeout_ms,
                None,
                |command, timeout| {
                    timeouts.lock().unwrap().push(timeout);
                    let json = command.to_json("t");
                    sent.lock().unwrap().push((
                        json["method"].as_str().unwrap().to_string(),
                        json["params"].clone(),
                    ));
                    let reply = replies
                        .lock()
                        .unwrap()
                        .pop_front()
                        .expect("unscripted agent command");
                    async move { Ok(reply) }
                },
            ));
        (
            sent.into_inner().unwrap(),
            timeouts.into_inner().unwrap(),
            result,
        )
    }

    fn ok(data: Value) -> AgentResponse {
        AgentResponse {
            success: true,
            error: None,
            error_type: None,
            data,
        }
    }

    #[test]
    fn clear_and_type_android_acts_on_the_field_it_found_once() {
        // getByText("old value"): a selector re-resolved after the clear
        // would miss the field.
        let (sent, result) = clear_and_type_with(
            Platform::Android,
            json!({ "textContains": "old value" }),
            None,
            vec![
                ok(json!({ "elementId": "field-1" })),
                ok(Value::Null),
                ok(Value::Null),
            ],
        );
        assert!(result.unwrap().success);
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["findElement", "clearText", "typeText"]);
        for (_, params) in &sent[1..] {
            assert_eq!(params["elementId"], "field-1");
            assert!(params.get("textContains").is_none());
        }
    }

    #[test]
    fn clear_and_type_android_reports_a_field_it_cannot_find() {
        let missing = AgentResponse {
            success: false,
            error: Some("Element not found".into()),
            error_type: None,
            data: Value::Null,
        };
        let (sent, result) = clear_and_type_with(
            Platform::Android,
            json!({ "testId": "x" }),
            None,
            vec![missing],
        );
        assert!(!result.unwrap().success);
        assert_eq!(sent.len(), 1);
    }

    #[test]
    fn clear_and_type_by_element_id_needs_no_find() {
        let (sent, _) = clear_and_type_with(
            Platform::Android,
            json!({}),
            Some("e7"),
            vec![ok(Value::Null), ok(Value::Null)],
        );
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["clearText", "typeText"]);
    }

    #[test]
    fn clear_and_type_ios_keeps_both_commands_on_the_selector() {
        let (sent, _) = clear_and_type_with(
            Platform::Ios,
            json!({ "hint": "Email" }),
            None,
            vec![ok(Value::Null), ok(Value::Null)],
        );
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["clearText", "typeText"]);
        assert_eq!(sent[1].1["hint"], "Email");
    }

    fn stale() -> AgentResponse {
        AgentResponse {
            success: false,
            error: Some("Element 'field-1' not found. It may have gone stale.".into()),
            error_type: Some("ELEMENT_NOT_FOUND".into()),
            data: Value::Null,
        }
    }

    #[test]
    fn clear_and_type_android_falls_back_to_the_selector_when_the_pinned_field_goes_stale() {
        // The clear re-rendered the field: the type by id is stale, and goes
        // by selector as both steps did before.
        let (sent, result) = clear_and_type_with(
            Platform::Android,
            json!({ "testId": "email" }),
            None,
            vec![
                ok(json!({ "elementId": "field-1" })),
                ok(Value::Null),
                stale(),
                ok(Value::Null),
            ],
        );
        assert!(result.unwrap().success);
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(
            methods,
            ["findElement", "clearText", "typeText", "typeText"]
        );
        assert_eq!(sent[2].1["elementId"], "field-1");
        assert_eq!(sent[3].1["testId"], "email");
        assert!(sent[3].1.get("elementId").is_none());
    }

    #[test]
    fn clear_and_type_android_clears_by_selector_when_the_pinned_field_goes_stale() {
        let (sent, _) = clear_and_type_with(
            Platform::Android,
            json!({ "testId": "email" }),
            None,
            vec![
                ok(json!({ "elementId": "field-1" })),
                stale(),
                ok(Value::Null),
                ok(Value::Null),
            ],
        );
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(
            methods,
            ["findElement", "clearText", "clearText", "typeText"]
        );
        assert_eq!(sent[2].1["testId"], "email");
        assert_eq!(sent[3].1["testId"], "email");
    }

    #[test]
    fn clear_and_type_android_keeps_the_selector_when_the_find_returns_no_id() {
        let (sent, _) = clear_and_type_with(
            Platform::Android,
            json!({ "testId": "email" }),
            None,
            vec![ok(json!({})), ok(Value::Null), ok(Value::Null)],
        );
        assert_eq!(sent[1].1["testId"], "email");
        assert_eq!(sent[2].1["testId"], "email");
    }

    #[test]
    fn clear_and_type_without_a_known_platform_keeps_the_selector() {
        let (sent, _, _) = clear_and_type_full(
            None,
            json!({ "hint": "Email" }),
            None,
            5000,
            vec![ok(Value::Null), ok(Value::Null)],
        );
        let methods: Vec<&str> = sent.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["clearText", "typeText"]);
    }

    #[test]
    fn clear_and_type_without_a_timeout_leaves_every_step_to_the_agent_default() {
        let (sent, timeouts, _) = clear_and_type_full(
            Some(Platform::Android),
            json!({ "hint": "Email" }),
            None,
            0,
            vec![
                ok(json!({ "elementId": "f" })),
                ok(Value::Null),
                ok(Value::Null),
            ],
        );
        assert_eq!(timeouts, [0, 0, 0]);
        for (_, params) in &sent {
            assert!(params.get("timeout").is_none());
        }
    }

    #[test]
    fn clear_and_type_shares_one_budget_across_its_steps() {
        let (_, timeouts, _) = clear_and_type_full(
            Some(Platform::Android),
            json!({ "hint": "Email" }),
            None,
            5000,
            vec![
                ok(json!({ "elementId": "f" })),
                ok(Value::Null),
                ok(Value::Null),
            ],
        );
        assert_eq!(timeouts[0], 5000);
        assert!(timeouts[1] <= 5000 && timeouts[2] <= timeouts[1]);
    }

    #[test]
    fn clear_and_type_types_nothing_after_a_failed_clear() {
        let failed = AgentResponse {
            success: false,
            error: Some("read-only".into()),
            error_type: None,
            data: Value::Null,
        };
        let (sent, result) = clear_and_type_with(
            Platform::Ios,
            json!({ "hint": "Email" }),
            None,
            vec![failed],
        );
        assert!(!result.unwrap().success);
        assert_eq!(sent.len(), 1);
    }

    #[test]
    fn parse_selector_evaluations_per_entry() {
        let data = json!({
            "results": [
                {"elements": [
                    {"elementId": "", "text": "A", "bounds": {"left": 0, "top": 0, "right": 10, "bottom": 10}},
                    {"text": "B"}
                ]},
                {"elements": []},
                {"error": "Invalid regex: ("}
            ]
        });
        let results = parse_selector_evaluations(&data, 3).unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].elements.len(), 2);
        assert_eq!(results[0].elements[0].text, "A");
        assert_eq!(results[0].elements[0].bounds.as_ref().unwrap().right, 10);
        assert_eq!(results[0].error_message, "");
        assert!(results[1].elements.is_empty());
        assert_eq!(results[2].error_message, "Invalid regex: (");
        assert!(results[2].elements.is_empty());
    }

    #[test]
    fn parse_selector_evaluations_count_mismatch_is_an_error() {
        // A result list that doesn't line up with the request can't be
        // attributed to selectors, so it must not be returned as if it did.
        let data = json!({"results": [{"elements": []}]});
        let err = parse_selector_evaluations(&data, 2).unwrap_err();
        assert!(err.contains("1 result"), "{err}");
        assert!(err.contains("2 selector"), "{err}");
        assert!(parse_selector_evaluations(&json!({}), 1).is_err());
        assert!(parse_selector_evaluations(&json!({}), 0)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn parse_element_list_missing_key() {
        let data = json!({});
        let list = parse_element_list(&data);
        assert!(list.is_empty());
    }

    // ─── parse_bounds ───

    #[test]
    fn parse_bounds_valid() {
        let v = json!({"left": 5, "top": 10, "right": 200, "bottom": 150});
        let b = parse_bounds(Some(&v)).unwrap();
        assert_eq!(b.left, 5);
        assert_eq!(b.top, 10);
        assert_eq!(b.right, 200);
        assert_eq!(b.bottom, 150);
    }

    #[test]
    fn parse_bounds_none() {
        assert!(parse_bounds(None).is_none());
    }

    #[test]
    fn parse_bounds_partial_fields() {
        let v = json!({"left": 1});
        let b = parse_bounds(Some(&v)).unwrap();
        assert_eq!(b.left, 1);
        assert_eq!(b.top, 0);
        assert_eq!(b.right, 0);
        assert_eq!(b.bottom, 0);
    }

    // ─── opt_timeout ───

    #[test]
    fn opt_timeout_zero_returns_none() {
        assert!(opt_timeout(0).is_none());
    }

    #[test]
    fn opt_timeout_positive_returns_some() {
        assert_eq!(opt_timeout(5000), Some(5000));
        assert_eq!(opt_timeout(1), Some(1));
    }

    // ─── json_str / json_bool ───

    #[test]
    fn json_str_present() {
        let v = json!({"name": "hello"});
        assert_eq!(json_str(&v, "name"), "hello");
    }

    #[test]
    fn json_str_missing() {
        let v = json!({});
        assert_eq!(json_str(&v, "name"), "");
    }

    #[test]
    fn json_bool_present() {
        let v = json!({"flag": true});
        assert!(json_bool(&v, "flag"));
    }

    #[test]
    fn json_bool_missing() {
        let v = json!({});
        assert!(!json_bool(&v, "flag"));
    }

    // ─── parse_component_name ───

    #[test]
    fn parse_component_name_typical() {
        let output =
            "  mResumedActivity: ActivityRecord{abcdef0 u0 com.example.app/.MainActivity t123}";
        let (pkg, act) = parse_component_name(output).unwrap();
        assert_eq!(pkg, "com.example.app");
        assert_eq!(act, ".MainActivity");
    }

    #[test]
    fn parse_component_name_full_activity() {
        let output = "  mResumedActivity: ActivityRecord{abc u0 com.example.app/com.example.app.settings.ProfileActivity t5}";
        let (pkg, act) = parse_component_name(output).unwrap();
        assert_eq!(pkg, "com.example.app");
        assert_eq!(act, "com.example.app.settings.ProfileActivity");
    }

    #[test]
    fn parse_component_name_empty_output() {
        assert!(parse_component_name("").is_none());
    }

    #[test]
    fn parse_component_name_no_match() {
        assert!(parse_component_name("  mResumedActivity: null").is_none());
    }

    #[test]
    fn parse_component_name_ignores_paths() {
        // Should not match filesystem paths like /data/local/tmp
        let output = "  mResumedActivity: /data/local/tmp ActivityRecord{abc u0 com.foo/.Bar t1}";
        let (pkg, act) = parse_component_name(output).unwrap();
        assert_eq!(pkg, "com.foo");
        assert_eq!(act, ".Bar");
    }

    /// A mock Android agent: answers each JSON line with `respond(method)`
    /// and records the methods it was sent.
    async fn service_with_mock_agent(
        respond: impl Fn(&str, usize) -> Value + Send + Sync + 'static,
    ) -> (TapsmithServiceImpl, Arc<std::sync::Mutex<Vec<String>>>) {
        let (svc, seen, _) = service_with_recording_mock_agent(respond).await;
        (svc, seen)
    }

    /// [`service_with_mock_agent`] that also keeps each request's params.
    async fn service_with_recording_mock_agent(
        respond: impl Fn(&str, usize) -> Value + Send + Sync + 'static,
    ) -> (
        TapsmithServiceImpl,
        Arc<std::sync::Mutex<Vec<String>>>,
        Arc<std::sync::Mutex<Vec<Value>>>,
    ) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_by_agent = seen.clone();
        let params = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let params_by_agent = params.clone();
        let respond = Arc::new(respond);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let seen = seen_by_agent.clone();
                let params = params_by_agent.clone();
                let respond = respond.clone();
                tokio::spawn(async move {
                    let (read_half, mut write_half) = stream.into_split();
                    let mut reader = BufReader::new(read_half);
                    // The daemon refuses an agent that does not
                    // authenticate (PILOT-969).
                    if !crate::agent_auth::mock_agent_handshake(&mut reader, &mut write_half).await
                    {
                        return;
                    }
                    let mut lines = reader.lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let req: Value = serde_json::from_str(&line).unwrap();
                        let method = req["method"].as_str().unwrap_or("").to_string();
                        params.lock().unwrap().push(req["params"].clone());
                        let count = {
                            let mut seen = seen.lock().unwrap();
                            seen.push(method.clone());
                            seen.iter().filter(|m| **m == method).count()
                        };
                        let mut reply = respond(&method, count);
                        // A `null` reply is an agent that never answers.
                        if reply.is_null() {
                            continue;
                        }
                        // `"close"` drops the connection without answering.
                        if reply == json!("close") {
                            return;
                        }
                        reply["id"] = req["id"].clone();
                        let mut out = reply.to_string();
                        out.push('\n');
                        if write_half.write_all(out.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        let svc = TapsmithServiceImpl::new(
            Arc::new(RwLock::new(DeviceManager::new())),
            Arc::new(RwLock::new(AgentConnection::connected_for_test(port))),
            crate::daemon_log_bus::DaemonLogBus::new(16),
        );
        (svc, seen, params)
    }

    /// Each touch RPC against an agent that answers it `touch`, and
    /// `keyboardAfterTouch` `after`.
    async fn touch_answers(
        touch: Value,
        after: Value,
    ) -> Vec<(proto::ActionResponse, Vec<String>)> {
        let target = || {
            Some(proto::Selector {
                selector: Some(proto::selector::Selector::Text("Save".to_string())),
                ..Default::default()
            })
        };
        let mut answers = Vec::new();
        for gesture in ["tap", "doubleTap", "longPress"] {
            let (touch, after) = (touch.clone(), after.clone());
            let (svc, seen) = service_with_mock_agent(move |method, _| match method {
                "keyboardAfterTouch" => after.clone(),
                _ => touch.clone(),
            })
            .await;
            let response = match gesture {
                "tap" => {
                    svc.tap(Request::new(proto::TapRequest {
                        selector: target(),
                        ..Default::default()
                    }))
                    .await
                }
                "doubleTap" => {
                    svc.double_tap(Request::new(proto::DoubleTapRequest {
                        selector: target(),
                        ..Default::default()
                    }))
                    .await
                }
                _ => {
                    svc.long_press(Request::new(proto::LongPressRequest {
                        selector: target(),
                        ..Default::default()
                    }))
                    .await
                }
            };
            let seen = seen.lock().unwrap().clone();
            answers.push((response.unwrap().into_inner(), seen));
        }
        answers
    }

    #[tokio::test]
    async fn a_touch_the_agent_made_is_followed_by_its_keyboard_question() {
        let asked = json!({"result": {"success": true, "keyboardStayedUp": true}});
        let warned = json!({"result": {"success": true, "warning": "may only have closed"}});
        for (response, seen) in touch_answers(asked, warned).await {
            assert!(response.success);
            assert_eq!(response.warning, "may only have closed");
            assert_eq!(seen.len(), 2, "{seen:?}");
            assert_eq!(seen[1], "keyboardAfterTouch");
        }
    }

    #[tokio::test]
    async fn a_failed_keyboard_question_is_no_failed_touch_and_no_second_one() {
        let asked = json!({"result": {"success": true, "keyboardStayedUp": true}});
        let crashed = json!({"error": {"type": "INTERNAL_ERROR", "message": "app crashed"}});
        for (response, seen) in touch_answers(asked, crashed).await {
            assert!(response.success, "{}", response.error_message);
            assert_eq!(response.warning, "");
            assert_eq!(seen.len(), 2, "{seen:?}");
        }
    }

    #[tokio::test]
    async fn other_touches_are_not_followed_by_a_keyboard_question() {
        let warned = json!({"result": {"success": true, "warning": "unused"}});
        for touch in [
            json!({"result": {"success": true}}),
            json!({"error": {"type": "ELEMENT_COVERED", "message": "covered"}}),
        ] {
            for (_, seen) in touch_answers(touch, warned.clone()).await {
                assert!(
                    !seen.contains(&"keyboardAfterTouch".to_string()),
                    "{seen:?}"
                );
            }
        }
    }

    use crate::ios::device::SimTerminate;

    /// A stand-in for `simctl terminate` that records that it ran.
    fn fake_simctl(
        ran: &Arc<std::sync::atomic::AtomicBool>,
        outcome: SimTerminate,
    ) -> impl FnOnce() -> std::future::Ready<SimTerminate> {
        let ran = ran.clone();
        move || {
            ran.store(true, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(outcome)
        }
    }

    async fn terminate_with(
        svc: &TapsmithServiceImpl,
        is_physical: bool,
        outcome: SimTerminate,
    ) -> (bool, bool) {
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let confirmed = svc
            .terminate_ios_app_confirmed_with(
                is_physical,
                "com.example.app",
                4_000,
                Duration::from_secs(3),
                fake_simctl(&ran, outcome),
            )
            .await;
        (confirmed, ran.load(std::sync::atomic::Ordering::SeqCst))
    }

    // PILOT-1062: on a simulator, a `simctl terminate` that reports the app
    // gone (or never running) replaces the agent's ~1 s terminate outright.
    #[tokio::test]
    async fn simulator_terminate_trusts_simctl_when_it_reports_the_app_stopped() {
        for outcome in [SimTerminate::Terminated, SimTerminate::NotRunning] {
            let (svc, seen) =
                service_with_mock_agent(|_, _| json!({"result": {"success": true}})).await;
            assert_eq!(
                terminate_with(&svc, false, outcome.clone()).await,
                (true, true),
                "{outcome:?}"
            );
            assert!(seen.lock().unwrap().is_empty(), "{outcome:?}");
        }
    }

    // Any other simctl result leaves the app's state unknown, so the agent's
    // verifying terminate decides — and its answer is the result.
    #[tokio::test]
    async fn simulator_terminate_that_simctl_cannot_confirm_falls_back_to_the_agent() {
        let (svc, seen) =
            service_with_mock_agent(|_, _| json!({"result": {"success": true}})).await;
        assert_eq!(
            terminate_with(&svc, false, SimTerminate::Failed("boom".into())).await,
            (true, true)
        );
        assert_eq!(*seen.lock().unwrap(), vec!["terminateApp"]);

        let (svc, seen) = service_with_mock_agent(
            |_, _| json!({"error": {"type": "ACTION_FAILED", "message": "still running"}}),
        )
        .await;
        assert_eq!(
            terminate_with(&svc, false, SimTerminate::Failed("boom".into())).await,
            (false, true)
        );
        assert_eq!(*seen.lock().unwrap(), vec!["terminateApp"]);
    }

    #[tokio::test]
    async fn simulator_terminate_bounds_a_hung_simctl_and_falls_back_to_the_agent() {
        let (svc, seen) =
            service_with_mock_agent(|_, _| json!({"result": {"success": true}})).await;
        let started = std::time::Instant::now();
        assert!(
            svc.terminate_ios_app_confirmed_with(
                false,
                "com.example.app",
                4_000,
                Duration::from_millis(200),
                || async {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    SimTerminate::Terminated
                },
            )
            .await
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(*seen.lock().unwrap(), vec!["terminateApp"]);
    }

    #[tokio::test]
    async fn physical_device_terminate_goes_through_the_agent_only() {
        let (svc, seen) =
            service_with_mock_agent(|_, _| json!({"result": {"success": true}})).await;
        assert_eq!(
            terminate_with(&svc, true, SimTerminate::Terminated).await,
            (true, false)
        );
        assert_eq!(*seen.lock().unwrap(), vec!["terminateApp"]);
    }

    const SPLASH_XML: &str =
        r#"<hierarchy><node package="com.example.app" text="" content-desc=""/></hierarchy>"#;
    const RENDERED_XML: &str =
        r#"<hierarchy><node package="com.example.app" text="Home"/></hierarchy>"#;

    fn scroll_step_request(region: Option<proto::Bounds>) -> proto::ScrollStepRequest {
        proto::ScrollStepRequest {
            request_id: "s1".into(),
            selector: Some(proto::Selector {
                selector: Some(proto::selector::Selector::Text("Row 60".into())),
                ..Default::default()
            }),
            timeout_ms: 250,
            direction: "up".into(),
            region,
            distance: 0.8,
            find_first: false,
        }
    }

    #[tokio::test]
    async fn an_android_scroll_step_is_one_agent_command() {
        use proto::tapsmith_service_server::TapsmithService;
        let (svc, seen) = service_with_mock_agent(|_, _| {
            json!({"result": {"elements": [], "moved": true,
                "region": {"left": 0, "top": 200, "right": 1080, "bottom": 1800}}})
        })
        .await;
        let resp = svc
            .scroll_step(Request::new(scroll_step_request(None)))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(*seen.lock().unwrap(), vec!["scrollStep"]);
        assert_eq!(resp.moved, proto::scroll_step_response::Moved::Yes as i32);
        assert_eq!(resp.region.unwrap().bottom, 1800);
        assert!(resp.swiped && !resp.unsupported);
    }

    #[tokio::test]
    async fn a_scroll_step_on_an_agent_without_it_is_unsupported() {
        use proto::tapsmith_service_server::TapsmithService;
        let (svc, _) = service_with_mock_agent(|_, _| {
            json!({"error": {"type": "ACTION_FAILED", "message": "Unknown method: scrollStep"}})
        })
        .await;
        let resp = svc
            .scroll_step(Request::new(scroll_step_request(None)))
            .await
            .unwrap()
            .into_inner();
        assert!(resp.unsupported);
    }

    /// A service whose HID helper is a stub that starts and answers every
    /// line, and whose agent answers `hidTouchInput` with `answer`.
    #[cfg(target_os = "macos")]
    async fn service_with_hid_answer(
        answer: Value,
    ) -> (
        TapsmithServiceImpl,
        Arc<std::sync::Mutex<Vec<String>>>,
        tempfile::TempDir,
    ) {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let (mut svc, seen) = service_with_mock_agent(move |_, _| answer.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tapsmith-ios-hid");
        let mut f = std::fs::File::create(&path).unwrap();
        write!(
            f,
            "#!/bin/sh\necho 'ready 1179 2556 3.0 screen 1 target 0x32'\nwhile IFS= read -r line; do echo ok; done\n"
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        svc.hid_injector = Arc::new(crate::hid_injector::HidInjector::with_helper_path(path));
        (svc, seen, dir)
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn hid_touches_go_to_the_agent_when_devicehub_holds_the_touchscreen() {
        let (svc, seen, _dir) = service_with_hid_answer(json!({"result": {
            "known": true, "legacyTouchscreen": false, "coreDeviceTouchscreen": true
        }}))
        .await;
        let err = svc.ensure_hid("SIM-1").await.unwrap_err().to_string();
        assert!(err.contains("DeviceHub"), "{err}");
        // Asked once a session: later touches go straight to the agent.
        assert!(svc.ensure_hid("SIM-1").await.is_err());
        assert_eq!(*seen.lock().unwrap(), vec!["hidTouchInput"]);
        // The helper is running, so a streamed gesture's moves and lift must
        // follow its down to the agent rather than go to the helper.
        assert!(svc.hid_known_unreachable("SIM-1").await);
        assert!(!svc.hid_known_unreachable("SIM-OTHER").await);
        svc.hid_injector.shutdown("SIM-1").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_required_hid_route_refuses_with_the_devicehub_reason() {
        let (svc, _seen, _dir) = service_with_hid_answer(json!({"result": {
            "known": true, "legacyTouchscreen": false, "coreDeviceTouchscreen": true
        }}))
        .await;
        let why = svc.ensure_hid("SIM-5").await.unwrap_err();
        match hid_unavailable_when(true, "SIM-5", "tap", &why) {
            HidOutcome::Refused(resp) => {
                let error = resp.error.unwrap_or_default();
                assert!(error.contains(REQUIRE_IOS_HID_ENV), "{error}");
                assert!(error.contains("DeviceHub"), "{error}");
            }
            _ => panic!("a required HID route must refuse"),
        }
        assert!(matches!(
            hid_unavailable_when(false, "SIM-5", "tap", &why),
            HidOutcome::NotHandled
        ));
        svc.hid_injector.shutdown("SIM-5").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_agent_start_or_restart_asks_about_the_reach_again() {
        let (svc, seen, _dir) = service_with_hid_answer(json!({"result": {
            "known": true, "legacyTouchscreen": false, "coreDeviceTouchscreen": true
        }}))
        .await;
        assert!(svc.ensure_hid("SIM-6").await.is_err());
        svc.hid_drag_seen_moving
            .store(true, std::sync::atomic::Ordering::Relaxed);
        // What StartAgent and an agent restart (after a reboot) do.
        svc.forget_hid_reach().await;
        assert!(!svc.hid_known_unreachable("SIM-6").await);
        assert!(!svc
            .hid_drag_seen_moving
            .load(std::sync::atomic::Ordering::Relaxed));
        assert!(svc.ensure_hid("SIM-6").await.is_err());
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["hidTouchInput", "hidTouchInput"]
        );
        svc.hid_injector.shutdown("SIM-6").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_scroll_net_holds_until_a_hid_drag_moves_a_list() {
        use proto::scroll_step_response::Moved;
        let (svc, _seen, _dir) = service_with_hid_answer(json!({"result": {}})).await;
        let step = |moved: Moved| proto::ScrollStepResponse {
            moved: moved as i32,
            swiped: true,
            ..Default::default()
        };
        assert!(svc.distrust_hid_scroll_step(&step(Moved::No), false));
        assert!(
            !svc.distrust_hid_scroll_step(&step(Moved::No), true),
            "required"
        );
        assert!(!svc.distrust_hid_scroll_step(&step(Moved::Yes), false));
        // A HID drag moved a list: a still list is now its end.
        assert!(!svc.distrust_hid_scroll_step(&step(Moved::No), false));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn hid_touches_stay_on_hid_when_the_touchscreen_is_reachable() {
        let (svc, seen, _dir) = service_with_hid_answer(json!({"result": {
            "known": true, "legacyTouchscreen": true, "coreDeviceTouchscreen": true
        }}))
        .await;
        svc.ensure_hid("SIM-2").await.unwrap();
        svc.ensure_hid("SIM-2").await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec!["hidTouchInput"]);
        assert!(!svc.hid_known_unreachable("SIM-2").await);
        svc.hid_injector.shutdown("SIM-2").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_agent_that_predates_the_question_is_asked_once_and_keeps_hid() {
        let (svc, seen, _dir) = service_with_hid_answer(json!({"error": {
            "type": "ACTION_FAILED", "message": "Unknown method: hidTouchInput"
        }}))
        .await;
        svc.ensure_hid("SIM-3").await.unwrap();
        svc.ensure_hid("SIM-3").await.unwrap();
        assert_eq!(*seen.lock().unwrap(), vec!["hidTouchInput"]);
        svc.hid_injector.shutdown("SIM-3").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_failed_question_keeps_hid_and_is_asked_again() {
        let (svc, seen, _dir) = service_with_hid_answer(json!({"error": {
            "type": "ACTION_FAILED", "message": "the runner is busy"
        }}))
        .await;
        svc.ensure_hid("SIM-4").await.unwrap();
        svc.ensure_hid("SIM-4").await.unwrap();
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["hidTouchInput", "hidTouchInput"]
        );
        svc.hid_injector.shutdown("SIM-4").await;
    }

    #[tokio::test]
    async fn a_scroll_step_needs_a_selector() {
        use proto::tapsmith_service_server::TapsmithService;
        let (svc, _) = service_with_mock_agent(|_, _| json!({"result": {}})).await;
        let mut req = scroll_step_request(None);
        req.selector = None;
        let err = svc.scroll_step(Request::new(req)).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn a_relaunched_android_app_is_handed_back_on_content_without_an_idle_wait() {
        // An animating launch screen never goes idle, so an idle wait here
        // held every restart and clear reset for its whole 10 s cap
        // (PILOT-1553): the first rendered content is the readiness.
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": true}}),
            _ => json!({"result": {}}),
        })
        .await;
        svc.finish_android_relaunch("com.example.app").await;
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn an_android_launch_is_handed_back_on_content_without_an_idle_wait() {
        // A launch screen that animates never goes idle, so the idle wait
        // that used to end a launch held every `launchApp()` and
        // `restartApp()` for its whole 10 s cap (PILOT-1559): the first
        // rendered content is the readiness.
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": true}}),
            _ => json!({"result": {}}),
        })
        .await;
        let resp = svc
            .finish_launch("r".into(), "com.example.app", true, 0)
            .await
            .unwrap()
            .into_inner();
        assert!(resp.success);
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn an_android_launch_whose_app_draws_no_content_still_succeeds() {
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": false}}),
            _ => json!({"result": {}}),
        })
        .await;
        let resp = svc
            .finish_launch("r".into(), "com.example.app", true, 0)
            .await
            .unwrap()
            .into_inner();
        assert!(resp.success, "{}", resp.error_message);
        assert!(resp.error_type.is_empty());
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    /// A service whose Android agent is gone: nothing answers on its port
    /// (`listening: false`), or, as through `adb forward` with the agent
    /// dead on the device, every connection is accepted and closed at once.
    async fn service_with_dead_agent(listening: bool) -> TapsmithServiceImpl {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        if listening {
            tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    drop(stream);
                }
            });
        } else {
            drop(listener);
        }
        TapsmithServiceImpl::new(
            Arc::new(RwLock::new(DeviceManager::new())),
            Arc::new(RwLock::new(AgentConnection::connected_for_test(port))),
            crate::daemon_log_bus::DaemonLogBus::new(16),
        )
    }

    #[tokio::test]
    async fn an_android_launch_fails_at_once_with_the_agent_error_when_the_agent_is_gone() {
        // The render wait used to retry a dead agent until its 10 s bound
        // and then report the launch a success (PILOT-1564).
        for listening in [false, true] {
            let svc = service_with_dead_agent(listening).await;
            let started = std::time::Instant::now();
            let resp = svc
                .finish_launch("r".into(), "com.example.app", true, 0)
                .await
                .unwrap()
                .into_inner();
            assert!(!resp.success, "listening={listening}");
            assert_eq!(resp.error_type, "AGENT_CONNECTION_FAILED");
            assert!(
                resp.error_message
                    .contains("agent on the device stopped answering"),
                "{}",
                resp.error_message
            );
            assert!(
                started.elapsed() < Duration::from_secs(4),
                "listening={listening} took {:?}",
                started.elapsed()
            );
        }
    }

    #[tokio::test]
    async fn rendered_content_wait_reports_an_agent_that_is_gone() {
        let svc = service_with_dead_agent(true).await;
        assert!(svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_secs(10))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn rendered_content_wait_goes_on_after_a_dropped_connection_to_a_live_agent() {
        // The connection drops twice (beyond the transport's own reconnect),
        // but the agent still answers a ping: wait on, do not fail.
        let (svc, _) = service_with_mock_agent(|method, count| match method {
            "waitForAppReady" if count <= 2 => json!("close"),
            "waitForAppReady" => json!({"result": {"ready": true}}),
            _ => json!({"result": {"pong": true}}),
        })
        .await;
        assert_eq!(
            svc.wait_for_android_rendered_content("com.example.app", Duration::from_secs(5))
                .await,
            Ok(true)
        );
    }

    #[tokio::test]
    async fn a_reset_relaunch_does_not_wait_on_an_agent_that_is_gone() {
        // The rung stays best-effort (the SDK's readiness check recovers the
        // agent next), but it no longer waits out its 10 s bound.
        let svc = service_with_dead_agent(true).await;
        let started = std::time::Instant::now();
        svc.finish_android_relaunch("com.example.app").await;
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn an_android_launch_without_wait_for_idle_asks_the_agent_nothing() {
        let (svc, seen) = service_with_mock_agent(|_, _| json!({"result": {}})).await;
        let resp = svc
            .finish_launch("r".into(), "com.example.app", false, 0)
            .await
            .unwrap()
            .into_inner();
        assert!(resp.success);
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn an_android_launch_render_wait_honours_a_shorter_idle_timeout() {
        assert_eq!(
            android_launch_render_timeout(0),
            ANDROID_RENDER_READY_TIMEOUT
        );
        assert_eq!(
            android_launch_render_timeout(60_000),
            ANDROID_RENDER_READY_TIMEOUT
        );
        assert_eq!(
            android_launch_render_timeout(2_000),
            Duration::from_millis(2_000)
        );
    }

    #[tokio::test]
    async fn rendered_content_wait_asks_the_agent_and_pulls_no_dump() {
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": true}}),
            _ => json!({"result": {"hierarchy": RENDERED_XML}}),
        })
        .await;
        assert!(svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_secs(5))
            .await
            .unwrap());
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn rendered_content_wait_takes_the_agents_not_ready_as_final() {
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": false}}),
            _ => json!({"result": {"hierarchy": RENDERED_XML}}),
        })
        .await;
        assert!(!svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_secs(5))
            .await
            .unwrap());
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn rendered_content_wait_polls_dumps_for_an_agent_without_the_command() {
        let (svc, seen) = service_with_mock_agent(|method, count| match method {
            "waitForAppReady" => json!({"error": {"type": "ACTION_FAILED", "message": "Unknown method: waitForAppReady"}}),
            _ if count < 3 => json!({"result": {"hierarchy": SPLASH_XML}}),
            _ => json!({"result": {"hierarchy": RENDERED_XML}}),
        })
        .await;
        assert!(svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_secs(5))
            .await
            .unwrap());
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "waitForAppReady",
                "getUiHierarchy",
                "getUiHierarchy",
                "getUiHierarchy"
            ]
        );
    }

    #[tokio::test]
    async fn rendered_content_dump_polling_stops_a_stalled_dump_at_the_budget() {
        // An agent without `waitForAppReady` whose dump never answers: the
        // dump gets what is left of the budget, not a fixed 5 s. (Every
        // agent read also gets the transport's 5 s headroom, so a stall
        // costs the budget plus 5 s, where it used to cost 10 s.)
        let (svc, _) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"error": {"type": "ACTION_FAILED", "message": "Unknown method: waitForAppReady"}}),
            _ => Value::Null,
        })
        .await;
        let started = std::time::Instant::now();
        assert!(!svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_millis(600))
            .await
            .unwrap());
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn rendered_content_wait_retries_a_failed_agent_call() {
        let (svc, seen) = service_with_mock_agent(|_, count| {
            if count == 1 {
                json!({"error": {"type": "INTERNAL_ERROR", "message": "window gone"}})
            } else {
                json!({"result": {"ready": true}})
            }
        })
        .await;
        assert!(svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_secs(5))
            .await
            .unwrap());
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["waitForAppReady", "waitForAppReady"]
        );
    }

    #[tokio::test]
    async fn rendered_content_wait_gives_up_on_a_failing_agent_at_its_budget() {
        let (svc, _) = service_with_mock_agent(
            |_, _| json!({"error": {"type": "INTERNAL_ERROR", "message": "window gone"}}),
        )
        .await;
        let started = std::time::Instant::now();
        assert!(!svc
            .wait_for_android_rendered_content("com.example.app", Duration::from_millis(600))
            .await
            .unwrap());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_asks_the_agent_once() {
        let (svc, seen) = service_with_mock_agent(|method, _| match method {
            "waitForAppReady" => json!({"result": {"ready": true}}),
            _ => json!({"result": {}}),
        })
        .await;
        assert_eq!(
            svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
                .await,
            Some(true)
        );
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    /// An `.app` directory holding `markers`, for the React Native check.
    fn fake_app_bundle(markers: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Frameworks")).unwrap();
        for m in markers {
            let path = dir.path().join(m);
            if m.ends_with(".jsbundle") {
                std::fs::write(&path, "x").unwrap();
            } else {
                std::fs::create_dir_all(&path).unwrap();
            }
        }
        dir
    }

    #[test]
    fn ios_bundle_is_react_native_reads_the_bundles_markers() {
        // PILOT-1567. Measured bundles: an Expo app (React + hermesvm
        // frameworks), the e2e test app's release build (plus main.jsbundle),
        // and an older CocoaPods build (hermes.framework, React-Core_privacy).
        for markers in [
            vec![
                "Frameworks/React.framework",
                "Frameworks/hermesvm.framework",
            ],
            vec!["Frameworks/hermes.framework"],
            vec!["main.jsbundle"],
            vec!["React-Core_privacy.bundle"],
            vec!["React-cxxreact_privacy.bundle"],
            vec!["RCTI18nStrings.bundle"],
        ] {
            let app = fake_app_bundle(&markers);
            assert!(ios_bundle_is_react_native(app.path()), "{markers:?}");
        }
        // A native app: other frameworks and resource bundles.
        let native = fake_app_bundle(&["Frameworks/SDWebImage.framework", "Assets.bundle"]);
        assert!(!ios_bundle_is_react_native(native.path()));
        assert!(!ios_bundle_is_react_native(std::path::Path::new(
            "/nonexistent/App.app"
        )));
    }

    /// A service whose iOS agent was started for `com.example.app` with the
    /// `.app` at `app_path`.
    async fn set_ios_app(svc: &TapsmithServiceImpl, app_path: &std::path::Path) {
        svc.set_ios_agent_config(IosAgentConfig {
            xctestrun_path: String::new(),
            target_package: "com.example.app".into(),
            app_path: Some(app_path.to_string_lossy().into_owned()),
        })
        .await;
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_reads_the_app_again_after_the_agent_restarts() {
        // A new StartAgent can name another `.app` for the same bundle id
        // (a React Native build in place of a native one); the reinstalls
        // that follow install it, so the remembered answer must go.
        let (svc, _, params) =
            service_with_recording_mock_agent(|_, _| json!({"result": {"ready": true}})).await;
        let native = fake_app_bundle(&["Frameworks/SDWebImage.framework"]);
        set_ios_app(&svc, native.path()).await;
        svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
            .await;
        let react_native = fake_app_bundle(&["Frameworks/React.framework"]);
        set_ios_app(&svc, react_native.path()).await;
        svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
            .await;
        let params = params.lock().unwrap();
        assert_eq!(params[0]["stillScreen"], true);
        assert_eq!(params[1]["stillScreen"], false);
    }

    #[tokio::test(start_paused = true)]
    async fn still_screen_within_takes_an_app_it_cannot_classify_in_time_as_native() {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        // Known in time: the answer stands.
        assert!(!still_screen_within(deadline, async { false }).await);
        // A bundle lookup that outlasts the wait's budget (a stalled simctl).
        let started = tokio::time::Instant::now();
        let slow = async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            false
        };
        assert!(still_screen_within(deadline, slow).await);
        assert_eq!(started.elapsed(), Duration::from_secs(10));
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_lets_a_native_app_end_on_a_still_screen() {
        let (svc, _, params) =
            service_with_recording_mock_agent(|_, _| json!({"result": {"ready": true}})).await;
        let app = fake_app_bundle(&["Frameworks/SDWebImage.framework"]);
        set_ios_app(&svc, app.path()).await;
        svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
            .await;
        assert_eq!(params.lock().unwrap()[0]["stillScreen"], true);
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_keeps_a_react_native_app_on_content() {
        let (svc, _, params) =
            service_with_recording_mock_agent(|_, _| json!({"result": {"ready": true}})).await;
        let app = fake_app_bundle(&[
            "Frameworks/React.framework",
            "Frameworks/hermesvm.framework",
        ]);
        set_ios_app(&svc, app.path()).await;
        svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
            .await;
        // Remembered for the session: a second wait asks the same.
        std::fs::remove_dir_all(app.path().join("Frameworks")).unwrap();
        svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
            .await;
        let params = params.lock().unwrap();
        assert_eq!(params[0]["stillScreen"], false);
        assert_eq!(params[1]["stillScreen"], false);
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_takes_an_app_it_cannot_read_as_native() {
        // No device selected and no `app` for this bundle id: nothing to
        // read, so the still screen counts, as on Android.
        let (svc, _, params) =
            service_with_recording_mock_agent(|_, _| json!({"result": {"ready": true}})).await;
        let app = fake_app_bundle(&["Frameworks/React.framework"]);
        set_ios_app(&svc, app.path()).await;
        svc.wait_for_ios_rendered_content("com.other.app", Duration::from_secs(5))
            .await;
        assert_eq!(params.lock().unwrap()[0]["stillScreen"], true);
        assert!(svc.ios_react_native_apps.read().await.is_empty());
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_takes_the_agents_not_ready_as_final() {
        let (svc, seen) = service_with_mock_agent(|_, _| json!({"result": {"ready": false}})).await;
        assert_eq!(
            svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
                .await,
            Some(false)
        );
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_is_unsupported_on_an_agent_without_the_command() {
        // An iOS agent that predates PILOT-1058: no answer here, so the SDK
        // falls back to its own hierarchy polling.
        let (svc, seen) = service_with_mock_agent(|_, _| {
            json!({"error": {"type": "ACTION_FAILED", "message": "Unknown method: waitForAppReady"}})
        })
        .await;
        assert_eq!(
            svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
                .await,
            None
        );
        assert_eq!(*seen.lock().unwrap(), vec!["waitForAppReady"]);
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_retries_a_failed_agent_call() {
        let (svc, seen) = service_with_mock_agent(|_, count| {
            if count == 1 {
                json!({"error": {"type": "INTERNAL_ERROR", "message": "snapshot failed"}})
            } else {
                json!({"result": {"ready": true}})
            }
        })
        .await;
        assert_eq!(
            svc.wait_for_ios_rendered_content("com.example.app", Duration::from_secs(5))
                .await,
            Some(true)
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["waitForAppReady", "waitForAppReady"]
        );
    }

    #[tokio::test]
    async fn ios_rendered_content_wait_gives_up_on_a_failing_agent_at_its_budget() {
        let (svc, _) = service_with_mock_agent(
            |_, _| json!({"error": {"type": "INTERNAL_ERROR", "message": "snapshot failed"}}),
        )
        .await;
        let started = std::time::Instant::now();
        assert_eq!(
            svc.wait_for_ios_rendered_content("com.example.app", Duration::from_millis(600))
                .await,
            Some(false)
        );
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    fn agent_answer(success: bool, error: Option<&str>, data: Value) -> AgentResponse {
        AgentResponse {
            success,
            error: error.map(str::to_string),
            error_type: None,
            data,
        }
    }

    #[test]
    fn agent_ready_answer_reads_the_ready_flag() {
        assert_eq!(
            classify_agent_ready_answer(&Ok(agent_answer(true, None, json!({"ready": true})))),
            AgentReadyAnswer::Ready
        );
        // Running out of time is an answer, not a failure: no retry, no fallback.
        assert_eq!(
            classify_agent_ready_answer(&Ok(agent_answer(true, None, json!({"ready": false})))),
            AgentReadyAnswer::NotReady
        );
    }

    #[test]
    fn agent_ready_answer_detects_an_agent_without_the_command() {
        // An agent build that predates PILOT-976 falls back to dump polling.
        assert_eq!(
            classify_agent_ready_answer(&Ok(agent_answer(
                false,
                Some("Unknown method: waitForAppReady"),
                json!({})
            ))),
            AgentReadyAnswer::Unsupported
        );
    }

    #[test]
    fn agent_ready_answer_retries_failures() {
        assert_eq!(
            classify_agent_ready_answer(&Ok(agent_answer(
                false,
                Some("Failed to read windows"),
                json!({})
            ))),
            AgentReadyAnswer::Failed
        );
        assert_eq!(
            classify_agent_ready_answer(&Err(Status::internal("Agent command timed out"))),
            AgentReadyAnswer::Failed
        );
    }

    #[test]
    fn launcher_intent_matches_what_monkey_and_the_launcher_send() {
        // PILOT-976: MAIN + LAUNCHER with NEW_TASK | RESET_TASK_IF_NEEDED
        // (0x10200000) resumes the app's existing task like a launcher tap,
        // and unlike the clean relaunch it neither force-stops (-S) nor
        // clears the task.
        let cmd = android_launcher_intent_cmd("com.example.app", ".MainActivity");
        assert_eq!(
            cmd,
            "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER \
             -f 0x10200000 -n 'com.example.app/.MainActivity'"
        );
        // A nested-class activity keeps its `$` part on the device shell.
        assert!(
            android_launcher_intent_cmd("com.google.android.youtube", ".Shell$HomeActivity")
                .ends_with("-n 'com.google.android.youtube/.Shell$HomeActivity'")
        );
        assert!(!cmd.contains(" -S"));
        assert!(!cmd.contains("clear-task"));
    }

    #[test]
    fn am_start_says_when_it_reused_a_task_instead_of_starting() {
        // Both wordings of a launch that started no activity: a task brought
        // to the front, and an intent handed to the task's top activity — the
        // second is what a permission prompt left in a stopped app's task
        // answers (PILOT-1562).
        assert!(am_start_reused_task(
            "Starting: Intent { cmp=com.example.app/.MainActivity }\nWarning: Activity not started, its current task has been brought to the front\n"
        ));
        assert!(am_start_reused_task(
            "Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] flg=0x10200000 cmp=dev.qa1559.perm/.Main }\nWarning: Activity not started, intent has been delivered to currently running top-most instance.\n"
        ));
        assert!(!am_start_reused_task(
            "Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] flg=0x10200000 cmp=com.example.app/.MainActivity }\n"
        ));
        // A refusal is an error, not a reused task.
        assert!(!am_start_reused_task(
            "Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN }"
        ));
    }

    #[test]
    fn a_task_without_its_app_is_one_whose_app_is_stopped_under_another_apps_screen() {
        let prompt = (
            "com.google.android.permissioncontroller".to_string(),
            "com.android.permissioncontroller.permission.ui.GrantPermissionsActivity".to_string(),
        );
        let own = ("com.example.app".to_string(), ".MainActivity".to_string());
        // The prompt a stopped app left behind (PILOT-1562).
        assert_eq!(
            android_task_without_app("com.example.app", Some(false), Some(&prompt)).as_deref(),
            Some(
                "com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity"
            )
        );
        // A running app's task comes back as a launcher tap brings it,
        // whatever is on top (a share sheet it opened).
        assert_eq!(
            android_task_without_app("com.example.app", Some(true), Some(&prompt)),
            None
        );
        // A killed app's own activity on top: Android starts its process.
        assert_eq!(
            android_task_without_app("com.example.app", Some(false), Some(&own)),
            None
        );
        // Unknown either way: launch as before.
        assert_eq!(
            android_task_without_app("com.example.app", None, Some(&prompt)),
            None
        );
        assert_eq!(
            android_task_without_app("com.example.app", Some(false), None),
            None
        );
    }

    #[test]
    fn the_app_process_check_falls_back_from_pidof_to_the_packages_process_list() {
        assert_eq!(
            android_app_process_cmd("com.example.app"),
            "pidof com.example.app >/dev/null 2>&1 && echo tapsmith-pidof-hit \
             || dumpsys activity processes com.example.app"
        );
    }

    #[test]
    fn an_app_has_a_process_under_any_process_name() {
        // `pidof` found the default process.
        assert_eq!(
            dumpsys_lists_app_process("tapsmith-pidof-hit\n"),
            Some(true)
        );
        // Launcher activity in `android:process=":ui"`: no process named
        // after the package, one hosting it (API 36 emulator, PILOT-1562).
        let ui_process = "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  \
             All known processes:\n  \
             *APP* UID 10220 ProcessRecord{93b77ed 3514:dev.p1562.ui:ui/u0a220}\n    \
             user #0 uid=10220 gids={50220, 20220, 9997}\n    packageList={dev.p1562.ui}\n  \
             mHomeProcess: ProcessRecord{76c88aa 1011:com.google.android.apps.nexuslauncher/u0a182}\n  \
             PID mappings:\n    PID #3514: ProcessRecord{93b77ed 3514:dev.p1562.ui:ui/u0a220}\n";
        assert_eq!(dumpsys_lists_app_process(ui_process), Some(true));
        // A globally named process, and a persistent one.
        assert_eq!(
            dumpsys_lists_app_process(
                "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  \
                 *APP* UID 10221 ProcessRecord{1a2b3c 4100:com.example.shell/u0a221}\n"
            ),
            Some(true)
        );
        assert_eq!(
            dumpsys_lists_app_process(
                "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  \
                 *PERS* UID 1000 ProcessRecord{1a2b3c 900:com.example.app/1000}\n"
            ),
            Some(true)
        );
        // Stopped: only the launcher's unfiltered home-process line.
        let stopped = "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  \
             OOM levels:\n    -900: SYSTEM_ADJ (   73,728K)\n  \
             mHomeProcess: ProcessRecord{76c88aa 1011:com.google.android.apps.nexuslauncher/u0a182}\n";
        assert_eq!(dumpsys_lists_app_process(stopped), Some(false));
        // A record whose process has no pid yet is not a running process.
        assert_eq!(
            dumpsys_lists_app_process(
                "ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  \
                 *APP* UID 10220 ProcessRecord{93b77ed 0:dev.p1562.ui:ui/u0a220}\n"
            ),
            Some(false)
        );
        // Neither answer: can't be told.
        assert_eq!(dumpsys_lists_app_process(""), None);
        assert_eq!(
            dumpsys_lists_app_process("Can't find service: activity\n"),
            None
        );
    }

    #[test]
    fn a_process_wait_gives_each_check_only_what_is_left() {
        let start = tokio::time::Instant::now();
        let deadline = start + Duration::from_secs(10);
        assert_eq!(
            remaining_budget(deadline, start + Duration::from_millis(9_700)),
            Some(Duration::from_millis(300))
        );
        assert_eq!(remaining_budget(deadline, deadline), None);
        assert_eq!(
            remaining_budget(deadline, deadline + Duration::from_secs(30)),
            None
        );
    }

    type ProbeFuture = std::pin::Pin<Box<dyn std::future::Future<Output = Option<bool>>>>;

    /// A probe that takes `latency` (cut off at its budget, as adb's
    /// timeout cuts it) and then answers `answer`, counting its calls.
    fn timed_probe(
        latency: Duration,
        answer: impl Fn(u32) -> Option<bool> + 'static,
    ) -> (
        std::sync::Arc<std::sync::atomic::AtomicU32>,
        impl FnMut(Duration) -> ProbeFuture,
    ) {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = calls.clone();
        let answer = std::rc::Rc::new(answer);
        let probe = move |budget: Duration| {
            let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            let answer = answer.clone();
            Box::pin(async move {
                if latency > budget {
                    tokio::time::sleep(budget).await;
                    return None;
                }
                tokio::time::sleep(latency).await;
                answer(n)
            }) as ProbeFuture
        };
        (calls, probe)
    }

    #[tokio::test(start_paused = true)]
    async fn a_process_that_never_starts_fails_the_wait_even_when_its_last_check_is_cut_off() {
        // Every check takes 350 ms, so with the 100 ms pauses the last one
        // starts 100 ms before the deadline and is cut off by it: that is
        // not "can't tell" (PILOT-1562 review).
        let (_, probe) = timed_probe(Duration::from_millis(350), |_| Some(false));
        let start = tokio::time::Instant::now();
        assert!(!wait_for_app_process(Duration::from_secs(10), probe).await);
        assert_eq!(start.elapsed(), Duration::from_secs(10));
    }

    #[tokio::test(start_paused = true)]
    async fn a_process_wait_ends_when_the_process_appears() {
        let (calls, probe) = timed_probe(Duration::from_millis(200), |n| Some(n >= 3));
        let start = tokio::time::Instant::now();
        assert!(wait_for_app_process(Duration::from_secs(10), probe).await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_that_cannot_answer_in_time_does_not_fail_the_launch() {
        // adb fails at once: unknowable, so the launch goes on.
        let (_, probe) = timed_probe(Duration::from_millis(50), |_| None);
        assert!(wait_for_app_process(Duration::from_secs(10), probe).await);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_check_cannot_stretch_the_wait() {
        // One check stalls far past the budget: the wait still ends at 10 s.
        let (calls, probe) = timed_probe(Duration::from_secs(30), |_| Some(true));
        let start = tokio::time::Instant::now();
        assert!(!wait_for_app_process(Duration::from_secs(10), probe).await);
        assert_eq!(start.elapsed(), Duration::from_secs(10));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn the_clearing_launcher_intent_is_the_launcher_tap_on_a_cleared_task() {
        let cmd = android_launcher_intent_cmd_clearing_task("com.example.app", ".MainActivity");
        assert_eq!(
            cmd,
            "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER \
             -f 0x10200000 --activity-clear-task -n 'com.example.app/.MainActivity'"
        );
        // No force-stop: the app is not running.
        assert!(!cmd.contains(" -S"));
    }

    #[test]
    fn the_app_did_not_start_error_names_the_screen_in_its_place() {
        let message = app_did_not_start_message(
            "com.example.app",
            "com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity",
            "the intent was delivered to that screen again",
        );
        assert!(message.starts_with("Failed to launch app com.example.app: "));
        assert!(message.contains("GrantPermissionsActivity"));
        assert!(message.contains("the intent was delivered to that screen again"));
    }

    #[test]
    fn am_start_errors_are_read_from_its_output() {
        // `am start` reports a refusal on stderr, which `android_am_start`
        // merges into its output: exit 0 on Android 9 (PILOT-1402 QA), 1 on
        // newer versions, so the text is the one signal.
        assert_eq!(
            am_start_error(
                "Starting: Intent { cmp=com.example.app/.Gone }\nError type 3\nError: Activity class {com.example.app/.Gone} does not exist.\n"
            )
            .as_deref(),
            Some("Error type 3 Error: Activity class {com.example.app/.Gone} does not exist")
        );
        assert!(am_start_error(
            "Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN }"
        )
        .is_some());
        // A non-exported activity.
        assert!(am_start_error(
            "Starting: Intent { cmp=com.example.app/.Private }\nException occurred while executing 'start':\njava.lang.SecurityException: Permission Denial: starting Intent { cmp=com.example.app/.Private } from null (pid=1, uid=2000) not exported from uid 10155\n"
        )
        .is_some_and(|reason| reason.contains("not exported")));
        assert_eq!(
            am_start_error(
                "Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] flg=0x10200000 cmp=com.example.app/.MainActivity }"
            ),
            None
        );
        // The app already in front is a successful launch.
        assert_eq!(
            am_start_error(
                "Starting: Intent { cmp=com.example.app/.MainActivity }\nWarning: Activity not started, its current task has been brought to the front"
            ),
            None
        );
        // An activity whose name contains "Error" is not an error.
        assert_eq!(
            am_start_error("Starting: Intent { cmp=com.example.app/.ErrorReportActivity }"),
            None
        );
    }

    #[test]
    fn monkey_output_says_whether_it_launched_and_why_not() {
        // Its stdout and stderr merged, as `launch_package` runs it.
        assert_eq!(
            monkey_launch_result("  bash arg: -p\nargs: [--pct-syskeys, 0, -p, com.android.settings]\nEvents injected: 1\n## Network stats: elapsed time=98ms\n"),
            Ok(())
        );
        // Android 16 without physical system keys.
        assert_eq!(
            monkey_launch_result("args: [-p, org.wikipedia.dev, -c, android.intent.category.LAUNCHER, 1]\n arg: \"-p\"\ndata=\"org.wikipedia.dev\"\n** SYS_KEYS has no physical keys but with factor 2.0%.\n"),
            Err("SYS_KEYS has no physical keys but with factor 2.0%.".to_string())
        );
        // Android 9: the reason is on stdout, the argument dump on stderr.
        assert_eq!(
            monkey_launch_result("  bash arg: -p\n  bash arg: com.android.shell\nargs: [--pct-syskeys, 0, -p, com.android.shell]\ndata=\"android.intent.category.LAUNCHER\"\n** No activities found to run, monkey aborted.\n"),
            Err("No activities found to run, monkey aborted.".to_string())
        );
        assert_eq!(monkey_launch_result(""), Err("no output".to_string()));
    }

    #[test]
    fn a_refused_configured_activity_names_it_and_the_config_option() {
        let msg = configured_activity_refused_message(
            "org.wikipedia.dev",
            "org.wikipedia.NoSuchActivity",
            "Error type 3 Error: Activity class {org.wikipedia.dev/org.wikipedia.NoSuchActivity} does not exist.",
        );
        assert!(msg.contains("org.wikipedia.NoSuchActivity"), "{msg}");
        assert!(msg.contains("does not exist"), "{msg}");
        assert!(msg.contains("`activity`"), "{msg}");
        assert!(msg.contains("tapsmith.config"), "{msg}");
    }

    #[tokio::test]
    async fn the_configured_activity_outranks_the_resolved_one_for_its_package_only() {
        // PILOT-1402: the config's `activity` reaches every launch path
        // (reset, restartApp, recovery, LaunchApp without an activity)
        // through `launcher_activity`, which answers it before any cache or
        // device query — so no adb runs for it (the serial is bogus).
        let svc = test_service();
        svc.android_launcher_activity.write().await.insert(
            "org.wikipedia.dev".to_string(),
            "leakcanary.internal.activity.LeakLauncherActivity".to_string(),
        );
        let req = |pkg: &str, activity: &str| proto::StartAgentRequest {
            target_package: pkg.to_string(),
            launch_activity: activity.to_string(),
            ..Default::default()
        };
        svc.set_configured_launch_activity(&req(
            "org.wikipedia.dev",
            " org.wikipedia.main.MainActivity ",
        ))
        .await;
        assert_eq!(
            svc.launcher_activity("no-such-serial", "org.wikipedia.dev")
                .await
                .as_deref(),
            Some("org.wikipedia.main.MainActivity")
        );
        // Another package is not the config's app.
        assert_eq!(svc.configured_launch_activity("com.other").await, None);
        // A later StartAgent without one clears it.
        svc.set_configured_launch_activity(&req("org.wikipedia.dev", ""))
            .await;
        assert_eq!(
            svc.configured_launch_activity("org.wikipedia.dev").await,
            None
        );
        svc.set_configured_launch_activity(&req("", ".Main")).await;
        assert_eq!(svc.configured_launch_activity("").await, None);
    }

    #[tokio::test]
    async fn an_install_drops_launcher_activities_resolved_before_it_landed() {
        // PILOT-1642: the early agent resolves the target's launcher while
        // the session's install of a new build may still be running. Its
        // answer, the old build's, must not outlive that install.
        let svc = test_service();
        svc.android_launcher_activity
            .write()
            .await
            .insert("com.example.app".to_string(), ".OldActivity".to_string());
        let before_install = svc.launcher_epoch();
        svc.forget_launcher_activities().await;
        assert_eq!(svc.cached_launcher_activity("com.example.app").await, None);
        svc.cache_launcher_activity(
            "com.example.app",
            Some(".OldActivity".to_string()),
            before_install,
        )
        .await;
        assert_eq!(svc.cached_launcher_activity("com.example.app").await, None);
        // One resolved after the install is kept.
        let after_install = svc.launcher_epoch();
        svc.cache_launcher_activity(
            "com.example.app",
            Some(".NewActivity".to_string()),
            after_install,
        )
        .await;
        assert_eq!(
            svc.cached_launcher_activity("com.example.app")
                .await
                .as_deref(),
            Some(".NewActivity")
        );
    }

    #[tokio::test]
    async fn launcher_activity_cache_is_per_package() {
        let svc = test_service();
        svc.android_launcher_activity
            .write()
            .await
            .insert("com.example.app".to_string(), ".MainActivity".to_string());
        assert_eq!(
            svc.cached_launcher_activity("com.example.app")
                .await
                .as_deref(),
            Some(".MainActivity")
        );
        // launchApp("com.other") must not start the target's activity in it.
        assert_eq!(svc.cached_launcher_activity("com.other").await, None);
    }

    #[test]
    fn android_rendered_content_needs_app_text_or_desc() {
        let splash = r#"<hierarchy><node package="com.example.app" class="android.widget.FrameLayout" text="" content-desc=""/></hierarchy>"#;
        assert!(!android_hierarchy_has_rendered_content(
            splash,
            "com.example.app"
        ));
        let rendered = r#"<hierarchy><node package="com.example.app" text="Home"/></hierarchy>"#;
        assert!(android_hierarchy_has_rendered_content(
            rendered,
            "com.example.app"
        ));
        let desc =
            r#"<hierarchy><node package="com.example.app" content-desc="Menu"/></hierarchy>"#;
        assert!(android_hierarchy_has_rendered_content(
            desc,
            "com.example.app"
        ));
        // System UI text does not count as the app rendering.
        let system_only = r#"<hierarchy><node package="com.android.systemui" text="10:06"/><node package="com.example.app" text=""/></hierarchy>"#;
        assert!(!android_hierarchy_has_rendered_content(
            system_only,
            "com.example.app"
        ));
        // The system permission prompt hides the app's own nodes: the app is up.
        for prompter in [
            "com.android.permissioncontroller",
            "com.google.android.permissioncontroller",
        ] {
            let prompt = format!(
                r#"<hierarchy><node package="{prompter}" text="Allow Example to send you notifications?"/></hierarchy>"#
            );
            assert!(
                android_hierarchy_has_rendered_content(&prompt, "com.example.app"),
                "{prompter}"
            );
        }
    }

    #[test]
    fn parse_resolved_activity_brief_output() {
        let output = "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\ncom.example.app/.MainActivity";
        assert_eq!(
            parse_launcher_activities(output, "com.example.app"),
            vec![".MainActivity".to_string()]
        );
    }

    #[test]
    fn parse_resolved_activity_full_name() {
        let output = "com.example.app/com.example.app.settings.ProfileActivity";
        assert_eq!(
            parse_launcher_activities(output, "com.example.app"),
            vec!["com.example.app.settings.ProfileActivity".to_string()]
        );
    }

    #[test]
    fn parse_resolved_activity_rejects_other_package() {
        let output = "com.other.app/.MainActivity";
        assert!(parse_launcher_activities(output, "com.example.app").is_empty());
    }

    // PILOT-1402: a debug build with LeakCanary has two MAIN/LAUNCHER
    // activities. `resolve-activity` then answers the system chooser, and
    // `query-activities` lists both, the app's own first.
    const WIKIPEDIA_DEV_QUERY: &str = "2 activities found:
  Activity #0:
    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
    org.wikipedia.dev/org.wikipedia.main.MainActivity
  Activity #1:
    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
    org.wikipedia.dev/leakcanary.internal.activity.LeakLauncherActivity
";

    #[test]
    fn two_launcher_activities_resolve_to_the_chooser_not_the_app() {
        let chooser = "priority=0 preferredOrder=0 match=0x0 specificIndex=-1 isDefault=false\nandroid/com.android.internal.app.ResolverActivity";
        assert_eq!(
            parse_launcher_activities(chooser, "org.wikipedia.dev"),
            Vec::<String>::new()
        );
        assert_eq!(
            pick_launcher_activity(&parse_launcher_activities(chooser, "org.wikipedia.dev")),
            None
        );
    }

    #[test]
    fn query_activities_lists_every_launcher_activity_of_the_package() {
        assert_eq!(
            parse_launcher_activities(WIKIPEDIA_DEV_QUERY, "org.wikipedia.dev"),
            vec![
                "org.wikipedia.main.MainActivity".to_string(),
                "leakcanary.internal.activity.LeakLauncherActivity".to_string(),
            ]
        );
        // Another package's launcher activities are not this one's.
        assert!(parse_launcher_activities(WIKIPEDIA_DEV_QUERY, "org.wikipedia").is_empty());
    }

    #[test]
    fn the_apps_own_launcher_activity_beats_leakcanarys_whatever_the_order() {
        let pick = |list: &[&str]| {
            pick_launcher_activity(&list.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(
            pick(&[
                "org.wikipedia.main.MainActivity",
                "leakcanary.internal.activity.LeakLauncherActivity"
            ])
            .as_deref(),
            Some("org.wikipedia.main.MainActivity")
        );
        assert_eq!(
            pick(&[
                "leakcanary.internal.activity.LeakLauncherActivity",
                ".MainActivity"
            ])
            .as_deref(),
            Some(".MainActivity")
        );
        // LeakCanary 1.x.
        assert_eq!(
            pick(&[
                "com.squareup.leakcanary.internal.DisplayLeakActivity",
                "com.example.app.Main"
            ])
            .as_deref(),
            Some("com.example.app.Main")
        );
        // Two of the app's own: PackageManager's order (the manifest's).
        assert_eq!(pick(&[".First", ".Second"]).as_deref(), Some(".First"));
        // Only a debug tool's: still launchable, better than nothing.
        assert_eq!(
            pick(&["leakcanary.internal.activity.LeakLauncherActivity"]).as_deref(),
            Some("leakcanary.internal.activity.LeakLauncherActivity")
        );
        assert_eq!(pick(&[]), None);
    }

    #[test]
    fn one_launcher_activity_resolves_as_before() {
        let single = "1 activities found:\n  Activity #0:\n    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n    com.android.settings/.Settings\n";
        assert_eq!(
            pick_launcher_activity(&parse_launcher_activities(single, "com.android.settings"))
                .as_deref(),
            Some(".Settings")
        );
        // The old resolve-activity answer still parses.
        assert_eq!(
            parse_launcher_activities("com.example.app/.MainActivity", "com.example.app"),
            vec![".MainActivity".to_string()]
        );
        assert!(parse_launcher_activities("No activity found", "com.example.app").is_empty());
    }

    #[test]
    fn monkey_fallback_injects_no_system_keys() {
        // `monkey` exits 251 ("SYS_KEYS has no physical keys") on emulators
        // without them unless system-key events are switched off.
        assert_eq!(
            android_monkey_launch_cmd("com.example.app"),
            "monkey --pct-syskeys 0 -p com.example.app -c android.intent.category.LAUNCHER 1"
        );
    }

    #[test]
    fn an_unresolvable_launcher_activity_says_so_and_points_at_the_config() {
        let msg = unresolved_launcher_message(
            "org.wikipedia.dev",
            true,
            None,
            "SYS_KEYS has no physical keys but with factor 2.0%.",
        );
        assert!(msg.contains("org.wikipedia.dev"), "{msg}");
        assert!(
            msg.contains("couldn't resolve the launcher activity"),
            "{msg}"
        );
        assert!(msg.contains("`activity`"), "{msg}");
        assert!(msg.contains("tapsmith.config"), "{msg}");
        assert!(msg.contains("SYS_KEYS has no physical keys"), "{msg}");
        // Another package's launch is told how to pass an activity too.
        assert!(msg.contains("launchApp"), "{msg}");

        // A launcher activity that resolved but was refused says so.
        let refused = unresolved_launcher_message(
            "com.example.app",
            true,
            Some((
                ".Main",
                "Error: Activity class {com.example.app/.Main} does not exist.",
            )),
            "No activities found to run, monkey aborted.",
        );
        assert!(refused.contains(".Main"), "{refused}");
        assert!(refused.contains("does not exist"), "{refused}");
        assert!(!refused.contains("couldn't resolve"), "{refused}");

        let missing = unresolved_launcher_message(
            "com.example.gone",
            false,
            None,
            "No activities found to run, monkey aborted.",
        );
        assert!(
            missing.contains("com.example.gone is not installed"),
            "{missing}"
        );
    }
    #[test]
    fn capture_ports_require_an_applied_redirect_even_when_values_match() {
        assert_eq!(
            capture_port_update(&[8080], &[9099], true, Some(1234)),
            Ok(Some(1234))
        );
        assert_eq!(
            capture_port_update(&[8080], &[8080], true, Some(1234)),
            Ok(None)
        );
        assert!(capture_port_update(&[8080], &[8080], true, None).is_err());
        assert!(capture_port_update(&[], &[8080], false, Some(1234)).is_err());
        // An unsupported request must continue reporting unsupported on retry.
        assert!(capture_port_update(&[8080], &[8080], false, Some(1234)).is_err());
        assert_eq!(capture_port_update(&[], &[], false, None), Ok(None));
        assert_eq!(
            capture_port_update(&[8080], &[], true, Some(1234)),
            Ok(Some(1234))
        );
    }

    #[test]
    fn a_reused_proxy_repeats_its_first_start_warnings_once() {
        let mut warnings = vec!["port update".to_string()];
        repeat_start_warnings(
            &mut warnings,
            &[
                "IPv6 bypasses capture".to_string(),
                "CA not trusted".to_string(),
            ],
            Some("CA not trusted".to_string()),
        );
        assert_eq!(
            warnings,
            vec![
                "port update".to_string(),
                "IPv6 bypasses capture".to_string(),
                "CA not trusted".to_string(),
            ]
        );
        let mut none = Vec::new();
        repeat_start_warnings(&mut none, &[], None);
        assert!(none.is_empty());
    }

    #[test]
    fn capture_warnings_are_one_line_each() {
        let joined = join_capture_warnings(&[
            "Failed to install CA cert: simctl said\n  line two\n".to_string(),
            "host-wide".to_string(),
        ]);
        assert_eq!(
            joined,
            "Failed to install CA cert: simctl said line two\nhost-wide"
        );
    }
}
