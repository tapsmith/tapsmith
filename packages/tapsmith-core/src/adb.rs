use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use tokio::process::Command;
use tracing::{debug, info, instrument, warn};

use crate::android_display;

/// Locate the `adb` binary on PATH.
pub async fn find_adb() -> Result<PathBuf> {
    let cmd = if cfg!(windows) { "where" } else { "which" };
    let output = Command::new(cmd)
        .arg("adb")
        .output()
        .await
        .context(format!("Failed to execute `{cmd} adb`"))?;

    if !output.status.success() {
        bail!("adb not found on PATH");
    }

    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(PathBuf::from(path))
}

/// Parsed device entry from `adb devices`.
#[derive(Debug, Clone)]
pub struct AdbDevice {
    pub serial: String,
    /// adb's whole state string: `device`, `unauthorized`, `offline`, or a
    /// multi-word one such as `no permissions (missing udev rules? …); see […]`.
    pub state: String,
    /// The `model:` descriptor from `adb devices -l`; empty when adb omits it
    /// (it does for unauthorized and offline devices).
    pub model: String,
}

impl AdbDevice {
    /// Usable by Tapsmith. Judged on the state's first word only, so a
    /// descriptor `parse_devices` failed to recognise (and so kept as part of
    /// the state) can never hide a working device.
    pub fn is_online(&self) -> bool {
        self.state.split_whitespace().next() == Some("device")
    }

    pub fn is_emulator(&self) -> bool {
        self.serial.starts_with("emulator-") || self.serial.starts_with("localhost:")
    }
}

/// An adb command did not finish within its timeout. Callers can tell this
/// apart from a command that failed with `downcast_ref`.
#[derive(Debug)]
pub struct AdbTimeout(pub Duration);

impl std::fmt::Display for AdbTimeout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "adb command timed out after {:?}", self.0)
    }
}

impl std::error::Error for AdbTimeout {}

/// Run `cmd` to completion within `timeout`. A timeout drops the pending
/// output future, and `kill_on_drop` makes that kill the adb child too
/// rather than leave it running on the host.
async fn output_within(cmd: &mut Command, timeout: Duration) -> Result<std::process::Output> {
    cmd.kill_on_drop(true);
    tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| anyhow::Error::new(AdbTimeout(timeout)))?
        .context("Failed to execute adb")
}

/// Run an adb command targeting a specific device, returning stdout bytes.
async fn run_adb(serial: Option<&str>, args: &[&str], timeout: Duration) -> Result<Vec<u8>> {
    run_adb_with_input(serial, args, None, timeout).await
}

/// [`run_adb`], writing `input` to adb's stdin first (and then closing it).
async fn run_adb_with_input(
    serial: Option<&str>,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<Vec<u8>> {
    let mut all: Vec<&str> = Vec::with_capacity(args.len() + 2);
    if let Some(s) = serial {
        all.extend(["-s", s]);
    }
    all.extend_from_slice(args);
    debug!(serial = serial, args = ?args, "Running adb command");
    run_with_input("adb", &all, input, timeout).await
}

/// Run `program`, feeding it `input` on stdin (none: stdin is closed, as
/// `Command::output` does), and return its stdout; a non-zero exit is an
/// error carrying its stderr, and running past `timeout` is an [`AdbTimeout`].
async fn run_with_input(
    program: &str,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<Vec<u8>> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A timeout drops `run`, and with it the child: kill it then.
        .kill_on_drop(true);

    let run = async {
        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to execute {program}"))?;
        if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
            stdin
                .write_all(input)
                .await
                .with_context(|| format!("Failed to write {program}'s stdin"))?;
        }
        child
            .wait_with_output()
            .await
            .with_context(|| format!("Failed to execute {program}"))
    };
    let output = tokio::time::timeout(timeout, run)
        .await
        .map_err(|_| anyhow::Error::new(AdbTimeout(timeout)))??;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            // ExitStatus displays as "exit status: 1" (or "signal: 9 …").
            "{program} command failed ({}): {stderr}",
            output.status
        );
    }

    Ok(output.stdout)
}

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
const ADB_TRANSPORT_RETRY_ATTEMPTS: usize = 3;
const ADB_TRANSPORT_RECOVERY_TIMEOUT: Duration = Duration::from_secs(45);
const ADB_READY_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const ADB_READY_PACKAGE_TIMEOUT: Duration = Duration::from_secs(10);
const ADB_READY_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// System CA certificate directory: the runtime trust store before Android 14,
/// trusted by all apps without a per-app `network_security_config.xml`.
/// Writable only on emulators booted with `-writable-system`, after
/// `adb remount`; otherwise Tapsmith overlays it (see
/// [`try_install_overlay_ca`]).
const SYSTEM_CA_CERT_DIR: &str = "/system/etc/security/cacerts";

/// User-installed CA certificate directory. Apps must include
/// `<certificates src="user"/>` in their network security config to
/// trust these on Android API 24+.
const USER_CA_CERT_DIR: &str = "/data/misc/user/0/cacerts-added";

/// Conscrypt APEX CA certificate directory — the *runtime* trust store on
/// Android 14+ (API 34+). It is independent of [`SYSTEM_CA_CERT_DIR`] and is
/// not made writable by `adb remount`, so the cert is injected via a tmpfs
/// overlay inside the zygote mount namespace (see [`try_install_overlay_ca`]).
const APEX_CA_CERT_DIR: &str = "/apex/com.android.conscrypt/cacerts";

/// List connected ADB devices.
#[instrument]
pub async fn list_devices() -> Result<Vec<AdbDevice>> {
    let stdout = run_adb(None, &["devices", "-l"], DEFAULT_TIMEOUT).await?;
    let output = String::from_utf8_lossy(&stdout);

    let devices = parse_devices(&output);

    debug!(count = devices.len(), "Found ADB devices");
    Ok(devices)
}

/// Parse `adb devices -l` output. Each device line is the serial, then the
/// state — which can be several words (`no permissions (…); see [http://…]`
/// on Linux without udev rules) — then optional `key:value` descriptors
/// (`usb:1-1`, `product:…`, `model:…`, `device:…`, `transport_id:3`). The
/// state runs up to the first descriptor, so it is never truncated to its
/// first word. The header and adb's `* daemon …` notices are skipped.
fn parse_devices(output: &str) -> Vec<AdbDevice> {
    output
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty() && !line.starts_with('*') && !line.starts_with("List of devices")
        })
        .filter_map(|line| {
            let mut tokens = line.split_whitespace();
            let serial = tokens.next()?.to_string();
            let mut state_words: Vec<&str> = Vec::new();
            let mut model = String::new();
            let mut in_descriptors = false;
            for token in tokens {
                if !in_descriptors && is_descriptor(token) {
                    in_descriptors = true;
                }
                if in_descriptors {
                    if let Some(value) = token.strip_prefix("model:") {
                        model = value.to_string();
                    }
                } else {
                    state_words.push(token);
                }
            }
            let state = if state_words.is_empty() {
                "unknown".to_string()
            } else {
                state_words.join(" ")
            };
            Some(AdbDevice {
                serial,
                state,
                model,
            })
        })
        .collect()
}

/// A `key:value` descriptor from `adb devices -l` (`usb:1-1`, `model:Pixel_7`),
/// as opposed to a word of the state. A URL inside a state message
/// (`[http://…]`) starts with `[` and has `//` after its colon, so it is not one.
fn is_descriptor(token: &str) -> bool {
    match token.split_once(':') {
        Some((key, value)) => {
            !key.is_empty()
                && key.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                && !value.is_empty()
                && !value.starts_with("//")
        }
        None => false,
    }
}

