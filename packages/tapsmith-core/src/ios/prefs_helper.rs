//! Keeps one `tapsmith-sim-prefs` process running in each simulator the
//! daemon works with, to clear, load and read apps' `UserDefaults` domains
//! through the simulator's `cfprefsd` (why it has to go through there: the
//! notes above `preference_domains` in `device.rs`).
//!
//! `simctl spawn <udid> defaults …` does the same, but costs half a second or
//! more a domain, nearly all of it starting `simctl`. A request to a helper
//! that is already running takes about 10 ms, or 100 ms on a very loaded Mac.
//! Callers fall back to `simctl` when a request fails, so a missing or broken
//! helper only costs time.
//!
//! The binary is embedded in the daemon (built by `build.rs`) and written to
//! a temporary file for as long as a helper runs, because the helper starts
//! itself again for each request. The daemon removes the file when it stops
//! the helper, and the helper does when the daemon has gone.
//!
//! Every request can be repeated without changing its outcome, so one whose
//! helper went away (killed, or its simulator rebooted) is sent once more to
//! a new helper. A helper that does not answer in time, or cannot start, is
//! left alone for [`RETRY_AFTER`].

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tracing::{debug, warn};

/// The helper, or nothing when the daemon was built without the iOS
/// simulator SDK (see `build.rs`).
#[cfg(target_os = "macos")]
const HELPER_BINARY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/tapsmith-sim-prefs"));
#[cfg(not(target_os = "macos"))]
const HELPER_BINARY: &[u8] = &[];

/// How long a helper may take to start. It is one `simctl spawn`.
const START_BOUND: Duration = Duration::from_secs(15);
/// How long a request may take. `cfprefsd` answers in milliseconds, but
/// launchd can take 8-10 s to start it again after it has died.
const REPLY_BOUND: Duration = Duration::from_secs(15);
/// How long callers use `simctl` before a failed helper is tried again.
const RETRY_AFTER: Duration = Duration::from_secs(30);

/// One line the helper writes.
#[derive(Deserialize)]
struct Reply {
    #[serde(default)]
    ready: bool,
    #[serde(default)]
    pid: i32,
    #[serde(default)]
    ok: bool,
    error: Option<String>,
    plist: Option<String>,
}

/// A working helper's answer that it could not do what was asked, unlike the
/// errors of a helper that is missing, hung or gone, which say nothing about
/// the domain.
#[derive(Debug)]
pub struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

struct Helper {
    /// The `simctl spawn` process, which lives as long as the helper.
    child: Child,
    /// The helper itself.
    pid: i32,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    /// Removed with the helper, which cannot do it itself when it is killed.
    _binary: tempfile::TempPath,
}

impl Helper {
    async fn ask(&mut self, line: &str) -> Result<Reply> {
        self.stdin.write_all(line.as_bytes()).await?;
        read_reply(&mut self.stdout).await
    }
}

impl Drop for Helper {
    /// Kill the helper, not only its `simctl`: one that stopped answering
    /// must not carry out its request later, over what was done instead. The
    /// pid is the helper's own for as long as its `simctl` runs.
    fn drop(&mut self) {
        if self.pid > 1 && matches!(self.child.try_wait(), Ok(None)) {
            // SAFETY: plain syscall on a pid.
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
    }
}

async fn read_reply(stdout: &mut BufReader<ChildStdout>) -> Result<Reply> {
    let mut line = String::new();
    if stdout.read_line(&mut line).await? == 0 {
        bail!("the helper exited");
    }
    serde_json::from_str(&line).with_context(|| format!("unexpected reply {:?}", line.trim()))
}

#[derive(Default)]
struct Device {
    /// Locked for the whole of a request, and empty during one: a request
    /// dropped before its reply arrives takes the helper with it, so the next
    /// one cannot read that reply as its own.
    helper: Mutex<Option<Helper>>,
    /// When the helper last failed, while it is left alone.
    failed_at: StdMutex<Option<Instant>>,
}

impl Device {
    fn resting(&self, rest: Duration) -> bool {
        let failed_at = self.failed_at.lock().unwrap_or_else(|e| e.into_inner());
        failed_at.is_some_and(|at| at.elapsed() < rest)
    }

