//! Starting the prebuilt XCUITest runner on a simulator without xcodebuild
//! (PILOT-1640).
//!
//! `xcodebuild test-without-building` spends about 3 s of a cold start before
//! the runner even runs: loading Xcode, resolving the destination, and
//! reinstalling the runner app every time. A simulator can launch the runner
//! app like any other app instead. When nothing drives it from an IDE, XCTest
//! inside the runner synthesizes a test configuration for its test bundle and
//! runs the test, which is all the agent needs: `testRunAgent` connects to
//! the simulator's testmanagerd itself, as it does under xcodebuild.
//!
//! The launch is `xcrun simctl launch --console-pty <udid> <runner>`, which
//! stays in the foreground streaming the runner's output — the same lines
//! xcodebuild relays, so the start-up loop reads progress, the launch gate
//! and launch failures exactly as before — and, like xcodebuild, takes the
//! runner down when it is sent SIGTERM. The runner's environment is the one
//! the patched `.xctestrun` gives it (the agent token, port, target app,
//! launch gate), passed as `SIMCTL_CHILD_*`.
//!
//! The runner app is installed only when the simulator does not already hold
//! this exact build (every file compared), so a stale runner is never
//! launched. Physical devices keep xcodebuild, and so does the one in-place
//! relaunch after a failed start: a direct start that fails falls back to
//! the proven path. `TAPSMITH_IOS_AGENT_LAUNCH=xcodebuild` turns the direct
//! launch off.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tokio::process::Command;

/// Set to `xcodebuild` to start every simulator agent through xcodebuild.
pub(crate) const LAUNCH_MODE_ENV: &str = "TAPSMITH_IOS_AGENT_LAUNCH";

/// Tells the runner it was launched directly, so it backgrounds itself for
/// XCTest's UI-testing set-up (`DirectLaunchBackgrounding.m` in the agent).
pub(crate) const DIRECT_LAUNCH_ENV: &str = "TAPSMITH_DIRECT_LAUNCH";

/// The runner's bundle id, which everything else that stops a runner
/// (`simctl terminate`) relies on.
pub(crate) const RUNNER_BUNDLE_ID: &str = "dev.tapsmith.agent.xctrunner";

/// Bound on installing the runner app. A just-booted simulator has been seen
/// to take ~20 s. Counted inside the agent start's 150 s window, so a stuck
/// install still leaves xcodebuild, which installs the runner itself, most
/// of it.
pub(crate) const RUNNER_INSTALL_TIMEOUT: Duration = Duration::from_secs(45);

/// Bound on comparing the simulator's runner with this build, which takes
/// well under a second (two ~10 MB trees read from local disk).
pub(crate) const RUNNER_COMPARE_TIMEOUT: Duration = Duration::from_secs(15);

/// Whether this start may launch the runner directly: simulators only, and
/// only when `TAPSMITH_IOS_AGENT_LAUNCH` is unset, empty or `direct` (any
/// case). `xcodebuild` turns it off; so does any other value, with a
/// warning, as the setting was most likely meant to turn it off.
pub(crate) fn enabled(is_physical: bool, launch_mode: Option<&str>) -> bool {
    if is_physical {
        return false;
    }
    let mode = launch_mode.map(str::trim).unwrap_or_default();
    if mode.is_empty() || mode.eq_ignore_ascii_case("direct") {
        return true;
    }
    if !mode.eq_ignore_ascii_case("xcodebuild") {
        tracing::warn!(
            value = mode,
            "{LAUNCH_MODE_ENV} is neither `direct` nor `xcodebuild`; starting the iOS agent through xcodebuild"
        );
    }
    false
}

/// What a direct launch runs: the runner app and the environment it gets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DirectLaunch {
    pub runner_app: PathBuf,
    pub runner_bundle_id: String,
    /// Sorted by name.
    pub env: Vec<(String, String)>,
}