/// Get the model name for a device.
#[instrument]
pub async fn get_device_model(serial: &str) -> Result<String> {
    let stdout = run_adb(
        Some(serial),
        &["shell", "getprop", "ro.product.model"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(String::from_utf8_lossy(&stdout).trim().to_string())
}

/// Get the human-friendly Android OS version (e.g. "14") for a device.
#[instrument]
pub async fn get_device_os_version(serial: &str) -> Result<String> {
    let stdout = run_adb(
        Some(serial),
        &["shell", "getprop", "ro.build.version.release"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(String::from_utf8_lossy(&stdout).trim().to_string())
}

/// Extract the package name from an `INSTALL_FAILED_UPDATE_INCOMPATIBLE`
/// error message. Modern adb embeds the failure mid-line
/// (`adb: failed to install x.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE:
/// Existing package com.foo signatures do not match ...]`), legacy pm output
/// puts `Failure [...]` at the start of a line — so we locate the marker
/// anywhere and parse only within the bracketed failure detail. Text before
/// the marker (e.g. the APK file path) is never consulted, so a crafted
/// filename can't inject a package name.
fn parse_incompatible_package(msg: &str) -> Option<&str> {
    let idx = msg.find("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE")?;
    let tail = &msg[idx..];
    // Stop at the closing bracket or end of line, whichever comes first —
    // a failure line missing its `]` must not let the slice span into
    // subsequent lines (which can contain the user-supplied APK path).
    let end = [tail.find(']'), tail.find('\n')]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(tail.len());
    let tail = &tail[..end];
    tail.split("Existing package ")
        .nth(1)
        .or_else(|| tail.split("Package ").nth(1))
        .and_then(|s| s.split_whitespace().next())
        .map(|s| s.trim_end_matches(|c: char| !c.is_alphanumeric() && c != '.' && c != '_'))
        // Require a plausible Android package name (multi-segment, valid
        // charset). Some Android versions omit the package name entirely
        // ("Package signatures do not match...") — without this check we'd
        // parse the word "signatures" and try to uninstall it.
        .filter(|s| {
            s.contains('.')
                && s.starts_with(|c: char| c.is_ascii_alphabetic())
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
        })
}

/// Install an APK on the device. Uses `-r` to allow reinstall.
///
/// With `recover_signature_mismatch`, an `INSTALL_FAILED_UPDATE_INCOMPATIBLE`
/// failure (APK signed with a different key than the installed version)
/// triggers an automatic uninstall + retry. Uninstalling wipes the package's
/// app data, so this is only safe for packages we own (the Tapsmith agent) —
/// user apps installed via the InstallApk RPC must not opt in.
#[instrument(skip(apk_path))]
pub async fn install_apk(
    serial: &str,
    apk_path: &str,
    recover_signature_mismatch: bool,
) -> Result<()> {
    let timeout = Duration::from_secs(120);
    let result = run_adb_with_transport_recovery(
        serial,
        &["install", "-r", apk_path],
        timeout,
        "install APK",
    )
    .await;
    if recover_signature_mismatch {
        if let Err(e) = &result {
            let msg = e.to_string();
            if let Some(pkg) = parse_incompatible_package(&msg) {
                info!("Signature mismatch for {pkg} — uninstalling and retrying");
                let _ = run_adb(Some(serial), &["uninstall", pkg], DEFAULT_TIMEOUT).await;
                run_adb_with_transport_recovery(
                    serial,
                    &["install", "-r", apk_path],
                    timeout,
                    "install APK (retry after uninstall)",
                )
                .await?;
                return Ok(());
            }
        }
    }
    result?;
    Ok(())
}

/// Set up TCP port forwarding: `adb forward tcp:<host_port> tcp:<device_port>`.
#[instrument]
pub async fn forward_port(serial: &str, host_port: u16, device_port: u16) -> Result<()> {
    let host_arg = format!("tcp:{host_port}");
    let device_arg = format!("tcp:{device_port}");
    run_adb(
        Some(serial),
        &["forward", &host_arg, &device_arg],
        DEFAULT_TIMEOUT,
    )
    .await?;
    debug!(host_port, device_port, "Port forwarding established");
    Ok(())
}

/// The host's port forwards, as `adb forward --list` prints them
/// (`<serial> <local> <remote>` per line).
pub async fn list_forwards(timeout: Duration) -> Result<String> {
    let out = run_adb(None, &["forward", "--list"], timeout).await?;
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Remove a specific port forward.
#[instrument]
pub async fn remove_forward(serial: &str, host_port: u16) -> Result<()> {
    remove_forward_with_timeout(serial, host_port, DEFAULT_TIMEOUT).await
}

/// Remove a specific port forward with a caller-provided timeout.
#[instrument]
pub async fn remove_forward_with_timeout(
    serial: &str,
    host_port: u16,
    timeout: Duration,
) -> Result<()> {
    let host_arg = format!("tcp:{host_port}");
    run_adb(Some(serial), &["forward", "--remove", &host_arg], timeout).await?;
    Ok(())
}

/// Set up reverse port forwarding: `adb reverse tcp:<device_port> tcp:<host_port>`.
///
/// Makes `127.0.0.1:<device_port>` on the device forward to `127.0.0.1:<host_port>`
/// on the host. More reliable than `settings put global http_proxy` with `10.0.2.2`
/// because it works at the ADB transport level.
#[instrument]
pub async fn reverse_port(serial: &str, device_port: u16, host_port: u16) -> Result<()> {
    let device_arg = format!("tcp:{device_port}");
    let host_arg = format!("tcp:{host_port}");
    run_adb(
        Some(serial),
        &["reverse", &device_arg, &host_arg],
        DEFAULT_TIMEOUT,
    )
    .await?;
    debug!(
        device_port,
        host_port, "Reverse port forwarding established"
    );
    Ok(())
}

/// Remove a specific reverse port forward with a caller-provided timeout.
#[instrument]
pub async fn remove_reverse_with_timeout(
    serial: &str,
    device_port: u16,
    timeout: Duration,
) -> Result<()> {
    let device_arg = format!("tcp:{device_port}");
    run_adb(Some(serial), &["reverse", "--remove", &device_arg], timeout).await?;
    Ok(())
}

/// Run `command` in a device shell with `secret` in the shell variable `var`,
/// read from adb's stdin rather than passed on its command line, where any
/// local user could see it with `ps` (PILOT-969). `command` refers to it as
/// `"$<var>"`.
#[instrument(skip(secret))]
pub async fn shell_with_secret(
    serial: &str,
    var: &str,
    secret: &str,
    command: &str,
) -> Result<String> {
    let script = secret_shell_script(var, command);
    let stdout = run_adb_with_transport_recovery_input(
        serial,
        &["shell", &script],
        Some(format!("{secret}\n").as_bytes()),
        DEFAULT_TIMEOUT,
        "adb shell",
    )
    .await?;
    Ok(String::from_utf8_lossy(&stdout).to_string())
}

/// The device-side script for [`shell_with_secret`]: read the secret from
/// stdin into `var`, then run `command`.
fn secret_shell_script(var: &str, command: &str) -> String {
    format!("IFS= read -r {var}; {command}")
}

/// Execute a shell command on the device, returning stdout as a String.
#[instrument]
pub async fn shell(serial: &str, command: &str) -> Result<String> {
    let stdout =
        run_adb_with_transport_recovery(serial, &["shell", command], DEFAULT_TIMEOUT, "adb shell")
            .await?;
    Ok(String::from_utf8_lossy(&stdout).to_string())
}

/// Capture a screenshot from the device, returning raw PNG bytes.
///
/// On a device with more than one display (a foldable), captures the display
/// apps run on — it changes with the fold posture, so it is looked up for
/// every capture (see [`crate::android_display`]).
#[instrument]
pub async fn screencap(serial: &str) -> Result<Vec<u8>> {
    let physical = match android_display::cached_physical_displays(serial) {
        Some(ids) => ids,
        None => probe_physical_displays(serial).await,
    };
    let display_id = capture_display(serial, &physical).await;
    // Whether the capture that answered was pinned to a display.
    let mut pinned = display_id.is_some();
    let (prefix, png) = match screencap_once(serial, display_id.as_deref()).await {
        Ok(captured) => captured,
        // The display went away between the lookup and the capture (a
        // posture change mid-capture): a plain capture still answers.
        Err(e) if display_id.is_some() && e.downcast_ref::<AdbTimeout>().is_none() => {
            debug!(
                ?display_id,
                "screencap -d failed, retrying without it: {e:#}"
            );
            pinned = false;
            screencap_once(serial, None).await?
        }
        Err(e) => return Err(e),
    };

    // An unpinned capture on a display this daemon did not know about (the
    // probe failed, one was attached later, or the pinned capture above
    // failed): screencap guessed and said so. Learn the displays and capture
    // the right one; the guess is the fallback.
    if android_display::should_rediscover(pinned, &prefix) {
        let physical = probe_physical_displays(serial).await;
        if let Some(display_id) = capture_display(serial, &physical).await {
            match screencap_once(serial, Some(&display_id)).await {
                Ok((_, png)) => return Ok(png),
                Err(e) => debug!(
                    display_id,
                    "screencap -d failed, keeping the default display: {e:#}"
                ),
            }
        } else {
            debug!("screencap guessed between several displays and the active one is unknown");
        }
    }
    Ok(png)
}

/// Bound on each display lookup around a capture. They answer in about
/// 100 ms, and a capture without them still works, so a hung lookup
/// must leave the capture most of the trace's 5 s capture budget.
const DISPLAY_QUERY_TIMEOUT: Duration = Duration::from_secs(2);

/// One `screencap -p` (with `-d <display>` when given): the text printed
/// before the PNG, and the PNG.
async fn screencap_once(serial: &str, display_id: Option<&str>) -> Result<(String, Vec<u8>)> {
    let timeout = Duration::from_secs(15);
    let mut args = vec!["exec-out", "screencap", "-p"];
    if let Some(display_id) = display_id {
        args.extend(["-d", display_id]);
    }
    let out = run_adb(Some(serial), &args, timeout).await?;

    if out.len() < 8 {
        bail!(
            "screencap returned too few bytes ({}), device may be locked",
            out.len()
        );
    }

    let (prefix, png) = android_display::split_screencap_output(&out).map_err(|text| {
        if text.is_empty() {
            anyhow::anyhow!("screencap output does not appear to be valid PNG data")
        } else {
            anyhow::anyhow!("screencap output does not appear to be valid PNG data: {text}")
        }
    })?;
    if !prefix.is_empty() {
        debug!(display_id = ?display_id, prefix, "screencap printed text before the PNG");
    }
    debug!(bytes = png.len(), display_id = ?display_id, "Screenshot captured");
    Ok((prefix, png.to_vec()))
}

/// The device's physical display ids, cached for the serial. An unanswered
/// probe reads as one display and is cached as that too, so a single-display
/// device does not pay a hung probe again on every capture. A multi-display
/// device still recovers: screencap's guess warning sends [`screencap`] back
/// to probing (and pays the probe again for as long as it keeps failing).
async fn probe_physical_displays(serial: &str) -> Vec<String> {
    match run_adb(
        Some(serial),
        &["shell", "dumpsys SurfaceFlinger --display-id"],
        DISPLAY_QUERY_TIMEOUT,
    )
    .await
    {
        Ok(out) => {
            let ids =
                android_display::parse_surfaceflinger_display_ids(&String::from_utf8_lossy(&out));
            debug!(serial, ?ids, "Physical displays");
            android_display::cache_physical_displays(serial, ids.clone());
            ids
        }
        Err(e) => {
            debug!(serial, "Could not list physical displays: {e:#}");
            android_display::cache_physical_displays(serial, Vec::new());
            Vec::new()
        }
    }
}

/// The display to pass to `screencap -d`, or `None` for a plain capture: a
/// single-display device, or one whose active display cannot be read.
async fn capture_display(serial: &str, physical: &[String]) -> Option<String> {
    if physical.len() < 2 {
        return None;
    }
    match run_adb(
        Some(serial),
        &["shell", "dumpsys display"],
        DISPLAY_QUERY_TIMEOUT,
    )
    .await
    {
        Ok(out) => {
            let display_id =
                android_display::capture_display_id(physical, &String::from_utf8_lossy(&out));
            if display_id.is_none() {
                debug!(serial, "Could not read which display is active");
            }
            display_id
        }
        Err(e) => {
            debug!(serial, "dumpsys display failed: {e:#}");
            None
        }
    }
}

/// Spawn `adb shell screenrecord` to record the device screen to a file
/// at `remote_path` on the device. Returns the running child process so the
/// caller can stop it later by sending SIGINT (`Child::kill_on_drop` is set,
/// so an unsent stop will still clean up on drop).
///
/// `size` is `(width, height)`; when supplied, passed as `--size WxH`. When
/// `None`, screenrecord uses the device's native resolution.
///
/// Note: Android's `screenrecord` truncates at 3 minutes per invocation. The
/// caller is responsible for surfacing that to the user when the recording
/// duration approaches the cap.
#[instrument]
pub async fn screenrecord_spawn(
    serial: &str,
    remote_path: &str,
    size: Option<(u32, u32)>,
) -> Result<tokio::process::Child> {
    let mut cmd = Command::new("adb");
    cmd.arg("-s").arg(serial);
    cmd.arg("shell");
    let mut shell_cmd = String::from("screenrecord");
    if let Some((w, h)) = size {
        shell_cmd.push_str(&format!(" --size {w}x{h}"));
    }
    shell_cmd.push(' ');
    // Shell-escape the remote path: replace ' with '\'' then wrap in
    // single quotes so spaces and special chars are handled safely.
    let escaped = remote_path.replace('\'', "'\\''");
    shell_cmd.push_str(&format!("'{escaped}'"));
    cmd.arg(&shell_cmd);
    cmd.kill_on_drop(true);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::null());
    cmd.stderr(std::process::Stdio::null());

    debug!(serial, remote_path, "Spawning adb shell screenrecord");
    let child = cmd.spawn().context("Failed to spawn adb screenrecord")?;
    Ok(child)
}

/// Check if a package is installed on the device.
#[instrument]
pub async fn is_package_installed(serial: &str, package: &str) -> Result<bool> {
    let stdout = shell_lenient(serial, &format!("pm list packages {package}")).await?;
    Ok(stdout.contains(&format!("package:{package}")))
}

/// Push a local file to the device via `adb push`.
#[instrument(skip(local_path, remote_path))]
pub async fn push_file(serial: &str, local_path: &str, remote_path: &str) -> Result<()> {
    run_adb(
        Some(serial),
        &["push", local_path, remote_path],
        DEFAULT_TIMEOUT,
    )
    .await?;
    debug!(local_path, remote_path, "File pushed to device");
    Ok(())
}

/// Push in-memory text to `remote_path` on the device via a host temp file.
/// Avoids shell-quoting pitfalls when delivering SQL scripts or other payloads
/// that contain metacharacters.
pub async fn push_text(serial: &str, contents: &str, remote_path: &str) -> Result<()> {
    let dir = tempfile::tempdir().context("create temp dir")?;
    let host_path = dir.path().join("payload");
    tokio::fs::write(&host_path, contents)
        .await
        .context("write host temp file")?;
    push_file(serial, &host_path.to_string_lossy(), remote_path)
        .await
        .context("adb push")?;
    Ok(())
}

/// Best-effort RAII cleanup for temporary files written onto a device.
///
/// Tracks device paths and `rm -f`s them when dropped — including when the
/// owning future is cancelled (client disconnect, RPC deadline) or panics, paths
/// that a plain post-`await` cleanup line would miss. Removal is spawned as a
/// detached task (the device call is async and `Drop` is not); if no Tokio
/// runtime is available at drop time (daemon already shutting down) cleanup is
/// skipped rather than panicking.
pub struct DeviceFileGuard {
    serial: String,
    paths: Vec<String>,
}

impl DeviceFileGuard {
    pub fn new(serial: impl Into<String>) -> Self {
        Self {
            serial: serial.into(),
            paths: Vec::new(),
        }
    }

    /// Register a device path to be removed when this guard drops.
    pub fn track(&mut self, path: impl Into<String>) {
        self.paths.push(path.into());
    }

    /// Remove the files now and wait for it. Dropping the guard doesn't wait,
    /// so its cleanup is lost when the daemon exits right after. Cancelled
    /// partway, this still leaves the rest to the drop.
    pub async fn remove(mut self) {
        remove_device_files(&self.serial, &self.paths).await;
        self.paths.clear();
    }
}

async fn remove_device_files(serial: &str, paths: &[String]) {
    for path in paths {
        // Single-quote the path (escaping embedded quotes) so spaces
        // or shell metacharacters can't split the argument or inject.
        let escaped = path.replace('\'', "'\\''");
        let _ = shell_lenient(serial, &format!("rm -f '{escaped}'")).await;
    }
}

impl Drop for DeviceFileGuard {
    fn drop(&mut self) {
        if self.paths.is_empty() {
            return;
        }
        let serial = self.serial.clone();
        let paths = std::mem::take(&mut self.paths);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move { remove_device_files(&serial, &paths).await });
        }
    }
}

/// Pull a file from the device to a local path via `adb pull`.
#[instrument(skip(local_path, remote_path))]
pub async fn pull_file(serial: &str, remote_path: &str, local_path: &str) -> Result<()> {
    let timeout = Duration::from_secs(300); // large app data can take a while
    run_adb(Some(serial), &["pull", remote_path, local_path], timeout).await?;
    debug!(remote_path, local_path, "File pulled from device");
    Ok(())
}

/// Execute a shell command on the device with a custom timeout, returning stdout as a String.
#[instrument]
pub async fn shell_with_timeout(serial: &str, command: &str, timeout: Duration) -> Result<String> {
    let stdout = run_adb(Some(serial), &["shell", command], timeout).await?;
    Ok(String::from_utf8_lossy(&stdout).to_string())
}

/// Wait until ADB reports the device online, Android has completed boot, and
/// package manager calls are working. `sys.boot_completed=1` alone can be too
/// early on hosted CI: the next `adb install` may still hit a transient
/// `device offline` or unavailable package-manager transport.
#[instrument]
pub async fn wait_for_device_ready(serial: &str, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    let mut last_error = "device was not ready".to_string();

    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }

        let wait_timeout = remaining.min(Duration::from_secs(10));
        if let Err(e) = run_adb(Some(serial), &["wait-for-device"], wait_timeout).await {
            last_error = e.to_string();
            tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
            continue;
        }

        match run_adb(Some(serial), &["get-state"], ADB_READY_COMMAND_TIMEOUT).await {
            Ok(stdout) => {
                let state = String::from_utf8_lossy(&stdout).trim().to_string();
                if state != "device" {
                    last_error = format!("adb get-state returned {state:?}");
                    tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
                    continue;
                }
            }
            Err(e) => {
                last_error = e.to_string();
                tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
                continue;
            }
        }

        match run_adb(
            Some(serial),
            &["shell", "getprop sys.boot_completed"],
            ADB_READY_COMMAND_TIMEOUT,
        )
        .await
        {
            Ok(stdout) => {
                let boot_completed = String::from_utf8_lossy(&stdout).trim().to_string();
                if boot_completed != "1" {
                    last_error = format!("sys.boot_completed={boot_completed:?}");
                    tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
                    continue;
                }
            }
            Err(e) => {
                last_error = e.to_string();
                tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
                continue;
            }
        }

        match run_adb(
            Some(serial),
            &["shell", "cmd package list packages >/dev/null"],
            ADB_READY_PACKAGE_TIMEOUT,
        )
        .await
        {
            Ok(_) => return Ok(()),
            Err(e) => {
                last_error = e.to_string();
                tokio::time::sleep(ADB_READY_POLL_INTERVAL.min(remaining)).await;
            }
        }
    }

    bail!(
        "Android device {serial} was not ready after {:?}: {last_error}",
        timeout
    )
}

async fn run_adb_with_transport_recovery(
    serial: &str,
    args: &[&str],
    timeout: Duration,
    operation: &str,
) -> Result<Vec<u8>> {
    run_adb_with_transport_recovery_input(serial, args, None, timeout, operation).await
}

async fn run_adb_with_transport_recovery_input(
    serial: &str,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
    operation: &str,
) -> Result<Vec<u8>> {
    for attempt in 1..=ADB_TRANSPORT_RETRY_ATTEMPTS {
        match run_adb_with_input(Some(serial), args, input, timeout).await {
            Ok(stdout) => return Ok(stdout),
            Err(e) => {
                let message = e.to_string();
                if attempt == ADB_TRANSPORT_RETRY_ATTEMPTS
                    || !is_retryable_adb_transport_error(&message)
                {
                    return Err(e);
                }

                warn!(
                    %serial,
                    operation,
                    attempt,
                    max_attempts = ADB_TRANSPORT_RETRY_ATTEMPTS,
                    error = %message,
                    "ADB transport failure; waiting for device and retrying"
                );

                if let Err(recovery_err) =
                    wait_for_device_ready(serial, ADB_TRANSPORT_RECOVERY_TIMEOUT).await
                {
                    bail!(
                        "{operation} failed after retryable ADB transport error ({message}); \
                         device did not recover: {recovery_err}"
                    );
                }
            }
        }
    }

    unreachable!("ADB retry loop must return on success or final failure")
}

fn is_retryable_adb_transport_error(message: &str) -> bool {
    let msg = message.to_ascii_lowercase();
    if msg.contains("device '") && msg.contains("' not found") {
        return true;
    }

    [
        "device offline",
        "device still connecting",
        "no devices/emulators found",
        "device not found",
        "transport is down",
        "transport endpoint is not connected",
        "failed to read response from server",
        "protocol fault",
        "connection reset",
        "broken pipe",
        "closed",
    ]
    .iter()
    .any(|needle| msg.contains(needle))
}

/// Which trust store [`install_ca_cert`] put the CA in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaTrustStore {
    /// The store every app trusts at runtime.
    System,
    /// The user store only: apps trust it only when their
    /// `network_security_config.xml` opts in to user CAs, which release builds
    /// rarely do.
    User,
}

/// Where [`install_ca_cert`] put the CA.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledCa {
    /// The on-device path a capture stop removes (a path that no longer
    /// exists when there is nothing to remove).
    pub cleanup_path: String,
    pub store: CaTrustStore,
}

