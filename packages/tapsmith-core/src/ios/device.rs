use std::path::PathBuf;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use tokio::process::Command;
use tracing::{debug, info, instrument, warn};

use super::prefs_helper::{self, PreferencesHelpers};

/// Ceiling for a simctl/xcrun invocation on an RPC hot path.
/// CoreSimulatorService can wedge for many minutes on loaded CI hosts
/// (observed 6–12 min after network-capture system-proxy churn); an
/// unbounded call then silently eats the caller's entire gRPC deadline and
/// cascades DEADLINE_EXCEEDED across unrelated RPCs. Bounding turns the
/// wedge into a fast, labelled, retryable error.
pub(crate) const SIMCTL_TIMEOUT: Duration = Duration::from_secs(30);

/// Log any subprocess slower than this — a single self-explanatory warning
/// beats reconstructing a CoreSimulator stall from client-side deadline
/// errors after the fact.
const SLOW_SUBPROCESS_WARN: Duration = Duration::from_secs(10);

/// Run a subprocess with a hard timeout, `kill_on_drop` (so cancelled RPC
/// handlers never leak hung children), and a slow-invocation warning.
pub(crate) async fn bounded_output(
    label: &str,
    cmd: &mut Command,
    timeout: Duration,
) -> Result<std::process::Output> {
    cmd.kill_on_drop(true);
    let started = std::time::Instant::now();
    let result = tokio::time::timeout(timeout, cmd.output()).await;
    let elapsed = started.elapsed();
    if elapsed >= SLOW_SUBPROCESS_WARN {
        warn!(
            label,
            elapsed_ms = elapsed.as_millis() as u64,
            "slow subprocess invocation (CoreSimulator under pressure?)"
        );
    }
    result
        .map_err(|_| {
            anyhow!(
                "{label} timed out after {}s (CoreSimulatorService may be wedged)",
                timeout.as_secs()
            )
        })?
        .with_context(|| format!("Failed to execute {label}"))
}

/// Locate the `xcrun` binary on PATH.
pub async fn find_xcrun() -> Result<PathBuf> {
    let output = Command::new("which")
        .arg("xcrun")
        .output()
        .await
        .context("Failed to execute `which xcrun`")?;

    if !output.status.success() {
        bail!("xcrun not found on PATH. Xcode Command Line Tools are required for iOS support.");
    }

    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(PathBuf::from(path))
}

/// Parsed iOS device/simulator entry.
#[derive(Debug, Clone)]
pub struct IosDevice {
    pub udid: String,
    pub name: String,
    pub state: String,
    pub is_simulator: bool,
    /// Physical-only: whether devicectl reports this device as paired. Always
    /// true for simulators (they have no pairing concept).
    #[allow(dead_code)]
    pub is_paired: bool,
    /// Physical-only: whether devicectl reports Developer Disk Image services
    /// as available. Required for XCUITest runs. Always true for simulators.
    #[allow(dead_code)]
    pub ddi_services_available: bool,
    /// Physical-only: iOS version string (e.g. "18.2"). Empty for simulators
    /// (runtime is stored separately for those).
    #[allow(dead_code)]
    pub os_version: String,
}

impl IosDevice {
    pub fn is_booted(&self) -> bool {
        self.state == "Booted"
    }
}

/// List available iOS simulators.
#[instrument]
pub async fn list_simulators() -> Result<Vec<IosDevice>> {
    let output = bounded_output(
        "simctl list devices",
        Command::new("xcrun").args(["simctl", "list", "devices", "--json"]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("xcrun simctl list devices failed: {stderr}");
    }

    let json_str = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value =
        serde_json::from_str(&json_str).context("Failed to parse simctl JSON output")?;

    let mut devices = Vec::new();

    if let Some(device_map) = value.get("devices").and_then(|d| d.as_object()) {
        for (runtime, device_list) in device_map {
            // Runtime key looks like `com.apple.CoreSimulator.SimRuntime.iOS-18-1`;
            // produce a user-facing "18.1". Non-iOS runtimes (watchOS, tvOS)
            // just fall through with an empty version — we don't surface them
            // in list-devices today.
            let runtime_version = parse_simctl_runtime_version(runtime);
            if let Some(list) = device_list.as_array() {
                for device in list {
                    let udid = device
                        .get("udid")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = device
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let state = device
                        .get("state")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Shutdown")
                        .to_string();
                    let is_available = device
                        .get("isAvailable")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    if !udid.is_empty() && is_available {
                        devices.push(IosDevice {
                            udid,
                            name,
                            state,
                            is_simulator: true,
                            is_paired: true,
                            ddi_services_available: true,
                            os_version: runtime_version.clone(),
                        });
                    }
                }
            }
        }
    }

    debug!(count = devices.len(), "Listed iOS simulators");
    Ok(devices)
}

/// Parse a simctl runtime identifier (e.g.
/// `com.apple.CoreSimulator.SimRuntime.iOS-18-1`) into a human-friendly
/// version string (`18.1`). Returns an empty string for non-iOS runtimes
/// or when the identifier doesn't match the expected shape.
fn parse_simctl_runtime_version(runtime: &str) -> String {
    let Some(tail) = runtime.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-") else {
        return String::new();
    };
    tail.replace('-', ".")
}

/// List connected physical iOS devices via devicectl: real hardware that
/// CoreDevice can reach now (see `parse_devicectl_devices`).
///
/// Writes devicectl JSON output to a scratch file rather than `/dev/stdout`
/// because devicectl intermixes provisioning warnings on stdout when the
/// device is unpaired or DDI services are unavailable, which breaks naive
/// stdout parsing.
pub async fn list_physical_devices() -> Result<Vec<IosDevice>> {
    let json_path = std::env::temp_dir().join(format!(
        "tapsmith-devicectl-list-{}.json",
        std::process::id()
    ));
    let json_path_str = json_path.to_string_lossy().to_string();

    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "list",
            "devices",
            "--json-output",
            &json_path_str,
        ])
        .output()
        .await;

    // Read the JSON file regardless of whether stdout parsing succeeded —
    // devicectl sometimes writes warnings to stderr but still produces valid
    // JSON in the output file.
    let result = match output {
        Ok(_) => match tokio::fs::read_to_string(&json_path).await {
            Ok(json_str) => parse_devicectl_devices(&json_str),
            Err(e) => {
                debug!("devicectl JSON file not readable: {e}");
                Ok(Vec::new())
            }
        },
        Err(e) => {
            debug!("devicectl not available, skipping physical device listing: {e}");
            Ok(Vec::new())
        }
    };

    // Best-effort cleanup of the scratch file
    let _ = tokio::fs::remove_file(&json_path).await;

    result
}

fn parse_devicectl_devices(json_str: &str) -> Result<Vec<IosDevice>> {
    let value: serde_json::Value =
        serde_json::from_str(json_str).context("Failed to parse devicectl JSON output")?;

    let mut devices = Vec::new();
    let Some(device_list) = value
        .get("result")
        .and_then(|r| r.get("devices"))
        .and_then(|d| d.as_array())
    else {
        return Ok(devices);
    };

    for device in device_list {
        // Only include iOS devices. devicectl also lists paired Apple Watches,
        // Apple TVs, etc. — filter to iOS-family devices so downstream code
        // can assume iOS semantics.
        let platform = device
            .pointer("/hardwareProperties/platform")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if platform != "iOS" {
            continue;
        }
        // Only real hardware. From Xcode 27 devicectl lists every simulator
        // too, flagged `reality: "simulated"`. Without this, list_all_devices
        // returned each simulator twice — once from simctl as a simulator and
        // once from here as a physical iPhone. DeviceManager de-duplicates
        // booted ones by serial but skips non-booted simulators from the
        // simctl half, so every shutdown simulator surfaced as a physical
        // device. Read from the same dictionary as every other field (the
        // replacement `properties` tree is a whole-parser migration).
        let reality = device
            .pointer("/hardwareProperties/reality")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if reality == "simulated" {
            continue;
        }
        // Older devicectl versions lack `reality`; the CoreSimulator provider
        // is the fallback signal (mirrors the TS parser in ios-devicectl.ts).
        let provider = device
            .pointer("/deviceProperties/provider")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if provider.contains("CoreSimulator") {
            continue;
        }
        // Only devices reachable now. devicectl also lists devices the Mac
        // merely remembers (unplugged, out of Wi-Fi range, or paired with
        // another Mac) with `tunnelState: "unavailable"` and no transport;
        // listing them made list-devices show phones that are not there and
        // let auto_pick count (or select) one. `disconnected` is a cabled
        // phone's idle tunnel and stays; a missing tunnelState (older
        // devicectl) stays, and so does any device with a transport (a cabled
        // phone CoreDevice has no tunnel to). Same rule as `isReachable` in
        // the SDK's ios-devicectl.ts (PILOT-386).
        let tunnel_state = device
            .pointer("/connectionProperties/tunnelState")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let transport = device
            .pointer("/connectionProperties/transportType")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if tunnel_state == "unavailable" && transport.is_empty() {
            continue;
        }

        let udid = device
            .pointer("/hardwareProperties/udid")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let name = device
            .pointer("/deviceProperties/name")
            .and_then(|v| v.as_str())
            .or_else(|| device.get("name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let pairing_state = device
            .pointer("/connectionProperties/pairingState")
            .and_then(|v| v.as_str())
            .unwrap_or("unpaired");
        let ddi_services_available = device
            .pointer("/deviceProperties/ddiServicesAvailable")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let os_version = device
            .pointer("/deviceProperties/osVersionNumber")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let boot_state = device
            .pointer("/deviceProperties/bootState")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");

        if udid.is_empty() {
            continue;
        }

        devices.push(IosDevice {
            udid,
            name,
            // Use the same "Booted"/"Shutdown" capitalization as simulators
            // so `is_booted()` works uniformly.
            state: if boot_state == "booted" {
                "Booted".to_string()
            } else {
                "Shutdown".to_string()
            },
            is_simulator: false,
            is_paired: pairing_state == "paired",
            ddi_services_available,
            os_version,
        });
    }
    Ok(devices)
}

/// List all iOS devices (simulators + physical).
/// Physical device listing failures are non-fatal (devicectl may not be available).
pub async fn list_all_devices() -> Result<Vec<IosDevice>> {
    let (sims, physical) = tokio::join!(list_simulators(), list_physical_devices());
    let mut all = sims?;
    // Physical device listing is best-effort — devicectl may fail
    if let Ok(phys) = physical {
        all.extend(phys);
    }
    Ok(all)
}

/// Install an app bundle on a simulator.
#[allow(dead_code)]
#[instrument(skip(app_path))]
pub async fn install_app(udid: &str, app_path: &str) -> Result<()> {
    let output = bounded_output(
        "simctl install",
        Command::new("xcrun").args(["simctl", "install", udid, app_path]),
        Duration::from_secs(120),
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to install app on simulator {udid}: {stderr}");
    }

    info!(udid, app_path, "App installed on simulator");
    Ok(())
}

/// Install an app bundle on a physical iOS device via `xcrun devicectl`.
///
/// The `.app` path may point at an unsigned simulator build or a signed
/// device build — devicectl will accept the latter and reject the former
/// with a signing error. Callers are responsible for passing the correct
/// bundle for the target device.
#[instrument(skip(app_path))]
pub async fn install_app_on_device(udid: &str, app_path: &str) -> Result<()> {
    let json_path = scratch_json_path("install-app");
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "install",
            "app",
            "--device",
            udid,
            "--json-output",
            &json_path.to_string_lossy(),
            app_path,
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device install app")?;

    // Best-effort cleanup — we only read JSON if we want to surface details.
    let json_body = tokio::fs::read_to_string(&json_path).await.ok();
    let _ = tokio::fs::remove_file(&json_path).await;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let hint = extract_devicectl_error_hint(json_body.as_deref());
        bail!(
            "Failed to install app on physical device {udid}: {stderr}{}",
            hint.map(|h| format!("\n  hint: {h}")).unwrap_or_default()
        );
    }

    info!(udid, app_path, "App installed on physical device");
    Ok(())
}

/// Launch an app on a physical iOS device via devicectl and return the PID.
///
/// devicectl's launch is asynchronous-ish — it returns once the remote
/// process has spawned, but the returned PID can be used to later terminate
/// the app via `terminate_process_on_device`.
#[allow(dead_code)]
#[instrument]
pub async fn launch_app_on_device(udid: &str, bundle_id: &str) -> Result<u32> {
    let json_path = scratch_json_path("launch-app");
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "process",
            "launch",
            "--device",
            udid,
            "--json-output",
            &json_path.to_string_lossy(),
            bundle_id,
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device process launch")?;

    let json_body = tokio::fs::read_to_string(&json_path).await.ok();
    let _ = tokio::fs::remove_file(&json_path).await;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let hint = extract_devicectl_error_hint(json_body.as_deref());
        bail!(
            "Failed to launch {bundle_id} on physical device {udid}: {stderr}{}",
            hint.map(|h| format!("\n  hint: {h}")).unwrap_or_default()
        );
    }

    let pid = json_body
        .as_deref()
        .and_then(|body| {
            serde_json::from_str::<serde_json::Value>(body)
                .ok()?
                .pointer("/result/process/processIdentifier")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32)
        })
        .ok_or_else(|| {
            anyhow::anyhow!(
                "devicectl launch succeeded but no PID returned for {bundle_id} on {udid}"
            )
        })?;

    info!(udid, bundle_id, pid, "App launched on physical device");
    Ok(pid)
}

/// Launch a URL on a physical device by delivering it to the target bundle.
///
/// Uses `xcrun devicectl device process launch --payload-url <url> <bundle>`.
/// In practice this launches the target bundle but does NOT actually
/// deliver the URL to the app's UIApplicationDelegate — the payload is
/// attached to the launch record but RN/expo-router's deep-link handling
/// never sees it. Tapsmith routes openDeepLink through the agent's
/// `XCUIApplication.open(url:)` path instead, so this helper is kept only
/// for diagnostics and is currently unused.
#[allow(dead_code)]
#[instrument]
pub async fn launch_url_on_device(udid: &str, bundle_id: &str, url: &str) -> Result<()> {
    let json_path = scratch_json_path("launch-url");
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "process",
            "launch",
            "--device",
            udid,
            "--json-output",
            &json_path.to_string_lossy(),
            "--terminate-existing",
            "--payload-url",
            url,
            bundle_id,
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device process launch --payload-url")?;

    let json_body = tokio::fs::read_to_string(&json_path).await.ok();
    let _ = tokio::fs::remove_file(&json_path).await;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let hint = extract_devicectl_error_hint(json_body.as_deref());
        bail!(
            "Failed to open URL on physical device {udid}: {stderr}{}",
            hint.map(|h| format!("\n  hint: {h}")).unwrap_or_default()
        );
    }

    info!(
        udid,
        bundle_id, url, "URL delivered to app on physical device"
    );
    Ok(())
}

/// Uninstall an app from a physical iOS device by bundle ID.
#[instrument]
pub async fn uninstall_app_on_device(udid: &str, bundle_id: &str) -> Result<()> {
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "uninstall",
            "app",
            "--device",
            udid,
            bundle_id,
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device uninstall app")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // Uninstalling a not-installed app is fine — target state is reached.
        if stderr.contains("not installed") || stderr.contains("could not be found") {
            debug!(udid, bundle_id, "App already not installed");
            return Ok(());
        }
        bail!("Failed to uninstall {bundle_id} from {udid}: {stderr}");
    }
    info!(udid, bundle_id, "App uninstalled from physical device");
    Ok(())
}

/// Pull an app's data container from a physical device to a local directory.
///
/// Uses `xcrun devicectl device copy from --domain-type appDataContainer`.
/// The destination directory will contain the container's children
/// (typically `Documents/`, `Library/`, `tmp/`).
#[instrument(skip(local_dest))]
pub async fn copy_app_container_from_device(
    udid: &str,
    bundle_id: &str,
    local_dest: &str,
) -> Result<()> {
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "copy",
            "from",
            "--device",
            udid,
            "--domain-type",
            "appDataContainer",
            "--domain-identifier",
            bundle_id,
            "--source",
            "/",
            "--destination",
            local_dest,
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device copy from")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to copy app container from {udid}: {stderr}");
    }
    Ok(())
}

/// Push local files back into an app's data container on a physical device.
///
/// Uses `xcrun devicectl device copy to --domain-type appDataContainer` with
/// one source entry per top-level child (`Documents/`, `Library/`, `tmp/`).
/// Passing `--remove-existing-content true` replaces the destination, so
/// stale files left by the previous state are cleared.
#[instrument(skip(local_sources))]
pub async fn copy_app_container_to_device(
    udid: &str,
    bundle_id: &str,
    local_sources: &[String],
) -> Result<()> {
    if local_sources.is_empty() {
        return Ok(());
    }
    let mut args: Vec<&str> = vec![
        "devicectl",
        "device",
        "copy",
        "to",
        "--device",
        udid,
        "--domain-type",
        "appDataContainer",
        "--domain-identifier",
        bundle_id,
        "--destination",
        "/",
        "--remove-existing-content",
        "true",
    ];
    for source in local_sources {
        args.push("--source");
        args.push(source.as_str());
    }
    let output = Command::new("xcrun")
        .args(&args)
        .output()
        .await
        .context("Failed to run xcrun devicectl device copy to")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to copy app container to {udid}: {stderr}");
    }
    Ok(())
}