/// Environment the runner needs from the xctestrun: the agent's own
/// variables, and where to load XCTest from (the runner links it from the
/// Xcode platform, which xcodebuild puts on these paths).
fn passes_through(key: &str) -> bool {
    key.starts_with("TAPSMITH_")
        || matches!(
            key,
            "DYLD_FRAMEWORK_PATH"
                | "DYLD_LIBRARY_PATH"
                | "__XPC_DYLD_FRAMEWORK_PATH"
                | "__XPC_DYLD_LIBRARY_PATH"
        )
}

/// Build the direct launch from a patched xctestrun.
///
/// `testroot` is the directory holding the xctestrun (`__TESTROOT__`) and
/// `platforms` Xcode's `Platforms` directory (`__PLATFORMS__`).
pub(crate) fn plan(
    xctestrun: &plist::Value,
    testroot: &Path,
    platforms: &Path,
) -> Result<DirectLaunch> {
    let target = xctestrun
        .as_dictionary()
        .and_then(|d| d.get("TestConfigurations"))
        .and_then(plist::Value::as_array)
        .and_then(|a| a.first())
        .and_then(plist::Value::as_dictionary)
        .and_then(|d| d.get("TestTargets"))
        .and_then(plist::Value::as_array)
        .and_then(|a| a.first())
        .and_then(plist::Value::as_dictionary)
        .context("the xctestrun has no TestConfigurations[0].TestTargets[0]")?;
    let resolve = |s: &str| {
        s.replace("__TESTROOT__", &testroot.to_string_lossy())
            .replace("__PLATFORMS__", &platforms.to_string_lossy())
    };
    let host = target
        .get("TestHostPath")
        .and_then(plist::Value::as_string)
        .context("the xctestrun names no TestHostPath")?;
    let runner_bundle_id = target
        .get("TestHostBundleIdentifier")
        .and_then(plist::Value::as_string)
        .context("the xctestrun names no TestHostBundleIdentifier")?;
    if runner_bundle_id != RUNNER_BUNDLE_ID {
        bail!("the xctestrun's runner is {runner_bundle_id}, not {RUNNER_BUNDLE_ID}");
    }

    let mut env = std::collections::BTreeMap::new();
    // TestingEnvironmentVariables last: they are the runner's own, and win.
    for dict in ["EnvironmentVariables", "TestingEnvironmentVariables"] {
        let Some(vars) = target.get(dict).and_then(plist::Value::as_dictionary) else {
            continue;
        };
        for (key, value) in vars {
            if let Some(value) = value.as_string().filter(|_| passes_through(key)) {
                env.insert(key.clone(), resolve(value));
            }
        }
    }
    if !env.contains_key("TAPSMITH_AGENT_TOKEN") {
        bail!("the xctestrun carries no agent token");
    }
    // XCTest itself, whatever the xctestrun says: without it the runner
    // cannot even load.
    let developer = platforms.join("iPhoneSimulator.platform/Developer");
    for (key, dir) in [
        ("DYLD_FRAMEWORK_PATH", developer.join("Library/Frameworks")),
        ("DYLD_LIBRARY_PATH", developer.join("usr/lib")),
    ] {
        let dir = dir.to_string_lossy().into_owned();
        let entry = env.entry(key.to_string()).or_default();
        if !entry.split(':').any(|p| p == dir) {
            *entry = if entry.is_empty() {
                dir
            } else {
                format!("{entry}:{dir}")
            };
        }
    }
    // NSLog to the console as well as the unified log, as under xcodebuild:
    // the start-up loop reads the agent's own lines (the launch gate).
    env.insert("OS_ACTIVITY_DT_MODE".into(), "YES".into());
    env.insert(DIRECT_LAUNCH_ENV.into(), "1".into());

    Ok(DirectLaunch {
        runner_app: PathBuf::from(resolve(host)),
        runner_bundle_id: runner_bundle_id.to_string(),
        env: env.into_iter().collect(),
    })
}