/// Install a CA certificate on the device for MITM HTTPS interception.
///
/// `cert_filename` is the hash-based filename (e.g. `a1b2c3d4.0`) required by
/// Android's certificate store. See [`crate::mitm_ca::MitmAuthority::device_cert_filename`].
///
/// On rooted devices (`userdebug` emulator images), installs into the store
/// every app trusts at runtime — a tmpfs overlay of the system (before
/// Android 14) or Conscrypt APEX (14+) cacerts dir, else a remounted
/// `/system` — so no per-app `network_security_config.xml` is needed. Falls
/// back to the **user** CA store when neither works, which the result's
/// `store` says, since release builds do not trust it.
///
/// On a rootable build that is not root yet, `adb root` restarts adbd, which
/// ends a running agent's instrumentation and drops its port forward
/// (PILOT-831). `daemon_agent` says whether this daemon has started or holds
/// an agent on the device; when it has and the agent's process is still alive,
/// nothing is changed and the error is [`AdbdRestartRefused`]. An agent the
/// daemon has not started yet (one an earlier session left running) is about
/// to be replaced, so it does not stop the root.
pub async fn install_ca_cert(
    serial: &str,
    ca_pem_path: &str,
    cert_filename: &str,
    daemon_agent: bool,
) -> Result<InstalledCa> {
    // Check if already running as root (e.g. CLI called `adb root` during setup)
    let root = adbd_is_root(serial).await;
    // The daemon's own record outlives an agent that died with its emulator,
    // so the device confirms it. Only a rootable build restarts adbd on
    // `adb root`; a production build refuses without a restart, so asking it
    // stays safe under an agent. Each probe runs only when the answer so far
    // needs it.
    let alive = if root == Some(true) || !daemon_agent {
        None
    } else {
        probe(serial, AGENT_ALIVE_PROBE, parse_agent_alive).await
    };
    let rootable = if alive == Some(true) {
        probe(serial, "getprop ro.debuggable", parse_rootable).await
    } else {
        None
    };

    match root_step(daemon_agent, root, alive, rootable) {
        RootStep::AlreadyRoot => {
            debug!(%serial, "adb already running as root, skipping adb root");
        }
        RootStep::Refuse => {
            let err = AdbdRestartRefused;
            tracing::warn!(%serial, "{err}");
            return Err(err.into());
        }
        // A probe went unanswered (adb hiccup). Restarting adbd under the
        // agent on a guess is not safe, so leave it alone and install anyway:
        // a root adbd takes the CA as before, and an unrooted one fails the
        // install with a plain error, which keeps MITM on.
        RootStep::Unknown => {
            debug!(%serial, "adb did not answer a root probe; installing the CA without adb root");
        }
        RootStep::Restart => {
            root_adbd(serial).await?;
        }
    }

    let tmp_cert = format!("/data/local/tmp/tapsmith-ca-{cert_filename}.pem");

    let result = async {
        // Push cert to a temp location
        push_file(serial, ca_pem_path, &tmp_cert).await?;

        let sdk = device_sdk_int(serial).await;

        // Overlay the runtime trust store with a tmpfs holding its certs plus
        // ours, in init's and every zygote's mount namespace, so apps launched
        // afterwards trust the cert without a network_security_config.xml.
        // From Android 14 (API 34) that store is the Conscrypt APEX, which
        // nothing else can write. Before 14 it is /system/etc/security/cacerts,
        // read-only unless the emulator was booted with -writable-system: the
        // overlay works either way, so it is tried before `adb remount`.
        // Trying it first also matters once it is in place: /system is then a
        // writable tmpfs, which the remount path's write probe would take for a
        // remounted /system, and its cleanup path would delete our cert from
        // the overlay at the end of the session.
        let overlay_dir = runtime_trust_store_dir(sdk);
        if try_install_overlay_ca(serial, overlay_dir, cert_filename, &tmp_cert).await {
            // The overlays live in the mount namespaces and are volatile
            // (cleared on reboot), so there's nothing for the capture-stop
            // `rm -f` to clean. Pointing it at the overlay path would actually
            // be harmful: the overlay is writable, so the `rm` would strip our
            // cert there and make the next capture's idempotency check miss and
            // stack a fresh tmpfs mount. Return the temp path (already deleted
            // at the end of this fn) so cleanup is a true no-op.
            return Ok(InstalledCa {
                cleanup_path: tmp_cert.clone(),
                store: CaTrustStore::System,
            });
        }

        // Before Android 14, a /system that `adb remount` makes writable (an
        // emulator booted with -writable-system) takes the cert directly —
        // the fallback for an image whose shell has no `nsenter`.
        let system_path = format!("{SYSTEM_CA_CERT_DIR}/{cert_filename}");
        if overlay_dir == SYSTEM_CA_CERT_DIR
            && try_install_system_ca(serial, cert_filename, &system_path, &tmp_cert).await
        {
            return Ok(InstalledCa {
                cleanup_path: system_path,
                store: CaTrustStore::System,
            });
        }

        // Fall back to the user CA store (requires network_security_config.xml).
        let user_path = format!("{USER_CA_CERT_DIR}/{cert_filename}");
        shell(serial, &format!("mkdir -p {USER_CA_CERT_DIR}")).await?;
        shell(serial, &format!("cp {tmp_cert} {user_path}")).await?;
        if let Err(e) = shell(serial, &format!("chmod 644 {user_path}")).await {
            let _ = shell(serial, &format!("rm -f {user_path}")).await;
            return Err(e);
        }

        tracing::warn!(
            %serial, cert_filename, sdk,
            "CA certificate installed in user store only (the system trust store could not be \
             changed); apps trust it only if their network_security_config.xml opts in to user CAs"
        );
        Ok(InstalledCa {
            cleanup_path: user_path,
            store: CaTrustStore::User,
        })
    }
    .await;

    let _ = shell(serial, &format!("rm -f {tmp_cert}")).await;

    result
}

/// What `install_ca_cert` does about root before it writes the CA.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootStep {
    AlreadyRoot,
    /// Run `adb root`: restarts adbd on a rootable build, and is refused
    /// without a restart on a production one.
    Restart,
    /// Leave adbd alone: restarting it would end the running agent.
    Refuse,
    /// Leave adbd alone: a probe went unanswered, so it is not known whether
    /// restarting it would end the running agent.
    Unknown,
}

/// `root`, `agent_alive` and `rootable` are the device's answers (`None`: not
/// asked, or no answer). `daemon_agent`: this daemon has an agent on it.
fn root_step(
    daemon_agent: bool,
    root: Option<bool>,
    agent_alive: Option<bool>,
    rootable: Option<bool>,
) -> RootStep {
    if root == Some(true) {
        return RootStep::AlreadyRoot;
    }
    // No agent of ours to protect: an earlier session's is about to be
    // replaced, so root as before (a failed `id` reads as not root).
    if !daemon_agent {
        return RootStep::Restart;
    }
    match (root, agent_alive, rootable) {
        (None, _, _) | (_, None, _) => RootStep::Unknown,
        (_, Some(false), _) => RootStep::Restart,
        (_, Some(true), Some(false)) => RootStep::Restart,
        (_, Some(true), Some(true)) => RootStep::Refuse,
        (_, Some(true), None) => RootStep::Unknown,
    }
}

/// Exits with an explicit marker, because `shell_lenient` returns whatever
/// stdout it got even when adb itself failed.
const AGENT_ALIVE_PROBE: &str = "pidof dev.tapsmith.agent >/dev/null 2>&1; echo rc=$?";

/// pidof's exit status: found, not found, or no answer.
fn parse_agent_alive(out: &str) -> Option<bool> {
    out.lines().find_map(|l| match l.trim() {
        "rc=0" => Some(true),
        "rc=1" => Some(false),
        _ => None,
    })
}

/// `ro.debuggable`: 1 on builds whose adbd restarts on `adb root`, 0 on
/// production builds, anything else no answer.
fn parse_rootable(out: &str) -> Option<bool> {
    match out.trim() {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

/// `id` output: root, another user, or no answer.
fn parse_adbd_root(out: &str) -> Option<bool> {
    if out.contains("uid=0(") {
        Some(true)
    } else if out.contains("uid=") {
        Some(false)
    } else {
        None
    }
}

async fn adbd_is_root(serial: &str) -> Option<bool> {
    probe(serial, "id", parse_adbd_root).await
}

/// Run a device probe, asking once more after a short pause when it gets no
/// answer: one adb hiccup should not decide what happens to adbd.
async fn probe(serial: &str, command: &str, parse: fn(&str) -> Option<bool>) -> Option<bool> {
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        if let Some(answer) = shell_lenient(serial, command)
            .await
            .ok()
            .and_then(|out| parse(&out))
        {
            return Some(answer);
        }
    }
    None
}

/// Restart adbd as root (required for writing to system dirs) and wait for the
/// device to come back.
///
/// The restart drops every `adb reverse` and `adb forward` rule for the device
/// — a dev build's `adb reverse tcp:8081 tcp:8081` to Metro among them — so the
/// ones in place before it are put back afterwards.
async fn root_adbd(serial: &str) -> Result<()> {
    let reverses = run_adb_lenient(serial, &["reverse", "--list"])
        .await
        .map(|out| parse_port_rules(&String::from_utf8_lossy(&out), None))
        .unwrap_or_default();
    let forwards = list_forwards(DEFAULT_TIMEOUT)
        .await
        .map(|out| parse_port_rules(&out, Some(serial)))
        .unwrap_or_default();
    match run_adb_lenient(serial, &["root"]).await {
        Ok(output) => {
            let msg = String::from_utf8_lossy(&output);
            if msg.contains("cannot run as root") || msg.contains("adbd cannot run as root") {
                let err = adb_root_unavailable(serial).await;
                tracing::warn!(%serial, "{err}");
                return Err(err.into());
            }
            debug!(%serial, "adb root succeeded, waiting for device");
        }
        Err(e) => {
            tracing::warn!(%serial, "adb root failed: {e} — CA must be installed manually");
            return Err(anyhow::anyhow!("adb root failed: {e}"));
        }
    }
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let _ = run_adb(Some(serial), &["wait-for-device"], DEFAULT_TIMEOUT).await;
    // `adb root` returns before adbd goes down, and a rule re-added on the
    // old adbd dies with it: wait for the root adbd itself.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while adbd_is_root(serial).await != Some(true) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let _ = run_adb(Some(serial), &["wait-for-device"], DEFAULT_TIMEOUT).await;
    }
    for (kind, rules) in [("reverse", &reverses), ("forward", &forwards)] {
        for (from, to) in rules {
            if let Err(e) = run_adb(Some(serial), &[kind, from, to], DEFAULT_TIMEOUT).await {
                tracing::warn!(%serial, "Could not restore adb {kind} {from} {to} after adb root: {e}");
            }
        }
    }
    Ok(())
}

/// The `(first, second)` specs of `adb reverse --list` (device side, host side)
/// or `adb forward --list` (host side, device side) lines, in the order
/// `adb reverse`/`adb forward` take them back. `serial` keeps only that
/// device's lines of the host-wide forward list; reverse lines start with a
/// transport name instead.
fn parse_port_rules(out: &str, serial: Option<&str>) -> Vec<(String, String)> {
    out.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            match fields.as_slice() {
                [owner, from, to] if serial.is_none_or(|s| s == *owner) => {
                    Some(((*from).to_string(), (*to).to_string()))
                }
                _ => None,
            }
        })
        .collect()
}

/// `install_ca_cert` left a rootable device's adbd unrooted because an agent
/// is running on it: `adb root` would restart adbd, which ends the agent's
/// instrumentation and drops its port forward mid-session (PILOT-831). The
/// session roots the device when it selects it, before the agent starts, so
/// this only happens when that setup-time install could not root it.
#[derive(Debug)]
pub struct AdbdRestartRefused;

impl std::fmt::Display for AdbdRestartRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "adbd is not running as root, and switching it to root now would restart adbd \
             and end the Tapsmith agent running on the device"
        )
    }
}

impl std::error::Error for AdbdRestartRefused {}

/// `install_ca_cert` failed because adbd cannot run as root — a production
/// build (a Google Play emulator image, or a physical device) — so nothing can
/// put the CA in the system trust store, on this or any later attempt. Unlike
/// a transient adb failure, it says something permanent about the device, and
/// `is_emulator` (serial prefix, else the qemu properties) decides how network
/// capture copes with it (PILOT-711).
#[derive(Debug)]
pub struct AdbRootUnavailable {
    pub is_emulator: bool,
    hint: String,
}

impl std::fmt::Display for AdbRootUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Device does not support adb root — {}", self.hint)
    }
}

impl std::error::Error for AdbRootUnavailable {}

#[cfg(test)]
impl AdbRootUnavailable {
    pub fn for_test(is_emulator: bool, hint: &str) -> Self {
        Self {
            is_emulator,
            hint: hint.to_string(),
        }
    }
}

/// Classify a device whose `adb root` is unavailable, with an actionable hint.
///
/// On emulators this almost always means a production system image — in
/// practice a Google Play (`google_apis_playstore`) AVD, since Google APIs
/// and AOSP emulator images are rootable `userdebug` builds. Recreating the
/// AVD is the real fix there.
async fn adb_root_unavailable(serial: &str) -> AdbRootUnavailable {
    let is_emulator = is_emulator(serial).await;
    let product_name = shell_lenient(serial, "getprop ro.product.name")
        .await
        .unwrap_or_default();
    AdbRootUnavailable {
        is_emulator,
        hint: root_unavailable_hint(is_emulator, product_name.trim()),
    }
}