/// Terminate a running process on a physical iOS device by PID.
#[allow(dead_code)]
#[instrument]
pub async fn terminate_process_on_device(udid: &str, pid: u32) -> Result<()> {
    let output = Command::new("xcrun")
        .args([
            "devicectl",
            "device",
            "process",
            "terminate",
            "--device",
            udid,
            "--pid",
            &pid.to_string(),
        ])
        .output()
        .await
        .context("Failed to run xcrun devicectl device process terminate")?;

    if !output.status.success() {
        // Terminating an already-gone process is not an error for Tapsmith's
        // purposes — it means the target state is already achieved.
        let stderr = String::from_utf8_lossy(&output.stderr);
        debug!(udid, pid, stderr = %stderr, "devicectl terminate returned non-zero (process may already be gone)");
    }
    Ok(())
}

/// Scratch JSON output path for devicectl commands — per-invocation with the
/// caller's purpose in the filename so multiple concurrent calls don't collide.
#[allow(dead_code)]
fn scratch_json_path(purpose: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tapsmith-devicectl-{}-{}-{}.json",
        purpose,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ))
}

/// Extract a human-readable hint from devicectl's JSON error output.
///
/// devicectl errors include nested `error.userInfo.NSLocalizedDescription`
/// fields that are almost always more useful than the bare stderr line.
#[allow(dead_code)]
fn extract_devicectl_error_hint(json_body: Option<&str>) -> Option<String> {
    let body = json_body?;
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    value
        .pointer("/error/userInfo/NSLocalizedDescription/string")
        .and_then(|v| v.as_str())
        .or_else(|| {
            value
                .pointer("/error/userInfo/NSLocalizedDescription")
                .and_then(|v| v.as_str())
        })
        .or_else(|| {
            value
                .pointer("/error/userInfo/NSLocalizedRecoverySuggestion/string")
                .and_then(|v| v.as_str())
        })
        .map(|s| s.to_string())
}

/// `simctl launch --terminate-running-process`: simctl stops a running
/// instance first and launches once it is gone, in one call (PILOT-976). The
/// daemon used to run `simctl terminate`, sleep a fixed 300 ms, then launch.
fn simctl_relaunch_args<'a>(udid: &'a str, bundle_id: &'a str) -> [&'a str; 5] {
    [
        "simctl",
        "launch",
        "--terminate-running-process",
        udid,
        bundle_id,
    ]
}

/// Launch a fresh process of an app on a simulator, terminating the running
/// one first if there is one.
#[instrument]
pub async fn relaunch_app(udid: &str, bundle_id: &str) -> Result<()> {
    let output = bounded_output(
        "simctl launch",
        Command::new("xcrun").args(simctl_relaunch_args(udid, bundle_id)),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to launch {bundle_id} on {udid}: {stderr}");
    }

    info!(udid, bundle_id, "App launched on simulator");
    Ok(())
}

/// Prepare simulator launchd environment for gRPC-Core clients (Firestore et
/// al.) under network capture (PILOT-245).
///
/// Firestore's gRPC-C++ stack embeds its root certificates and passes them
/// directly to SSL credentials, so `GRPC_DEFAULT_SSL_ROOTS_FILE_PATH` is not a
/// reliable way to make it trust the MITM CA. The proxy instead falls back to
/// end-to-end passthrough when an h2-capable client rejects the generated cert.
/// Keep the DNS resolver override, though: it prevents gRPC's in-process
/// c-ares resolver from sending UDP DNS through the TCP-only capture redirector.
#[cfg(target_os = "macos")]
pub async fn prepare_grpc_trust(udid: &str, _bundle_id: &str) {
    // Force gRPC-Core onto the platform `getaddrinfo` resolver instead of its
    // in-process c-ares resolver. c-ares sends DNS straight from the app
    // process, so the PID-based capture redirector claims those UDP packets and
    // drops them (TCP-only) → DNS times out (`-65568`) and Firestore never
    // connects. `getaddrinfo` resolves via mDNSResponder (a separate process,
    // not intercepted), the same path NSURLSession uses successfully.
    sim_setenv(udid, "GRPC_DNS_RESOLVER", "native").await;
}

/// Set an environment variable in the simulator's launchd (inherited by apps
/// launched afterward, including the XCUITest-agent-launched target app).
#[cfg(target_os = "macos")]
async fn sim_setenv(udid: &str, key: &str, value: &str) {
    match bounded_output(
        "simctl spawn launchctl setenv",
        Command::new("xcrun").args(["simctl", "spawn", udid, "launchctl", "setenv", key, value]),
        SIMCTL_TIMEOUT,
    )
    .await
    {
        Ok(o) if o.status.success() => debug!(key, value, "published env to simulator launchd"),
        Ok(o) => debug!(
            key,
            stderr = %String::from_utf8_lossy(&o.stderr),
            "launchctl setenv returned non-zero"
        ),
        Err(e) => debug!(key, error = %e, "failed to run launchctl setenv"),
    }
}

/// Terminate an app on a simulator.
#[instrument]
pub async fn terminate_app(udid: &str, bundle_id: &str) -> Result<()> {
    let output = bounded_output(
        "simctl terminate",
        Command::new("xcrun").args(["simctl", "terminate", udid, bundle_id]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        // Terminating an already-stopped app is not an error
        let stderr = String::from_utf8_lossy(&output.stderr);
        debug!(udid, bundle_id, stderr = %stderr, "simctl terminate returned non-zero (app may not be running)");
    }

    Ok(())
}

/// What a `simctl terminate` reported about the app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimTerminate {
    /// simctl stopped the app; it returns once launchd has reaped it.
    Terminated,
    /// The app was not running ("found nothing to terminate").
    NotRunning,
    /// Anything else: the app's state is unknown.
    Failed(String),
}

impl SimTerminate {
    /// Whether the app is known not to be running afterwards.
    pub fn app_is_stopped(&self) -> bool {
        matches!(self, Self::Terminated | Self::NotRunning)
    }
}

/// Read a `simctl terminate` result. simctl exits 0 once the app is gone,
/// and fails with ESRCH ("found nothing to terminate") when it was not
/// running; any other failure says nothing about the app.
fn classify_simctl_terminate(success: bool, stderr: &str) -> SimTerminate {
    if success {
        SimTerminate::Terminated
    } else if stderr.contains("found nothing to terminate") {
        SimTerminate::NotRunning
    } else {
        SimTerminate::Failed(stderr.trim().to_string())
    }
}

/// Terminate an app on a simulator and report what simctl said about it.
#[instrument]
pub async fn terminate_app_reporting(udid: &str, bundle_id: &str) -> SimTerminate {
    match bounded_output(
        "simctl terminate",
        Command::new("xcrun").args(["simctl", "terminate", udid, bundle_id]),
        SIMCTL_TIMEOUT,
    )
    .await
    {
        Ok(output) => classify_simctl_terminate(
            output.status.success(),
            &String::from_utf8_lossy(&output.stderr),
        ),
        Err(e) => SimTerminate::Failed(e.to_string()),
    }
}

/// Open a URL on a simulator (deep link).
#[allow(dead_code)]
#[instrument]
pub async fn open_url(udid: &str, url: &str) -> Result<()> {
    let output = bounded_output(
        "simctl openurl",
        Command::new("xcrun").args(["simctl", "openurl", udid, url]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to open URL on {udid}: {stderr}");
    }

    Ok(())
}

pub fn is_retryable_open_url_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("operation timed out")
        || lower.contains("nsposixerrordomain, code=60")
        || lower.contains("nsposixerrordomain code=60")
}

/// Grant a privacy permission on a simulator.
/// Service names: camera, photos, location, microphone, contacts, calendar, etc.
#[instrument]
pub async fn grant_permission(udid: &str, bundle_id: &str, service: &str) -> Result<()> {
    let output = bounded_output(
        "simctl privacy grant",
        Command::new("xcrun").args(["simctl", "privacy", udid, "grant", service, bundle_id]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to grant {service} permission for {bundle_id} on {udid}: {stderr}");
    }

    Ok(())
}

/// Deliver the APNs payload `payload_json` to `bundle_id` on a simulator, as
/// a push from Apple's push service would arrive (`simctl push`): to the
/// app's notification delegate while it is in front, as a notification (or a
/// background wake for `content-available`) otherwise.
#[instrument(skip(payload_json))]
pub async fn send_push(udid: &str, bundle_id: &str, payload_json: &str) -> Result<()> {
    let mut file = tempfile::Builder::new()
        .prefix("tapsmith-push-")
        .suffix(".apns")
        .tempfile()
        .context("Failed to create the push payload file")?;
    std::io::Write::write_all(&mut file, payload_json.as_bytes())
        .context("Failed to write the push payload file")?;
    let path = file.path().to_string_lossy().to_string();
    let output = bounded_output(
        "simctl push",
        Command::new("xcrun").args(["simctl", "push", udid, bundle_id, &path]),
        SIMCTL_TIMEOUT,
    )
    .await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("simctl push to {bundle_id} failed: {}", stderr.trim());
    }
    Ok(())
}