    fn rest(&self) {
        *self.failed_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    }
}

pub struct PreferencesHelpers {
    pub(super) xcrun: PathBuf,
    binary: &'static [u8],
    start_bound: Duration,
    reply_bound: Duration,
    retry_after: Duration,
    devices: StdMutex<HashMap<String, Arc<Device>>>,
}

/// The daemon's helpers.
pub fn shared() -> &'static PreferencesHelpers {
    static SHARED: OnceLock<PreferencesHelpers> = OnceLock::new();
    SHARED.get_or_init(|| PreferencesHelpers::new("xcrun".into(), HELPER_BINARY))
}

impl PreferencesHelpers {
    fn new(xcrun: PathBuf, binary: &'static [u8]) -> Self {
        Self {
            xcrun,
            binary,
            start_bound: START_BOUND,
            reply_bound: REPLY_BOUND,
            retry_after: RETRY_AFTER,
            devices: StdMutex::new(HashMap::new()),
        }
    }

    /// Remove every value of `domain` (a plist path without `.plist`).
    pub async fn delete(&self, udid: &str, domain: &str) -> Result<()> {
        self.request(udid, &json!({ "op": "delete", "domain": domain }))
            .await
            .map(|_| ())
    }

    /// Set every value in the file `plist` in `domain`.
    pub async fn import(&self, udid: &str, domain: &str, plist: &str) -> Result<()> {
        self.request(
            udid,
            &json!({ "op": "import", "domain": domain, "plist": plist }),
        )
        .await
        .map(|_| ())
    }

    /// The values of `domain`, as an XML plist: an empty dictionary when it
    /// holds none.
    pub async fn export(&self, udid: &str, domain: &str) -> Result<Vec<u8>> {
        let reply = self
            .request(udid, &json!({ "op": "export", "domain": domain }))
            .await?;
        let plist = reply
            .plist
            .ok_or_else(|| anyhow!("a reply with no plist"))?;
        Ok(base64::engine::general_purpose::STANDARD.decode(plist)?)
    }

    /// Start `udid`'s helper, so the first save or restore does not wait for
    /// it. A request made meanwhile waits for this start. A [`stop`](Self::stop)
    /// after this call ends the helper even if it comes before the first poll:
    /// the entry it removes is the one taken here.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn warm<'a>(&'a self, udid: &str) -> impl std::future::Future<Output = ()> + Send + 'a {
        let device = self.device(udid);
        let udid = udid.to_string();
        async move {
            if self.binary.is_empty() {
                return;
            }
            let mut slot = device.helper.lock().await;
            if slot.is_none() && !device.resting(self.retry_after) {
                match self.start(&udid).await {
                    Ok(helper) => *slot = Some(helper),
                    Err(e) => self.give_up(&udid, &device, &e),
                }
            }
        }
    }

    /// Stop `udid`'s helper. A request or start in progress finishes first,
    /// and its helper then goes with the entry removed here.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn stop(&self, udid: &str) {
        self.devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(udid);
    }

    /// Stop every helper, for a daemon about to exit. One would notice that by
    /// itself, but not remove its binary if its simulator is already gone.
    pub fn stop_all(&self) {
        self.devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn device(&self, udid: &str) -> Arc<Device> {
        self.devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(udid.to_string())
            .or_default()
            .clone()
    }

    fn give_up(&self, udid: &str, device: &Device, why: &anyhow::Error) {
        device.rest();
        warn!(
            udid,
            error = %format!("{why:#}"),
            "The simulator's UserDefaults helper is not working; using `simctl spawn defaults` for the next {} s, which is slower",
            self.retry_after.as_secs()
        );
    }

    async fn request(&self, udid: &str, request: &serde_json::Value) -> Result<Reply> {
        if self.binary.is_empty() {
            bail!("this daemon was built without the iOS simulator SDK");
        }
        let line = format!("{request}\n");
        let device = self.device(udid);
        let mut slot = device.helper.lock().await;
        if device.resting(self.retry_after) {
            bail!(
                "the helper failed less than {} s ago",
                self.retry_after.as_secs()
            );
        }
        let mut last_try = false;
        let error = loop {
            let mut helper = match slot.take() {
                Some(helper) => helper,
                None => match self.start(udid).await {
                    Ok(helper) => helper,
                    Err(e) => break e,
                },
            };
            match tokio::time::timeout(self.reply_bound, helper.ask(&line)).await {
                Ok(Ok(reply)) => {
                    *slot = Some(helper);
                    if reply.ok {
                        return Ok(reply);
                    }
                    let why = reply.error.unwrap_or_else(|| "it gave no reason".into());
                    return Err(Refused(why).into());
                }
                Ok(Err(e)) if last_try => break e,
                Ok(Err(e)) => {
                    debug!(udid, error = %e, "the UserDefaults helper went away; starting another");
                    last_try = true;
                }
                Err(_) => break anyhow!("no reply within {:?}", self.reply_bound),
            }
        };
        self.give_up(udid, &device, &error);
        Err(error)
    }

    async fn start(&self, udid: &str) -> Result<Helper> {
        let started = Instant::now();
        let mut helper = tokio::time::timeout(self.start_bound, self.spawn(udid))
            .await
            .map_err(|_| anyhow!("it did not start within {:?}", self.start_bound))??;
        // Spawned, so nothing waits on stderr and the helper never blocks on it.
        if let Some(stderr) = helper.child.stderr.take() {
            let udid = udid.to_string();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(udid, "UserDefaults helper: {line}");
                }
            });
        }
        debug!(
            udid,
            ms = started.elapsed().as_millis() as u64,
            "UserDefaults helper started"
        );
        Ok(helper)
    }

    async fn spawn(&self, udid: &str) -> Result<Helper> {
        let binary = write_executable(self.binary).context("could not write the helper")?;
        let mut child = Command::new(&self.xcrun)
            .args(["simctl", "spawn", udid])
            .arg(&binary)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("could not run simctl spawn")?;
        let stdin = child.stdin.take().context("no stdin")?;
        let mut stdout = BufReader::new(child.stdout.take().context("no stdout")?);
        match read_reply(&mut stdout).await {
            Ok(Reply {
                ready: true, pid, ..
            }) => Ok(Helper {
                child,
                pid,
                stdin,
                stdout,
                _binary: binary,
            }),
            Ok(_) => bail!("its first line was not `ready`"),
            Err(e) => {
                drop(stdin);
                let output = child.wait_with_output().await?;
                Err(e.context(format!(
                    "it could not start ({}): {}",
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                )))
            }
        }
    }
}