/// Whether `serial` is an emulator. The serial prefix identifies locally
/// launched emulators without any adb roundtrips; the getprop probe stays as a
/// fallback for emulators reached over TCP (e.g. CI port-forwards with an
/// opaque serial).
pub async fn is_emulator(serial: &str) -> bool {
    if serial.starts_with("emulator-") || serial.starts_with("localhost:") {
        return true;
    }
    for prop in ["ro.kernel.qemu", "ro.boot.qemu"] {
        if shell_lenient(serial, &format!("getprop {prop}"))
            .await
            .map(|v| v.trim() == "1")
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

fn root_unavailable_hint(is_emulator: bool, product_name: &str) -> String {
    if is_emulator {
        let image = if product_name.contains("playstore") {
            "a Google Play (google_apis_playstore)"
        } else {
            "a production"
        };
        format!(
            "this emulator runs {image} system image, which blocks root. \
             Recreate the AVD with a Google APIs image (`npx tapsmith create-avd`) \
             to enable HTTPS capture"
        )
    } else {
        "install the CA cert manually from ~/.tapsmith/ca.pem \
         (apps must opt in via network_security_config.xml to trust user-installed CAs)"
            .to_string()
    }
}

/// Try to remount /system and install the CA cert into the system trust store.
/// Returns `true` on success, `false` if remount or install failed (caller
/// should fall back to the user store).
async fn try_install_system_ca(
    serial: &str,
    cert_filename: &str,
    system_path: &str,
    tmp_cert_path: &str,
) -> bool {
    // `adb remount` makes /system writable on userdebug/eng emulator images.
    if let Err(e) = run_adb_lenient(serial, &["remount"]).await {
        debug!(%serial, "adb remount failed: {e} — falling back to user CA store");
        return false;
    }

    if wait_for_device_ready(serial, DEFAULT_TIMEOUT)
        .await
        .is_err()
    {
        debug!(%serial, "Device did not become ready after remount");
        return false;
    }

    // Verify /system is actually writable — parsing remount output is fragile
    // across Android versions, so just probe with touch.
    let probe = format!("{SYSTEM_CA_CERT_DIR}/.tapsmith-probe");
    if shell(serial, &format!("touch {probe} && rm -f {probe}"))
        .await
        .is_err()
    {
        debug!(%serial, "System CA dir is not writable after remount — falling back to user CA store");
        return false;
    }

    if let Err(e) = shell(serial, &format!("cp {tmp_cert_path} {system_path}")).await {
        debug!(%serial, "Failed to copy CA to system store: {e} — falling back to user CA store");
        return false;
    }

    if let Err(e) = shell(serial, &format!("chmod 644 {system_path}")).await {
        debug!(%serial, "Failed to chmod system CA cert: {e}");
        let _ = shell(serial, &format!("rm -f {system_path}")).await;
        return false;
    }

    info!(%serial, cert_filename, "CA certificate installed in system store (trusted by all apps)");
    true
}

/// The cacerts dir apps trust at runtime: `/system/etc/security/cacerts`
/// before Android 14 (API 34), the Conscrypt APEX store from 14 on. An
/// unreadable API level counts as before 14, as it always has.
fn runtime_trust_store_dir(sdk: Option<u32>) -> &'static str {
    if matches!(sdk, Some(v) if v >= 34) {
        APEX_CA_CERT_DIR
    } else {
        SYSTEM_CA_CERT_DIR
    }
}

/// Read the device's API level (`ro.build.version.sdk`), if parseable.
async fn device_sdk_int(serial: &str) -> Option<u32> {
    shell_lenient(serial, "getprop ro.build.version.sdk")
        .await
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
}

/// Inject the CA into the runtime trust store `store_dir`
/// ([`runtime_trust_store_dir`]) by overlaying it with a tmpfs holding its
/// certs plus ours.
///
/// On Android 14+ that store is `/apex/com.android.conscrypt/cacerts`, which is
/// read-only and decoupled from `/system/etc/security/cacerts` (writing the
/// latter — even after `adb remount` — has no effect on what apps trust).
/// Before 14 it is `/system/etc/security/cacerts`, which is read-only unless
/// the emulator was booted with `-writable-system` (the default boot, and the
/// one Tapsmith and most CI setups use, does not), so `adb remount` cannot
/// write it either. The overlay is made *inside the mount namespace of init
/// and of each zygote*, so every app forked afterwards inherits the trusted
/// cert. Because Tapsmith installs the CA before launching the app under test,
/// the test app forks fresh from the patched zygote and trusts the MITM cert.
/// Requires root.
///
/// Returns `true` if at least one namespace was patched. The tmpfs overlays are
/// volatile (cleared on reboot); a per-namespace idempotency check avoids
/// stacking mounts across repeated capture sessions.
///
/// The idempotency check compares cert *content*, not just the filename: the
/// filename is the subject hash, and every Tapsmith CA has the same subject, so
/// a CA left by an older `~/.tapsmith` (a regenerated home dir, another macOS
/// user, a cached AVD snapshot, a teammate's AVD) sits at the same path. That
/// stale CA is replaced, or HTTPS capture and `route()` silently fail
/// (PILOT-712).
async fn try_install_overlay_ca(
    serial: &str,
    store_dir: &str,
    cert_filename: &str,
    tmp_cert_path: &str,
) -> bool {
    let script = overlay_ca_install_script(
        store_dir,
        "/data/local/tmp/tapsmith-cacerts",
        cert_filename,
        tmp_cert_path,
        if store_dir == SYSTEM_CA_CERT_DIR {
            OverlayStore::System
        } else {
            OverlayStore::Apex
        },
    );

    match shell_lenient(serial, &script).await {
        Ok(out) => match parse_overlay_outcome(&out) {
            OverlayInstallOutcome::Installed => {
                info!(
                    %serial, cert_filename, store_dir,
                    "CA certificate injected into the runtime trust store; \
                     trusted by apps launched after this point"
                );
                true
            }
            OverlayInstallOutcome::Replaced => {
                info!(
                    %serial, cert_filename, store_dir,
                    "Replaced a different Tapsmith CA in the runtime trust store \
                     (left by an earlier ~/.tapsmith, AVD snapshot or shared AVD) with the \
                     current ~/.tapsmith/ca.pem; trusted by apps launched after this point"
                );
                true
            }
            OverlayInstallOutcome::Failed => {
                debug!(%serial, store_dir, "CA trust-store overlay did not confirm success: {}", out.trim());
                false
            }
        },
        Err(e) => {
            debug!(%serial, store_dir, "CA trust-store overlay failed: {e}");
            false
        }
    }
}

/// What [`overlay_ca_install_script`] reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OverlayInstallOutcome {
    /// At least one namespace trusts the current CA (freshly overlaid, or
    /// already byte-identical).
    Installed,
    /// As `Installed`, and at least one namespace held a *different* cert at
    /// our filename that was replaced.
    Replaced,
    Failed,
}

fn parse_overlay_outcome(out: &str) -> OverlayInstallOutcome {
    let has = |marker: &str| out.lines().any(|l| l.trim() == marker);
    match (
        has("TAPSMITH_CA_OVERLAY_OK"),
        has("TAPSMITH_CA_OVERLAY_REPLACED"),
    ) {
        (true, true) => OverlayInstallOutcome::Replaced,
        (true, false) => OverlayInstallOutcome::Installed,
        _ => OverlayInstallOutcome::Failed,
    }
}

/// Which runtime trust store [`overlay_ca_install_script`] overlays.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OverlayStore {
    /// `/system/etc/security/cacerts`, before Android 14.
    System,
    /// The Conscrypt APEX store, from Android 14.
    Apex,
}

