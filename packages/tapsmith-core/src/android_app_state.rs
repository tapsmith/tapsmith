//! Device commands for Android `saveAppState` / `restoreAppState`, and the
//! error a device that can reach neither root nor `run-as` gets.
//!
//! Without root, the app's data dir is reachable only through
//! `run-as <pkg>`, which runs as the app's uid. That uid cannot create or
//! (reliably) read files in `/data/local/tmp`, which belongs to the shell
//! user, so tar never touches the staging file itself: on save it writes the
//! archive to stdout and the shell redirects it into the file, and on restore
//! the shell reads the file and pipes it into tar's stdin.

/// Sets `$EXCLUDE` to the `tar` flags that leave out the cache dirs, which
/// carry no app state, or to nothing on older Toybox builds (before Android
/// 10), whose tar has no `--exclude`. Asking tar first, rather than retrying
/// without the flags when it fails, keeps the first error of a save that
/// fails for another reason (PILOT-1474).
const SET_EXCLUDE: &str = "EXCLUDE=; case \"$(tar --help 2>&1)\" in *--exclude*) \
     EXCLUDE='--exclude=./cache --exclude=./code_cache';; esac";

/// The command that archives `data_dir` into `device_tmp`.
pub fn save_command(pkg: &str, data_dir: &str, device_tmp: &str, is_root: bool) -> String {
    if is_root {
        format!("{SET_EXCLUDE}; tar czf {device_tmp} $EXCLUDE -C {data_dir} .")
    } else {
        format!("{SET_EXCLUDE}; run-as {pkg} tar czf - $EXCLUDE -C {data_dir} . > {device_tmp}")
    }
}

/// The app's uid as the package manager has it, `None` when it does not know
/// the package.
///
/// Never read it from the data dir: extracting an archive as root gives that
/// dir the owner it had on the device that saved the archive (PILOT-1172).
pub async fn package_uid(serial: &str, pkg: &str) -> anyhow::Result<Option<String>> {
    let listing = crate::adb::shell(serial, &format!("pm list packages -U {pkg}")).await?;
    Ok(parse_package_uid(&listing, pkg))
}

/// `pkg`'s uid from `pm list packages -U <pkg>`, whose filter also lists every
/// package that has the name as a substring. With several users on the device
/// the line holds a uid for each, the first user's first.
fn parse_package_uid(listing: &str, pkg: &str) -> Option<String> {
    listing.lines().find_map(|line| {
        let (name, uids) = line.trim().strip_prefix("package:")?.split_once(" uid:")?;
        let uid = uids.split(',').next()?.trim();
        (name == pkg && !uid.is_empty() && uid.bytes().all(|b| b.is_ascii_digit()))
            .then(|| uid.to_string())
    })
}

/// The command that extracts `device_tmp` into `data_dir`.
pub fn restore_command(pkg: &str, data_dir: &str, device_tmp: &str, is_root: bool) -> String {
    if is_root {
        format!("tar xzf {device_tmp} -C {data_dir}")
    } else {
        format!("cat {device_tmp} | run-as {pkg} tar xzf - -C {data_dir}")
    }
}

/// The probe that tells whether `run-as` can enter the app at all, run before
/// anything touches the device's copy of the app's data.
pub fn run_as_probe(pkg: &str) -> String {
    format!("run-as {pkg} true")
}

/// Why `run-as <pkg>` refused, from its error output.
#[derive(Debug, PartialEq, Eq)]
pub enum RunAsRefusal {
    /// The installed build is not debuggable (a release build).
    NotDebuggable,
    /// No package of that name is installed.
    UnknownPackage,
    /// Anything else: kept verbatim.
    Other(String),
}

pub fn classify_run_as_refusal(output: &str) -> RunAsRefusal {
    if output.contains("package not debuggable") {
        RunAsRefusal::NotDebuggable
    } else if output.contains("unknown package") {
        RunAsRefusal::UnknownPackage
    } else {
        RunAsRefusal::Other(output.trim().to_string())
    }
}

/// What kind of device refused root, for the way out the error offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKind {
    /// `ro.debuggable=1`: adbd can be restarted as root, it just is not.
    Rootable,
    /// An emulator on a production image (Google Play), which blocks root.
    ProductionEmulator,
    /// A physical device, which blocks root.
    Physical,
}

/// Tell what kind of device this is, for a device whose adbd is not root.
pub async fn device_kind(serial: &str) -> DeviceKind {
    let prop = |name: &'static str| async move {
        crate::adb::shell_lenient(serial, &format!("getprop {name}"))
            .await
            .map(|v| v.trim() == "1")
            .unwrap_or(false)
    };
    if prop("ro.debuggable").await {
        DeviceKind::Rootable
    } else if serial.starts_with("emulator-")
        || prop("ro.kernel.qemu").await
        || prop("ro.boot.qemu").await
    {
        DeviceKind::ProductionEmulator
    } else {
        DeviceKind::Physical
    }
}