/// The `simctl launch` command for `launch` on simulator `udid`.
pub(crate) fn command(launch: &DirectLaunch, udid: &str) -> Command {
    let mut cmd = Command::new("xcrun");
    cmd.args([
        "simctl",
        "launch",
        "--console-pty",
        "--terminate-running-process",
        udid,
        &launch.runner_bundle_id,
    ]);
    for (key, value) in &launch.env {
        cmd.env(format!("SIMCTL_CHILD_{key}"), value);
    }
    cmd
}

/// What [`ensure_runner_installed`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunnerInstall {
    /// The simulator already held this exact build.
    Matching,
    /// It held none, or another build: this one was installed.
    Installed,
}

impl RunnerInstall {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Matching => "matching",
            Self::Installed => "installed",
        }
    }
}

/// Make sure simulator `udid` holds exactly the runner build `launch` names,
/// installing it when it holds none or another one.
pub(crate) async fn ensure_runner_installed(
    udid: &str,
    launch: &DirectLaunch,
) -> Result<RunnerInstall> {
    let local = launch.runner_app.clone();
    if !local.is_dir() {
        bail!("the runner app {} does not exist", local.display());
    }
    let containers = simulator_app_containers(udid);
    let bundle_id = launch.runner_bundle_id.clone();
    let compare = tokio::task::spawn_blocking(move || {
        let name = local.file_name()?.to_owned();
        let installed = find_installed_app(containers.as_deref()?, &name, &bundle_id)?;
        bundles_identical(&local, &installed)
            .ok()
            .filter(|same| *same)
    });
    // A comparison stuck on a file read would hold the start past its
    // window: give up on the direct launch instead, so xcodebuild still has
    // most of the window. The comparison only reads, so leaving it to finish
    // in the background changes nothing.
    let matching = match tokio::time::timeout(RUNNER_COMPARE_TIMEOUT, compare).await {
        Ok(result) => result.unwrap_or(None).is_some(),
        Err(_) => bail!(
            "comparing the installed iOS agent runner took over {} s",
            RUNNER_COMPARE_TIMEOUT.as_secs()
        ),
    };
    if matching {
        return Ok(RunnerInstall::Matching);
    }
    let output = super::device::bounded_output(
        "simctl install runner",
        Command::new("xcrun").args([
            "simctl",
            "install",
            udid,
            &launch.runner_app.to_string_lossy(),
        ]),
        RUNNER_INSTALL_TIMEOUT,
    )
    .await?;
    if !output.status.success() {
        bail!(
            "simctl install of the iOS agent runner failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(RunnerInstall::Installed)
}

/// Where simulator `udid` keeps its installed app bundles.
fn simulator_app_containers(udid: &str) -> Option<PathBuf> {
    // A udid is hex and hyphens; anything else (`booted`) is not a device dir.
    if udid.is_empty() || !udid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return None;
    }
    Some(
        dirs::home_dir()?
            .join("Library/Developer/CoreSimulator/Devices")
            .join(udid)
            .join("data/Containers/Bundle/Application"),
    )
}

/// The installed copy of app `name` with bundle id `bundle_id` under a
/// simulator's `containers` directory (one subdirectory per installed app).
fn find_installed_app(
    containers: &Path,
    name: &std::ffi::OsStr,
    bundle_id: &str,
) -> Option<PathBuf> {
    let mut matches = std::fs::read_dir(containers)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path().join(name))
        .filter(|app| {
            plist::Value::from_file(app.join("Info.plist"))
                .ok()
                .and_then(|v| {
                    v.as_dictionary()?
                        .get("CFBundleIdentifier")?
                        .as_string()
                        .map(|id| id == bundle_id)
                })
                .unwrap_or(false)
        });
    // Two containers with the same bundle id (an install interrupted
    // mid-update) leave no way to tell which one simctl launches: install.
    let app = matches.next()?;
    matches.next().is_none().then_some(app)
}