/// The device-side script behind [`try_install_overlay_ca`]: assemble the combined
/// cert set once in `stage_dir`, then nsenter into init + every zygote and make
/// `src_dir` (the runtime cacerts dir) hold our CA. Paths are parameters so the
/// unit tests can run the real script on the host.
///
/// Per namespace:
/// - our filename present and byte-identical to the staged cert → nothing to do;
/// - present but different (a stale Tapsmith CA) → overwrite it in place (the
///   existing overlay is a writable tmpfs), verified with `cmp`; if that fails,
///   fall through to a fresh overlay on top;
/// - absent → tmpfs-overlay the dir with the staged set.
///
/// The SELinux relabel to the store's own cert label is mandatory — apps
/// can't read certs left with the default tmpfs label, nor ones carrying a
/// label the device's policy does not define.
fn overlay_ca_install_script(
    src_dir: &str,
    stage_dir: &str,
    cert_filename: &str,
    tmp_cert_path: &str,
    store: OverlayStore,
) -> String {
    let no_nsenter = if store == OverlayStore::System {
        // Android 9 and earlier have no `nsenter`. There the shell is in
        // init's mount namespace, whose mounts propagate to the zygotes, so
        // overlaying it there is enough. Only before Android 14: the APEX
        // store is mounted per namespace, so init's overlay would not reach
        // the zygotes.
        r#"elif [ "$(readlink /proc/self/ns/mnt)" = "$(readlink /proc/1/ns/mnt)" ]; then
  ns() { shift; "$@"; }
  PIDS=1
"#
    } else {
        ""
    };
    let label = if store == OverlayStore::System {
        format!(
            r#"# Label our cert like the store's own certs: system_security_cacerts_file
# from Android 10, plain system_file before it, where the former is not a type
# the policy knows, so an app reads a cert carrying it as unlabeled and is
# denied.
CTX=$(ls -Z "$SRC" 2>/dev/null | grep -v " {cert_filename}\$" | head -n 1)
CTX=${{CTX%% *}}
case "$CTX" in u:object_r:*) ;; *) CTX=u:object_r:system_security_cacerts_file:s0 ;; esac
"#
        )
    } else {
        "CTX=u:object_r:system_security_cacerts_file:s0\n".to_string()
    };
    format!(
        r#"SRC={src_dir}
TMP={stage_dir}
rm -rf "$TMP" && mkdir -p "$TMP" || exit 1
NCERTS=$(ls "$SRC" 2>/dev/null | wc -l)
cp "$SRC"/* "$TMP"/ 2>/dev/null || exit 1
rm -f "$TMP"/{cert_filename}
cp "{tmp_cert_path}" "$TMP"/{cert_filename} || exit 1
chmod 644 "$TMP"/* || exit 1
# Never mount a store smaller than the source: the staged set is the source
# certs plus ours, so its count is >= the source count (equal when ours is
# already present, e.g. an idempotent re-run over an existing overlay). A
# short count means the bulk copy failed; bail out (falling back to the user
# store) rather than mounting a depleted store that would strip trusted CAs
# from every app forked by the zygote.
[ "$(ls "$TMP" | wc -l)" -ge "$NCERTS" ] || exit 1
{label}if command -v nsenter >/dev/null 2>&1; then
  ns() {{ p=$1; shift; nsenter -t "$p" -m -- "$@"; }}
  PIDS="1 $(pidof zygote) $(pidof zygote64)"
{no_nsenter}else
  rm -rf "$TMP"
  exit 1
fi
ok=0
replaced=0
for PID in $PIDS; do
  [ -z "$PID" ] && continue
  stale=0
  if ns "$PID" test -f "$SRC"/{cert_filename} 2>/dev/null; then
    # Every Tapsmith CA has the same subject, hence this same filename, so a
    # present file is only ours if it is byte-identical (PILOT-712).
    if ns "$PID" cmp -s "$TMP"/{cert_filename} "$SRC"/{cert_filename} 2>/dev/null; then ok=1; continue; fi
    if ns "$PID" sh -c "cp $TMP/{cert_filename} $SRC/{cert_filename} && chmod 644 $SRC/{cert_filename} && chown 0:0 $SRC/{cert_filename} && chcon $CTX $SRC/{cert_filename}" 2>/dev/null \
      && ns "$PID" cmp -s "$TMP"/{cert_filename} "$SRC"/{cert_filename} 2>/dev/null; then
      ok=1; replaced=1; continue
    fi
    stale=1
  fi
  if ns "$PID" sh -c "mount -t tmpfs tmpfs $SRC && (cp $TMP/* $SRC/ && chmod 644 $SRC/* && chown 0:0 $SRC/* && chcon $CTX $SRC/* || (umount -l $SRC && exit 1))" 2>/dev/null; then
    ok=1
    [ "$stale" = 1 ] && replaced=1
  fi
done
rm -rf "$TMP"
[ "$replaced" = 1 ] && echo TAPSMITH_CA_OVERLAY_REPLACED
[ "$ok" = 1 ] && echo TAPSMITH_CA_OVERLAY_OK"#
    )
}

/// Run an adb command (with serial targeting) that may fail, returning combined
/// stdout + stderr regardless of exit code. Used for commands like `adb root`
/// and `adb remount` where error messages may appear on either stream.
async fn run_adb_lenient(serial: &str, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new("adb");
    cmd.arg("-s").arg(serial);
    cmd.args(args);

    debug!(serial = serial, args = ?args, "Running adb command (lenient)");

    let output = output_within(&mut cmd, DEFAULT_TIMEOUT).await?;

    let mut combined = output.stdout;
    if !output.stderr.is_empty() {
        if !combined.is_empty() {
            combined.push(b'\n');
        }
        combined.extend_from_slice(&output.stderr);
    }
    Ok(combined)
}

/// Whether the keyguard (lock screen) is currently showing, from the output
/// of `dumpsys window policy`. `None` when the dump carries none of the
/// fields we know (older/newer Android, or a failed command) — callers then
/// fall back to the unconditional unlock sequence.
///
/// `KeyguardStateMonitor.mIsShowing` is the authoritative flag; the
/// `KeyguardServiceDelegate.showing` line and `mDreamingLockscreen` back it
/// up on releases that print only one of them.
pub fn parse_keyguard_showing(dump: &str) -> Option<bool> {
    let mut seen = false;
    for token in dump.split_whitespace() {
        for key in ["mIsShowing=", "showing=", "mDreamingLockscreen="] {
            if let Some(rest) = token.strip_prefix(key) {
                seen = true;
                if rest.starts_with("true") {
                    return Some(true);
                }
            }
        }
    }
    seen.then_some(false)
}

/// Whether the screen is on, from the output of `dumpsys power`:
/// `mWakefulness=Awake` is on; `Asleep`, `Dozing` (always-on display) and
/// `Dreaming` (a screen saver) all need the wake key. `None` when the dump
/// has no `mWakefulness=` field (a failed command), so callers wake anyway.
/// The first field decides: on multi-display builds the global state comes
/// before the per-group ones.
pub fn parse_screen_awake(dump: &str) -> Option<bool> {
    dump.split_whitespace()
        .find_map(|token| token.strip_prefix("mWakefulness="))
        .map(|state| state == "Awake")
}

/// Ask the device whether its screen is on. See [`parse_screen_awake`] for
/// the `None` case.
pub async fn screen_awake(serial: &str) -> Option<bool> {
    let dump = shell_lenient(serial, "dumpsys power").await.ok()?;
    parse_screen_awake(&dump)
}

/// Ask the device whether its lock screen is showing. See
/// [`parse_keyguard_showing`] for the `None` case.
pub async fn keyguard_showing(serial: &str) -> Option<bool> {
    let dump = shell_lenient(serial, "dumpsys window policy").await.ok()?;
    parse_keyguard_showing(&dump)
}

/// Execute a shell command on the device, returning stdout as a String.
/// Unlike `shell()`, this does not fail on non-zero exit codes —
/// it returns stdout regardless, which is needed for commands like
/// `dumpsys` that may write to stdout before exiting with an error.
#[instrument]
pub async fn shell_lenient(serial: &str, command: &str) -> Result<String> {
    shell_lenient_with_timeout(serial, command, DEFAULT_TIMEOUT).await
}

/// Execute a shell command on the device with a caller-provided timeout,
/// returning stdout even when the command exits non-zero.
#[instrument]
pub async fn shell_lenient_with_timeout(
    serial: &str,
    command: &str,
    timeout: Duration,
) -> Result<String> {
    let mut cmd = Command::new("adb");
    cmd.arg("-s").arg(serial).arg("shell").arg(command);

    debug!(
        serial = serial,
        command = command,
        "Running adb shell (lenient)"
    );

    let output = output_within(&mut cmd, timeout).await?;

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// Whether `package` is installed on `serial`, as `pm path` answers:
/// `None` when it could not answer (adb failed, the device is gone or
/// offline, a timeout). See [`classify_pm_path`].
pub async fn package_install_state(serial: &str, package: &str) -> Option<bool> {
    let mut cmd = Command::new("adb");
    cmd.arg("-s")
        .arg(serial)
        .arg("shell")
        .arg(format!("pm path {package}"));
    let output = output_within(&mut cmd, DEFAULT_TIMEOUT).await.ok()?;
    classify_pm_path(
        output.status.success(),
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    )
}

/// What `adb shell pm path <pkg>` said: installed when it lists a
/// `package:` line; not installed only for pm's own answer for an unknown
/// package (a non-zero exit with nothing on stdout or stderr); `None` for
/// anything else, such as adb's "device offline" or "not found" on stderr.
pub fn classify_pm_path(success: bool, stdout: &str, stderr: &str) -> Option<bool> {
    if stdout
        .lines()
        .any(|line| line.trim_start().starts_with("package:"))
    {
        return Some(true);
    }
    if !stdout.trim().is_empty() || !stderr.trim().is_empty() {
        return None;
    }
    // A silent exit 0 without a package line is not pm's answer either.
    if success {
        None
    } else {
        Some(false)
    }
}

/// Parsed WebView debug socket entry from /proc/net/unix.
#[derive(Debug, Clone)]
pub struct WebViewSocket {
    pub socket_name: String,
    pub pid: i32,
    pub package_name: String,
}

/// List WebView debug sockets by parsing /proc/net/unix on the device.
///
/// Android exposes devtools_remote sockets for debuggable WebViews at
/// `@webview_devtools_remote_<pid>` or `@chrome_devtools_remote`.
#[instrument]
pub async fn list_webview_sockets(serial: &str) -> Result<Vec<WebViewSocket>> {
    let discovery_timeout = Duration::from_secs(5);
    let pid_lookup_timeout = Duration::from_secs(2);
    let unix_output = shell_lenient_with_timeout(
        serial,
        "cat /proc/net/unix 2>/dev/null | grep devtools_remote",
        discovery_timeout,
    )
    .await?;

    let mut sockets = Vec::new();

    for line in unix_output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }

        // /proc/net/unix format: Num RefCount Protocol Flags Type St Inode Path
        // The socket name is in the last field, prefixed with @
        let Some(path) = line.split_whitespace().last() else {
            continue;
        };
        let socket_name = path.trim_start_matches('@');
        if !socket_name.contains("devtools_remote") {
            continue;
        }

        // Extract PID from socket name: webview_devtools_remote_<pid>
        let pid: i32 = socket_name
            .rsplit('_')
            .next()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);

        sockets.push(WebViewSocket {
            socket_name: socket_name.to_string(),
            pid,
            package_name: String::new(),
        });
    }

    if sockets.is_empty() {
        return Ok(sockets);
    }

    // Resolve PIDs to package names via /proc/<pid>/cmdline (more reliable
    // than parsing `ps` output, which varies across Android versions).
    for socket in &mut sockets {
        if socket.pid > 0 {
            if let Ok(cmdline) = shell_lenient_with_timeout(
                serial,
                &format!("cat /proc/{}/cmdline", socket.pid),
                pid_lookup_timeout,
            )
            .await
            {
                let pkg = cmdline.trim_matches('\0').trim();
                if !pkg.is_empty() {
                    socket.package_name = pkg.to_string();
                }
            }
        }
    }

    debug!(count = sockets.len(), "Found WebView debug sockets");
    Ok(sockets)
}

/// Forward a local TCP port to a device-side abstract Unix socket with a
/// caller-provided timeout.
#[instrument]
pub async fn forward_abstract_socket_with_timeout(
    serial: &str,
    host_port: u16,
    socket_name: &str,
    timeout: Duration,
) -> Result<()> {
    let host_arg = format!("tcp:{host_port}");
    let device_arg = format!("localabstract:{socket_name}");
    run_adb(Some(serial), &["forward", &host_arg, &device_arg], timeout).await?;
    debug!(
        host_port,
        socket_name, "Abstract socket forwarding established"
    );
    Ok(())
}

// ─── iptables transparent redirect (PILOT-187) ───

const IPTABLES_CHAIN: &str = "TAPSMITH_REDIRECT";
/// Sub-chain that sends OS-service UIDs' traffic to the proxy's OS-service
/// listener (PILOT-782). Jumped to from [`IPTABLES_CHAIN`] by owner match.
const IPTABLES_OS_SERVICE_CHAIN: &str = "TAPSMITH_OS_SERVICE";
/// Filter-table chain that refuses outbound QUIC (UDP 443) while capture is
/// active (PILOT-1393). See [`iptables_redirect_commands`].
const IPTABLES_NO_QUIC_CHAIN: &str = "TAPSMITH_NO_QUIC";

/// Where OS-service traffic goes in the transparent redirect (PILOT-782): the
/// device port `adb reverse` maps to the proxy's OS-service listener, and the
/// UID ranges that count as OS services.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsServiceRedirect {
    pub device_port: u16,
    pub uid_ranges: Vec<(u32, u32)>,
}

/// Every UID below this is a system UID (root, system, shell, …), not an app.
const FIRST_APPLICATION_UID: u32 = 10_000;
/// Per-user app UIDs end here; anything above belongs to another user or an
/// isolated process and is left unattributed.
const LAST_APPLICATION_UID: u32 = 19_999;

/// The UIDs of the device's OS services, as inclusive ranges: every UID below
/// [`FIRST_APPLICATION_UID`], plus the UIDs of system packages (Google Play
/// services, the Play Store, Chrome on a Google APIs image…). An app
/// installed as a user app, the app under test included, is never among them;
/// a system app (Chrome serving a Custom Tab, the downloads provider) is, even
/// when it works on an app's behalf. Best-effort: when
/// the package list cannot be read, only the system-UID range is returned.
pub async fn os_service_uid_ranges(serial: &str) -> Vec<(u32, u32)> {
    let listing = match shell_lenient(serial, "pm list packages -s -U").await {
        Ok(out) => out,
        Err(e) => {
            debug!(%serial, "listing system packages failed: {e}");
            String::new()
        }
    };
    parse_os_service_uid_ranges(&listing)
}

/// Pure half of [`os_service_uid_ranges`]: the `uid:` values of
/// `pm list packages -s -U` (`package:com.google.android.gms uid:10123`, with
/// a comma-separated list on multi-user devices), merged with the system-UID
/// range into sorted, coalesced ranges.
fn parse_os_service_uid_ranges(listing: &str) -> Vec<(u32, u32)> {
    let mut uids: Vec<u32> = listing
        .lines()
        .filter_map(|line| line.split_once("uid:").map(|(_, rest)| rest))
        .flat_map(|rest| rest.split(',').filter_map(|u| u.trim().parse::<u32>().ok()))
        .filter(|uid| (FIRST_APPLICATION_UID..=LAST_APPLICATION_UID).contains(uid))
        .collect();
    uids.sort_unstable();
    uids.dedup();
    let mut ranges = vec![(0, FIRST_APPLICATION_UID - 1)];
    for uid in uids {
        let last = ranges.last_mut().expect("starts non-empty");
        if uid == last.1 + 1 {
            last.1 = uid;
        } else {
            ranges.push((uid, uid));
        }
    }
    ranges
}

/// Whether the device can route IPv6 traffic off-device, i.e. whether it has an
/// IPv6 default route.
///
/// [`setup_iptables_redirect`] only installs **IPv4** rules (`iptables`, not
/// `ip6tables`), so when a device has working IPv6 egress an app that prefers
/// IPv6 connects straight out and never reaches the proxy. That traffic is
/// invisible rather than merely undecrypted: no capture entry, and not even the
/// `CONNECT ... passthrough` marker a tunnelled connection leaves, so it looks
/// to a user exactly like the app made no request at all.
///
/// An IPv6 `nat` table cannot be assumed — Android emulator kernels routinely
/// ship without `ip6table_nat` (`ip6tables -t nat` fails outright there), so a
/// matching `ip6tables ... REDIRECT` rule is not a portable fix. Detecting the
/// exposure and telling the user is, which is what the caller does with this.
///
/// Best-effort: any failure to query reports `false` (assume no IPv6 egress)
/// rather than emitting a warning we cannot substantiate.
pub async fn has_ipv6_default_route(serial: &str) -> bool {
    shell_lenient(serial, "ip -6 route show default")
        .await
        .map(|out| parse_has_default_route(&out))
        .unwrap_or(false)
}

/// Pure half of [`has_ipv6_default_route`]: does `ip -6 route show default`
/// output actually name a default route?
///
/// Matching on the `default` prefix rather than mere non-emptiness matters —
/// `ip` writes errors ("Error: ipv6: Address family not supported") to stdout on
/// some Android builds, and treating that as a route would warn every user on a
/// device that has no IPv6 at all.
fn parse_has_default_route(output: &str) -> bool {
    output
        .lines()
        .any(|line| line.trim_start().starts_with("default"))
}

/// Set up iptables rules to transparently redirect HTTP (80) and HTTPS (443)
/// traffic, plus configured cleartext HTTP ports, through the proxy port.
/// Returns `true` on success.
///
/// Uses a dedicated chain (`TAPSMITH_REDIRECT`) for easy identification and
/// cleanup. Traffic destined for `127.0.0.1` is excluded to prevent redirect
/// loops (the proxy is reached via `adb reverse` on loopback).
///
/// With `os_service`, OS-service UIDs' traffic goes to its own port instead,
/// so the proxy can tell it from the app's (PILOT-782). That part is
/// best-effort: if the owner-match rules cannot be installed, the redirect is
/// set up without them and every connection stays unattributed, as before.
pub async fn setup_iptables_redirect(
    serial: &str,
    proxy_port: u16,
    http_ports: &[u16],
    os_service: Option<&OsServiceRedirect>,
) -> bool {
    if let Some(os_service) = os_service {
        if setup_iptables_redirect_with(serial, proxy_port, http_ports, Some(os_service)).await {
            return true;
        }
        warn!(
            %serial,
            "iptables redirect with owner-match rules failed; retrying without them, so OS-service traffic will not be told apart from the app's"
        );
    }
    setup_iptables_redirect_with(serial, proxy_port, http_ports, None).await
}

async fn setup_iptables_redirect_with(
    serial: &str,
    proxy_port: u16,
    http_ports: &[u16],
    os_service: Option<&OsServiceRedirect>,
) -> bool {
    // Clean up any stale chain from a prior crash
    cleanup_iptables_redirect(serial).await;

    let commands = iptables_redirect_commands(proxy_port, http_ports, os_service);

    if !apply_iptables_commands(serial, &commands).await {
        return false;
    }

    // Verify the chain is actually in the OUTPUT path. On slow CI emulators
    // the iptables commands above can report success but the rules may not
    // be active yet (kernel module loading race). A quick list-check catches
    // this so the caller can fall back to the HTTP proxy setting.
    if !verify_iptables_chain(serial).await {
        warn!(%serial, "iptables verification failed — chain not in OUTPUT, retrying setup");
        cleanup_iptables_redirect(serial).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        if !apply_iptables_commands(serial, &commands).await {
            return false;
        }
        // Re-verify after retry
        if !verify_iptables_chain(serial).await {
            warn!(%serial, "iptables verification failed after retry — giving up");
            cleanup_iptables_redirect(serial).await;
            return false;
        }
    }

    // Brief settle delay — give the kernel time to fully activate the rules
    // for new TCP connections before the caller starts routing traffic.
    tokio::time::sleep(Duration::from_millis(100)).await;

    info!(
        %serial,
        proxy_port,
        os_service_port = os_service.map(|o| o.device_port),
        "iptables transparent redirect configured"
    );
    true
}

fn iptables_redirect_commands(
    proxy_port: u16,
    http_ports: &[u16],
    os_service: Option<&OsServiceRedirect>,
) -> Vec<String> {
    let mut ports = vec![80, 443];
    ports.extend_from_slice(http_ports);
    ports.sort_unstable();
    ports.dedup();
    let mut commands = vec![
        format!("iptables -t nat -N {IPTABLES_CHAIN}"),
        format!("iptables -t nat -A {IPTABLES_CHAIN} -d 127.0.0.0/8 -j RETURN"),
    ];
    if let Some(os_service) = os_service {
        // An OS-service UID jumps to the sub-chain, which redirects the
        // captured ports to the OS-service listener. Any other port falls
        // back through to the rules below, which do not match it either.
        commands.push(format!("iptables -t nat -N {IPTABLES_OS_SERVICE_CHAIN}"));
        for &port in &ports {
            commands.push(format!(
                "iptables -t nat -A {IPTABLES_OS_SERVICE_CHAIN} -p tcp --dport {port} -j REDIRECT --to-port {}",
                os_service.device_port
            ));
        }
        for &(first, last) in &os_service.uid_ranges {
            let uids = if first == last {
                first.to_string()
            } else {
                format!("{first}-{last}")
            };
            commands.push(format!(
                "iptables -t nat -A {IPTABLES_CHAIN} -p tcp -m owner --uid-owner {uids} -j {IPTABLES_OS_SERVICE_CHAIN}"
            ));
        }
    }
    for port in ports {
        commands.push(format!("iptables -t nat -A {IPTABLES_CHAIN} -p tcp --dport {port} -j REDIRECT --to-port {proxy_port}"));
    }
    commands.push(format!("iptables -t nat -I OUTPUT -j {IPTABLES_CHAIN}"));
    // HTTP/3 (PILOT-1393). The rules above only redirect TCP, so once a
    // response advertises `alt-svc: h3`, Chromium clients (WebView, Cronet)
    // send later requests as QUIC over UDP 443 straight to the server, past
    // the proxy: routes never fire, waits time out, the trace misses them.
    // Refuse that UDP so they fall back to TCP, as iOS capture does by
    // dropping non-DNS UDP. A locally generated packet refused here makes the
    // client's send fail at once (EPERM), and REJECT also answers with an ICMP
    // port-unreachable, so Chromium marks the alternative broken and uses TCP
    // instead of waiting out a handshake timeout. The filter table, unlike nat, sees every packet, so a QUIC
    // connection already open when capture starts is cut off too. Only port
    // 443: unlike iOS's per-process redirect this rule is device-wide, and
    // refusing all UDP would break NTP, WebRTC media and the like for every
    // app. Loopback is exempt so a local HTTP/3 server stays reachable.
    commands.extend([
        format!("iptables -N {IPTABLES_NO_QUIC_CHAIN}"),
        format!("iptables -A {IPTABLES_NO_QUIC_CHAIN} -d 127.0.0.0/8 -j RETURN"),
        format!("iptables -A {IPTABLES_NO_QUIC_CHAIN} -p udp --dport 443 -j REJECT"),
        format!("iptables -I OUTPUT -j {IPTABLES_NO_QUIC_CHAIN}"),
    ]);
    commands
}

/// The shell calls [`cleanup_iptables_redirect`] makes, one per chain
/// [`iptables_redirect_commands`] creates: unhook it from `OUTPUT`, then flush
/// and delete it. Any step may fail because there is nothing to remove, which
/// is fine; `;` lets the later steps run anyway.
fn iptables_cleanup_commands() -> Vec<String> {
    vec![
        format!(
            "iptables -t nat -D OUTPUT -j {IPTABLES_CHAIN}; iptables -t nat -F {IPTABLES_CHAIN}; iptables -t nat -X {IPTABLES_CHAIN}"
        ),
        // The OS-service sub-chain, once nothing jumps to it (PILOT-782).
        format!(
            "iptables -t nat -F {IPTABLES_OS_SERVICE_CHAIN}; iptables -t nat -X {IPTABLES_OS_SERVICE_CHAIN}"
        ),
        format!(
            "iptables -D OUTPUT -j {IPTABLES_NO_QUIC_CHAIN}; iptables -F {IPTABLES_NO_QUIC_CHAIN}; iptables -X {IPTABLES_NO_QUIC_CHAIN}"
        ),
    ]
}

async fn apply_iptables_commands(serial: &str, commands: &[String]) -> bool {
    for cmd in commands {
        if let Err(e) = shell(serial, cmd).await {
            warn!(%serial, cmd, "iptables command failed: {e}");
            cleanup_iptables_redirect(serial).await;
            return false;
        }
    }
    true
}

/// Verify the iptables chains are active in the OUTPUT path. Retries up to 3
/// times with 200ms sleeps to handle kernel module loading races on slow
/// CI emulators.
async fn verify_iptables_chain(serial: &str) -> bool {
    for attempt in 1..=3 {
        // Both the nat redirect and the filter-table QUIC block must be
        // hooked into OUTPUT.
        match shell(
            serial,
            &format!(
                "iptables -t nat -L OUTPUT -n | grep {IPTABLES_CHAIN}; iptables -L OUTPUT -n | grep {IPTABLES_NO_QUIC_CHAIN}"
            ),
        )
        .await
        {
            Ok(output)
                if output.contains(IPTABLES_CHAIN) && output.contains(IPTABLES_NO_QUIC_CHAIN) =>
            {
                debug!(%serial, attempt, "iptables chains verified in OUTPUT");
                return true;
            }
            _ => {
                if attempt < 3 {
                    debug!(%serial, attempt, "iptables chain not yet visible, retrying");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
        }
    }
    false
}

/// Remove the iptables chains [`setup_iptables_redirect`] installs and their
/// references from OUTPUT. Safe to call even if they don't exist.
pub async fn cleanup_iptables_redirect(serial: &str) {
    for cmd in iptables_cleanup_commands() {
        let _ = shell_with_timeout(serial, &cmd, CLEANUP_TIMEOUT).await;
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    #[test]
    fn secret_shell_script_reads_the_secret_from_stdin() {
        assert_eq!(
            super::secret_shell_script("T", r#"echo "$T""#),
            r#"IFS= read -r T; echo "$T""#
        );
    }

    #[tokio::test]
    async fn run_with_input_feeds_stdin_and_reports_failures() {
        let out = super::run_with_input("cat", &[], Some(b"s3cret\n"), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(out, b"s3cret\n");
        // Without input, stdin is closed rather than inherited.
        let out = super::run_with_input("cat", &[], None, Duration::from_secs(5))
            .await
            .unwrap();
        assert!(out.is_empty());
        let err = super::run_with_input(
            "sh",
            &["-c", "echo nope >&2; exit 3"],
            None,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err()
        .to_string();
        // Said once: "exit status: 3", never "exit exit status: 3" (PILOT-1533).
        assert!(
            err.starts_with("sh command failed (exit status: 3): nope"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn the_secret_shell_script_hands_the_secret_to_the_command() {
        // The same script a device shell runs, run by the host's sh.
        let script = super::secret_shell_script("T", r#"echo "got:$T""#);
        let out = super::run_with_input(
            "sh",
            &["-c", &script],
            Some(b"s3cret\n"),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(out, b"got:s3cret\n");
    }

    #[tokio::test]
    async fn run_with_input_times_out_as_a_typed_adb_timeout() {
        let err = super::run_with_input("sleep", &["1"], None, Duration::from_millis(50))
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<super::AdbTimeout>().is_some(), "{err}");
    }

    /// A shell that touches `marker` after a pause: if the timeout did not
    /// kill it, the marker appears once the pause is over.
    fn touch_after_pause(marker: &std::path::Path) -> String {
        format!("sleep 0.4; touch '{}'", marker.display())
    }

    #[tokio::test]
    async fn run_with_input_kills_the_child_it_timed_out() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("survived");
        let script = touch_after_pause(&marker);
        super::run_with_input("sh", &["-c", &script], None, Duration::from_millis(50))
            .await
            .unwrap_err();
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(!marker.exists(), "the timed-out child kept running");
    }

    #[tokio::test]
    async fn output_within_kills_the_child_it_timed_out() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("survived");
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(touch_after_pause(&marker));
        output_within(&mut cmd, Duration::from_millis(50))
            .await
            .unwrap_err();
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(!marker.exists(), "the timed-out child kept running");
    }

    #[tokio::test]
    async fn a_timed_out_command_is_a_typed_timeout() {
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30");

        let err = output_within(&mut cmd, Duration::from_millis(50))
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<AdbTimeout>().is_some());
        assert_eq!(err.to_string(), "adb command timed out after 50ms");
    }

    #[test]
    fn capture_ports_keep_defaults_and_loopback_exclusion() {
        let commands = super::iptables_redirect_commands(45678, &[8080, 9099, 8080, 80], None);
        assert!(commands[1].contains("127.0.0.0/8 -j RETURN"));
        for port in [80, 443, 8080, 9099] {
            assert_eq!(
                commands
                    .iter()
                    .filter(|c| c.contains(&format!("-p tcp --dport {port} ")))
                    .count(),
                1
            );
        }
        assert!(commands
            .iter()
            .any(|c| c == "iptables -t nat -I OUTPUT -j TAPSMITH_REDIRECT"));
        assert!(!commands.iter().any(|c| c.contains("owner")));
    }

    // PILOT-1393: HTTP/3 runs over UDP, which the nat REDIRECT rules never
    // see. While capture is active, QUIC on :443 is refused in the filter
    // table so WebView/Cronet fall back to TCP, where the proxy sees it —
    // except loopback, so a local HTTP/3 server stays reachable.
    #[test]
    fn quic_is_rejected_so_clients_fall_back_to_tcp() {
        let commands = super::iptables_redirect_commands(45678, &[], None);
        let pos = |needle: &str| {
            commands
                .iter()
                .position(|c| c == needle)
                .unwrap_or_else(|| panic!("no command {needle:?}: {commands:#?}"))
        };
        let create = pos("iptables -N TAPSMITH_NO_QUIC");
        let loopback = pos("iptables -A TAPSMITH_NO_QUIC -d 127.0.0.0/8 -j RETURN");
        let reject = pos("iptables -A TAPSMITH_NO_QUIC -p udp --dport 443 -j REJECT");
        let jump = pos("iptables -I OUTPUT -j TAPSMITH_NO_QUIC");
        assert!(create < loopback && loopback < reject && reject < jump);
        // Only UDP 443 is refused: DNS and every other UDP flow keep working.
        let quic_rules: Vec<_> = commands
            .iter()
            .filter(|c| c.starts_with("iptables -A TAPSMITH_NO_QUIC"))
            .collect();
        assert_eq!(quic_rules.len(), 2, "{quic_rules:#?}");
        // The filter-table rules are installed whether or not OS services get
        // their own listener.
        let os = super::OsServiceRedirect {
            device_port: 45679,
            uid_ranges: vec![(0, 9999)],
        };
        assert!(super::iptables_redirect_commands(45678, &[], Some(&os))
            .iter()
            .any(|c| c == "iptables -I OUTPUT -j TAPSMITH_NO_QUIC"));
    }

    #[test]
    fn cleanup_removes_the_quic_block_with_the_redirect() {
        // One shell call may run several commands; check the order of all of them.
        let cleanup: Vec<String> = super::iptables_cleanup_commands()
            .iter()
            .flat_map(|c| c.split("; ").map(str::to_string).collect::<Vec<_>>())
            .collect();
        let pos = |needle: &str| {
            cleanup
                .iter()
                .position(|c| c.contains(needle))
                .unwrap_or_else(|| panic!("no cleanup command {needle:?}: {cleanup:#?}"))
        };
        // Each chain is unhooked from OUTPUT before it is flushed and deleted.
        assert!(
            pos("iptables -D OUTPUT -j TAPSMITH_NO_QUIC") < pos("iptables -F TAPSMITH_NO_QUIC")
        );
        assert!(pos("iptables -F TAPSMITH_NO_QUIC") < pos("iptables -X TAPSMITH_NO_QUIC"));
        assert!(
            pos("iptables -t nat -D OUTPUT -j TAPSMITH_REDIRECT")
                < pos("iptables -t nat -F TAPSMITH_REDIRECT")
        );
        assert!(pos("iptables -t nat -X TAPSMITH_REDIRECT") < pos("-X TAPSMITH_OS_SERVICE"));
        // Every chain setup creates is removed again.
        for created in super::iptables_redirect_commands(
            1,
            &[],
            Some(&super::OsServiceRedirect {
                device_port: 2,
                uid_ranges: vec![(0, 9999)],
            }),
        )
        .iter()
        .filter_map(|c| {
            c.split_once(" -N ")
                .map(|(table, chain)| (table.to_string(), chain.to_string()))
        }) {
            let (table, chain) = created;
            assert!(
                cleanup
                    .iter()
                    .any(|c| c.contains(&format!("{table} -X {chain}"))),
                "{table} {chain} is never deleted: {cleanup:#?}"
            );
        }
    }

    // PILOT-782: OS-service UIDs jump to a sub-chain that redirects every
    // captured port to the OS-service listener, ahead of the app rules.
    #[test]
    fn os_service_uids_are_redirected_to_their_own_port() {
        let os = super::OsServiceRedirect {
            device_port: 45679,
            uid_ranges: vec![(0, 10169), (10171, 10171)],
        };
        let commands = super::iptables_redirect_commands(45678, &[8080], Some(&os));
        let pos = |needle: &str| {
            commands
                .iter()
                .position(|c| c.contains(needle))
                .unwrap_or_else(|| panic!("no command contains {needle:?}: {commands:#?}"))
        };
        assert!(pos("-N TAPSMITH_OS_SERVICE") < pos("--uid-owner 0-10169 -j TAPSMITH_OS_SERVICE"));
        assert!(commands
            .iter()
            .any(|c| c.ends_with("--uid-owner 10171 -j TAPSMITH_OS_SERVICE")));
        for port in [80, 443, 8080] {
            assert!(commands.iter().any(|c| c.contains(&format!(
                "-A TAPSMITH_OS_SERVICE -p tcp --dport {port} -j REDIRECT --to-port 45679"
            ))));
        }
        // The jumps come before the app redirect, and after the loopback exclusion.
        assert!(pos("127.0.0.0/8 -j RETURN") < pos("--uid-owner 0-10169"));
        assert!(
            pos("--uid-owner 10171")
                < pos("-A TAPSMITH_REDIRECT -p tcp --dport 80 -j REDIRECT --to-port 45678")
        );
        // The chain is hooked into OUTPUT only once every nat rule is in it.
        let last_nat_rule = commands
            .iter()
            .rposition(|c| c.starts_with("iptables -t nat -A"))
            .unwrap();
        assert!(pos("iptables -t nat -I OUTPUT -j TAPSMITH_REDIRECT") > last_nat_rule);
    }

    #[test]
    fn os_service_uid_ranges_merge_system_packages_with_system_uids() {
        let listing = "package:com.google.android.gms uid:10123\n\
                       package:com.android.chrome uid:10124\n\
                       package:android uid:1000\n\
                       package:com.android.vending uid:10000\n\
                       package:com.android.systemui uid:10125,1010125\n\
                       package:com.android.phone uid:1001\n\
                       package:com.android.shell uid:2000\n\
                       package:com.example.sys uid:10200\n\
                       garbage line\n";
        assert_eq!(
            super::parse_os_service_uid_ranges(listing),
            vec![(0, 10000), (10123, 10125), (10200, 10200)]
        );
        // Unreadable listing: the system-UID range alone.
        assert_eq!(super::parse_os_service_uid_ranges(""), vec![(0, 9999)]);
    }

    use super::*;

    // ─── Keyguard state ───

    #[test]
    fn keyguard_not_showing_on_an_unlocked_device() {
        let dump = "    mKeyguardOccluded=false mKeyguardOccludedChanged=false\n    KeyguardServiceDelegate\n      showing=false\n      occluded=false\n      KeyguardStateMonitor\n        mIsShowing=false\n";
        assert_eq!(parse_keyguard_showing(dump), Some(false));
    }

    #[test]
    fn keyguard_showing_when_any_flag_is_true() {
        assert_eq!(
            parse_keyguard_showing("KeyguardServiceDelegate\n  showing=true\n"),
            Some(true)
        );
        assert_eq!(
            parse_keyguard_showing(
                "  showing=false\n  KeyguardStateMonitor\n    mIsShowing=true\n"
            ),
            Some(true)
        );
        assert_eq!(
            parse_keyguard_showing("    mShowingDream=false mDreamingLockscreen=true\n"),
            Some(true),
            "flags sharing a line with others are still read"
        );
    }

    #[test]
    fn keyguard_state_unknown_without_the_fields() {
        assert_eq!(parse_keyguard_showing(""), None);
        assert_eq!(
            parse_keyguard_showing("WINDOW MANAGER POLICY STATE\n  mAwake=true\n"),
            None
        );
    }

    // ─── CA trust store ───

    #[test]
    fn runtime_trust_store_is_system_before_android_14_and_apex_from_it() {
        for sdk in [26, 29, 30, 33] {
            assert_eq!(
                runtime_trust_store_dir(Some(sdk)),
                SYSTEM_CA_CERT_DIR,
                "API {sdk}"
            );
        }
        for sdk in [34, 36] {
            assert_eq!(
                runtime_trust_store_dir(Some(sdk)),
                APEX_CA_CERT_DIR,
                "API {sdk}"
            );
        }
        // Unknown level: the system store, as before.
        assert_eq!(runtime_trust_store_dir(None), SYSTEM_CA_CERT_DIR);
    }

    // ─── Screen wakefulness ───

    #[test]
    fn screen_awake_only_when_wakefulness_is_awake() {
        let dump = "POWER MANAGER (dumpsys power)\n\nPower Manager State:\n  mDirty=0x0\n  mWakefulness=Awake\n  mWakefulnessChanging=false\n";
        assert_eq!(parse_screen_awake(dump), Some(true));
        for state in ["Asleep", "Dozing", "Dreaming"] {
            assert_eq!(
                parse_screen_awake(&format!("  mWakefulness={state}\n")),
                Some(false),
                "{state} needs the wake key"
            );
        }
    }

    #[test]
    fn screen_awake_reads_the_first_wakefulness_field() {
        // `mWakefulnessChanging=` and `mWakefulnessRaw=` are other fields,
        // and the global state comes before any per-group one.
        let dump = "  mWakefulnessChanging=false\n  mWakefulnessRaw=Awake\n  mWakefulness=Asleep\n  groupId=0 mWakefulness=Awake\n";
        assert_eq!(parse_screen_awake(dump), Some(false));
    }

    #[test]
    fn screen_state_unknown_without_the_field() {
        assert_eq!(parse_screen_awake(""), None);
        assert_eq!(parse_screen_awake("Can't find service: power\n"), None);
    }

    // ─── IPv6 default-route detection ───

    #[test]
    fn ipv6_default_route_detected_from_route_output() {
        // Real `ip -6 route show default` output from a device with IPv6.
        assert!(parse_has_default_route(
            "default via fe80::1 dev wlan0 proto ra metric 1024 expires 1799sec"
        ));
        // Leading whitespace must not hide the route.
        assert!(parse_has_default_route("  default dev wlan0 metric 1024"));
    }

    #[test]
    fn ipv6_default_route_absent_for_empty_or_error_output() {
        // Emulators typically have IPv6 addresses but no default route.
        assert!(!parse_has_default_route(""));
        assert!(!parse_has_default_route("\n  \n"));
        // `ip` reports some failures on stdout; those must not read as a route,
        // or every IPv6-less device would get the bypass warning.
        assert!(!parse_has_default_route(
            "Error: ipv6: Address family not supported by protocol."
        ));
        // A non-default route is not egress.
        assert!(!parse_has_default_route(
            "fec0::/64 dev eth0 proto kernel metric 256"
        ));
    }

    // ─── pm path classification (PILOT-1533) ───

    #[test]
    fn pm_path_is_not_installed_only_for_pms_silent_failure() {
        assert_eq!(
            classify_pm_path(true, "package:/data/app/base.apk\n", ""),
            Some(true)
        );
        assert_eq!(classify_pm_path(false, "", ""), Some(false));
        // A device that went away mid-run: adb's error, not pm's answer.
        assert_eq!(
            classify_pm_path(false, "", "adb: device 'emulator-5554' not found\n"),
            None
        );
        assert_eq!(classify_pm_path(false, "", "error: device offline\n"), None);
        assert_eq!(
            classify_pm_path(true, "Error: Could not access the Package Manager\n", ""),
            None
        );
        assert_eq!(classify_pm_path(true, "", ""), None);
    }

    // ─── Retryable ADB transport errors ───

    #[test]
    fn retryable_adb_transport_error_matches_offline_device() {
        assert!(is_retryable_adb_transport_error(
            "adb command failed (exit status: 1): adb: device offline"
        ));
    }

    #[test]
    fn retryable_adb_transport_error_matches_missing_device() {
        assert!(is_retryable_adb_transport_error(
            "adb command failed (exit status: 1): error: no devices/emulators found"
        ));
        assert!(is_retryable_adb_transport_error(
            "adb command failed (exit status: 1): error: device 'emulator-5554' not found"
        ));
    }

    #[test]
    fn retryable_adb_transport_error_rejects_install_semantic_failure() {
        assert!(!is_retryable_adb_transport_error(
            "adb command failed (exit status: 1): Failure [INSTALL_FAILED_VERSION_DOWNGRADE]"
        ));
    }

    #[test]
    fn retryable_adb_transport_error_rejects_unauthorized_device() {
        assert!(!is_retryable_adb_transport_error(
            "adb command failed (exit status: 1): error: device unauthorized"
        ));
    }

    // ─── parse_incompatible_package ───

    #[test]
    fn parse_incompatible_package_modern_adb_inline_format() {
        // Modern (streamed-install) adb embeds the failure mid-line in stderr.
        let msg = "adb command failed (exit status: 1): \
            adb: failed to install /tmp/agent.apk: \
            Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package \
            dev.tapsmith.agent signatures do not match newer version; ignoring!]";
        assert_eq!(parse_incompatible_package(msg), Some("dev.tapsmith.agent"));
    }

    #[test]
    fn parse_incompatible_package_legacy_line_start_format() {
        let msg = "adb command failed (exit status: 1): \nPerforming Push Install\n\
            Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: \
            Package dev.tapsmith.agent.test signatures do not match previously installed version]";
        assert_eq!(
            parse_incompatible_package(msg),
            Some("dev.tapsmith.agent.test")
        );
    }

    #[test]
    fn parse_incompatible_package_trims_trailing_bracket() {
        let msg = "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.example]";
        assert_eq!(parse_incompatible_package(msg), Some("com.example"));
    }

    #[test]
    fn parse_incompatible_package_ignores_other_failures() {
        assert_eq!(
            parse_incompatible_package(
                "Failure [INSTALL_FAILED_VERSION_DOWNGRADE: Existing package com.example]"
            ),
            None
        );
        assert_eq!(parse_incompatible_package("adb: device offline"), None);
    }

    #[test]
    fn parse_incompatible_package_ignores_text_before_failure_marker() {
        // A crafted APK path mentioning "Existing package evil.pkg" before the
        // failure marker must not be parsed — only the bracketed detail counts.
        let msg = "adb: failed to install '/tmp/Existing package evil.pkg.apk': \
            Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package real.pkg signatures]";
        assert_eq!(parse_incompatible_package(msg), Some("real.pkg"));
        // And with no failure marker at all, nothing is parsed.
        let msg = "adb: failed to install '/tmp/Existing package evil.pkg.apk': device offline";
        assert_eq!(parse_incompatible_package(msg), None);
    }

    #[test]
    fn parse_incompatible_package_does_not_parse_across_lines() {
        // A failure line missing its closing bracket must not let parsing
        // continue into later lines, which can contain the APK path.
        let msg = "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match\n\
            adb: failed to install '/tmp/Existing package evil.pkg.apk']";
        assert_eq!(parse_incompatible_package(msg), None);
    }

    #[test]
    fn parse_incompatible_package_rejects_non_package_tokens() {
        // Package names must start with a letter.
        let msg =
            "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package 123.abc signatures]";
        assert_eq!(parse_incompatible_package(msg), None);
        // Single-segment tokens (no dot) are not installable package names —
        // this guards the wording "Package signatures do not match..." where
        // the package name is omitted and "signatures" follows the keyword.
        let msg = "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: \
            Package signatures do not match the previously installed version; ignoring!]";
        assert_eq!(parse_incompatible_package(msg), None);
    }

    // ─── parse_devices ───

    #[test]
    fn parse_devices_keeps_online_device_with_model() {
        let out = "List of devices attached\n\
            emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1\n";
        let devices = parse_devices(out);
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].serial, "emulator-5554");
        assert_eq!(devices[0].state, "device");
        assert_eq!(devices[0].model, "sdk_gphone64_arm64");
        assert!(devices[0].is_online());
    }

    #[test]
    fn parse_devices_unauthorized() {
        let out = "List of devices attached\n\
            R5CR1234XYZ            unauthorized usb:1-1 transport_id:2\n";
        let devices = parse_devices(out);
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].serial, "R5CR1234XYZ");
        assert_eq!(devices[0].state, "unauthorized");
        assert_eq!(devices[0].model, "");
        assert!(!devices[0].is_online());
    }

    #[test]
    fn parse_devices_offline_without_descriptors() {
        let out = "List of devices attached\nemulator-5556\toffline\n";
        let devices = parse_devices(out);
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].state, "offline");
    }

    #[test]
    fn parse_devices_keeps_the_whole_multi_word_no_permissions_state() {
        let out = "List of devices attached\n\
            0123456789ABCDEF       no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-4 transport_id:3\n";
        let devices = parse_devices(out);
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].serial, "0123456789ABCDEF");
        assert_eq!(
            devices[0].state,
            "no permissions (missing udev rules? user is in the plugdev group); \
             see [http://developer.android.com/tools/device.html]"
        );
        assert!(!devices[0].is_online());
    }

    #[test]
    fn parse_devices_ignores_header_blank_and_daemon_lines() {
        let out = "* daemon not running; starting now at tcp:5037\n\
            * daemon started successfully\n\
            List of devices attached\n\
            \n\
            HVA123456              device model:Pixel_7 transport_id:4\n\
            emulator-5554          unauthorized transport_id:5\n\n";
        let devices = parse_devices(out);
        let summary: Vec<(&str, &str, &str)> = devices
            .iter()
            .map(|d| (d.serial.as_str(), d.state.as_str(), d.model.as_str()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("HVA123456", "device", "Pixel_7"),
                ("emulator-5554", "unauthorized", ""),
            ]
        );
    }

    #[test]
    fn parse_devices_missing_state_is_unknown() {
        let devices = parse_devices("List of devices attached\nABC123\n");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].state, "unknown");
    }

    // ─── AdbDevice::is_online ───

    #[test]
    fn is_online_device_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(dev.is_online());
    }

    #[test]
    fn is_online_offline_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "offline".into(),
            model: String::new(),
        };
        assert!(!dev.is_online());
    }

    #[test]
    fn is_online_unauthorized_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "unauthorized".into(),
            model: String::new(),
        };
        assert!(!dev.is_online());
    }

    #[test]
    fn is_online_unknown_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "unknown".into(),
            model: String::new(),
        };
        assert!(!dev.is_online());
    }

    #[test]
    fn is_online_ignores_trailing_words_an_unrecognised_descriptor_left_in_the_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "device Product:X".into(),
            model: String::new(),
        };
        assert!(dev.is_online());
    }

    #[test]
    fn is_online_empty_state() {
        let dev = AdbDevice {
            serial: "ABC123".into(),
            state: "".into(),
            model: String::new(),
        };
        assert!(!dev.is_online());
    }

    // ─── root_step (PILOT-831) ───

    #[test]
    fn root_step_skips_root_when_adbd_already_is() {
        assert_eq!(
            root_step(true, Some(true), None, None),
            RootStep::AlreadyRoot
        );
        assert_eq!(
            root_step(false, Some(true), None, None),
            RootStep::AlreadyRoot
        );
    }

    // At selection, before this daemon starts its agent, root as before —
    // even when `id` did not answer.
    #[test]
    fn root_step_restarts_adbd_before_the_daemons_agent_runs() {
        assert_eq!(root_step(false, Some(false), None, None), RootStep::Restart);
        assert_eq!(root_step(false, None, None, None), RootStep::Restart);
    }

    // A mid-session capture start must not restart a rootable device's adbd
    // under the running agent: that ended the agent.
    #[test]
    fn root_step_refuses_to_restart_a_rootable_adbd_under_the_agent() {
        assert_eq!(
            root_step(true, Some(false), Some(true), Some(true)),
            RootStep::Refuse
        );
    }

    // The daemon's record outlives an agent that died with its emulator.
    #[test]
    fn root_step_restarts_when_the_daemons_agent_is_gone() {
        assert_eq!(
            root_step(true, Some(false), Some(false), None),
            RootStep::Restart
        );
    }

    // A production build refuses `adb root` without restarting adbd, so it is
    // still asked, and reports AdbRootUnavailable as before (PILOT-711).
    #[test]
    fn root_step_still_asks_a_production_build_under_the_agent() {
        assert_eq!(
            root_step(true, Some(false), Some(true), Some(false)),
            RootStep::Restart
        );
    }

    // An adb hiccup under the agent is neither a reason to restart adbd nor
    // to tunnel for the rest of the capture.
    #[test]
    fn root_step_leaves_adbd_alone_when_a_probe_goes_unanswered() {
        assert_eq!(root_step(true, None, None, None), RootStep::Unknown);
        assert_eq!(root_step(true, Some(false), None, None), RootStep::Unknown);
        assert_eq!(
            root_step(true, Some(false), Some(true), None),
            RootStep::Unknown
        );
    }

    #[test]
    fn agent_probe_reads_pidofs_exit_status() {
        assert_eq!(parse_agent_alive("rc=1\n"), Some(false));
        assert_eq!(parse_agent_alive("rc=0\n"), Some(true));
        // adb failed (device offline): no marker on stdout.
        assert_eq!(parse_agent_alive(""), None);
    }

    #[test]
    fn debuggable_reads_one_zero_or_no_answer() {
        assert_eq!(parse_rootable("1\n"), Some(true));
        assert_eq!(parse_rootable("0\n"), Some(false));
        assert_eq!(parse_rootable(""), None);
    }

    #[test]
    fn id_reads_root_another_user_or_no_answer() {
        assert_eq!(parse_adbd_root("uid=0(root) gid=0(root)\n"), Some(true));
        assert_eq!(
            parse_adbd_root("uid=2000(shell) gid=2000(shell)\n"),
            Some(false)
        );
        assert_eq!(parse_adbd_root(""), None);
    }

    #[test]
    fn port_rules_parse_reverse_lines_whatever_the_transport_name() {
        assert_eq!(
            parse_port_rules(
                "host-20 tcp:8081 tcp:8081\nUsbFfs localabstract:x tcp:9\n",
                None
            ),
            vec![
                ("tcp:8081".to_string(), "tcp:8081".to_string()),
                ("localabstract:x".to_string(), "tcp:9".to_string()),
            ]
        );
        assert!(parse_port_rules("", None).is_empty());
    }

    #[test]
    fn port_rules_keep_only_the_devices_forwards() {
        let out = "emulator-5554 tcp:51360 tcp:18700\nemulator-5556 tcp:1 tcp:2\n";
        assert_eq!(
            parse_port_rules(out, Some("emulator-5554")),
            vec![("tcp:51360".to_string(), "tcp:18700".to_string())]
        );
    }

    // ─── root_unavailable_hint ───

    #[test]
    fn root_hint_play_store_emulator_names_the_image() {
        let hint = root_unavailable_hint(true, "sdk_gphone64_arm64_playstore");
        assert!(hint.contains("google_apis_playstore"));
        assert!(hint.contains("tapsmith create-avd"));
    }

    #[test]
    fn root_hint_other_production_emulator_still_recommends_recreate() {
        let hint = root_unavailable_hint(true, "sdk_gphone64_arm64");
        assert!(hint.contains("a production system image"));
        assert!(hint.contains("tapsmith create-avd"));
    }

    #[test]
    fn root_hint_physical_device_recommends_manual_install() {
        let hint = root_unavailable_hint(false, "husky");
        assert!(hint.contains("~/.tapsmith/ca.pem"));
        assert!(hint.contains("network_security_config.xml"));
        assert!(!hint.contains("create-avd"));
    }

    // ─── AdbDevice::is_emulator ───

    #[test]
    fn is_emulator_emulator_serial() {
        let dev = AdbDevice {
            serial: "emulator-5554".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(dev.is_emulator());
    }

    #[test]
    fn is_emulator_emulator_other_port() {
        let dev = AdbDevice {
            serial: "emulator-5556".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(dev.is_emulator());
    }

    #[test]
    fn is_emulator_localhost() {
        let dev = AdbDevice {
            serial: "localhost:5555".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(dev.is_emulator());
    }

    #[test]
    fn is_emulator_ip_address_is_not_emulator() {
        let dev = AdbDevice {
            serial: "192.168.1.1:5555".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(!dev.is_emulator());
    }

    #[test]
    fn is_emulator_physical_device() {
        let dev = AdbDevice {
            serial: "HVA123456".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(!dev.is_emulator());
    }

    #[test]
    fn is_emulator_another_physical_serial() {
        let dev = AdbDevice {
            serial: "R5CR1234XYZ".into(),
            state: "device".into(),
            model: String::new(),
        };
        assert!(!dev.is_emulator());
    }
}

#[cfg(all(test, unix))]
mod overlay_script_tests {
    //! Run the real APEX install script under the host `/bin/sh`, with shims
    //! for the device-only tools (`nsenter`, `pidof`, `mount`, `chown`,
    //! `chcon`), against temp dirs standing in for the APEX cacerts dir and
    //! the staging dir. Exercises the script's actual control flow — what it
    //! compares, replaces and mounts — rather than its text.

    use super::{
        overlay_ca_install_script, parse_overlay_outcome, OverlayInstallOutcome, OverlayStore,
    };
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    const CERT: &str = "e79c02f7.0";
    const NEW_CA: &str =
        "-----BEGIN CERTIFICATE-----\ncurrent CA body\n-----END CERTIFICATE-----\n";
    const STALE_CA: &str =
        "-----BEGIN CERTIFICATE-----\nstale CA body\n-----END CERTIFICATE-----\n";

    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        src: PathBuf,
        stage: PathBuf,
        cert: PathBuf,
        bin: PathBuf,
        mount_log: PathBuf,
    }

    fn write_exec(path: &Path, body: &str) {
        fs::write(path, body).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let src = root.join("apex-cacerts");
        let stage = root.join("stage");
        let bin = root.join("bin");
        let mount_log = root.join("mounts.log");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&bin).unwrap();
        // Two stock system CAs in the "APEX" store.
        fs::write(src.join("aaaaaaaa.0"), "system CA a").unwrap();
        fs::write(src.join("bbbbbbbb.0"), "system CA b").unwrap();
        let cert = root.join("tapsmith-ca.pem");
        fs::write(&cert, NEW_CA).unwrap();

        // `nsenter -t PID -m -- cmd…`: PID 1's namespace sees the real `src`
        // dir; any other PID's namespace sees its own `src-<PID>` dir, so a
        // test can give init and a zygote different stores.
        write_exec(
            &bin.join("nsenter"),
            &format!(
                "#!/bin/sh\npid=\"$2\"\nshift 4\n[ \"$pid\" = 1 ] && exec \"$@\"\nfor a do shift; set -- \"$@\" \"$(printf '%s' \"$a\" | sed \"s#{src}#{src}-$pid#g\")\"; done\nexec \"$@\"\n",
                src = src.display()
            ),
        );
        // No zygotes unless a test adds one (`with_zygote`).
        write_exec(&bin.join("pidof"), "#!/bin/sh\nexit 1\n");
        // A fresh tmpfs hides whatever was there: empty the dir and make it
        // writable, then record the mount.
        write_exec(
            &bin.join("mount"),
            &format!(
                "#!/bin/sh\nd=\"$4\"\nchmod u+w \"$d\"\nfor f in \"$d\"/*; do [ -e \"$f\" ] && chmod u+w \"$f\" && rm -f \"$f\"; done\necho \"$d\" >> '{}'\n",
                mount_log.display()
            ),
        );
        // chown/chcon succeed and record their arguments, so tests can check
        // that a written cert gets the mandatory SELinux relabel.
        for logged in ["chown", "chcon"] {
            write_exec(
                &bin.join(logged),
                &format!(
                    "#!/bin/sh\necho \"$*\" >> '{}'\n",
                    root.join(format!("{logged}.log")).display()
                ),
            );
        }
        write_exec(&bin.join("umount"), "#!/bin/sh\nexit 0\n");
        Fixture {
            _dir: dir,
            root,
            src,
            stage,
            cert,
            bin,
            mount_log,
        }
    }

    /// Add a zygote64 (PID 100) whose namespace has its own copy of the stock
    /// store, at `src-100`. Returns that dir.
    fn with_zygote(f: &Fixture) -> PathBuf {
        write_exec(
            &f.bin.join("pidof"),
            "#!/bin/sh\n[ \"$1\" = zygote64 ] && echo 100 && exit 0\nexit 1\n",
        );
        let zygote_src = PathBuf::from(format!("{}-100", f.src.display()));
        fs::create_dir_all(&zygote_src).unwrap();
        for name in ["aaaaaaaa.0", "bbbbbbbb.0"] {
            fs::copy(f.src.join(name), zygote_src.join(name)).unwrap();
        }
        zygote_src
    }

    fn run(f: &Fixture) -> String {
        let path = format!(
            "{}:{}",
            f.bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        run_script(f, OverlayStore::Apex, &path)
    }

    /// As [`run`], for the pre-Android 14 system store, with an `ls` that
    /// gives every cert in it `label` for `ls -Z`.
    fn run_system(f: &Fixture, label: &str) -> String {
        write_exec(
            &f.bin.join("ls"),
            &format!(
                "#!/bin/sh\nif [ \"$1\" = -Z ]; then for x in \"$2\"/*; do echo \"{label} ${{x##*/}}\"; done; exit 0; fi\nPATH=\"${{PATH#*:}}\" exec ls \"$@\"\n"
            ),
        );
        let path = format!(
            "{}:{}",
            f.bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        run_script(f, OverlayStore::System, &path)
    }

    fn run_script(f: &Fixture, store: OverlayStore, path: &str) -> String {
        let script = overlay_ca_install_script(
            &f.src.to_string_lossy(),
            &f.stage.to_string_lossy(),
            CERT,
            &f.cert.to_string_lossy(),
            store,
        );
        let out = Command::new("/bin/sh")
            .arg("-c")
            .arg(&script)
            .env("PATH", path)
            .current_dir(&f.root)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn mounts(f: &Fixture) -> usize {
        fs::read_to_string(&f.mount_log)
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }

    fn installed(f: &Fixture) -> String {
        fs::read_to_string(f.src.join(CERT)).unwrap()
    }

    fn is_root() -> bool {
        Command::new("id")
            .arg("-u")
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "0")
            .unwrap_or(false)
    }

    #[test]
    fn missing_cert_mounts_a_fresh_overlay_with_every_system_ca() {
        let f = fixture();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        assert_eq!(mounts(&f), 1);
        assert_eq!(installed(&f), NEW_CA);
        assert!(f.src.join("aaaaaaaa.0").exists() && f.src.join("bbbbbbbb.0").exists());
        assert!(!f.stage.exists(), "staging dir is cleaned up");
    }

    #[test]
    fn identical_cert_is_left_alone() {
        let f = fixture();
        fs::write(f.src.join(CERT), NEW_CA).unwrap();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        assert_eq!(
            mounts(&f),
            0,
            "an identical overlay must not stack another tmpfs"
        );
        assert_eq!(installed(&f), NEW_CA);
    }

    // PILOT-712: every Tapsmith CA has the same subject, so a CA from an older
    // ~/.tapsmith (or a snapshot / shared AVD) sits at the same hash filename.
    // It used to count as "already installed".
    #[test]
    fn stale_cert_in_a_writable_overlay_is_replaced_in_place() {
        let f = fixture();
        fs::write(f.src.join(CERT), STALE_CA).unwrap();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Replaced,
            "{out}"
        );
        assert_eq!(installed(&f), NEW_CA);
        assert_eq!(
            mounts(&f),
            0,
            "the existing overlay is rewritten, not stacked over"
        );
        assert!(f.src.join("aaaaaaaa.0").exists());
        // Apps can't read a cert without the cacerts SELinux label.
        let target = f.src.join(CERT).display().to_string();
        let chcon = fs::read_to_string(f.root.join("chcon.log")).unwrap_or_default();
        assert!(
            chcon
                .lines()
                .any(|l| l == format!("u:object_r:system_security_cacerts_file:s0 {target}")),
            "replaced cert must be relabelled: {chcon}"
        );
        let chown = fs::read_to_string(f.root.join("chown.log")).unwrap_or_default();
        assert!(
            chown.lines().any(|l| l == format!("0:0 {target}")),
            "{chown}"
        );
    }

    #[test]
    fn stale_cert_that_cannot_be_rewritten_gets_a_fresh_overlay() {
        if is_root() {
            // Permission bits do not stop root; the read-only layer cannot be
            // simulated.
            return;
        }
        let f = fixture();
        fs::write(f.src.join(CERT), STALE_CA).unwrap();
        fs::set_permissions(f.src.join(CERT), fs::Permissions::from_mode(0o444)).unwrap();
        fs::set_permissions(&f.src, fs::Permissions::from_mode(0o555)).unwrap();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Replaced,
            "{out}"
        );
        assert_eq!(mounts(&f), 1);
        assert_eq!(installed(&f), NEW_CA);
        assert!(f.src.join("bbbbbbbb.0").exists());
    }

    // Before Android 14 the store is /system/etc/security/cacerts, read-only
    // on an emulator booted without -writable-system (PILOT-1340): the CA
    // still lands, in an overlay holding every stock CA.
    #[test]
    fn read_only_store_without_our_cert_gets_an_overlay_with_every_system_ca() {
        if is_root() {
            // Permission bits do not stop root; the read-only layer cannot be
            // simulated.
            return;
        }
        let f = fixture();
        fs::set_permissions(&f.src, fs::Permissions::from_mode(0o555)).unwrap();
        let out = run_system(&f, "u:object_r:system_security_cacerts_file:s0");
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        assert_eq!(mounts(&f), 1);
        assert_eq!(installed(&f), NEW_CA);
        assert!(f.src.join("aaaaaaaa.0").exists());
        assert!(f.src.join("bbbbbbbb.0").exists());
        let chcon = fs::read_to_string(f.root.join("chcon.log")).unwrap();
        assert!(chcon.contains("system_security_cacerts_file"), "{chcon}");
    }

    // Android 9 and earlier label the store's certs system_file and have no
    // system_security_cacerts_file type: a cert carrying it reads as
    // unlabeled to apps, which are denied it. Ours takes the store's label.
    #[test]
    fn system_store_cert_takes_the_stores_own_label() {
        let f = fixture();
        let out = run_system(&f, "u:object_r:system_file:s0");
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        let chcon = fs::read_to_string(f.root.join("chcon.log")).unwrap();
        assert!(chcon.starts_with("u:object_r:system_file:s0 "), "{chcon}");
        assert!(!chcon.contains("system_security_cacerts_file"), "{chcon}");
    }

    #[test]
    fn system_store_label_falls_back_when_ls_cannot_say() {
        let f = fixture();
        let out = run_system(&f, "?");
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        let chcon = fs::read_to_string(f.root.join("chcon.log")).unwrap();
        assert!(
            chcon.starts_with("u:object_r:system_security_cacerts_file:s0 "),
            "{chcon}"
        );
    }

    /// A PATH with no `nsenter` (Android 9 and earlier): the fixture's shims
    /// but `nsenter`, the host tools the script needs, and a `readlink` that
    /// reports the shell's mount namespace as init's (`same_ns`) or not.
    fn path_without_nsenter(f: &Fixture, same_ns: bool) -> String {
        let dir = f.root.join("bin-no-nsenter");
        fs::create_dir_all(&dir).unwrap();
        for shim in ["pidof", "mount", "umount", "chown", "chcon"] {
            std::os::unix::fs::symlink(f.bin.join(shim), dir.join(shim)).unwrap();
        }
        for tool in [
            "sh", "rm", "mkdir", "ls", "wc", "cp", "chmod", "cmp", "test", "cat", "grep", "head",
        ] {
            let found = Command::new("/bin/sh")
                .arg("-c")
                .arg(format!("command -v {tool}"))
                .output()
                .unwrap();
            let host = String::from_utf8_lossy(&found.stdout).trim().to_string();
            if host.starts_with('/') {
                std::os::unix::fs::symlink(host, dir.join(tool)).unwrap();
            }
        }
        write_exec(
            &dir.join("readlink"),
            if same_ns {
                "#!/bin/sh\necho 'mnt:[1]'\n"
            } else {
                "#!/bin/sh\ncase \"$1\" in /proc/1/*) echo 'mnt:[1]';; *) echo 'mnt:[2]';; esac\n"
            },
        );
        dir.display().to_string()
    }

    // Android 9 has no nsenter, but its shell shares init's mount namespace,
    // whose mounts reach the zygotes: overlay it there (PILOT-1340).
    #[test]
    fn without_nsenter_the_system_store_is_overlaid_in_the_shells_namespace() {
        let f = fixture();
        let path = path_without_nsenter(&f, true);
        let out = run_script(&f, OverlayStore::System, &path);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Installed,
            "{out}"
        );
        assert_eq!(mounts(&f), 1);
        assert_eq!(installed(&f), NEW_CA);
        assert!(f.src.join("aaaaaaaa.0").exists());
        assert!(!f.stage.exists(), "staging dir left behind");
    }

    #[test]
    fn without_nsenter_a_shell_outside_inits_namespace_fails() {
        let f = fixture();
        let path = path_without_nsenter(&f, false);
        let out = run_script(&f, OverlayStore::System, &path);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Failed,
            "{out}"
        );
        assert_eq!(mounts(&f), 0);
        assert!(!f.stage.exists(), "staging dir left behind");
    }

    // The APEX store (Android 14+) is mounted per namespace, so an overlay in
    // init's alone would not reach the zygotes: no nsenter, no overlay.
    #[test]
    fn without_nsenter_the_apex_store_is_not_overlaid() {
        let f = fixture();
        let path = path_without_nsenter(&f, true);
        let out = run_script(&f, OverlayStore::Apex, &path);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Failed,
            "{out}"
        );
        assert_eq!(mounts(&f), 0);
    }

    #[test]
    fn namespaces_are_checked_independently() {
        // init already trusts the current CA; the zygote still holds a stale one.
        let f = fixture();
        let zygote_src = with_zygote(&f);
        fs::write(f.src.join(CERT), NEW_CA).unwrap();
        fs::write(zygote_src.join(CERT), STALE_CA).unwrap();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Replaced,
            "{out}"
        );
        assert_eq!(fs::read_to_string(zygote_src.join(CERT)).unwrap(), NEW_CA);
        assert_eq!(installed(&f), NEW_CA);
        assert_eq!(mounts(&f), 0);
    }

    #[test]
    fn a_missing_zygote_overlay_is_mounted_while_init_is_replaced() {
        let f = fixture();
        let zygote_src = with_zygote(&f);
        fs::write(f.src.join(CERT), STALE_CA).unwrap();
        let out = run(&f);
        assert_eq!(
            parse_overlay_outcome(&out),
            OverlayInstallOutcome::Replaced,
            "{out}"
        );
        assert_eq!(installed(&f), NEW_CA);
        assert_eq!(fs::read_to_string(zygote_src.join(CERT)).unwrap(), NEW_CA);
        assert!(zygote_src.join("aaaaaaaa.0").exists());
        let log = fs::read_to_string(&f.mount_log).unwrap_or_default();
        assert_eq!(
            log.lines().collect::<Vec<_>>(),
            vec![zygote_src.display().to_string()]
        );
    }

    #[test]
    fn outcome_parsing() {
        assert_eq!(parse_overlay_outcome(""), OverlayInstallOutcome::Failed);
        assert_eq!(
            parse_overlay_outcome("noise\nTAPSMITH_CA_OVERLAY_OK\n"),
            OverlayInstallOutcome::Installed
        );
        assert_eq!(
            parse_overlay_outcome("TAPSMITH_CA_OVERLAY_REPLACED\nTAPSMITH_CA_OVERLAY_OK\n"),
            OverlayInstallOutcome::Replaced
        );
        // A replacement without a patched namespace is still a failure.
        assert_eq!(
            parse_overlay_outcome("TAPSMITH_CA_OVERLAY_REPLACED\n"),
            OverlayInstallOutcome::Failed
        );
    }
}