/// Reset every privacy (TCC) decision a simulator holds for `bundle_id` —
/// camera, photos, location, contacts and the rest — so the app asks again,
/// as it would after a fresh install.
#[instrument]
pub async fn reset_permissions(udid: &str, bundle_id: &str) -> Result<()> {
    let output = bounded_output(
        "simctl privacy reset",
        Command::new("xcrun").args(["simctl", "privacy", udid, "reset", "all", bundle_id]),
        SIMCTL_TIMEOUT,
    )
    .await?;
    if !output.status.success() {
        bail!(
            "simctl privacy reset exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

/// Revoke a privacy permission on a simulator.
#[instrument]
pub async fn revoke_permission(udid: &str, bundle_id: &str, service: &str) -> Result<()> {
    let output = bounded_output(
        "simctl privacy revoke",
        Command::new("xcrun").args(["simctl", "privacy", udid, "revoke", service, bundle_id]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to revoke {service} permission for {bundle_id} on {udid}: {stderr}");
    }

    Ok(())
}

/// Set the simulator appearance (light/dark mode).
#[instrument]
pub async fn set_appearance(udid: &str, mode: &str) -> Result<()> {
    let output = bounded_output(
        "simctl ui appearance",
        Command::new("xcrun").args(["simctl", "ui", udid, "appearance", mode]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to set appearance to {mode} on {udid}: {stderr}");
    }

    Ok(())
}

/// Get the simulator clipboard text via `simctl pbpaste`.
/// This avoids the iOS 16+ paste permission dialog that would be triggered
/// by reading UIPasteboard on-device.
#[instrument]
pub async fn get_clipboard(udid: &str) -> Result<String> {
    let output = bounded_output(
        "simctl pbpaste",
        Command::new("xcrun").args(["simctl", "pbpaste", udid]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to get clipboard on {udid}: {stderr}");
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Set the simulator clipboard text via `simctl pbcopy`.
/// This avoids the iOS 16+ paste permission dialog that would be triggered
/// by writing to UIPasteboard on-device.
#[instrument]
pub async fn set_clipboard(udid: &str, text: &str) -> Result<()> {
    let mut child = Command::new("xcrun")
        .args(["simctl", "pbcopy", udid])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("Failed to run xcrun simctl pbcopy")?;

    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        // Bound the write too: if pbcopy's pasteboard-sync service is wedged
        // and never reads stdin, text larger than the OS pipe buffer would
        // block here forever — before the bounded wait below is ever reached.
        tokio::time::timeout(SIMCTL_TIMEOUT, stdin.write_all(text.as_bytes()))
            .await
            .map_err(|_| {
                anyhow!(
                    "simctl pbcopy stdin write timed out after {}s (CoreSimulatorService may be wedged)",
                    SIMCTL_TIMEOUT.as_secs()
                )
            })??;
    }

    let output = tokio::time::timeout(SIMCTL_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            anyhow!(
                "simctl pbcopy timed out after {}s (CoreSimulatorService may be wedged)",
                SIMCTL_TIMEOUT.as_secs()
            )
        })??;
    if !output.status.success() {
        // pbcopy talks to the simulator's pasteboard-sync service, which is
        // known to wedge intermittently on CI — surface stderr so the failure
        // is diagnosable instead of a bare "Failed to set clipboard".
        bail!(
            "Failed to set clipboard on {udid}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    Ok(())
}

/// Get device logs from a simulator (equivalent to Android logcat).
#[allow(dead_code)]
#[instrument]
pub async fn get_logs(udid: &str, bundle_id: Option<&str>, since: Option<&str>) -> Result<String> {
    let mut args = vec!["simctl", "spawn", udid, "log", "show", "--style", "compact"];

    let predicate;
    if let Some(bid) = bundle_id {
        predicate = format!("subsystem == \"{}\"", bid);
        args.push("--predicate");
        args.push(&predicate);
    }

    if let Some(since_time) = since {
        args.push("--start");
        args.push(since_time);
    }

    let output = Command::new("xcrun")
        .args(&args)
        .output()
        .await
        .context("Failed to get simulator logs")?;

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Boot a simulator.
#[allow(dead_code)]
#[instrument]
pub async fn boot_simulator(udid: &str) -> Result<()> {
    // Boot returns once the device transitions to Booted (the OS keeps
    // loading asynchronously) — 120s covers a cold boot on a loaded host
    // without letting a wedged CoreSimulator hold the caller forever.
    let output = bounded_output(
        "simctl boot",
        Command::new("xcrun").args(["simctl", "boot", udid]),
        Duration::from_secs(120),
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // "Unable to boot device in current state: Booted" is not a real error
        if stderr.contains("Booted") {
            debug!(udid, "Simulator already booted");
            return Ok(());
        }
        bail!("Failed to boot simulator {udid}: {stderr}");
    }

    info!(udid, "Simulator booted");
    configure_simulator(udid).await;
    Ok(())
}

/// Apply test-friendly defaults to the simulator (password autofill off, the
/// keyboard's first-use intros marked as shown) so system sheets don't
/// interfere with tests.
///
/// **Caller's responsibility** to skip this for physical devices — invoking
/// it against a real device's UDID is wasted work (the simctl spawns will
/// fail) but won't cause data loss. `agent_launch::start_agent` runs it on
/// simulators only, alongside the agent's launch.
pub async fn configure_simulator(udid: &str) {
    let started = std::time::Instant::now();

    // Best-effort, but bounded: StartAgent waits for it, and an unbounded
    // `simctl spawn` against a wedged CoreSimulator was observed stalling
    // agent start past its whole 240s client deadline. The writes run
    // concurrently so the worst case is one bound rather than one per write,
    // and a write that fails or times out gets a second pass: under
    // CoreSimulator pressure these writes hit their bound and were silently
    // dropped, autofill stayed on, and the Keychain "Save Password?" sheet
    // then covered the first sign-in of the run (both failing iOS shard-5
    // runs of Sep 2026 show the timed-out writes in the daemon log).
    let mut pending = simulator_default_writes();
    let mut passes = 0;
    for pass in 1..=SIMULATOR_DEFAULTS_PASSES {
        passes = pass;
        let handles: Vec<_> = pending
            .drain(..)
            .map(|write| {
                let udid = udid.to_string();
                tokio::spawn(async move { (write, write.apply(&udid).await) })
            })
            .collect();
        for handle in handles {
            match handle.await {
                Ok((_, Ok(()))) => {}
                Ok((write, Err(e))) => {
                    warn!(udid, write = ?write, pass, error = %e, "writing a simulator default failed");
                    pending.push(write);
                }
                Err(e) => warn!(udid, pass, error = %e, "simulator defaults task panicked"),
            }
        }
        if pending.is_empty() {
            break;
        }
    }
    if pending.is_empty() {
        debug!(udid, "Configured simulator defaults for testing");
    }
    for write in &pending {
        warn!(udid, write = ?write, "{}", write.failure_consequence());
    }
    crate::timing::timing_log!(
        "kind=boot name=configure_simulator dur_ms={} ok={} passes={passes} failed={}",
        started.elapsed().as_millis(),
        pending.is_empty(),
        pending.len()
    );
}

/// Domains the "Save Password?" setting is written to. Apple has moved the
/// password autofill control across iOS versions and frameworks.
const AUTOFILL_DOMAINS: [&str; 4] = [
    "-g",                 // Global (pre-iOS 26)
    "com.apple.WebUI",    // WebKit credential UI (iOS 26+)
    "com.apple.Safari",   // Safari password autofill
    "com.apple.Password", // Passwords framework (iOS 26+)
];

/// Where the keyboard records which of its first-use intros it has shown
/// (verified on the iOS 26.5 and 27.2 simulators: showing the swipe-typing
/// intro writes `DidShowContinuousPathIntroduction` here).
const KEYBOARD_PREFERENCES_DOMAIN: &str = "com.apple.keyboard.preferences";

/// The keyboard's first-use intros, marked as already shown (PILOT-1226).
/// The first time a fresh simulator shows its keyboard, iOS can cover it with
/// one of these sheets — the swipe-typing intro ("Speed up your typing by
/// sliding your finger…"), or, with two keyboard languages, the multilingual
/// one ("Type English and Polish") — and every key typed until it is
/// dismissed is lost. The names are the TextInput preference keys present in
/// both the 26.5 and 27.2 runtimes; an unknown key is ignored by iOS. Only the
/// swipe-typing intro has been seen and confirmed suppressed (26.5 and 27.2,
/// English and Polish keyboards); the multilingual sheet did not appear in
/// that setup, so its keys (`Multilingual*Tip`) are the runtime's names, unverified.
const KEYBOARD_INTRO_KEYS: [&str; 8] = [
    "DidShowContinuousPathIntroduction",
    "DidShowGestureKeyboardIntroduction",
    "UIKeyboardDidShowInternationalInfoIntroduction",
    "KeyboardDidShowProductivityTutorial",
    "DidShowInlineCompletionEducationTip",
    "KeyboardDidShowGenmojiTip",
    "MultilingualKeyboardTip",
    "MultilingualSettingTip",
];

/// One test-friendly default [`configure_simulator`] writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SimulatorDefault {
    /// `AutoFillPasswords = NO` in this domain.
    DisableAutofill(&'static str),
    /// Every [`KEYBOARD_INTRO_KEYS`] entry set in
    /// [`KEYBOARD_PREFERENCES_DOMAIN`], in one spawn.
    KeyboardIntrosShown,
}

fn simulator_default_writes() -> Vec<SimulatorDefault> {
    AUTOFILL_DOMAINS
        .iter()
        .map(|domain| SimulatorDefault::DisableAutofill(domain))
        .chain(std::iter::once(SimulatorDefault::KeyboardIntrosShown))
        .collect()
}

impl SimulatorDefault {
    async fn apply(self, udid: &str) -> Result<()> {
        match self {
            Self::DisableAutofill(domain) => {
                simctl_defaults(udid, &["write", domain, "AutoFillPasswords", "-bool", "NO"]).await
            }
            Self::KeyboardIntrosShown => {
                // `defaults import` merges the file's keys into the domain
                // (verified on 26.5 and 27.2), so the user's own keyboard
                // settings stay, and eight keys cost one simctl spawn instead
                // of eight. The simulator reads the host path directly.
                let mut file = tempfile::Builder::new()
                    .prefix("tapsmith-keyboard-intros-")
                    .suffix(".plist")
                    .tempfile()
                    .context("creating the keyboard preferences file")?;
                std::io::Write::write_all(&mut file, &keyboard_intros_plist()?)
                    .context("writing the keyboard preferences file")?;
                let path = file.path().to_string_lossy().into_owned();
                simctl_defaults(udid, &["import", KEYBOARD_PREFERENCES_DOMAIN, &path]).await
            }
        }
    }

    fn failure_consequence(self) -> &'static str {
        match self {
            Self::DisableAutofill(_) => {
                "password autofill could not be disabled; the Keychain \"Save Password?\" sheet may appear after a sign-in"
            }
            Self::KeyboardIntrosShown => {
                "the keyboard's first-use intros could not be marked as shown; an intro sheet may cover the keyboard the first time it appears and swallow what is typed"
            }
        }
    }
}

/// [`KEYBOARD_INTRO_KEYS`] as an XML plist dictionary, every key `true`.
fn keyboard_intros_plist() -> Result<Vec<u8>> {
    let dict: plist::Dictionary = KEYBOARD_INTRO_KEYS
        .iter()
        .map(|key| (key.to_string(), plist::Value::Boolean(true)))
        .collect();
    let mut bytes = Vec::new();
    plist::Value::Dictionary(dict)
        .to_writer_xml(&mut bytes)
        .context("serialising the keyboard preferences")?;
    Ok(bytes)
}

/// Bound for one `simctl spawn defaults …`. Generous enough to survive
/// the 10-12s stalls seen on loaded CI runners, still far inside StartAgent's
/// client deadline even across both passes.
const SIMULATOR_DEFAULTS_TIMEOUT: Duration = Duration::from_secs(20);
const SIMULATOR_DEFAULTS_PASSES: u32 = 2;

async fn simctl_defaults(udid: &str, args: &[&str]) -> Result<()> {
    let output = bounded_output(
        "simctl spawn defaults",
        Command::new("xcrun")
            .args(["simctl", "spawn", udid, "defaults"])
            .args(args),
        SIMULATOR_DEFAULTS_TIMEOUT,
    )
    .await?;
    if !output.status.success() {
        return Err(anyhow!(
            "defaults {} exited with {}: {}",
            args.first().copied().unwrap_or_default(),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

/// Shutdown a simulator.
#[allow(dead_code)]
#[instrument]
pub async fn shutdown_simulator(udid: &str) -> Result<()> {
    let output = bounded_output(
        "simctl shutdown",
        Command::new("xcrun").args(["simctl", "shutdown", udid]),
        Duration::from_secs(60),
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        debug!(udid, stderr = %stderr, "simctl shutdown returned non-zero");
    }

    Ok(())
}

/// Whether `bundle_id` is installed on a simulator: `Ok(false)` when simctl
/// answered with a failure (the app is absent, or the simulator could not
/// look it up), an error when simctl could not be asked at all (it failed to
/// start or timed out) — which says nothing either way.
#[instrument]
pub async fn is_app_installed(udid: &str, bundle_id: &str) -> Result<bool> {
    let output = bounded_output(
        "simctl get_app_container",
        Command::new("xcrun").args(["simctl", "get_app_container", udid, bundle_id, "app"]),
        SIMCTL_TIMEOUT,
    )
    .await?;
    Ok(output.status.success())
}

/// The installed `.app` bundle's path on a simulator (`simctl
/// get_app_container … app`), as opposed to [`get_app_container`]'s data
/// container.
#[instrument]
pub async fn get_app_bundle_path(udid: &str, bundle_id: &str) -> Result<String> {
    let output = bounded_output(
        "simctl get_app_container",
        Command::new("xcrun").args(["simctl", "get_app_container", udid, bundle_id, "app"]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to get app bundle for {bundle_id} on {udid}: {stderr}");
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Get the app container path on a simulator.
#[instrument]
pub async fn get_app_container(udid: &str, bundle_id: &str) -> Result<String> {
    let output = bounded_output(
        "simctl get_app_container",
        Command::new("xcrun").args(["simctl", "get_app_container", udid, bundle_id, "data"]),
        SIMCTL_TIMEOUT,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to get app container for {bundle_id} on {udid}: {stderr}");
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Clear an app's data container by removing user data.
/// Clears Documents, tmp, and all of Library so that app-managed
/// persisted state is recreated fresh on next use.
/// Preserves the container structure itself, including the container
/// manager's own top-level files (see [`is_container_manager_file`]).
#[instrument]
pub async fn clear_container(container_path: &str) -> Result<()> {
    use std::path::Path;
    let container = Path::new(container_path);
    if !container.exists() {
        debug!("Container path does not exist: {container_path}");
        return Ok(());
    }

    // Clear all contents outside Library first, then clear all of Library.
    // This includes Documents, tmp, Library/Caches, Library/Application Support,
    // Library/Saved Application State, Library/WebKit, and Library/Preferences.
    let mut entries = tokio::fs::read_dir(container).await?;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        // Skip Library — we handle it separately below.
        if name_str == "Library" {
            continue;
        }
        if is_container_manager_file(&name_str) {
            continue;
        }
        if path.is_dir() {
            let _ = tokio::fs::remove_dir_all(&path).await;
            let _ = tokio::fs::create_dir_all(&path).await;
        } else {
            let _ = tokio::fs::remove_file(&path).await;
        }
    }
    // Clear all Library contents, including Preferences.
    let library = container.join("Library");
    if library.exists() {
        let mut lib_entries = tokio::fs::read_dir(&library).await?;
        while let Some(entry) = lib_entries.next_entry().await? {
            let path = entry.path();
            if path.is_dir() {
                let _ = tokio::fs::remove_dir_all(&path).await;
            } else {
                let _ = tokio::fs::remove_file(&path).await;
            }
        }
    }
    info!(container_path, "Cleared app data container");
    Ok(())
}

// ─── Simulator UserDefaults (cfprefsd) ───
//
// An app's `UserDefaults` live in plists under its container's
// `Library/Preferences`, but the app never touches those files: the
// simulator's `cfprefsd` daemon does, and keeps each domain in memory. It
// writes changes to disk seconds later and keeps serving the cached domain
// for a while after the app exits, without noticing the file being deleted
// or replaced under it. So a clear that only unlinks the plists is undone —
// the next launch reads the old values, and the pending write puts the file
// back — and a restore that only extracts them is masked by the cache. Every
// change to these domains therefore goes through `cfprefsd` itself, by
// addressing each domain by its plist path (`defaults <verb> <container>/
// Library/Preferences/<name>`), which is the domain the app sees.
// (Killing `cfprefsd` also drops the cache, but launchd throttles its
// respawn, so a clear within ~10 s of the previous one stalls the next
// launch for up to ~10 s.)

/// The `UserDefaults` domains an app's data container holds, each as the
/// plist path without its `.plist` extension (how `defaults` addresses a
/// domain by path): the app's own (`<bundle_id>`), which `cfprefsd` may hold
/// before its plist is written, and one per plist under
/// `Library/Preferences` (suites such as `UserDefaults(suiteName:)`).
///
/// None for a container that is gone (its app was uninstalled). `cfprefsd` can
/// still hold that app's values, and asking it about them, or writing out
/// what it answers, would create the directory again: a save or restore would
/// then succeed for an app that is not there.
pub async fn preference_domains(container: &str, bundle_id: &str) -> Vec<std::path::PathBuf> {
    if !std::path::Path::new(container).is_dir() {
        return Vec::new();
    }
    let dir = std::path::Path::new(container)
        .join("Library")
        .join("Preferences");
    let mut domains = vec![dir.join(bundle_id)];
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "plist") {
                let domain = path.with_extension("");
                if !domains.contains(&domain) {
                    domains.push(domain);
                }
            }
        }
    }
    domains
}

/// The plist file of a `UserDefaults` domain addressed by path: the path
/// plus `.plist`. Not `with_extension`, which would replace the last dotted
/// part of a domain name like `com.example.app` and name another domain's file.
fn domain_plist(domain: &std::path::Path) -> std::path::PathBuf {
    let mut path = domain.as_os_str().to_owned();
    path.push(".plist");
    path.into()
}

/// Run `defaults <args…>` inside the simulator, so it talks to the
/// simulator's `cfprefsd`. The slow way: used for what the simulator's
/// [`PreferencesHelpers`] helper could not do.
async fn simulator_defaults(
    xcrun: &std::path::Path,
    udid: &str,
    args: &[&str],
) -> Result<std::process::Output> {
    bounded_output(
        "simctl spawn defaults",
        Command::new(xcrun)
            .args(["simctl", "spawn", udid, "defaults"])
            .args(args),
        SIMCTL_TIMEOUT,
    )
    .await
}

/// Run `op` on every item at once (each may be one `simctl spawn`, most of
/// whose cost is waiting), and fail with the first error once all have
/// finished.
async fn run_all<T, F, Fut>(items: Vec<T>, op: F) -> Result<()>
where
    F: Fn(T) -> Fut,
    Fut: std::future::Future<Output = Result<()>> + Send + 'static,
{
    let mut tasks = tokio::task::JoinSet::new();
    for item in items {
        tasks.spawn(op(item));
    }
    let mut first_error = None;
    while let Some(joined) = tasks.join_next().await {
        let result = joined
            .map_err(|e| anyhow!("task failed: {e}"))
            .and_then(|r| r);
        if let Err(e) = result {
            first_error.get_or_insert(e);
        }
    }
    first_error.map_or(Ok(()), Err)
}

/// Whether `defaults` failed only because the domain holds nothing.
fn is_missing_domain_error(stderr: &str) -> bool {
    stderr.contains("not found") || stderr.contains("does not exist")
}

/// Empty every `UserDefaults` domain of the app whose data container is
/// `container`, through the simulator's `cfprefsd`, so neither its cache nor a
/// write it has not made yet brings the values back (see the module notes
/// above [`preference_domains`]). Run before the container's files are
/// deleted, with the app stopped. The domains are deleted in parallel.
pub async fn delete_app_preferences(udid: &str, container: &str, bundle_id: &str) -> Result<()> {
    delete_preferences(prefs_helper::shared(), udid, container, bundle_id).await
}

async fn delete_preferences(
    helpers: &'static PreferencesHelpers,
    udid: &str,
    container: &str,
    bundle_id: &str,
) -> Result<()> {
    let domains = preference_domains(container, bundle_id).await;
    let udid = udid.to_string();
    run_all(domains, |domain| {
        let udid = udid.clone();
        async move {
            let domain = domain.to_string_lossy();
            let failed = match helpers.delete(&udid, &domain).await {
                Ok(()) => return Ok(()),
                Err(e) => e,
            };
            debug!(%domain, error = %failed, "clearing UserDefaults through simctl");
            let output = simulator_defaults(&helpers.xcrun, &udid, &["delete", &domain]).await?;
            let stderr = String::from_utf8_lossy(&output.stderr);
            if output.status.success() {
                Ok(())
            } else if is_missing_domain_error(&stderr) {
                // `defaults` also says this of a domain `cfprefsd` could not
                // empty, and the helper refuses only one that holds values.
                match failed.downcast_ref::<prefs_helper::Refused>() {
                    Some(why) => Err(anyhow!("could not clear {domain}: {why}")),
                    None => Ok(()),
                }
            } else {
                Err(anyhow!(
                    "defaults delete {domain} exited with {}: {}",
                    output.status,
                    stderr.trim()
                ))
            }
        }
    })
    .await
}

/// Load the plists now under the container's `Library/Preferences` (just
/// extracted from an app-state archive) into the simulator's `cfprefsd`, so
/// the app reads them rather than what `cfprefsd` cached before the restore.
pub async fn import_app_preferences(udid: &str, container: &str, bundle_id: &str) -> Result<()> {
    import_preferences(prefs_helper::shared(), udid, container, bundle_id).await
}

async fn import_preferences(
    helpers: &'static PreferencesHelpers,
    udid: &str,
    container: &str,
    bundle_id: &str,
) -> Result<()> {
    let dir = std::path::Path::new(container)
        .join("Library")
        .join("Preferences");
    let own = domain_plist(&dir.join(bundle_id));
    let mut plists = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "plist") {
                plists.push(path);
            }
        }
    }
    let udid = udid.to_string();
    run_all(plists, |plist| {
        let udid = udid.clone();
        // `<bundle_id>.plist` is always the app's preferences: damaged, it
        // must fail the restore.
        let may_be_other_data = plist != own;
        async move {
            let is_other_data = may_be_other_data
                && tokio::fs::read(&plist)
                    .await
                    .is_ok_and(|bytes| !is_dictionary_plist(&bytes));
            let domain = plist.with_extension("");
            let domain = domain.to_string_lossy();
            let plist = plist.to_string_lossy();
            match helpers.import(&udid, &domain, &plist).await {
                Ok(()) => return Ok(()),
                Err(e) => debug!(%domain, error = %e, "loading UserDefaults through simctl"),
            }
            let output =
                simulator_defaults(&helpers.xcrun, &udid, &["import", &domain, &plist]).await?;
            if output.status.success() {
                Ok(())
            } else if is_other_data {
                // An app's own data kept in that folder, which `cfprefsd`
                // has no part in: the extract has already restored it.
                debug!(%domain, "not a UserDefaults plist; left as extracted");
                Ok(())
            } else {
                Err(anyhow!(
                    "defaults import {domain} exited with {}: {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                ))
            }
        }
    })
    .await
}

/// Write what the simulator's `cfprefsd` holds for each of the app's
/// `UserDefaults` domains to its plist, so an archive of the container has
/// the values the app last wrote, not the copy `cfprefsd` last flushed to
/// disk (seconds older). A domain that holds nothing is left as it is.
pub async fn write_back_app_preferences(
    udid: &str,
    container: &str,
    bundle_id: &str,
) -> Result<()> {
    write_back_preferences(prefs_helper::shared(), udid, container, bundle_id).await
}

async fn write_back_preferences(
    helpers: &'static PreferencesHelpers,
    udid: &str,
    container: &str,
    bundle_id: &str,
) -> Result<()> {
    let domains = preference_domains(container, bundle_id).await;
    let udid = udid.to_string();
    run_all(domains, |domain| {
        let udid = udid.clone();
        async move {
            // Read first: asked through the helper about a file that is not a
            // dictionary (an app's own data kept in that folder), `cfprefsd`
            // deletes the file. So one that cannot be read is left alone.
            let plist = domain_plist(&domain);
            let on_disk = match tokio::fs::read(&plist).await {
                Ok(contents) => Some(contents),
                Err(e) => match e.kind() {
                    std::io::ErrorKind::NotFound => None,
                    std::io::ErrorKind::IsADirectory => return Ok(()),
                    _ => {
                        return Err(e)
                            .with_context(|| format!("Failed to read {}", plist.display()))
                    }
                },
            };
            if on_disk.as_deref().is_some_and(|b| !is_dictionary_plist(b)) {
                return Ok(());
            }
            let Some(exported) = export_domain(helpers, &udid, &domain).await? else {
                return Ok(());
            };
            if !should_write_back_preferences(on_disk.as_deref(), &exported) {
                return Ok(());
            }
            if let Some(parent) = plist.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::write(&plist, &exported)
                .await
                .with_context(|| format!("Failed to write {}", plist.display()))
        }
    })
    .await
}

/// What the simulator's `cfprefsd` holds for `domain`, as an XML plist; `None`
/// when `defaults` says there is no such domain.
async fn export_domain(
    helpers: &PreferencesHelpers,
    udid: &str,
    domain: &std::path::Path,
) -> Result<Option<Vec<u8>>> {
    let domain = domain.to_string_lossy();
    match helpers.export(udid, &domain).await {
        Ok(exported) => return Ok(Some(exported)),
        Err(e) => debug!(%domain, error = %e, "reading UserDefaults through simctl"),
    }
    let output = simulator_defaults(&helpers.xcrun, udid, &["export", &domain, "-"]).await?;
    if output.status.success() {
        return Ok(Some(output.stdout));
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if is_missing_domain_error(&stderr) {
        return Ok(None);
    }
    bail!(
        "defaults export {domain} exited with {}: {}",
        output.status,
        stderr.trim()
    )
}

/// Whether a plist's contents are a dictionary, as every `UserDefaults`
/// domain's are.
fn is_dictionary_plist(contents: &[u8]) -> bool {
    matches!(
        plist::Value::from_reader(std::io::Cursor::new(contents)),
        Ok(plist::Value::Dictionary(_))
    )
}

/// Whether [`write_back_app_preferences`] should replace a domain's plist
/// (`on_disk`, `None` when there is none) with what `defaults export` (or the
/// helper, which answers the same) gave.
/// `export` succeeds with an empty dictionary for a path it cannot read as
/// preferences — a missing file, or a `.plist` that is not a dictionary (an
/// app's own array or data file kept in that folder) — so an empty export
/// only replaces a file that is itself a dictionary, and anything that is not
/// a dictionary is never overwritten.
fn should_write_back_preferences(on_disk: Option<&[u8]>, exported: &[u8]) -> bool {
    let exported_is_empty = match plist::Value::from_reader(std::io::Cursor::new(exported)) {
        Ok(plist::Value::Dictionary(dict)) => dict.is_empty(),
        _ => return false,
    };
    match on_disk {
        Some(bytes) => is_dictionary_plist(bytes),
        None => !exported_is_empty,
    }
}

/// Clear a simulator app's data container: its `UserDefaults` through
/// `cfprefsd` ([`delete_app_preferences`]), then the files
/// ([`clear_container`]). The app must not be running.
pub async fn clear_simulator_container(udid: &str, bundle_id: &str, container: &str) -> Result<()> {
    let preferences = delete_app_preferences(udid, container, bundle_id).await;
    let cleared = clear_container(container).await;
    preferences.context("Failed to clear the app's UserDefaults")?;
    cleared
}

/// Wipe a simulator app's data — the `ClearAppData` RPC's simulator steps,
/// which leave the app as a fresh install would find it: its `UserDefaults`
/// and data container (as [`clear_simulator_container`]), its privacy
/// permissions ([`reset_permissions`]), and (unless keychain state is
/// turned off) the simulator's device-global keychain, all at once, so
/// keychain-backed auth state (e.g. Firebase Auth) does not survive a full
/// clear and leave a half-signed-in app. The app must not be running.
/// Best-effort: each failure is logged and the rest still runs. Returns
/// whether every step succeeded.
pub async fn wipe_simulator_app_data(udid: &str, bundle_id: &str, container: &str) -> bool {
    let started = std::time::Instant::now();
    // The three steps touch separate state (the container, TCC, the
    // device-global keychain), so they run together.
    let (cleared, permissions, keychain) = tokio::join!(
        async {
            let preferences = delete_app_preferences(udid, container, bundle_id).await;
            let prefs_ms = started.elapsed().as_millis();
            let cleared = clear_container(container).await;
            (
                preferences,
                prefs_ms,
                cleared,
                started.elapsed().as_millis() - prefs_ms,
            )
        },
        async {
            let reset = reset_permissions(udid, bundle_id).await;
            (reset, started.elapsed().as_millis())
        },
        async {
            let keychain: Result<&str, String> = if keychain_state_disabled() {
                Ok("disabled")
            } else {
                match simulator_keychain_dir(container) {
                    Some(keychain_dir) => clear_keychain(udid, &keychain_dir)
                        .await
                        .map(|how| how.as_str())
                        .map_err(|e| e.to_string()),
                    None => Err(format!(
                        "could not derive the simulator keychain dir from {container}"
                    )),
                }
            };
            (keychain, started.elapsed().as_millis())
        },
    );
    let mut complete = true;
    let (preferences, prefs_ms, cleared, container_ms) = cleared;
    if let Err(e) = preferences {
        warn!(error = %e, "Failed to clear the app's UserDefaults through cfprefsd; it may read the values the clear deleted");
        complete = false;
    }
    if let Err(e) = cleared {
        warn!(error = %e, "Failed to clear app container, continuing anyway");
        complete = false;
    }
    let (permissions, permissions_ms) = permissions;
    if let Err(e) = permissions {
        warn!(error = %e, "Failed to reset the app's privacy permissions, continuing anyway");
        complete = false;
    }
    let (keychain, keychain_ms) = keychain;
    let keychain = keychain.unwrap_or_else(|e| {
        warn!(error = %e, "Failed to clear simulator keychain, continuing anyway");
        complete = false;
        "failed"
    });
    let total_ms = started.elapsed().as_millis();
    crate::timing::timing_log!(
        "kind=appstate name=clear dur_ms={total_ms} ok={complete} container_ms={container_ms} prefs_ms={prefs_ms} permissions_ms={permissions_ms} keychain={keychain} keychain_ms={keychain_ms}"
    );
    complete
}

/// Whether a top-level entry of a data container belongs to the simulator's
/// container manager rather than to the app — today exactly
/// `.com.apple.mobile_container_manager.metadata.plist`, the record that ties
/// the directory to its app. Deleting it orphans the container: a later boot
/// reaps the directory and the app gets a bare re-created one whose first
/// launch after every boot has no accessibility server, so XCUITest cannot see
/// the app (PILOT-462). A fresh install has it, so keeping it is what "clear
/// the app's data" means.
fn is_container_manager_file(name: &str) -> bool {
    name.starts_with(".com.apple.")
}

/// The container manager's own top-level files in a data container, read so
/// they can be put back after something else (an app-state archive) has been
/// extracted over the container. See [`put_back_container_manager_files`].
pub async fn read_container_manager_files(
    container_path: &str,
) -> Result<Vec<(std::path::PathBuf, Vec<u8>)>> {
    let mut files = Vec::new();
    let mut entries = tokio::fs::read_dir(container_path).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        if is_container_manager_file(&name.to_string_lossy()) && entry.path().is_file() {
            files.push((entry.path(), tokio::fs::read(entry.path()).await?));
        }
    }
    Ok(files)
}

/// Make the container's top-level container-manager files exactly `saved`
/// again: rewrite each saved file and remove any other `.com.apple.*` file
/// that appeared at the top level. An app-state archive is `tar -C <container> .`
/// of the *source* container, so it carries that container's
/// `.com.apple.mobile_container_manager.metadata.plist` (its own UUID); laid
/// over another simulator's container, or the same app after a reinstall, it
/// would replace this container's record with a foreign one — the same class
/// of damage [`clear_container`] avoids (PILOT-462).
pub async fn put_back_container_manager_files(
    container_path: &str,
    saved: &[(std::path::PathBuf, Vec<u8>)],
) -> Result<()> {
    // Write the container's own records back first, so a failure removing an
    // extra never leaves the foreign copy in place.
    for (path, bytes) in saved {
        tokio::fs::write(path, bytes).await?;
    }
    let mut entries = tokio::fs::read_dir(container_path).await?;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        if is_container_manager_file(&entry.file_name().to_string_lossy())
            && path.is_file()
            && !saved.iter().any(|(p, _)| p == &path)
        {
            tokio::fs::remove_file(&path).await?;
        }
    }
    Ok(())
}

/// Run `extract` (something that writes over the container, such as an
/// app-state `tar xzf`) and then put the container's own container-manager
/// files back as they were. If they cannot be read first, nothing is put back:
/// with no record of what was there, "put back" would delete the live metadata
/// plist — the very damage this guards against.
pub async fn keeping_container_manager_files<T>(
    container_path: &str,
    extract: impl std::future::Future<Output = T>,
) -> T {
    let saved = match read_container_manager_files(container_path).await {
        Ok(files) => Some(files),
        Err(e) => {
            warn!(container_path, error = %e, "Could not read container-manager files; leaving them to the extract");
            None
        }
    };
    let result = extract.await;
    if let Some(saved) = saved {
        if let Err(e) = put_back_container_manager_files(container_path, &saved).await {
            warn!(container_path, error = %e, "Could not put back container-manager files after extract");
        }
    }
    result
}

// ─── Simulator Keychain Helpers ───

/// File names making up the simulator's device-level keychain SQLite database.
/// The db is in WAL mode — the three files must be copied together as a set,
/// otherwise a stale `-wal` can replay old transactions over the restored db.
pub const SIM_KEYCHAIN_FILES: [&str; 3] = [
    "keychain-2-debug.db",
    "keychain-2-debug.db-wal",
    "keychain-2-debug.db-shm",
];

/// launchctl service target for the simulator's securityd. The same on the
/// iOS runtimes we've tested; `restart_securityd` falls back to discovery if
/// it ever drifts.
const SECURITYD_LABEL: &str = "system/com.apple.securityd";

/// Reserved archive member that carries keychain state inside app-state
/// archives. Dot-prefixed so an old daemon that extracts it into the app
/// container can't collide with real app data.
pub const KEYCHAIN_ARCHIVE_MEMBER: &str = ".tapsmith-keychain";

/// File in the simulator's keychain directory while a swap is under way: the
/// database on disk may not be the one securityd serves.
const KEYCHAIN_SWAP_MARKER: &str = ".tapsmith-keychain-swap";

/// Escape hatch: set `TAPSMITH_NO_KEYCHAIN_STATE=1` to disable all keychain
/// capture/restore/clear behavior on simulators.
pub fn keychain_state_disabled() -> bool {
    std::env::var("TAPSMITH_NO_KEYCHAIN_STATE").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// Derive the simulator's device-level keychain directory from an app data
/// container path:
/// `…/Devices/<UDID>/data/Containers/Data/Application/<UUID>` →
/// `…/Devices/<UDID>/data/Library/Keychains`.
///
/// Deriving from the container path (rather than hardcoding
/// `~/Library/Developer/CoreSimulator`) keeps this correct for custom
/// device-set locations (`simctl --set`).
pub fn simulator_keychain_dir(container_path: &str) -> Option<PathBuf> {
    // rfind: match the LAST occurrence, so a username or parent directory
    // that happens to contain "/data/Containers/" can't shadow the real
    // container segment closest to the path tail.
    let idx = container_path.rfind("/data/Containers/")?;
    let device_data_root = &container_path[..idx + "/data".len()];
    Some(PathBuf::from(device_data_root).join("Library/Keychains"))
}

/// Returns true when a `tar tzf` listing contains the reserved keychain
/// member. bsdtar prints members as `./.tapsmith-keychain/…`; tolerate the
/// un-prefixed form too.
pub fn archive_has_keychain_member(listing: &str) -> bool {
    listing.lines().any(|line| {
        let line = line.trim();
        let stripped = line.strip_prefix("./").unwrap_or(line);
        stripped == KEYCHAIN_ARCHIVE_MEMBER
            || stripped.starts_with(&format!("{KEYCHAIN_ARCHIVE_MEMBER}/"))
    })
}

/// Copy whichever of the keychain db files exist into `dest_dir` (created if
/// needed). Returns the number of files copied; 0 means there is no keychain
/// state to capture and the caller should skip the archive member entirely.
#[instrument(skip_all)]
pub async fn stage_keychain_files(
    keychain_dir: &std::path::Path,
    dest_dir: &std::path::Path,
) -> Result<usize> {
    tokio::fs::create_dir_all(dest_dir)
        .await
        .context("Failed to create keychain staging dir")?;
    let mut copied = 0;
    for name in SIM_KEYCHAIN_FILES {
        let src = keychain_dir.join(name);
        if tokio::fs::try_exists(&src).await.unwrap_or(false) {
            tokio::fs::copy(&src, dest_dir.join(name))
                .await
                .with_context(|| format!("Failed to copy keychain file {name}"))?;
            copied += 1;
        }
    }
    debug!(copied, "Staged simulator keychain files");
    Ok(copied)
}

/// Overwrite the simulator's keychain from `src_dir`: copy the db (plus
/// `-wal`/`-shm` when present in src, deleting stale ones in the destination
/// when absent), then restart securityd so it re-reads the swapped db.
#[instrument(skip_all, fields(udid))]
async fn swap_keychain_files(
    udid: &str,
    keychain_dir: &std::path::Path,
    src_dir: &std::path::Path,
) -> Result<()> {
    let db_src = src_dir.join(SIM_KEYCHAIN_FILES[0]);
    if !tokio::fs::try_exists(&db_src).await.unwrap_or(false) {
        bail!(
            "Keychain archive member is missing {} — archive may be corrupt",
            SIM_KEYCHAIN_FILES[0]
        );
    }
    tokio::fs::create_dir_all(keychain_dir)
        .await
        .context("Failed to create simulator keychain dir")?;

    // Replace each file atomically *while securityd is still running*. On Unix
    // a rename/unlink doesn't disturb an already-open fd, so the live securityd
    // keeps reading the old inode (a consistent old db) throughout — it can
    // never observe a half-written one. We copy into a `.tmp` sibling (securityd
    // ignores unknown filenames) then rename it into place. Only after all the
    // files are swapped does `restart_securityd` (`kickstart -k`) replace the
    // process, so the fresh securityd opens the new, complete set by name.
    // (Killing first would be worse: launchd respawns securityd almost
    // immediately and a respawn mid-swap could open a mismatched db/-wal pair.)
    //
    // Stage every file into a `.tmp` sibling first, and only rename them into
    // place once ALL copies have succeeded. If a copy fails partway, remove the
    // temps and abort with the live keychain untouched, so a failed restore can
    // never install a mismatched db/-wal/-shm set.
    let mut staged: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut stale: Vec<PathBuf> = Vec::new();
    for name in SIM_KEYCHAIN_FILES {
        let src = src_dir.join(name);
        let dest = keychain_dir.join(name);
        if tokio::fs::try_exists(&src).await.unwrap_or(false) {
            let tmp = keychain_dir.join(format!("{name}.tapsmith-tmp"));
            if let Err(e) = tokio::fs::copy(&src, &tmp).await {
                for (t, _) in &staged {
                    let _ = tokio::fs::remove_file(t).await;
                }
                return Err(e).with_context(|| format!("Failed to stage keychain file {name}"));
            }
            staged.push((tmp, dest));
        } else if tokio::fs::try_exists(&dest).await.unwrap_or(false) {
            // src lacks this file (e.g. no -wal/-shm) — drop the stale dest so
            // a leftover WAL can't replay old transactions over the restored db.
            stale.push(dest);
        }
    }
    // From the first rename until securityd has restarted, the files on disk
    // are not what securityd serves. The marker says so, and outlives a failed
    // restart (or this daemon), so the next restore does not take the files
    // for the live keychain and skip the restart (see `keychain_unchanged`).
    let marker = keychain_dir.join(KEYCHAIN_SWAP_MARKER);
    tokio::fs::write(&marker, b"")
        .await
        .context("Failed to mark the keychain swap as started")?;
    for (tmp, dest) in staged {
        tokio::fs::rename(&tmp, &dest)
            .await
            .with_context(|| format!("Failed to install keychain file {}", dest.display()))?;
    }
    for dest in stale {
        tokio::fs::remove_file(&dest)
            .await
            .with_context(|| format!("Failed to remove stale keychain file {}", dest.display()))?;
    }
    restart_securityd(udid).await?;
    if let Err(e) = tokio::fs::remove_file(&marker).await {
        // Only costs the next restore a swap it might not have needed.
        debug!(udid, error = %e, "Could not remove the keychain swap marker");
    }
    info!(udid, "Simulator keychain restored");
    Ok(())
}

/// How [`restore_keychain`] put an archived keychain back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeychainRestore {
    /// The archived keychain held no items, so the live one was cleared.
    Cleared(KeychainClear),
    /// The live keychain already held exactly the archived items, so it was
    /// left alone.
    Unchanged,
    /// The archived files were swapped in and securityd restarted.
    Swapped,
}

impl KeychainRestore {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cleared(clear) => clear.as_str(),
            Self::Unchanged => "unchanged",
            Self::Swapped => "swapped",
        }
    }
}

/// Make the simulator's keychain at `keychain_dir` hold what the archived
/// keychain files in `src_dir` hold. An archived keychain with no items
/// beyond a fresh keychain's own rows (an app that keeps its state outside
/// the keychain) is restored by clearing the live one, which needs no
/// securityd restart (see [`clear_keychain`]). One whose items the live
/// keychain already holds needs nothing (see [`keychain_unchanged`]).
/// Anything else, including a database that cannot be read, is swapped in.
#[instrument(skip_all, fields(udid))]
pub async fn restore_keychain(
    udid: &str,
    keychain_dir: &std::path::Path,
    src_dir: &std::path::Path,
) -> Result<KeychainRestore> {
    if keychain_items_to_clear(src_dir).await == Some(0) {
        return clear_keychain(udid, keychain_dir)
            .await
            .map(KeychainRestore::Cleared);
    }
    if keychain_unchanged(keychain_dir, src_dir).await {
        info!(udid, "Simulator keychain already holds the archived items");
        return Ok(KeychainRestore::Unchanged);
    }
    swap_keychain_files(udid, keychain_dir, src_dir).await?;
    Ok(KeychainRestore::Swapped)
}

/// The keychain tables whose rows decide what an app reads back: the four
/// item classes, and the class keys their contents are encrypted under.
const KEYCHAIN_COMPARED_TABLES: [&str; 5] = ["genp", "inet", "keys", "cert", "metadatakeys"];

/// Whether the simulator keychain at `live_dir` holds exactly the items of
/// the archived one at `archived_dir`, so that restoring it would change
/// nothing. A wrong `true` would leak one test's sign-in into the next, so
/// this is `true` only when every row of every compared table was read and
/// is the same in every column, whatever its access group. Anything it cannot
/// tell (no database, a schema it does not know, sqlite3 failing, a swap that
/// never got securityd restarted) is `false`.
///
/// Rows are compared rather than files, because securityd keeps rewriting the
/// `-wal` and `-shm` files. An item stored again never matches its archived
/// row, even with the same value: securityd encrypts it afresh.
async fn keychain_unchanged(live_dir: &std::path::Path, archived_dir: &std::path::Path) -> bool {
    match keychain_differences(live_dir, archived_dir).await {
        Ok(differences) if differences.is_empty() => {}
        Ok(differences) => {
            info!(differences = %differences.join(" "), "Simulator keychain differs from the archived one");
            return false;
        }
        Err(e) => {
            debug!(error = %e, "Could not compare the simulator keychain with the archived one");
            return false;
        }
    }
    // Looked for after the comparison, not before: if the rows read above came
    // from a swap running at the same time, its marker was written before them
    // and is gone only once securityd has restarted.
    match tokio::fs::try_exists(live_dir.join(KEYCHAIN_SWAP_MARKER)).await {
        Ok(false) => true,
        marked => {
            debug!(
                ?marked,
                "An earlier keychain swap did not finish; swapping again"
            );
            false
        }
    }
}

/// How the live keychain differs from the archived one, as `<table>=<rows>`
/// for each table with differing or repeated rows (`schema=<n>` for tables
/// declared differently). Empty when they hold the same.
///
/// One sqlite3 process reads both databases, read-only and in one
/// transaction. It is one more reader beside securityd: it sees what
/// securityd has committed to the WAL, and does not block its writes.
async fn keychain_differences(
    live_dir: &std::path::Path,
    archived_dir: &std::path::Path,
) -> Result<Vec<String>> {
    let live = read_only_sqlite_uri(&live_dir.join(SIM_KEYCHAIN_FILES[0]))?;
    let archived = read_only_sqlite_uri(&archived_dir.join(SIM_KEYCHAIN_FILES[0]))?;
    let output = bounded_output(
        "sqlite3 keychain comparison",
        Command::new("/usr/bin/sqlite3").args([
            "-readonly",
            "-bail",
            &live,
            &keychain_comparison_sql(&archived),
        ]),
        Duration::from_secs(5),
    )
    .await?;
    if !output.status.success() {
        bail!(
            "sqlite3 exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    parse_keychain_comparison(&String::from_utf8_lossy(&output.stdout))
}

/// A `file:` URI that opens the database at `path` read-only and never
/// creates it.
fn read_only_sqlite_uri(path: &std::path::Path) -> Result<String> {
    let mut uri = url::Url::from_file_path(path)
        .map_err(|()| anyhow!("{} is not an absolute path", path.display()))?;
    uri.set_query(Some("mode=ro"));
    Ok(uri.to_string())
}

/// SQL printing one `<name>|<count>` line for `schema` and then for each of
/// [`KEYCHAIN_COMPARED_TABLES`]: how many rows only one of the two databases
/// (`main` and the one at the URI `archived`) has, plus how many repeat another
/// row of the same database. `except` compares sets, so it cannot tell how
/// often a repeated row occurs: a table with any counts as differing.
fn keychain_comparison_sql(archived: &str) -> String {
    let differing = |name: &str, live: &str, archived: &str| {
        let repeated = |rows: &str| {
            format!(
                "(select count(*) from ({rows})) - (select count(*) from (select distinct * from ({rows})))"
            )
        };
        format!(
            "select '{name}', (select count(*) from ({live} except {archived})) \
             + (select count(*) from ({archived} except {live})) + {} + {};",
            repeated(live),
            repeated(archived)
        )
    };
    let tables = KEYCHAIN_COMPARED_TABLES
        .map(|table| format!("'{table}'"))
        .join(",");
    let schema = |db: &str| {
        format!(
            "select name, sql from {db}.sqlite_master where type = 'table' and name in ({tables})"
        )
    };
    let mut sql = format!(
        "attach '{}' as archived; begin;",
        archived.replace('\'', "''")
    );
    sql.push_str(&differing("schema", &schema("main"), &schema("archived")));
    for table in KEYCHAIN_COMPARED_TABLES {
        sql.push_str(&differing(
            table,
            &format!("select * from main.{table}"),
            &format!("select * from archived.{table}"),
        ));
    }
    sql.push_str("commit;");
    sql
}

/// The non-zero counts [`keychain_comparison_sql`] printed. An error unless
/// the output is exactly one count for each comparison.
fn parse_keychain_comparison(stdout: &str) -> Result<Vec<String>> {
    let mut lines = stdout.lines();
    let mut differences = Vec::new();
    for name in std::iter::once("schema").chain(KEYCHAIN_COMPARED_TABLES) {
        let count: u64 = lines
            .next()
            .and_then(|line| line.strip_prefix(name)?.strip_prefix('|')?.parse().ok())
            .ok_or_else(|| anyhow!("no row count for {name} in sqlite3's output: {stdout:?}"))?;
        if count > 0 {
            differences.push(format!("{name}={count}"));
        }
    }
    if let Some(extra) = lines.next() {
        bail!("unexpected sqlite3 output: {extra:?}");
    }
    Ok(differences)
}

/// How [`clear_keychain`] cleared the simulator keychain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeychainClear {
    /// It already held nothing beyond a fresh keychain's own rows.
    AlreadyClear,
    /// `simctl keychain reset`: securityd emptied it in place.
    Reset,
    /// The reset failed, so the db files were deleted and securityd
    /// restarted.
    Restarted,
}

impl KeychainClear {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AlreadyClear => "already_clear",
            Self::Reset => "reset",
            Self::Restarted => "restarted",
        }
    }
}

/// Empty the simulator's keychain. Device-global: clears keychain items for
/// every app on the simulator.
///
/// `simctl keychain reset` asks the running securityd to empty its keychain
/// (leaving the same two rows a newly created one holds, and the trust
/// store's root certificates untouched) in ~0.3 s. Restarting securityd
/// instead costs ~1 s, and up to ~10 s when its last start was under 10 s
/// ago: launchd throttles the respawn, and securityd is down meanwhile, so
/// anything the app launch needs from it waits too (PILOT-1069). The reset
/// path is only left when the reset itself fails.
#[instrument(skip_all, fields(udid))]
pub async fn clear_keychain(udid: &str, keychain_dir: &std::path::Path) -> Result<KeychainClear> {
    // A keychain that is exactly what a clear leaves — securityd's own two
    // rows and nothing else — needs nothing. Any other row, in any access
    // group (Apple's included), means something wrote to it since, so it is
    // cleared.
    if keychain_items_to_clear(keychain_dir).await == Some(0) {
        debug!(
            udid,
            "Simulator keychain is as a clear leaves it; nothing to clear"
        );
        return Ok(KeychainClear::AlreadyClear);
    }
    match reset_keychain(udid).await {
        Ok(()) => {
            info!(udid, "Simulator keychain cleared");
            return Ok(KeychainClear::Reset);
        }
        Err(e) => {
            warn!(udid, error = %e, "simctl keychain reset failed; deleting the keychain and restarting securityd instead");
        }
    }
    delete_keychain_and_restart_securityd(udid, keychain_dir).await?;
    Ok(KeychainClear::Restarted)
}

/// `simctl keychain <udid> reset`.
async fn reset_keychain(udid: &str) -> Result<()> {
    let output = bounded_output(
        "simctl keychain reset",
        Command::new("xcrun").args(["simctl", "keychain", udid, "reset"]),
        SIMCTL_TIMEOUT,
    )
    .await?;
    if !output.status.success() {
        bail!(
            "simctl keychain reset exited with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

/// Delete the simulator's keychain db files, then restart securityd so it
/// recreates a fresh, empty keychain.
async fn delete_keychain_and_restart_securityd(
    udid: &str,
    keychain_dir: &std::path::Path,
) -> Result<()> {
    // Unlink the db files *while securityd is still running*: its open fds keep
    // the old inodes alive (any final flush lands there and is discarded when
    // the process dies), so the delete can't race a respawn. Then restart so a
    // fresh securityd opens the db by name, finds nothing, and recreates an
    // empty keychain.
    //
    // The unlink and the restart run as one task of their own, so a caller
    // that is cancelled (a timeout, an aborted agent start) cannot stop
    // between them and leave securityd serving the deleted keychain — which
    // every later clear would then miss, finding no files to delete.
    let udid_owned = udid.to_string();
    let dir = keychain_dir.to_path_buf();
    tokio::spawn(async move {
        let udid = udid_owned.as_str();
        let mut removed = 0;
        for name in SIM_KEYCHAIN_FILES {
            let path = dir.join(name);
            if tokio::fs::try_exists(&path).await.unwrap_or(false) {
                tokio::fs::remove_file(&path)
                    .await
                    .with_context(|| format!("Failed to delete keychain file {name}"))?;
                removed += 1;
            }
        }
        if removed == 0 {
            // No database while securityd runs: an earlier clear unlinked it
            // and never got to the restart. securityd may still be serving
            // the deleted one, so restart it anyway.
            debug!(
                udid,
                "No simulator keychain files on disk; restarting securityd anyway"
            );
        }
        restart_securityd(udid).await?;
        info!(udid, "Simulator keychain cleared");
        Ok(())
    })
    .await
    .map_err(|e| anyhow!("keychain clear task failed: {e}"))?
}

/// How many items the simulator keychain at `keychain_dir` holds beyond the
/// two that securityd writes when it creates an empty keychain (one
/// `com.apple.security.securityd` password, one `com.apple.security.octagon`
/// internet password) — `Some(0)` means the keychain is exactly as a clear
/// leaves it — or `None` when that cannot be read (no database, a schema this
/// query does not know, sqlite3 failing): the caller then clears it as if it
/// held some. Every other item counts, whatever its access group: Apple's
/// own groups included, since an app run can leave rows there too (saved
/// passwords, CFNetwork credentials, a system service the app woke). Read-only.
async fn keychain_items_to_clear(keychain_dir: &std::path::Path) -> Option<u64> {
    let db = keychain_dir.join(SIM_KEYCHAIN_FILES[0]);
    if !tokio::fs::try_exists(&db).await.unwrap_or(false) {
        return None;
    }
    let uri = format!("file:{}?mode=ro", db.display());
    let output = bounded_output(
        "sqlite3 keychain items",
        Command::new("/usr/bin/sqlite3").args(["-readonly", &uri, KEYCHAIN_ITEMS_TO_CLEAR_QUERY]),
        Duration::from_secs(5),
    )
    .await
    .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_keychain_item_count(&String::from_utf8_lossy(&output.stdout))
}

/// Counts the keychain's items (passwords, internet passwords, keys,
/// certificates), less at most one row each of the two a freshly created
/// keychain holds.
const KEYCHAIN_ITEMS_TO_CLEAR_QUERY: &str = "select \
     (select count(*) from genp) + (select count(*) from inet) \
     + (select count(*) from keys) + (select count(*) from cert) \
     - min(1, (select count(*) from genp where agrp = 'com.apple.security.securityd')) \
     - min(1, (select count(*) from inet where agrp = 'com.apple.security.octagon'))";

/// sqlite3's answer to [`KEYCHAIN_ITEMS_TO_CLEAR_QUERY`]: one count, or `None`.
fn parse_keychain_item_count(stdout: &str) -> Option<u64> {
    stdout.trim().parse().ok()
}

/// Restart securityd inside the simulator so it re-reads the keychain db
/// from disk. securityd holds the db open; without this, file-level swaps
/// are ignored (or torn) until the daemon next reads it.
#[instrument]
pub async fn restart_securityd(udid: &str) -> Result<()> {
    const KNOWN_LABEL: &str = SECURITYD_LABEL;

    let kickstart = |label: String| async move {
        bounded_output(
            "simctl spawn launchctl kickstart",
            Command::new("xcrun").args([
                "simctl",
                "spawn",
                udid,
                "launchctl",
                "kickstart",
                "-k",
                &label,
            ]),
            SIMCTL_TIMEOUT,
        )
        .await
    };

    // Track the label actually kickstarted so the readiness probe below
    // queries the right one even when the label drifted.
    let mut active_label = KNOWN_LABEL.to_string();
    let output = kickstart(active_label.clone()).await?;
    if !output.status.success() {
        // Label drift across iOS runtimes: discover the actual securityd
        // label from launchctl and retry once.
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        let discovered = discover_securityd_label(udid).await;
        let Some(label) = discovered else {
            bail!("launchctl kickstart {KNOWN_LABEL} failed ({stderr}) and no securityd service found via launchctl print system");
        };
        // Use the discovered label as-is when it already carries a domain
        // (`user/501/...`); only bare labels need the default `system/` domain.
        active_label = if label.contains('/') {
            label
        } else {
            format!("system/{label}")
        };
        let retry = kickstart(active_label.clone()).await?;
        if !retry.status.success() {
            let retry_stderr = String::from_utf8_lossy(&retry.stderr);
            bail!("launchctl kickstart failed for both {KNOWN_LABEL} ({stderr}) and {active_label} ({retry_stderr})");
        }
    }

    // Wait for securityd to come back up before the app is relaunched, so
    // keychain reads don't race the restart. launchctl print exits non-zero
    // while the service is still respawning.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let probe = bounded_output(
            "simctl spawn launchctl print",
            Command::new("xcrun").args([
                "simctl",
                "spawn",
                udid,
                "launchctl",
                "print",
                &active_label,
            ]),
            Duration::from_secs(5),
        )
        .await;
        if let Ok(out) = probe {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if out.status.success() && stdout.contains("state = running") {
                break;
            }
        }
        if std::time::Instant::now() >= deadline {
            debug!(
                udid,
                "securityd did not report running within 5s; continuing"
            );
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    debug!(udid, "securityd restarted");
    Ok(())
}

/// Parse `launchctl print system` output for a securityd service label,
/// returning it *with* any domain prefix (e.g. `system/com.apple.securityd`
/// or `user/501/com.apple.securityd`) so the caller can target the right
/// domain. The label appears in different positions depending on the section
/// (`<pid> <status> com.apple.securityd` in the services list, or
/// `<domain>/com.apple.securityd = {` in an endpoints block), so scan every
/// token. Tokens that are absolute paths (e.g. the daemon's `.plist` path,
/// which also contains `com.apple.securityd`) start with `/` and are skipped.
async fn discover_securityd_label(udid: &str) -> Option<String> {
    let output = bounded_output(
        "simctl spawn launchctl print system",
        Command::new("xcrun").args(["simctl", "spawn", udid, "launchctl", "print", "system"]),
        SIMCTL_TIMEOUT,
    )
    .await
    .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_securityd_label(&stdout)
}

fn parse_securityd_label(listing: &str) -> Option<String> {
    listing
        .split_whitespace()
        .find(|token| token.contains("com.apple.securityd") && !token.starts_with('/'))
        .map(|token| {
            token
                .trim_matches(|c: char| {
                    !c.is_alphanumeric() && c != '.' && c != '-' && c != '_' && c != '/'
                })
                .to_string()
        })
}

// ─── Network Proxy Helpers ───

/// Install a CA certificate on the iOS simulator for MITM HTTPS interception.
///
/// Uses `xcrun simctl keychain` (Xcode 15+) to add a root certificate to the
/// simulator's trust store. This allows the MITM proxy to intercept HTTPS traffic.
/// `timeout` bounds the call (at most `SIMCTL_TIMEOUT`): the caller retries
/// within a budget of its own (`sim_ca_trust::ensure_trusted`).
#[instrument]
pub async fn install_ca_cert(udid: &str, ca_pem_path: &str, timeout: Duration) -> Result<()> {
    // This call talks to the simulator's securityd/trustd — the exact spot a
    // wedged CoreSimulator hangs (a single invocation was observed taking
    // ~10.5 minutes on CI, starving every StartNetworkCapture behind it).
    let output = bounded_output(
        "simctl keychain add-root-cert",
        Command::new("xcrun").args(["simctl", "keychain", udid, "add-root-cert", ca_pem_path]),
        timeout,
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("Failed to install CA cert on simulator {udid}: {stderr}");
    }

    info!(udid, "CA certificate installed on simulator");
    Ok(())
}

/// Clear app data by uninstalling and reinstalling.
#[allow(dead_code)]
#[instrument(skip(app_path))]
pub async fn clear_app_data(udid: &str, bundle_id: &str, app_path: Option<&str>) -> Result<()> {
    // Uninstall the app
    let output = bounded_output(
        "simctl uninstall",
        Command::new("xcrun").args(["simctl", "uninstall", udid, bundle_id]),
        Duration::from_secs(60),
    )
    .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        debug!(stderr = %stderr, "Uninstall may have failed (app might not be installed)");
    }

    // Reinstall if app path is provided
    if let Some(path) = app_path {
        install_app(udid, path).await?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyboard_intros_plist_marks_every_intro_as_shown() {
        let bytes = keyboard_intros_plist().expect("plist serialises");
        let value = plist::Value::from_reader_xml(bytes.as_slice()).expect("valid XML plist");
        let dict = value.as_dictionary().expect("top level is a dictionary");
        assert_eq!(dict.len(), KEYBOARD_INTRO_KEYS.len());
        for key in KEYBOARD_INTRO_KEYS {
            assert_eq!(
                dict.get(key).and_then(plist::Value::as_boolean),
                Some(true),
                "{key}"
            );
        }
        // The swipe-typing intro is the one seen blocking type() on a fresh
        // 26.5 simulator: iOS records it under this key once shown.
        assert!(KEYBOARD_INTRO_KEYS.contains(&"DidShowContinuousPathIntroduction"));
    }

    #[test]
    fn simulator_defaults_cover_autofill_and_keyboard_intros() {
        let writes = simulator_default_writes();
        for domain in AUTOFILL_DOMAINS {
            assert!(writes.contains(&SimulatorDefault::DisableAutofill(domain)));
        }
        assert!(writes.contains(&SimulatorDefault::KeyboardIntrosShown));
    }

    #[test]
    fn simctl_terminate_result_says_whether_the_app_is_stopped() {
        assert_eq!(
            classify_simctl_terminate(true, ""),
            SimTerminate::Terminated
        );
        // Real stderr from Xcode 27 for an app that is not running (exit 3).
        let not_running = "An error was encountered processing the command \
            (domain=NSPOSIXErrorDomain, code=3):\nSimulator device failed to terminate \
            dev.tapsmith.testapp.\nfound nothing to terminate\n";
        assert_eq!(
            classify_simctl_terminate(false, not_running),
            SimTerminate::NotRunning
        );
        let failed =
            classify_simctl_terminate(false, "Unable to lookup in current state: Shutdown\n");
        assert_eq!(
            failed,
            SimTerminate::Failed("Unable to lookup in current state: Shutdown".to_string())
        );
        assert!(SimTerminate::Terminated.app_is_stopped());
        assert!(SimTerminate::NotRunning.app_is_stopped());
        assert!(!failed.app_is_stopped());
    }

    #[test]
    fn simctl_relaunch_terminates_the_running_process_in_the_same_call() {
        assert_eq!(
            simctl_relaunch_args("UDID", "com.example"),
            [
                "simctl",
                "launch",
                "--terminate-running-process",
                "UDID",
                "com.example"
            ]
        );
    }

    #[test]
    fn keychain_dir_derived_from_standard_container_path() {
        let container = "/Users/sam/Library/Developer/CoreSimulator/Devices/ABC-123/data/Containers/Data/Application/DEF-456";
        assert_eq!(
            simulator_keychain_dir(container),
            Some(PathBuf::from(
                "/Users/sam/Library/Developer/CoreSimulator/Devices/ABC-123/data/Library/Keychains"
            ))
        );
    }

    #[test]
    fn keychain_dir_derived_from_custom_device_set() {
        let container = "/tmp/custom-set/Devices/ABC-123/data/Containers/Data/Application/DEF-456";
        assert_eq!(
            simulator_keychain_dir(container),
            Some(PathBuf::from(
                "/tmp/custom-set/Devices/ABC-123/data/Library/Keychains"
            ))
        );
    }

    #[test]
    fn keychain_dir_rejects_unrecognized_path() {
        assert_eq!(simulator_keychain_dir("/some/random/path"), None);
        assert_eq!(simulator_keychain_dir(""), None);
    }

    #[test]
    fn keychain_item_count_parses_one_number_only() {
        assert_eq!(parse_keychain_item_count("0\n"), Some(0));
        assert_eq!(parse_keychain_item_count("3"), Some(3));
        assert_eq!(parse_keychain_item_count(""), None);
        assert_eq!(
            parse_keychain_item_count("Error: no such table: genp"),
            None
        );
    }

    /// A keychain database with the four item tables, holding `items`
    /// (table, access group).
    #[cfg(target_os = "macos")]
    fn keychain_db(items: &[(&str, Option<&str>)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mut sql = String::from(
            "create table genp(agrp text); create table inet(agrp text); \
             create table keys(agrp text); create table cert(agrp text);",
        );
        for (table, agrp) in items {
            match agrp {
                Some(g) => sql.push_str(&format!("insert into {table} values('{g}');")),
                None => sql.push_str(&format!("insert into {table} values(null);")),
            }
        }
        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg(dir.path().join(SIM_KEYCHAIN_FILES[0]))
            .arg(sql)
            .status()
            .unwrap();
        assert!(status.success());
        dir
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_freshly_created_keychain_holds_nothing_to_clear() {
        // Exactly what securityd writes when it creates an empty keychain
        // (seen on every simulator right after a clear): one securityd row
        // and one octagon row.
        let dir = keychain_db(&[
            ("genp", Some("com.apple.security.securityd")),
            ("inet", Some("com.apple.security.octagon")),
        ]);
        assert_eq!(keychain_items_to_clear(dir.path()).await, Some(0));
        let empty = keychain_db(&[]);
        assert_eq!(keychain_items_to_clear(empty.path()).await, Some(0));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn every_item_a_fresh_keychain_lacks_is_counted_whatever_its_group() {
        // Apple's own groups too: an app run can leave rows under them
        // (saved passwords, CFNetwork credentials, services the app woke),
        // and the bare `apple` / `ichat` groups unentitled processes use.
        for (table, agrp) in [
            ("genp", "com.apple.findmy.findmylocated"),
            ("genp", "com.apple.cfnetwork"),
            ("inet", "com.apple.password-manager"),
            ("genp", "apple"),
            ("keys", "ichat"),
            ("cert", "com.apple.security.sos"),
        ] {
            let dir = keychain_db(&[
                ("genp", Some("com.apple.security.securityd")),
                ("inet", Some("com.apple.security.octagon")),
                (table, Some(agrp)),
            ]);
            assert_eq!(
                keychain_items_to_clear(dir.path()).await,
                Some(1),
                "{table} {agrp}"
            );
        }
        // A second row in a fresh keychain's own groups is not fresh either.
        let dir = keychain_db(&[
            ("genp", Some("com.apple.security.securityd")),
            ("genp", Some("com.apple.security.securityd")),
            ("inet", Some("com.apple.security.octagon")),
        ]);
        assert_eq!(keychain_items_to_clear(dir.path()).await, Some(1));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_apps_keychain_items_are_counted_in_every_table() {
        let dir = keychain_db(&[
            ("genp", Some("com.apple.security.securityd")),
            ("genp", Some("ABCDE12345.dev.tapsmith.testapp")),
            ("inet", Some("dev.tapsmith.testapp")),
            ("keys", Some("ABCDE12345.com.example.shared")),
            ("cert", None),
        ]);
        assert_eq!(keychain_items_to_clear(dir.path()).await, Some(4));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_unreadable_keychain_is_not_taken_for_an_empty_one() {
        // No database at all, and one whose schema the query does not know.
        let missing = tempfile::tempdir().unwrap();
        assert_eq!(keychain_items_to_clear(missing.path()).await, None);
        let other = tempfile::tempdir().unwrap();
        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg(other.path().join(SIM_KEYCHAIN_FILES[0]))
            .arg("create table items(x text);")
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(keychain_items_to_clear(other.path()).await, None);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn restoring_a_keychain_with_no_items_is_a_clear_not_a_swap() {
        // An archive saved with nothing in the keychain (an app that keeps
        // its state outside it): restoring it onto a keychain that is
        // already as a clear leaves it changes nothing — no files are
        // swapped and securityd is not restarted (the bogus udid would fail
        // any simctl call).
        let src = keychain_db(&[
            ("genp", Some("com.apple.security.securityd")),
            ("inet", Some("com.apple.security.octagon")),
        ]);
        let live = keychain_db(&[("genp", Some("com.apple.security.securityd"))]);
        let live_db = live.path().join(SIM_KEYCHAIN_FILES[0]);
        let before = std::fs::read(&live_db).unwrap();
        let outcome = restore_keychain("not-a-udid", live.path(), src.path())
            .await
            .unwrap();
        assert_eq!(
            outcome,
            KeychainRestore::Cleared(KeychainClear::AlreadyClear)
        );
        assert_eq!(std::fs::read(&live_db).unwrap(), before);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_keychain_holding_items_is_swapped_in() {
        // An item beyond a fresh keychain's own rows, or a database the
        // count query cannot read, is swapped in: the files land in the
        // live dir before securityd is restarted (which fails here).
        for src in [
            keychain_db(&[("genp", Some("ABCDE12345.dev.tapsmith.testapp"))]),
            {
                let other = tempfile::tempdir().unwrap();
                std::fs::write(other.path().join(SIM_KEYCHAIN_FILES[0]), b"not sqlite").unwrap();
                other
            },
        ] {
            let live = keychain_db(&[]);
            let result = restore_keychain("not-a-udid", live.path(), src.path()).await;
            assert!(
                result.is_err(),
                "securityd restart on a bogus udid must fail"
            );
            assert_eq!(
                std::fs::read(live.path().join(SIM_KEYCHAIN_FILES[0])).unwrap(),
                std::fs::read(src.path().join(SIM_KEYCHAIN_FILES[0])).unwrap(),
            );
        }
    }

    /// Runs `sql` on the keychain database in `dir`, creating it if needed.
    #[cfg(target_os = "macos")]
    fn keychain_sql(dir: &std::path::Path, sql: &str) {
        let status = std::process::Command::new("/usr/bin/sqlite3")
            .arg("-bail")
            .arg(dir.join(SIM_KEYCHAIN_FILES[0]))
            .arg(sql)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "{sql}");
    }

    /// A signed-in app's item beside a system one, in the shape of the real
    /// tables: `data` is the item's encrypted value, `metadatakeys` the class
    /// keys it is encrypted under.
    #[cfg(target_os = "macos")]
    const SIGNED_IN_KEYCHAIN: &str = "pragma journal_mode=wal; \
        create table genp(rowid integer primary key autoincrement, mdat real, acct blob, data blob, agrp text not null, tomb integer); \
        create table inet(rowid integer primary key autoincrement, mdat real, srvr blob, data blob, agrp text not null); \
        create table keys(rowid integer primary key autoincrement, klbl blob, data blob, agrp text not null); \
        create table cert(rowid integer primary key autoincrement, subj blob, data blob, agrp text not null); \
        create table metadatakeys(keyclass text not null, actualKeyclass text, data blob, unique(keyclass)); \
        insert into metadatakeys values('6', '6', x'0a0b'); \
        insert into genp values(1, 10.5, x'01', x'aa', 'com.apple.security.securityd', 0); \
        insert into genp values(2, 11.5, x'02', x'bb00cc', 'TEAM.dev.tapsmith.testapp', 0); \
        insert into inet values(1, 10.5, x'03', null, 'com.apple.security.octagon'); \
        insert into keys values(1, x'04', x'dd', 'ichat'); \
        insert into cert values(1, x'05', x'ee', 'TEAM.dev.tapsmith.testapp');";

    /// The live keychain directory and an archive staged from it, as
    /// `saveAppState` stages one.
    #[cfg(target_os = "macos")]
    async fn live_and_archived_keychain() -> (tempfile::TempDir, tempfile::TempDir) {
        let live = tempfile::tempdir().unwrap();
        keychain_sql(live.path(), SIGNED_IN_KEYCHAIN);
        let archived = tempfile::tempdir().unwrap();
        stage_keychain_files(live.path(), archived.path())
            .await
            .unwrap();
        (live, archived)
    }

    /// Restores `archived` onto `live` with a udid no simulator has: a swap
    /// installs the files, then fails to restart securityd.
    #[cfg(target_os = "macos")]
    async fn assert_swapped(live: &std::path::Path, archived: &std::path::Path, why: &str) {
        let result = restore_keychain("not-a-udid", live, archived).await;
        assert!(result.is_err(), "{why}: expected a swap, got {result:?}");
        assert_eq!(
            std::fs::read(live.join(SIM_KEYCHAIN_FILES[0])).unwrap(),
            std::fs::read(archived.join(SIM_KEYCHAIN_FILES[0])).unwrap(),
            "{why}"
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn restoring_the_items_already_in_place_leaves_the_keychain_alone() {
        let (live, archived) = live_and_archived_keychain().await;
        // The files differ (as they do seconds after any save) while the
        // items do not.
        keychain_sql(
            live.path(),
            "create table ckstate(x); insert into ckstate values(1);",
        );
        let db = live.path().join(SIM_KEYCHAIN_FILES[0]);
        let before = std::fs::read(&db).unwrap();
        assert_ne!(
            before,
            std::fs::read(archived.path().join(SIM_KEYCHAIN_FILES[0])).unwrap()
        );
        let outcome = restore_keychain("not-a-udid", live.path(), archived.path())
            .await
            .unwrap();
        assert_eq!(outcome, KeychainRestore::Unchanged);
        assert_eq!(outcome.as_str(), "unchanged");
        assert_eq!(std::fs::read(&db).unwrap(), before);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn any_difference_in_the_items_is_found() {
        // Compared directly: a swap per case would run simctl each time.
        for (why, sql, expected) in [
            (
                "item added",
                "insert into genp values(3, 12.5, x'09', x'ff', 'TEAM.dev.tapsmith.testapp', 0)",
                "genp=1",
            ),
            (
                "same key, new value",
                "update genp set data = x'bb00cd' where rowid = 2",
                "genp=2",
            ),
            (
                "item rewritten at a later time",
                "update genp set mdat = 11.6 where rowid = 2",
                "genp=2",
            ),
            ("item deleted", "delete from genp where rowid = 2", "genp=1"),
            (
                "item deleted and stored again",
                "delete from cert; insert into cert values(2, x'05', x'ee', 'TEAM.dev.tapsmith.testapp')",
                "cert=2",
            ),
            (
                "tombstone",
                "update genp set tomb = 1 where rowid = 2",
                "genp=2",
            ),
            ("internet password", "update inet set data = x'01'", "inet=2"),
            ("key", "delete from keys", "keys=1"),
            ("certificate", "update cert set data = null", "cert=2"),
            (
                "system item",
                "insert into genp values(3, 12.5, x'09', x'ff', 'com.apple.cfnetwork', 0)",
                "genp=1",
            ),
            (
                "class key",
                "update metadatakeys set data = x'0a0c'",
                "metadatakeys=2",
            ),
            (
                "same columns, declared differently",
                "drop table keys; create table keys(rowid integer primary key, klbl blob, data blob, agrp text); insert into keys values(1, x'04', x'dd', 'ichat')",
                "schema=2",
            ),
        ] {
            let (live, archived) = live_and_archived_keychain().await;
            keychain_sql(live.path(), sql);
            assert_eq!(
                keychain_differences(live.path(), archived.path())
                    .await
                    .unwrap(),
                [expected],
                "{why}"
            );
            assert!(
                !keychain_unchanged(live.path(), archived.path()).await,
                "{why}"
            );
        }

        // A table with another number of columns cannot be compared at all.
        let (live, archived) = live_and_archived_keychain().await;
        keychain_sql(live.path(), "alter table genp add column pcss integer");
        assert!(keychain_differences(live.path(), archived.path())
            .await
            .is_err());
        assert!(!keychain_unchanged(live.path(), archived.path()).await);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn duplicate_rows_are_never_taken_for_unchanged() {
        // No known keychain schema allows two identical rows. One that did
        // would hide them from a comparison of sets.
        let schema = KEYCHAIN_COMPARED_TABLES
            .map(|table| format!("create table {table}(agrp text, data blob);"))
            .concat();
        let keychain = |rows: &str| {
            let dir = tempfile::tempdir().unwrap();
            keychain_sql(
                dir.path(),
                &format!("{schema} insert into genp values {rows};"),
            );
            dir
        };
        let (a, b) = ("('app', x'aa')", "('app', x'bb')");
        for (live_rows, archived_rows, expected) in [
            (format!("{a}, {a}"), a.to_string(), "genp=1"),
            (a.to_string(), format!("{a}, {a}"), "genp=1"),
            // The same number of rows on both sides.
            (format!("{a}, {a}, {b}"), format!("{a}, {b}, {b}"), "genp=2"),
        ] {
            let (live, archived) = (keychain(&live_rows), keychain(&archived_rows));
            assert_eq!(
                keychain_differences(live.path(), archived.path())
                    .await
                    .unwrap(),
                [expected],
                "{live_rows} / {archived_rows}"
            );
            assert!(!keychain_unchanged(live.path(), archived.path()).await);
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn an_item_still_only_in_the_live_wal_is_seen() {
        use std::io::Write;
        // securityd holds the database open, so what it committed last is in
        // the WAL and not in the db file.
        let (live, archived) = live_and_archived_keychain().await;
        let db = live.path().join(SIM_KEYCHAIN_FILES[0]);
        let before = std::fs::read(&db).unwrap();
        let mut securityd = std::process::Command::new("/usr/bin/sqlite3")
            .arg(&db)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = securityd.stdin.take().unwrap();
        writeln!(
            stdin,
            "pragma wal_autocheckpoint=0; update genp set data = x'99' where rowid = 2; select 'done';"
        )
        .unwrap();
        let mut lines =
            std::io::BufRead::lines(std::io::BufReader::new(securityd.stdout.take().unwrap()));
        assert!(lines.any(|line| line.unwrap() == "done"));
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert_eq!(
            keychain_differences(live.path(), archived.path())
                .await
                .unwrap(),
            ["genp=2"]
        );
        assert_swapped(live.path(), archived.path(), "item in the WAL").await;
        drop(stdin);
        securityd.wait().unwrap();
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_keychain_that_cannot_be_compared_is_swapped() {
        let (live, archived) = live_and_archived_keychain().await;
        for name in SIM_KEYCHAIN_FILES {
            let _ = std::fs::remove_file(live.path().join(name));
        }
        assert_swapped(live.path(), archived.path(), "no live database").await;

        let (live, archived) = live_and_archived_keychain().await;
        std::fs::write(live.path().join(SIM_KEYCHAIN_FILES[0]), b"not sqlite").unwrap();
        assert_swapped(live.path(), archived.path(), "corrupt live database").await;

        // The same unknown schema on both sides: equal, but not a keychain
        // whose items this comparison knows how to find.
        let live = tempfile::tempdir().unwrap();
        keychain_sql(
            live.path(),
            "create table items(x); insert into items values(1)",
        );
        let archived = tempfile::tempdir().unwrap();
        stage_keychain_files(live.path(), archived.path())
            .await
            .unwrap();
        assert_swapped(live.path(), archived.path(), "unknown schema").await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn a_swap_whose_securityd_restart_failed_is_not_taken_for_unchanged() {
        // The first swap leaves the archived items on disk while securityd
        // (never restarted) still serves the old ones: the next restore must
        // swap and restart again although the files now match.
        let (live, archived) = live_and_archived_keychain().await;
        keychain_sql(live.path(), "delete from genp where rowid = 2");
        assert_swapped(live.path(), archived.path(), "first restore").await;
        assert_swapped(live.path(), archived.path(), "retry").await;
    }

    #[test]
    fn a_keychain_comparison_needs_every_count() {
        let all_equal = "schema|0\ngenp|0\ninet|0\nkeys|0\ncert|0\nmetadatakeys|0\n";
        assert!(parse_keychain_comparison(all_equal).unwrap().is_empty());
        assert_eq!(
            parse_keychain_comparison(
                &all_equal
                    .replace("genp|0", "genp|2")
                    .replace("cert|0", "cert|1")
            )
            .unwrap(),
            ["genp=2", "cert=1"]
        );
        for incomplete in [
            String::new(),
            all_equal.replace("metadatakeys|0\n", ""),
            all_equal.replace("keys|0\ncert", "cert"),
            all_equal.replace("genp|0", "genp|"),
            format!("{all_equal}Error: disk I/O error\n"),
        ] {
            assert!(
                parse_keychain_comparison(&incomplete).is_err(),
                "{incomplete:?}"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn keychain_paths_with_special_characters_are_compared() {
        let (live, archived) = live_and_archived_keychain().await;
        let odd = tempfile::tempdir().unwrap();
        let live_odd = odd.path().join("Sam's 100% ?a=b #1");
        let archived_odd = odd.path().join("it's & \"archived\" %41");
        std::fs::rename(live.path(), &live_odd).unwrap();
        std::fs::rename(archived.path(), &archived_odd).unwrap();
        let outcome = restore_keychain("not-a-udid", &live_odd, &archived_odd)
            .await
            .unwrap();
        assert_eq!(outcome, KeychainRestore::Unchanged);
    }

    #[test]
    fn keychain_member_detected_in_tar_listing() {
        let listing =
            "./\n./Documents/\n./.tapsmith-keychain/\n./.tapsmith-keychain/keychain-2-debug.db\n";
        assert!(archive_has_keychain_member(listing));
        // bsdtar sometimes omits the ./ prefix
        let listing = ".tapsmith-keychain/keychain-2-debug.db\n";
        assert!(archive_has_keychain_member(listing));
    }

    #[test]
    fn securityd_label_parsed_from_various_formats() {
        // Services-list format: <pid> <status> <label> (no domain prefix)
        assert_eq!(
            parse_securityd_label("\t58242\t0\tcom.apple.securityd\n"),
            Some("com.apple.securityd".to_string())
        );
        // Endpoints-block format: <domain>/<label> = { — prefix preserved
        assert_eq!(
            parse_securityd_label("    system/com.apple.securityd = {\n"),
            Some("system/com.apple.securityd".to_string())
        );
        // user domain prefix preserved (so restart targets the right domain)
        assert_eq!(
            parse_securityd_label("user/501/com.apple.securityd = {"),
            Some("user/501/com.apple.securityd".to_string())
        );
        // Absolute paths that merely contain the label (e.g. the .plist path)
        // must not be mistaken for the service target.
        assert_eq!(
            parse_securityd_label(
                "\tpath = /System/Library/LaunchDaemons/com.apple.securityd.plist\n"
            ),
            None
        );
        assert_eq!(parse_securityd_label("no match here\n"), None);
    }

    #[test]
    fn keychain_dir_uses_last_data_containers_segment() {
        // A parent dir containing the marker must not shadow the real one.
        let container = "/Users/data/Containers/x/Developer/CoreSimulator/Devices/UDID/data/Containers/Data/Application/APP";
        assert_eq!(
            simulator_keychain_dir(container),
            Some(PathBuf::from(
                "/Users/data/Containers/x/Developer/CoreSimulator/Devices/UDID/data/Library/Keychains"
            ))
        );
    }

    #[test]
    fn keychain_member_absent_in_old_archives() {
        let listing = "./\n./Documents/\n./Library/\n./Library/Preferences/app.plist\n";
        assert!(!archive_has_keychain_member(listing));
        // A user file that merely contains the name elsewhere must not match
        assert!(!archive_has_keychain_member(
            "./Documents/notes-about-.tapsmith-keychain.txt\n"
        ));
    }

    #[test]
    fn retryable_open_url_error_matches_simctl_timeout() {
        let message = "Failed to open URL on B54345BC: An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=60):\nSimulator device failed to open tapsmithtest:///profile.\nOperation timed out";
        assert!(is_retryable_open_url_error(message));
    }

    #[test]
    fn retryable_open_url_error_matches_daemon_timeout() {
        assert!(is_retryable_open_url_error(
            "Operation timed out opening URL on B54345BC: tapsmithtest:///profile"
        ));
    }

    #[test]
    fn retryable_open_url_error_rejects_non_timeout_failures() {
        assert!(!is_retryable_open_url_error(
            "Failed to open URL on ABC: No such file or directory"
        ));
    }

    /// Real devicectl JSON captured from `xcrun devicectl list devices` with
    /// one unpaired iPhone connected. Used to verify that parsing is robust to
    /// unpaired devices (`ddiServicesAvailable: false`, `pairingState: "unpaired"`).
    const DEVICECTL_UNPAIRED_IPHONE: &str = r#"{
      "info": {
        "arguments": ["devicectl","list","devices","--json-output","/tmp/x"],
        "commandType": "devicectl.list.devices",
        "environment": {},
        "jsonVersion": 3,
        "outcome": "success",
        "version": "518.27"
      },
      "result": {
        "devices": [
          {
            "connectionProperties": {
              "isMobileDeviceOnly": false,
              "pairingState": "unpaired",
              "transportType": "wired",
              "tunnelState": "disconnected"
            },
            "deviceProperties": {
              "bootState": "booted",
              "ddiServicesAvailable": false,
              "name": "Sam\u2019s iPhone",
              "osBuildUpdate": "23C71",
              "osVersionNumber": "26.2.1"
            },
            "hardwareProperties": {
              "deviceType": "iPhone",
              "platform": "iOS",
              "productType": "iPhone17,1",
              "udid": "00008140-00096C9014F3001C"
            },
            "identifier": "EBAACA98-F83F-5F5A-85A7-23F989DD5585"
          }
        ]
      }
    }"#;

    #[test]
    fn parse_devicectl_devices_extracts_unpaired_iphone() {
        let devices = parse_devicectl_devices(DEVICECTL_UNPAIRED_IPHONE).unwrap();
        assert_eq!(devices.len(), 1);
        let d = &devices[0];
        assert_eq!(d.udid, "00008140-00096C9014F3001C");
        // The unicode curly apostrophe must survive round-tripping so the
        // name displayed to the user matches what they see in Xcode / Settings.
        assert_eq!(d.name, "Sam\u{2019}s iPhone");
        assert!(!d.is_simulator);
        assert!(
            !d.is_paired,
            "unpaired device should surface is_paired=false"
        );
        assert!(!d.ddi_services_available);
        assert_eq!(d.os_version, "26.2.1");
        assert_eq!(d.state, "Booted");
    }

    #[test]
    fn parse_devicectl_devices_filters_non_ios_entries() {
        // devicectl also lists paired Apple Watches, Apple TVs, and Macs
        // under certain Xcode configurations. Tapsmith only drives iOS, so
        // those must be filtered out at parse time.
        let json = r#"{
          "result": {
            "devices": [
              {
                "hardwareProperties": { "platform": "iOS", "udid": "IPHONE-UDID" },
                "deviceProperties": { "name": "iPhone", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired" }
              },
              {
                "hardwareProperties": { "platform": "watchOS", "udid": "WATCH-UDID" },
                "deviceProperties": { "name": "Apple Watch", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired" }
              },
              {
                "hardwareProperties": { "platform": "macOS", "udid": "MAC-UDID" },
                "deviceProperties": { "name": "Mac mini", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired" }
              }
            ]
          }
        }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].udid, "IPHONE-UDID");
    }

    #[test]
    fn parse_devicectl_devices_filters_simulators_xcode27() {
        // Xcode 27's devicectl lists simulators alongside real hardware,
        // flagged `reality: "simulated"`. Only real hardware — flagged
        // "physical", or unflagged on older Xcode — must survive.
        let json = r#"{
          "result": {
            "devices": [
              {
                "hardwareProperties": { "platform": "iOS", "udid": "REAL-UDID", "reality": "physical" },
                "deviceProperties": { "name": "iPhone", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired" }
              },
              {
                "hardwareProperties": { "platform": "iOS", "udid": "SIM-UDID", "reality": "simulated" },
                "deviceProperties": { "name": "iPhone 17", "bootState": "shutdown" },
                "connectionProperties": { "pairingState": "paired" }
              },
              {
                "hardwareProperties": { "platform": "iOS", "udid": "SIM-2" },
                "deviceProperties": { "name": "iPhone 16", "bootState": "shutdown", "provider": "com.apple.CoreSimulator.SimulatorCoreDevicePlugin" },
                "connectionProperties": {}
              },
              {
                "hardwareProperties": { "platform": "iOS", "udid": "OLD-XCODE-UDID" },
                "deviceProperties": { "name": "iPhone 15", "bootState": "booted" },
                "connectionProperties": {}
              }
            ]
          }
        }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        let udids: Vec<&str> = devices.iter().map(|d| d.udid.as_str()).collect();
        assert_eq!(udids, vec!["REAL-UDID", "OLD-XCODE-UDID"]);
    }

    /// The SDK's devicectl parser (`packages/tapsmith/src/ios-devicectl.ts`) is
    /// tested against this same captured Xcode 27 output, so the two cannot
    /// disagree about which devices are connected physical devices
    /// (PILOT-386, PILOT-395). See that test for what the fixture holds.
    const DEVICECTL_XCODE27_FIXTURE: &str = include_str!(
        "../../../tapsmith/src/__tests__/fixtures/devicectl-list-devices-xcode27.json"
    );

    #[test]
    fn parse_devicectl_devices_shared_xcode27_fixture_keeps_only_connected_hardware() {
        // Neither simulator (shutdown or booted) and not the remembered,
        // unplugged phone (`tunnelState: "unavailable"`): only the two cabled
        // phones, the untrusted one included so setup can tell the user to
        // pair it. Dropping the remembered phone here keeps it out of
        // list-devices and DeviceManager's auto-pick.
        let devices = parse_devicectl_devices(DEVICECTL_XCODE27_FIXTURE).unwrap();
        let udids: Vec<&str> = devices.iter().map(|d| d.udid.as_str()).collect();
        assert_eq!(
            udids,
            vec!["00008140-000A1B2C3D4E001C", "00008110-0001A2B3C4D5002E"]
        );
        assert!(devices.iter().all(|d| !d.is_simulator));
        assert!(devices[0].is_paired);
        assert!(!devices[1].is_paired);
    }

    #[test]
    fn parse_devicectl_devices_drops_only_remembered_devices() {
        // Older devicectl omits tunnelState: never hide a device on missing
        // data. A transport means CoreDevice reaches the device now, tunnel or
        // not (a MobileDevice-only entry for an older iOS).
        let json = r#"{
          "result": {
            "devices": [
              {
                "hardwareProperties": { "platform": "iOS", "udid": "NO-STATE" },
                "deviceProperties": { "name": "iPhone", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired" }
              },
              {
                "hardwareProperties": { "platform": "iOS", "udid": "GONE" },
                "deviceProperties": { "name": "Old iPhone" },
                "connectionProperties": { "pairingState": "paired", "tunnelState": "unavailable" }
              },
              {
                "hardwareProperties": { "platform": "iOS", "udid": "CABLED-NO-TUNNEL" },
                "deviceProperties": { "name": "iPhone 8", "bootState": "booted" },
                "connectionProperties": { "pairingState": "paired", "tunnelState": "unavailable", "transportType": "wired" }
              }
            ]
          }
        }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        let udids: Vec<&str> = devices.iter().map(|d| d.udid.as_str()).collect();
        assert_eq!(udids, vec!["NO-STATE", "CABLED-NO-TUNNEL"]);
    }

    #[test]
    fn parse_devicectl_devices_accepts_empty_result() {
        let json = r#"{ "result": { "devices": [] } }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        assert!(devices.is_empty());
    }

    #[test]
    fn parse_devicectl_devices_skips_entries_missing_udid() {
        // Defensive against devicectl versions that might emit partial entries.
        let json = r#"{
          "result": {
            "devices": [
              {
                "hardwareProperties": { "platform": "iOS" },
                "deviceProperties": { "name": "weird" }
              }
            ]
          }
        }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        assert!(devices.is_empty());
    }

    #[test]
    fn parse_devicectl_devices_reports_shutdown_when_not_booted() {
        let json = r#"{
          "result": {
            "devices": [
              {
                "hardwareProperties": { "platform": "iOS", "udid": "U" },
                "deviceProperties": { "name": "N", "bootState": "unknown" },
                "connectionProperties": { "pairingState": "paired" }
              }
            ]
          }
        }"#;
        let devices = parse_devicectl_devices(json).unwrap();
        assert_eq!(devices[0].state, "Shutdown");
    }

    #[test]
    fn extract_devicectl_error_hint_returns_none_for_empty_input() {
        assert!(extract_devicectl_error_hint(None).is_none());
        assert!(extract_devicectl_error_hint(Some("not json")).is_none());
        assert!(extract_devicectl_error_hint(Some("{}")).is_none());
    }

    #[test]
    fn extract_devicectl_error_hint_parses_localized_description() {
        // devicectl wraps localized strings in { "string": "..." } objects
        // when the underlying NSError is serialized. Verify we reach through.
        let json = r#"{
          "error": {
            "userInfo": {
              "NSLocalizedDescription": {
                "string": "The operation couldn't be completed. (CoreDeviceError error 6.)"
              }
            }
          }
        }"#;
        let hint = extract_devicectl_error_hint(Some(json)).unwrap();
        assert!(hint.contains("CoreDeviceError error 6"));
    }

    #[test]
    fn scratch_json_paths_do_not_collide() {
        let a = scratch_json_path("foo");
        let b = scratch_json_path("foo");
        assert_ne!(a, b);
        // Both live under the OS temp dir so they get auto-cleaned.
        assert!(a.starts_with(std::env::temp_dir()));
    }

    #[tokio::test]
    async fn preference_domains_are_the_apps_own_and_each_plist_by_path() {
        let dir = tempfile::tempdir().unwrap();
        let prefs = dir.path().join("Library/Preferences");
        std::fs::create_dir_all(&prefs).unwrap();
        std::fs::write(prefs.join("com.example.app.plist"), b"x").unwrap();
        std::fs::write(prefs.join("group.suite.plist"), b"x").unwrap();
        std::fs::write(prefs.join("notes.txt"), b"x").unwrap();

        let mut domains = preference_domains(dir.path().to_str().unwrap(), "com.example.app").await;
        // The app's own domain comes first, once, even though its plist exists.
        assert_eq!(domains[0], prefs.join("com.example.app"));
        domains.sort();
        assert_eq!(
            domains,
            vec![prefs.join("com.example.app"), prefs.join("group.suite")]
        );
    }

    #[tokio::test]
    async fn preference_domains_include_the_apps_own_before_its_plist_exists() {
        // cfprefsd can hold the app's domain before writing its plist, and
        // a cleared container has no Preferences directory at all.
        let dir = tempfile::tempdir().unwrap();
        let domains = preference_domains(dir.path().to_str().unwrap(), "com.example.app").await;
        assert_eq!(
            domains,
            vec![dir.path().join("Library/Preferences/com.example.app")]
        );
    }

    #[test]
    fn preferences_write_back_never_replaces_what_is_not_a_dictionary() {
        let xml = |v: plist::Value| {
            let mut bytes = Vec::new();
            v.to_writer_xml(&mut bytes).unwrap();
            bytes
        };
        let mut values = plist::Dictionary::new();
        values.insert("session".into(), plist::Value::String("jordan".into()));
        let full = xml(plist::Value::Dictionary(values));
        let empty = xml(plist::Value::Dictionary(plist::Dictionary::new()));
        let array = xml(plist::Value::Array(vec![plist::Value::Integer(1.into())]));

        // A dictionary on disk takes what cfprefsd holds, values or none.
        assert!(should_write_back_preferences(Some(&empty), &full));
        assert!(should_write_back_preferences(Some(&full), &empty));
        // No file: written only when cfprefsd holds values.
        assert!(should_write_back_preferences(None, &full));
        assert!(!should_write_back_preferences(None, &empty));
        // An app's own non-dictionary file, or one that is not a plist at
        // all, is what `export` reports as empty: left alone.
        assert!(!should_write_back_preferences(Some(&array), &empty));
        assert!(!should_write_back_preferences(Some(b"not a plist"), &empty));
        // Output that is not a dictionary plist is never written.
        assert!(!should_write_back_preferences(Some(&full), b"garbage"));
    }

    #[test]
    fn domain_plist_appends_the_extension_to_dotted_domain_names() {
        let prefs = std::path::Path::new("/c/Library/Preferences");
        assert_eq!(
            domain_plist(&prefs.join("dev.jordan.onboardc")),
            prefs.join("dev.jordan.onboardc.plist")
        );
        assert_eq!(
            domain_plist(&prefs.join("group.com.acme.shared")),
            prefs.join("group.com.acme.shared.plist")
        );
        assert_eq!(
            domain_plist(&prefs.join("session")),
            prefs.join("session.plist")
        );
    }

    use crate::ios::prefs_helper::tests::{Stub, ANSWERS, READY};

    /// A container holding a plist per name, each `{"on": "disk"}`.
    fn container_with(names: &[&str]) -> tempfile::TempDir {
        let container = tempfile::tempdir().unwrap();
        let dir = container.path().join("Library/Preferences");
        std::fs::create_dir_all(&dir).unwrap();
        for name in names {
            let mut values = plist::Dictionary::new();
            values.insert("on".into(), "disk".into());
            plist::Value::Dictionary(values)
                .to_file_xml(dir.join(format!("{name}.plist")))
                .unwrap();
        }
        container
    }

    #[tokio::test]
    async fn preferences_go_through_the_helper_without_simctl_defaults() {
        let stub = Stub::new(&format!("{READY}\n{ANSWERS}"), "exit 1");
        let container = container_with(&["dev.app", "suite"]);
        let path = container.path().to_str().unwrap();
        delete_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();
        import_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();
        write_back_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();
        assert_eq!(stub.read("calls"), ["helper"]);
        assert_eq!(stub.read("requests").len(), 6);
    }

    /// Files an app keeps beside its preferences, which are not preferences.
    fn add_other_files(container: &tempfile::TempDir) {
        let dir = container.path().join("Library/Preferences");
        plist::Value::Array(vec!["mine".into()])
            .to_file_xml(dir.join("list.plist"))
            .unwrap();
        std::fs::write(dir.join("notes.plist"), "not a plist").unwrap();
    }

    #[tokio::test]
    async fn a_save_never_asks_about_a_file_that_is_not_preferences() {
        // cfprefsd deletes such a file when the helper asks about it.
        let stub = Stub::new(&format!("{READY}\n{ANSWERS}"), "exit 1");
        let container = container_with(&["dev.app"]);
        add_other_files(&container);
        let path = container.path().to_str().unwrap();
        write_back_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();
        let requests = stub.read("requests");
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert!(requests[0].contains("dev.app"), "{requests:?}");
        assert_eq!(stub.read("calls"), ["helper"]);
    }

    #[tokio::test]
    async fn a_restore_fails_only_when_preferences_are_refused() {
        let refuses = format!("{READY}\nwhile read -r line; do echo '{{\"ok\":false}}'; done");
        let refused_too = "echo 'was not a dictionary' >&2; exit 1";
        let stub = Stub::new(&refuses, refused_too);
        let container = container_with(&[]);
        add_other_files(&container);
        let path = container.path().to_str().unwrap();
        import_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();

        let container = container_with(&["dev.app"]);
        let path = container.path().to_str().unwrap();
        let error = import_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("dev.app exited"), "{error}");

        // Left empty by a write that failed: still the app's preferences.
        let own = container.path().join("Library/Preferences/dev.app.plist");
        std::fs::write(own, "").unwrap();
        let error = import_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("dev.app exited"), "{error}");

        // One that cannot be read might be preferences too.
        let container = container_with(&[]);
        let dir = container.path().join("Library/Preferences");
        std::fs::create_dir(dir.join("suite.plist")).unwrap();
        let path = container.path().to_str().unwrap();
        import_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap_err();
    }

    #[tokio::test]
    async fn a_clear_fails_when_cfprefsd_keeps_the_values() {
        // What `defaults` says of an empty domain and of one it could not empty.
        let not_found = "echo 'Domain (x) not found.' >&2; exit 1";
        let refuses = format!(
            "{READY}\nwhile read -r line; do echo '{{\"ok\":false,\"error\":\"kept\"}}'; done"
        );
        let stub = Stub::new(&refuses, not_found);
        let container = container_with(&["dev.app"]);
        let path = container.path().to_str().unwrap();
        let error = delete_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap_err();
        assert!(error.to_string().ends_with("dev.app: kept"), "{error}");

        // A helper that is not working knows nothing of the domain.
        let stub = Stub::new("exit 1", not_found);
        delete_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_save_never_asks_about_a_file_it_cannot_read() {
        // cfprefsd would delete it if it were not a dictionary.
        let stub = Stub::new(&format!("{READY}\n{ANSWERS}"), "");
        let container = container_with(&["dev.app"]);
        let path = container.path().to_str().unwrap();
        let folder = container.path().join("Library/Preferences");
        std::fs::create_dir(folder.join("folder.plist")).unwrap();
        let unreadable = folder.join("notes.plist");
        std::os::unix::fs::symlink(&unreadable, &unreadable).unwrap();
        let error = write_back_preferences(stub.helpers, "SIM", path, "dev.app")
            .await
            .unwrap_err();
        assert!(error.to_string().ends_with("notes.plist"), "{error}");
        let requests = stub.read("requests");
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert!(requests[0].contains("dev.app"), "{requests:?}");
    }

    #[tokio::test]
    async fn an_uninstalled_apps_container_is_not_created_again() {
        use base64::Engine;
        // cfprefsd still holds the values of the app that is gone.
        let held = base64::engine::general_purpose::STANDARD
            .encode(r#"<plist version="1.0"><dict><key>k</key><string>v</string></dict></plist>"#);
        let answer = format!(r#"{{"ok":true,"plist":"{held}"}}"#);
        let stub = Stub::new(
            &format!("{READY}\nwhile read -r line; do echo '{answer}'; done"),
            "exit 1",
        );
        let container = container_with(&["dev.app"]);
        let path = container.path().to_str().unwrap().to_string();
        std::fs::remove_dir_all(&path).unwrap();
        write_back_preferences(stub.helpers, "SIM", &path, "dev.app")
            .await
            .unwrap();
        delete_preferences(stub.helpers, "SIM", &path, "dev.app")
            .await
            .unwrap();
        assert!(!container.path().exists(), "the container came back");
        assert!(stub.read("calls").is_empty(), "{:?}", stub.read("calls"));
    }

    #[tokio::test]
    async fn preferences_go_through_simctl_when_the_helper_fails() {
        let exported =
            r#"<plist version="1.0"><dict><key>on</key><string>cfprefsd</string></dict></plist>"#;
        for helper in [
            "exit 1".to_string(),
            format!("{READY}\nread -r line; exit 1"),
        ] {
            let stub = Stub::new(
                &helper,
                &format!("if [ \"$1\" = export ]; then echo '{exported}'; fi"),
            );
            let container = container_with(&["dev.app"]);
            let path = container.path().to_str().unwrap();
            delete_preferences(stub.helpers, "SIM", path, "dev.app")
                .await
                .unwrap();
            import_preferences(stub.helpers, "SIM", path, "dev.app")
                .await
                .unwrap();
            write_back_preferences(stub.helpers, "SIM", path, "dev.app")
                .await
                .unwrap();
            let domain = format!("{path}/Library/Preferences/dev.app");
            let defaults: Vec<String> = stub
                .read("calls")
                .into_iter()
                .filter(|call| call != "helper")
                .collect();
            assert_eq!(
                defaults,
                [
                    format!("defaults delete {domain}"),
                    format!("defaults import {domain} {domain}.plist"),
                    format!("defaults export {domain} -"),
                ]
            );
            let written = std::fs::read_to_string(format!("{domain}.plist")).unwrap();
            assert!(written.contains("cfprefsd"), "{written}");
        }
    }

    #[test]
    fn missing_domain_errors_are_recognised() {
        assert!(is_missing_domain_error(
            "Domain (/x/Library/Preferences/app) not found.\nDefaults have not been changed."
        ));
        assert!(is_missing_domain_error(
            "Domain /x/Library/Preferences/app does not exist"
        ));
        assert!(!is_missing_domain_error(
            "Could not write domain /x; exiting"
        ));
    }

    /// PILOT-462: clearing must keep the container manager's metadata plist.
    /// Deleting it orphans the container — a later boot reaps it and the app
    /// gets a bare re-created one whose first launch after every boot has no
    /// accessibility server ("Interrupting test" on the first snapshot).
    #[tokio::test]
    async fn clear_container_keeps_container_manager_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let metadata = root.join(".com.apple.mobile_container_manager.metadata.plist");
        std::fs::write(&metadata, b"metadata").unwrap();
        for sub in [
            "Documents",
            "tmp",
            "SystemData",
            "Library/Preferences",
            "Library/Caches",
        ] {
            std::fs::create_dir_all(root.join(sub)).unwrap();
        }
        std::fs::write(root.join("Documents/user.db"), b"x").unwrap();
        std::fs::write(root.join("tmp/scratch"), b"x").unwrap();
        std::fs::write(root.join("SystemData/state"), b"x").unwrap();
        std::fs::write(root.join("Library/Preferences/app.plist"), b"x").unwrap();
        std::fs::write(root.join("stray-file"), b"x").unwrap();

        clear_container(root.to_str().unwrap()).await.unwrap();

        assert_eq!(std::fs::read(&metadata).unwrap(), b"metadata");
        // Everything the app wrote is still cleared, and the top-level
        // directories a fresh install has are still there, empty.
        for sub in ["Documents", "tmp", "SystemData", "Library"] {
            let path = root.join(sub);
            assert!(path.is_dir(), "{sub} should exist");
            assert_eq!(
                std::fs::read_dir(&path).unwrap().count(),
                0,
                "{sub} should be empty"
            );
        }
        assert!(!root.join("stray-file").exists());
    }

    /// R1-F1: an app-state archive extracted over the container must not
    /// replace (or add) the container manager's records.
    #[tokio::test]
    async fn container_manager_files_survive_an_archive_extract() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let live = root.join(".com.apple.mobile_container_manager.metadata.plist");
        std::fs::write(&live, b"live-uuid").unwrap();
        std::fs::create_dir_all(root.join("Library")).unwrap();
        std::fs::write(root.join("Library/.com.apple.nested"), b"app").unwrap();

        let saved = read_container_manager_files(root.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(saved.len(), 1);

        // What `tar xzf <foreign archive>` does to the container.
        std::fs::write(&live, b"foreign-uuid").unwrap();
        std::fs::write(root.join(".com.apple.other"), b"foreign").unwrap();
        std::fs::write(root.join("Library/.com.apple.nested"), b"restored").unwrap();

        put_back_container_manager_files(root.to_str().unwrap(), &saved)
            .await
            .unwrap();

        assert_eq!(std::fs::read(&live).unwrap(), b"live-uuid");
        assert!(!root.join(".com.apple.other").exists());
        // Only top-level container-manager files are touched.
        assert_eq!(
            std::fs::read(root.join("Library/.com.apple.nested")).unwrap(),
            b"restored"
        );
    }

    /// R2-F1: when the container-manager files cannot be read first, the
    /// extract must not be followed by a "put back" of nothing, which would
    /// delete the live metadata plist.
    #[cfg(unix)]
    #[tokio::test]
    async fn unreadable_container_manager_files_are_left_to_the_extract() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let live = root.join(".com.apple.mobile_container_manager.metadata.plist");
        std::fs::write(&live, b"live-uuid").unwrap();
        let unreadable = root.join(".com.apple.unreadable");
        std::fs::write(&unreadable, b"x").unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&unreadable).is_ok() {
            return; // running as root: the read cannot be made to fail
        }

        let root_str = root.to_str().unwrap();
        keeping_container_manager_files(root_str, async {}).await;

        assert_eq!(std::fs::read(&live).unwrap(), b"live-uuid");
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[tokio::test]
    async fn keeping_container_manager_files_wraps_the_extract() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let live = root.join(".com.apple.mobile_container_manager.metadata.plist");
        std::fs::write(&live, b"live-uuid").unwrap();
        let root_str = root.to_str().unwrap().to_string();
        let out = keeping_container_manager_files(&root_str, async {
            std::fs::write(&live, b"foreign-uuid").unwrap();
            42
        })
        .await;
        assert_eq!(out, 42);
        assert_eq!(std::fs::read(&live).unwrap(), b"live-uuid");
    }
}