/// Whether two bundle directories hold the same files with the same bytes
/// (and the same symlinks). Any difference, or an error reading either side,
/// is "not identical".
fn bundles_identical(a: &Path, b: &Path) -> std::io::Result<bool> {
    let left = list_tree(a)?;
    let right = list_tree(b)?;
    if left.len() != right.len() {
        return Ok(false);
    }
    for ((path_a, kind_a), (path_b, kind_b)) in left.iter().zip(right.iter()) {
        if path_a != path_b || kind_a != kind_b {
            return Ok(false);
        }
        match kind_a {
            Entry::Dir => {}
            Entry::Link(_) => {}
            Entry::File(len) => {
                let _ = len;
                if std::fs::read(a.join(path_a))? != std::fs::read(b.join(path_b))? {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

#[derive(Debug, PartialEq, Eq)]
enum Entry {
    Dir,
    File(u64),
    Link(PathBuf),
}

/// Every entry under `root`, by path relative to it, sorted.
fn list_tree(root: &Path) -> std::io::Result<Vec<(PathBuf, Entry)>> {
    let mut out = Vec::new();
    let mut stack = vec![PathBuf::new()];
    while let Some(rel) = stack.pop() {
        for entry in std::fs::read_dir(root.join(&rel))? {
            let entry = entry?;
            let path = rel.join(entry.file_name());
            let meta = std::fs::symlink_metadata(entry.path())?;
            let kind = if meta.file_type().is_symlink() {
                Entry::Link(std::fs::read_link(entry.path())?)
            } else if meta.is_dir() {
                stack.push(path.clone());
                Entry::Dir
            } else {
                Entry::File(meta.len())
            };
            out.push((path, kind));
        }
    }
    out.sort_by(|x, y| x.0.cmp(&y.0));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn xctestrun(env: &[(&str, &str)], testing: &[(&str, &str)]) -> plist::Value {
        let dict = |vars: &[(&str, &str)]| {
            plist::Value::Dictionary(
                vars.iter()
                    .map(|(k, v)| (k.to_string(), plist::Value::String(v.to_string())))
                    .collect(),
            )
        };
        let mut target = plist::Dictionary::new();
        target.insert(
            "TestHostPath".into(),
            "__TESTROOT__/Debug-iphonesimulator/TapsmithAgentUITests-Runner.app".into(),
        );
        target.insert("TestHostBundleIdentifier".into(), RUNNER_BUNDLE_ID.into());
        target.insert("EnvironmentVariables".into(), dict(env));
        target.insert("TestingEnvironmentVariables".into(), dict(testing));
        let mut config = plist::Dictionary::new();
        config.insert(
            "TestTargets".into(),
            plist::Value::Array(vec![plist::Value::Dictionary(target)]),
        );
        let mut root = plist::Dictionary::new();
        root.insert(
            "TestConfigurations".into(),
            plist::Value::Array(vec![plist::Value::Dictionary(config)]),
        );
        plist::Value::Dictionary(root)
    }

    fn env_of(launch: &DirectLaunch, key: &str) -> Option<String> {
        launch
            .env
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    }

    #[test]
    fn only_simulators_launch_directly_and_the_env_can_turn_it_off() {
        assert!(enabled(false, None));
        assert!(enabled(false, Some("direct")));
        assert!(!enabled(false, Some("xcodebuild")));
        assert!(!enabled(false, Some(" xcodebuild ")));
        assert!(!enabled(false, Some("XCODEBUILD")));
        assert!(enabled(false, Some("Direct")));
        assert!(enabled(false, Some("")));
        // Anything else was most likely meant to turn it off.
        assert!(!enabled(false, Some("off")));
        assert!(!enabled(true, None));
    }

    #[test]
    fn plan_takes_the_runner_and_the_agents_environment_from_the_xctestrun() {
        let run = xctestrun(
            &[
                ("TAPSMITH_AGENT_PORT", "18700"),
                ("TAPSMITH_TARGET_BUNDLE_ID", "com.example.app"),
                ("TAPSMITH_AGENT_TOKEN", "secret"),
                ("DYLD_INSERT_LIBRARIES", "/usr/lib/libRPAC.dylib"),
                ("PERFC_ENABLE_PROFILE_MODE", "1"),
            ],
            &[
                ("TAPSMITH_AGENT_PORT", "18701"),
                ("TAPSMITH_AGENT_TOKEN", "secret"),
                ("TAPSMITH_LAUNCH_GATE", "/tmp/gate"),
                (
                    "DYLD_FRAMEWORK_PATH",
                    "__TESTROOT__/Debug-iphonesimulator:__PLATFORMS__/iPhoneSimulator.platform/Developer/Library/Frameworks",
                ),
                ("XCODE_SCHEME_NAME", "TapsmithAgentUITests"),
            ],
        );
        let launch = plan(&run, Path::new("/agent"), Path::new("/Xcode/Platforms")).unwrap();
        assert_eq!(
            launch.runner_app,
            PathBuf::from("/agent/Debug-iphonesimulator/TapsmithAgentUITests-Runner.app")
        );
        assert_eq!(launch.runner_bundle_id, RUNNER_BUNDLE_ID);
        // The runner's own (testing) variables win.
        assert_eq!(
            env_of(&launch, "TAPSMITH_AGENT_PORT").as_deref(),
            Some("18701")
        );
        assert_eq!(
            env_of(&launch, "TAPSMITH_TARGET_BUNDLE_ID").as_deref(),
            Some("com.example.app")
        );
        assert_eq!(
            env_of(&launch, "TAPSMITH_LAUNCH_GATE").as_deref(),
            Some("/tmp/gate")
        );
        assert_eq!(
            env_of(&launch, "DYLD_FRAMEWORK_PATH").as_deref(),
            Some("/agent/Debug-iphonesimulator:/Xcode/Platforms/iPhoneSimulator.platform/Developer/Library/Frameworks")
        );
        assert_eq!(
            env_of(&launch, "DYLD_LIBRARY_PATH").as_deref(),
            Some("/Xcode/Platforms/iPhoneSimulator.platform/Developer/usr/lib")
        );
        assert_eq!(
            env_of(&launch, "OS_ACTIVITY_DT_MODE").as_deref(),
            Some("YES")
        );
        assert_eq!(env_of(&launch, DIRECT_LAUNCH_ENV).as_deref(), Some("1"));
        // Xcode's own instrumentation is not carried over.
        assert_eq!(env_of(&launch, "DYLD_INSERT_LIBRARIES"), None);
        assert_eq!(env_of(&launch, "PERFC_ENABLE_PROFILE_MODE"), None);
        assert_eq!(env_of(&launch, "XCODE_SCHEME_NAME"), None);
        let names: Vec<_> = launch.env.iter().map(|(k, _)| k.clone()).collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted);
    }

    #[test]
    fn plan_refuses_an_xctestrun_without_a_token_or_with_another_runner() {
        let tokenless = xctestrun(&[("TAPSMITH_AGENT_PORT", "18700")], &[]);
        assert!(plan(&tokenless, Path::new("/a"), Path::new("/p")).is_err());

        let mut other = xctestrun(&[("TAPSMITH_AGENT_TOKEN", "t")], &[]);
        other.as_dictionary_mut().unwrap()["TestConfigurations"]
            .as_array_mut()
            .unwrap()[0]
            .as_dictionary_mut()
            .unwrap()["TestTargets"]
            .as_array_mut()
            .unwrap()[0]
            .as_dictionary_mut()
            .unwrap()
            .insert(
                "TestHostBundleIdentifier".into(),
                "com.other.xctrunner".into(),
            );
        assert!(plan(&other, Path::new("/a"), Path::new("/p")).is_err());

        assert!(plan(
            &plist::Value::Array(vec![]),
            Path::new("/a"),
            Path::new("/p")
        )
        .is_err());
    }

    #[test]
    fn command_launches_the_runner_in_the_foreground_with_its_environment() {
        let launch = DirectLaunch {
            runner_app: PathBuf::from("/agent/Runner.app"),
            runner_bundle_id: RUNNER_BUNDLE_ID.into(),
            env: vec![("TAPSMITH_AGENT_PORT".into(), "18700".into())],
        };
        let cmd = command(&launch, "SIM-1");
        let std = cmd.as_std();
        assert_eq!(std.get_program(), "xcrun");
        let args: Vec<_> = std
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "simctl",
                "launch",
                "--console-pty",
                "--terminate-running-process",
                "SIM-1",
                RUNNER_BUNDLE_ID
            ]
        );
        let envs: Vec<_> = std
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            envs,
            [(
                "SIMCTL_CHILD_TAPSMITH_AGENT_PORT".to_string(),
                Some("18700".to_string())
            )]
        );
    }

    fn write(path: &Path, body: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    fn bundle(root: &Path, id: &str, binary: &[u8]) {
        let mut info = plist::Dictionary::new();
        info.insert("CFBundleIdentifier".into(), id.into());
        std::fs::create_dir_all(root).unwrap();
        plist::Value::Dictionary(info)
            .to_file_xml(root.join("Info.plist"))
            .unwrap();
        write(&root.join("Runner"), binary);
        write(&root.join("PlugIns/Agent.xctest/Agent"), b"agent");
    }

    #[test]
    fn identical_bundles_are_told_from_ones_that_differ_anywhere() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a/Runner.app");
        let b = dir.path().join("b/Runner.app");
        bundle(&a, RUNNER_BUNDLE_ID, b"one");
        bundle(&b, RUNNER_BUNDLE_ID, b"one");
        assert!(bundles_identical(&a, &b).unwrap());

        // Same size, other bytes.
        write(&b.join("Runner"), b"two");
        assert!(!bundles_identical(&a, &b).unwrap());
        write(&b.join("Runner"), b"one");

        // An extra file deep inside.
        write(&b.join("PlugIns/Agent.xctest/Extra"), b"x");
        assert!(!bundles_identical(&a, &b).unwrap());
        std::fs::remove_file(b.join("PlugIns/Agent.xctest/Extra")).unwrap();
        assert!(bundles_identical(&a, &b).unwrap());

        // A missing side is an error, never "identical".
        assert!(bundles_identical(&a, &dir.path().join("missing")).is_err());
    }

    #[test]
    fn the_installed_runner_is_found_by_its_bundle_id() {
        let dir = tempfile::tempdir().unwrap();
        let containers = dir.path();
        bundle(
            &containers.join("AAA/Runner.app"),
            "com.other.xctrunner",
            b"x",
        );
        bundle(&containers.join("BBB/Runner.app"), RUNNER_BUNDLE_ID, b"x");
        std::fs::create_dir_all(containers.join("CCC/Other.app")).unwrap();
        assert_eq!(
            find_installed_app(containers, "Runner.app".as_ref(), RUNNER_BUNDLE_ID),
            Some(containers.join("BBB/Runner.app"))
        );
        assert_eq!(
            find_installed_app(containers, "Runner.app".as_ref(), "dev.missing"),
            None
        );
        assert_eq!(
            find_installed_app(
                &containers.join("nope"),
                "Runner.app".as_ref(),
                RUNNER_BUNDLE_ID
            ),
            None
        );
        // A second container with the same bundle id: which one simctl
        // launches cannot be told, so none counts as installed.
        bundle(&containers.join("DDD/Runner.app"), RUNNER_BUNDLE_ID, b"y");
        assert_eq!(
            find_installed_app(containers, "Runner.app".as_ref(), RUNNER_BUNDLE_ID),
            None
        );
    }

    #[test]
    fn only_a_real_udid_names_a_simulator_directory() {
        assert!(simulator_app_containers("D502EBA7-E611-4152-B800-4A33139A0173")
            .unwrap()
            .ends_with(
                "CoreSimulator/Devices/D502EBA7-E611-4152-B800-4A33139A0173/data/Containers/Bundle/Application"
            ));
        assert!(simulator_app_containers("booted").is_none());
        assert!(simulator_app_containers("../x").is_none());
        assert!(simulator_app_containers("").is_none());
    }
}