fn write_executable(contents: &[u8]) -> std::io::Result<tempfile::TempPath> {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    let mut file = tempfile::Builder::new()
        .prefix("tapsmith-sim-prefs-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempfile()?;
    file.write_all(contents)?;
    Ok(file.into_temp_path())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::path::Path;

    /// A stand-in for `xcrun simctl spawn`, whose helper runs `helper` (sh)
    /// once it has said it is ready, and whose `defaults` runs `defaults`.
    /// `$DIR/calls` lists the commands spawned, a line each.
    pub(in crate::ios) struct Stub {
        pub dir: tempfile::TempDir,
        pub helpers: &'static PreferencesHelpers,
    }

    pub(in crate::ios) const READY: &str = r#"echo "{\"ready\":true,\"pid\":$$}""#;
    /// Answers every request with an empty success, logging it.
    pub(in crate::ios) const ANSWERS: &str = r#"
        while read -r line; do
            printf '%s\n' "$line" >> "$DIR/requests"
            case "$line" in
                *'"op":"export"'*) echo '{"ok":true,"plist":"cGxpc3Q="}' ;;
                *) echo '{"ok":true}' ;;
            esac
        done"#;

    impl Stub {
        pub fn new(helper: &str, defaults: &str) -> Self {
            Self::with(helper, defaults, b"a helper", |_| {})
        }

        pub fn with(
            helper: &str,
            defaults: &str,
            binary: &'static [u8],
            configure: impl FnOnce(&mut PreferencesHelpers),
        ) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let xcrun = dir.path().join("xcrun");
            let script = format!(
                "#!/bin/sh\nDIR='{}'\nif [ \"$4\" = defaults ]; then\nshift 4\n\
                 echo \"defaults $*\" >> \"$DIR/calls\"\n{defaults}\nexit\nfi\n\
                 echo helper >> \"$DIR/calls\"\nBINARY=$4\n{helper}\n",
                dir.path().display()
            );
            // Copied into place by another process: were it written here, a
            // child forked by a test on another thread could hold it open for
            // writing, and Linux refuses to run a file in that state.
            let source = dir.path().join("xcrun.sh");
            std::fs::write(&source, script).unwrap();
            std::fs::set_permissions(&source, std::fs::Permissions::from_mode(0o755)).unwrap();
            let copied = std::process::Command::new("cp")
                .arg("-p")
                .args([&source, &xcrun])
                .status()
                .unwrap();
            assert!(copied.success());
            let mut helpers = PreferencesHelpers::new(xcrun, binary);
            configure(&mut helpers);
            Self {
                dir,
                helpers: Box::leak(Box::new(helpers)),
            }
        }

        pub fn read(&self, name: &str) -> Vec<String> {
            std::fs::read_to_string(self.dir.path().join(name))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    impl Drop for Stub {
        fn drop(&mut self) {
            self.helpers.stop_all();
        }
    }

    fn answering() -> String {
        format!("{READY}\n{ANSWERS}")
    }

    async fn wait_until(what: &str, mut holds: impl FnMut() -> bool) {
        for _ in 0..2000 {
            if holds() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting until {what}");
    }

    fn is_running(pid: i32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[tokio::test]
    async fn requests_share_one_helper() {
        let stub = Stub::new(&answering(), "");
        stub.helpers.warm("SIM").await;
        stub.helpers.delete("SIM", "/c/a b").await.unwrap();
        stub.helpers
            .import("SIM", "/c/\"q\"\n", "/c/x.plist")
            .await
            .unwrap();
        assert_eq!(stub.helpers.export("SIM", "/c/é").await.unwrap(), b"plist");
        assert_eq!(stub.read("calls"), ["helper"]);
        let requests: Vec<serde_json::Value> = stub
            .read("requests")
            .iter()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            requests,
            [
                json!({ "op": "delete", "domain": "/c/a b" }),
                json!({ "op": "import", "domain": "/c/\"q\"\n", "plist": "/c/x.plist" }),
                json!({ "op": "export", "domain": "/c/é" }),
            ]
        );
    }

    #[tokio::test]
    async fn each_simulator_has_its_own_helper() {
        let stub = Stub::new(&answering(), "");
        stub.helpers.delete("SIM-1", "/c/a").await.unwrap();
        stub.helpers.delete("SIM-2", "/c/a").await.unwrap();
        assert_eq!(stub.read("calls"), ["helper", "helper"]);
    }

    #[tokio::test]
    async fn a_helper_that_went_away_is_replaced_and_the_request_repeated() {
        // Each helper answers one request, then exits on the next, unanswered.
        let stub = Stub::new(
            &format!("{READY}\nread -r line; echo '{{\"ok\":true}}'; read -r line"),
            "",
        );
        for _ in 0..3 {
            stub.helpers.delete("SIM", "/c/a").await.unwrap();
        }
        assert_eq!(stub.read("calls").len(), 3);
    }

    #[tokio::test]
    async fn a_helper_that_keeps_going_away_is_left_alone() {
        let stub = Stub::new(&format!("{READY}\nread -r line"), "");
        assert!(stub.helpers.delete("SIM", "/c/a").await.is_err());
        assert!(stub.helpers.delete("SIM", "/c/a").await.is_err());
        assert_eq!(
            stub.read("calls").len(),
            2,
            "the second request started none"
        );
    }

    #[tokio::test]
    async fn a_helper_that_does_not_answer_is_killed_and_tried_again_later() {
        // Hangs until the test allows answers.
        let body = format!(
            "{READY}\necho $$ > \"$DIR/pid\"\nif [ -e \"$DIR/works\" ]; then {ANSWERS}\nexit\nfi\nsleep 600"
        );
        let stub = Stub::with(&body, "", b"a helper", |helpers| {
            helpers.reply_bound = Duration::from_millis(500);
            helpers.retry_after = Duration::from_secs(5);
        });
        let error = stub.helpers.delete("SIM", "/c/a").await.unwrap_err();
        assert!(error.to_string().contains("no reply within"), "{error}");
        let pid: i32 = stub.read("pid")[0].parse().unwrap();
        wait_until("the hung helper is gone", || !is_running(pid)).await;

        std::fs::write(stub.dir.path().join("works"), "").unwrap();
        assert!(stub.helpers.delete("SIM", "/c/a").await.is_err());
        assert_eq!(stub.read("calls").len(), 1, "left alone at first");
        tokio::time::sleep(Duration::from_secs(5)).await;
        // More than one go: on a loaded host even an immediate reply can miss
        // the short bound.
        for _ in 0..5 {
            if stub.helpers.delete("SIM", "/c/a").await.is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        panic!("the helper was never tried again");
    }

    #[tokio::test]
    async fn a_cancelled_request_does_not_leave_its_reply_to_the_next() {
        // Answers the first request late, with a plist no one else asked for.
        let body = format!(
            "{READY}\nif [ ! -e \"$DIR/late\" ]; then : > \"$DIR/late\"; read -r line; \
             : > \"$DIR/asked\"; sleep 1; echo '{{\"ok\":true,\"plist\":\"bGF0ZQ==\"}}'; fi\n{ANSWERS}"
        );
        let stub = Stub::new(&body, "");
        let helpers = stub.helpers;
        let request = tokio::spawn(async move { helpers.export("SIM", "/c/a").await });
        wait_until("the helper has the request", || {
            stub.dir.path().join("asked").exists()
        })
        .await;
        request.abort();
        let _ = request.await;
        assert_eq!(helpers.export("SIM", "/c/b").await.unwrap(), b"plist");
    }

    #[tokio::test]
    async fn a_refused_request_fails_and_keeps_the_helper() {
        let stub = Stub::new(
            &format!("{READY}\nread -r line; echo '{{\"ok\":false,\"error\":\"not a dictionary\"}}'\n{ANSWERS}"),
            "",
        );
        let error = stub.helpers.import("SIM", "/c/a", "/x").await.unwrap_err();
        assert_eq!(error.to_string(), "not a dictionary");
        stub.helpers.delete("SIM", "/c/a").await.unwrap();
        assert_eq!(stub.read("calls").len(), 1);
    }

    #[tokio::test]
    async fn a_helper_that_cannot_start_says_why_and_is_left_alone() {
        let stub = Stub::new("echo 'device is not booted' >&2; exit 3", "");
        let error = stub.helpers.delete("SIM", "/c/a").await.unwrap_err();
        assert!(
            format!("{error:#}").contains("device is not booted"),
            "{error:#}"
        );
        assert!(stub.helpers.delete("SIM", "/c/a").await.is_err());
        stub.helpers.warm("SIM").await;
        assert_eq!(stub.read("calls").len(), 1);
    }

    #[tokio::test]
    async fn a_daemon_built_without_the_helper_starts_nothing() {
        let stub = Stub::with(&answering(), "", b"", |_| {});
        stub.helpers.warm("SIM").await;
        assert!(stub.helpers.delete("SIM", "/c/a").await.is_err());
        assert!(stub.read("calls").is_empty());
    }

    #[tokio::test]
    async fn the_binary_is_runnable_and_on_disk_for_as_long_as_the_helper_runs() {
        let stub = Stub::new(
            &format!(
                "[ -x \"$BINARY\" ] && cat \"$BINARY\" > \"$DIR/ran\"\necho \"$BINARY\" > \"$DIR/path\"\n{}",
                answering()
            ),
            "",
        );
        stub.helpers.delete("SIM", "/c/a").await.unwrap();
        assert_eq!(stub.read("ran"), ["a helper"]);
        let path = stub.read("path").remove(0);
        assert!(Path::new(&path).exists());
        stub.helpers.stop("SIM");
        assert!(!Path::new(&path).exists());
    }

    #[tokio::test]
    async fn stopping_ends_the_helper_and_a_later_request_starts_one() {
        let stub = Stub::new(&format!("echo $$ >> \"$DIR/pid\"\n{}", answering()), "");
        stub.helpers.delete("SIM", "/c/a").await.unwrap();
        stub.helpers.stop("SIM");
        let pid: i32 = stub.read("pid")[0].parse().unwrap();
        wait_until("the stopped helper is gone", || !is_running(pid)).await;
        stub.helpers.delete("SIM", "/c/a").await.unwrap();
        assert_eq!(stub.read("calls").len(), 2);
    }

    #[tokio::test]
    async fn stopping_before_a_warm_up_has_run_leaves_no_helper() {
        let stub = Stub::new(&format!("echo $$ > \"$DIR/pid\"\n{}", answering()), "");
        let warm_up = stub.helpers.warm("SIM");
        stub.helpers.stop("SIM");
        warm_up.await;
        let pid: i32 = stub.read("pid")[0].parse().unwrap();
        wait_until("the helper is gone", || !is_running(pid)).await;
    }

    #[tokio::test]
    async fn a_daemon_that_exits_leaves_no_binary_of_a_helper_that_died() {
        let stub = Stub::new(
            &format!("echo \"$BINARY\" >> \"$DIR/path\"\n{READY}\nexit"),
            "",
        );
        stub.helpers.warm("SIM-1").await;
        stub.helpers.warm("SIM-2").await;
        stub.helpers.stop_all();
        let paths = stub.read("path");
        assert_eq!(paths.len(), 2);
        for path in paths {
            assert!(!Path::new(&path).exists());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn ci_builds_embed_the_helper() {
        if std::env::var_os("CI").is_some() {
            assert!(!HELPER_BINARY.is_empty());
        }
    }

    /// The real helper, built for this Mac instead of the simulator: its
    /// calls are the same, answered by the Mac's own cfprefsd.
    #[cfg(target_os = "macos")]
    fn build_native_helper(dir: &Path) -> PathBuf {
        let helper = dir.join("helper");
        let built = std::process::Command::new("clang")
            .args(["-fobjc-arc", "-framework", "Foundation", "-o"])
            .arg(&helper)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/native/tapsmith-sim-prefs.m"
            ))
            .status()
            .unwrap();
        assert!(built.success());
        helper
    }

    #[cfg(target_os = "macos")]
    fn children_of(pid: i32) -> Vec<i32> {
        let output = std::process::Command::new("pgrep")
            .args(["-P", &pid.to_string()])
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|line| line.parse().unwrap())
            .collect()
    }

    /// CFPreferences can leave a process with a stale copy of a domain for
    /// good. In a simulator, writing 4 MiB does it; the Mac's does not, so
    /// this checks that no process answers twice, and the e2e test in
    /// `clear-app-data.ios.test.ts` checks the outcome.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_native_helper_answers_each_request_from_a_new_process() {
        let dir = tempfile::tempdir().unwrap();
        let helper = build_native_helper(dir.path());
        let stub = Stub::new(
            &format!("echo $$ > \"$DIR/pid\"\nexec '{}'", helper.display()),
            "",
        );
        stub.helpers.warm("SIM").await;
        let pid: i32 = stub.read("pid")[0].parse().unwrap();
        let domain = dir.path().join("com.example.app");
        let domain = domain.to_str().unwrap();
        let mut waiting = children_of(pid);
        let count = waiting.len();
        assert!(count > 0);
        // More requests than children, so each child's turn comes round.
        for _ in 0..=count {
            stub.helpers.export("SIM", domain).await.unwrap();
            let mut answered = Vec::new();
            wait_until("the child that answered is replaced", || {
                let now = children_of(pid);
                answered = waiting.clone();
                answered.retain(|child| !now.contains(child));
                let replaced = now.len() == count && answered.len() == 1;
                if replaced {
                    waiting = now;
                }
                replaced
            })
            .await;
            assert!(!is_running(answered[0]));
        }
        assert_eq!(stub.read("calls").len(), 1);
    }

    /// The daemon kills a helper that does not answer in time. Its request
    /// must not be carried out later, over what was done instead.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_native_helper_takes_a_child_that_is_busy_with_it() {
        use std::io::{BufRead, Read, Write};
        let dir = tempfile::tempdir().unwrap();
        let mut helper = std::process::Command::new(build_native_helper(dir.path()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut replies = std::io::BufReader::new(helper.stdout.take().unwrap());
        replies.read_line(&mut String::new()).unwrap();
        let children = children_of(helper.id() as i32);
        assert!(!children.is_empty());

        // More than the pipe holds, so the child is stuck in its reply.
        let mut values = plist::Dictionary::new();
        values.insert("large".into(), "x".repeat(1 << 20).into());
        let domain = dir.path().join("com.example.app");
        plist::Value::Dictionary(values)
            .to_file_binary(dir.path().join("com.example.app.plist"))
            .unwrap();
        let request = json!({ "op": "export", "domain": domain });
        writeln!(helper.stdin.as_mut().unwrap(), "{request}").unwrap();
        replies.read_exact(&mut [0]).unwrap();

        helper.kill().unwrap();
        helper.wait().unwrap();
        wait_until("every child is gone", || {
            !children.iter().any(|child| is_running(*child))
        })
        .await;
    }

    /// Without cfprefsd, CFPreferences writes the file itself, by default
    /// after the call has returned: too late for a process about to exit.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_native_helper_has_written_a_change_by_the_time_it_answers() {
        let dir = tempfile::tempdir().unwrap();
        let helper = build_native_helper(dir.path());
        let stub = Stub::new(
            &format!(
                "exec sandbox-exec -p '(version 1)(allow default)(deny mach-lookup \
                 (global-name \"com.apple.cfprefsd.daemon\") \
                 (global-name \"com.apple.cfprefsd.agent\"))' '{}'",
                helper.display()
            ),
            "",
        );
        let write = |name: &str, value: &str| {
            let mut values = plist::Dictionary::new();
            values.insert("token".into(), value.into());
            let path = dir.path().join(name);
            plist::Value::Dictionary(values).to_file_xml(&path).unwrap();
            path.to_str().unwrap().to_string()
        };
        let on_disk = write("com.example.app.plist", "old");
        let new = write("new", "new");
        let domain = on_disk.strip_suffix(".plist").unwrap();
        let token = || {
            let values = plist::Value::from_file(&on_disk).unwrap();
            let token = values.as_dictionary().unwrap().get("token").cloned();
            token.and_then(plist::Value::into_string)
        };
        stub.helpers.import("SIM", domain, &new).await.unwrap();
        assert_eq!(token().as_deref(), Some("new"));
        stub.helpers.delete("SIM", domain).await.unwrap();
        assert_eq!(token(), None);
    }

    /// A daemon that was killed cannot remove the binary it wrote.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_native_helper_removes_its_binary_when_the_daemon_goes() {
        let dir = tempfile::tempdir().unwrap();
        let helper = build_native_helper(dir.path());
        let output = std::process::Command::new(&helper)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(!helper.exists());
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn the_native_helper_loads_reads_and_clears_a_domain() {
        let dir = tempfile::tempdir().unwrap();
        let helper = build_native_helper(dir.path());
        let stub = Stub::new(&format!("exec '{}'", helper.display()), "");
        let helpers = stub.helpers;

        let mut values = plist::Dictionary::new();
        values.insert("token".into(), "s3cret é".into());
        values.insert("data".into(), plist::Value::Data(vec![0, 255, 10]));
        values.insert(
            "nested".into(),
            plist::Value::Array(vec![true.into(), 1.5.into(), 7.into()]),
        );
        let values = plist::Value::Dictionary(values);
        let source = dir.path().join("source.plist");
        values.to_file_binary(&source).unwrap();
        let source = source.to_str().unwrap();
        let domain = dir.path().join("com.example.app suite");
        let domain = domain.to_str().unwrap();
        let read = |bytes: Vec<u8>| plist::Value::from_reader(std::io::Cursor::new(bytes)).unwrap();
        let nothing = plist::Value::Dictionary(plist::Dictionary::new());

        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), nothing);
        helpers.import("SIM", domain, source).await.unwrap();
        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), values);
        helpers.delete("SIM", domain).await.unwrap();
        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), nothing);
        helpers.delete("SIM", domain).await.unwrap();

        let list = dir.path().join("list.plist");
        plist::Value::Array(vec![]).to_file_xml(&list).unwrap();
        let error = helpers
            .import("SIM", domain, list.to_str().unwrap())
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "the plist is not a dictionary");
        assert!(helpers.import("SIM", domain, "/nowhere").await.is_err());
        assert_eq!(stub.read("calls").len(), 1);

        // Changes cfprefsd refuses leave nothing behind in the answers that
        // follow. It cannot write in a folder that is read-only.
        use std::os::unix::fs::PermissionsExt;
        let folder = dir.path().join("Preferences");
        std::fs::create_dir(&folder).unwrap();
        let writable = |yes: bool| {
            let mode = if yes { 0o755 } else { 0o555 };
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let domain = folder.join("com.example.kept");
        let domain = domain.to_str().unwrap();
        helpers.import("SIM", domain, source).await.unwrap();
        let other = dir.path().join("other.plist");
        let mut more = plist::Dictionary::new();
        more.insert("token".into(), "other".into());
        plist::Value::Dictionary(more)
            .to_file_binary(&other)
            .unwrap();
        writable(false);
        let deleted = helpers.delete("SIM", domain).await;
        writable(true);
        assert!(deleted.unwrap_err().is::<Refused>());
        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), values);
        writable(false);
        let imported = helpers.import("SIM", domain, other.to_str().unwrap()).await;
        writable(true);
        assert!(imported.unwrap_err().is::<Refused>());
        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), values);
        helpers.delete("SIM", domain).await.unwrap();
        assert_eq!(read(helpers.export("SIM", domain).await.unwrap()), nothing);
    }
}