/// `op` is `saveAppState` or `restoreAppState`.
pub fn run_as_refusal_message(
    op: &str,
    pkg: &str,
    serial: &str,
    refusal: &RunAsRefusal,
    kind: DeviceKind,
) -> String {
    let why = match refusal {
        RunAsRefusal::UnknownPackage => {
            return format!(
                "{op} can't find {pkg}: it is not installed on {serial}. Install the app first."
            );
        }
        RunAsRefusal::NotDebuggable => {
            format!("{pkg} is not debuggable, so run-as can't reach its data")
        }
        RunAsRefusal::Other(raw) => format!("run-as can't reach {pkg}'s data ({raw})"),
    };
    let no_root = match kind {
        DeviceKind::Rootable => format!("adbd on {serial} is not running as root"),
        DeviceKind::ProductionEmulator => format!(
            "{serial} runs a production system image (such as Google Play), which can't run adbd as root"
        ),
        DeviceKind::Physical => format!("{serial} is a physical device, which can't run adbd as root"),
    };
    let fix = match kind {
        DeviceKind::Rootable => format!(
            "Run `adb -s {serial} root` and try again, or install a debuggable build of {pkg}."
        ),
        DeviceKind::ProductionEmulator => format!(
            "Use a Google APIs emulator image (`npx tapsmith create-avd`), or install a debuggable \
             build of {pkg} (a debug build, or `debuggable true` on the build type you test)."
        ),
        DeviceKind::Physical => format!(
            "Install a debuggable build of {pkg} (a debug build, or `debuggable true` on the \
             build type you test)."
        ),
    };
    format!("{op} needs adb root or a debuggable build of the app: {no_root}, and {why}. {fix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const PKG: &str = "com.example.app";
    const DIR: &str = "/data/data/com.example.app";
    const TMP: &str = "/data/local/tmp/tapsmith-app-state-1.tar.gz";

    /// Run `script` under the host's `sh`, with `stubs` (`(name, body)`)
    /// ahead of everything else on the PATH.
    fn sh(script: &str, stubs: &[(&str, &str)]) -> (bool, String) {
        use std::os::unix::fs::PermissionsExt;
        let bin = tempfile::tempdir().unwrap();
        for (name, body) in stubs {
            let path = bin.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!(
            "{}:{}",
            bin.path().display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", script])
            .env("PATH", path)
            .output()
            .unwrap();
        let text = [out.stdout, out.stderr].concat();
        (
            out.status.success(),
            String::from_utf8_lossy(&text).into_owned(),
        )
    }

    const TAR_WITH_EXCLUDE: &str =
        "[ \"$1\" = --help ] && { echo '--exclude  FILENAME'; exit 0; }; echo \"tar $*\"";
    const TAR_WITHOUT_EXCLUDE: &str =
        "[ \"$1\" = --help ] && { echo 'usage: tar'; exit 0; }; echo \"tar $*\"";

    #[test]
    fn root_save_writes_the_archive_itself() {
        let script = save_command(PKG, DIR, TMP, true);
        assert_eq!(
            sh(&script, &[("tar", TAR_WITH_EXCLUDE)]).1,
            "tar czf /data/local/tmp/tapsmith-app-state-1.tar.gz --exclude=./cache \
             --exclude=./code_cache -C /data/data/com.example.app .\n"
        );
    }

    #[test]
    fn a_tar_without_exclude_archives_everything() {
        let script = save_command(PKG, DIR, TMP, true);
        assert_eq!(
            sh(&script, &[("tar", TAR_WITHOUT_EXCLUDE)]).1,
            "tar czf /data/local/tmp/tapsmith-app-state-1.tar.gz -C /data/data/com.example.app .\n"
        );
    }

    #[test]
    fn a_failed_save_reports_the_error_of_its_only_attempt() {
        let tar = "[ \"$1\" = --help ] && { echo --exclude; exit 0; }; \
                   echo 'tar: No space left on device' >&2; exit 1";
        let (ok, out) = sh(&save_command(PKG, DIR, TMP, true), &[("tar", tar)]);
        assert!(!ok);
        assert_eq!(out, "tar: No space left on device\n");
    }

    #[test]
    fn run_as_save_streams_to_stdout_and_the_shell_writes_the_file() {
        // The app's uid cannot create files in /data/local/tmp; the shell can.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.tar.gz");
        let script = save_command(PKG, DIR, &file.to_string_lossy(), false);
        let (ok, out) = sh(
            &script,
            &[("tar", TAR_WITH_EXCLUDE), ("run-as", "echo \"run-as $*\"")],
        );
        assert!(ok, "{out}");
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            "run-as com.example.app tar czf - --exclude=./cache --exclude=./code_cache \
             -C /data/data/com.example.app .\n"
        );
    }

    #[test]
    fn the_uid_is_the_package_managers_for_exactly_this_package() {
        // pm filters by substring, and prints CRLF and warnings on some builds.
        let listing = "WARNING: linker\r\npackage:com.example.app.debug uid:10201\r\n\
                       package:com.example.app uid:10150,1010150\r\n";
        assert_eq!(parse_package_uid(listing, PKG).as_deref(), Some("10150"));
    }

    #[test]
    fn no_uid_without_the_package() {
        for listing in [
            "",
            "package:com.example.app.debug uid:10201\n",
            "package:com.example.app\n",
            "package:com.example.app uid:\n",
        ] {
            assert_eq!(parse_package_uid(listing, PKG), None, "{listing}");
        }
    }

    #[test]
    fn restore_reads_the_staged_file_as_root_or_through_the_shell() {
        assert_eq!(
            restore_command(PKG, DIR, TMP, true),
            "tar xzf /data/local/tmp/tapsmith-app-state-1.tar.gz -C /data/data/com.example.app"
        );
        assert_eq!(
            restore_command(PKG, DIR, TMP, false),
            "cat /data/local/tmp/tapsmith-app-state-1.tar.gz | run-as com.example.app tar xzf - \
             -C /data/data/com.example.app"
        );
    }

    #[test]
    fn run_as_refusals_are_classified_from_their_output() {
        assert_eq!(
            classify_run_as_refusal(
                "adb command failed (exit status: 1): run-as: package not debuggable: com.example.app"
            ),
            RunAsRefusal::NotDebuggable
        );
        assert_eq!(
            classify_run_as_refusal("run-as: unknown package: com.example.app\n"),
            RunAsRefusal::UnknownPackage
        );
        assert_eq!(
            classify_run_as_refusal("run-as: package not an application: com.android.settings\n"),
            RunAsRefusal::Other(
                "run-as: package not an application: com.android.settings".to_string()
            )
        );
    }

    #[test]
    fn a_release_build_on_a_play_emulator_is_told_both_ways_out() {
        assert_eq!(
            run_as_refusal_message(
                "saveAppState",
                PKG,
                "emulator-5554",
                &RunAsRefusal::NotDebuggable,
                DeviceKind::ProductionEmulator,
            ),
            "saveAppState needs adb root or a debuggable build of the app: emulator-5554 runs a \
             production system image (such as Google Play), which can't run adbd as root, and \
             com.example.app is not debuggable, so run-as can't reach its data. Use a Google APIs \
             emulator image (`npx tapsmith create-avd`), or install a debuggable build of \
             com.example.app (a debug build, or `debuggable true` on the build type you test)."
        );
    }

    #[test]
    fn a_physical_device_is_told_to_use_a_debuggable_build() {
        let msg = run_as_refusal_message(
            "restoreAppState",
            PKG,
            "R58M123",
            &RunAsRefusal::NotDebuggable,
            DeviceKind::Physical,
        );
        assert!(msg.starts_with("restoreAppState needs adb root or a debuggable build"));
        assert!(msg.contains("R58M123 is a physical device"));
        assert!(msg.contains("Install a debuggable build of com.example.app"));
        assert!(!msg.contains("create-avd"));
    }

    #[test]
    fn a_rootable_device_is_told_to_root_adbd() {
        let msg = run_as_refusal_message(
            "saveAppState",
            PKG,
            "emulator-5556",
            &RunAsRefusal::NotDebuggable,
            DeviceKind::Rootable,
        );
        assert!(msg.contains("adbd on emulator-5556 is not running as root"));
        assert!(msg.contains("Run `adb -s emulator-5556 root` and try again"));
    }

    #[test]
    fn a_missing_package_is_named_as_missing() {
        let msg = run_as_refusal_message(
            "saveAppState",
            PKG,
            "emulator-5554",
            &RunAsRefusal::UnknownPackage,
            DeviceKind::ProductionEmulator,
        );
        assert_eq!(
            msg,
            "saveAppState can't find com.example.app: it is not installed on emulator-5554. \
             Install the app first."
        );
    }

    #[test]
    fn other_refusals_keep_run_as_output() {
        let msg = run_as_refusal_message(
            "saveAppState",
            "com.android.settings",
            "emulator-5554",
            &RunAsRefusal::Other("run-as: package not an application: com.android.settings".into()),
            DeviceKind::ProductionEmulator,
        );
        assert!(msg.contains(
            "run-as can't reach com.android.settings's data (run-as: package not an application: com.android.settings)"
        ));
    }
}
