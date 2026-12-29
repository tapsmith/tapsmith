//! Device commands for Android `saveAppState` / `restoreAppState`, and the
//! error a device that can reach neither root nor `run-as` gets.
//!
//! Without root, the app's data dir is reachable only through
//! `run-as <pkg>`, which runs as the app's uid. That uid cannot create or
//! (reliably) read files in `/data/local/tmp`, which belongs to the shell
//! user, so tar never touches the staging file itself: on save it writes the
//! archive to stdout and the shell redirects it into the file, and on restore
//! the shell reads the file and pipes it into tar's stdin.

/// `tar` flags that leave out the cache dirs, which carry no app state. Every
/// supported Android version takes them, though before Android 11 `tar --help`
/// lists the option without its dashes. So a save runs tar once, and reports
/// that run's own error (PILOT-1474).
const CACHE_EXCLUDES: &str = "--exclude=./cache --exclude=./code_cache";

/// The command that archives `data_dir` into `device_tmp`.
pub fn save_command(pkg: &str, data_dir: &str, device_tmp: &str, is_root: bool) -> String {
    if is_root {
        format!("tar czf {device_tmp} {CACHE_EXCLUDES} -C {data_dir} .")
    } else {
        format!("run-as {pkg} tar czf - {CACHE_EXCLUDES} -C {data_dir} . > {device_tmp}")
    }
}

/// Whether adbd is root and, if it is, the app's uid if `pm` gave one. Asks
/// both in one `adb shell`, as starting one is much of what each costs
/// (PILOT-1678).
///
/// `None` for the uid is no reason to refuse: [`package_uid`] tells an app that
/// isn't installed from a `pm` that failed.
pub async fn root_and_uid(serial: &str, pkg: &str) -> (bool, Option<String>) {
    let is_root = |id: &str| id.contains("uid=0");
    match crate::adb::shell(serial, &root_and_uid_command(pkg)).await {
        Ok(out) => (is_root(&out), parse_package_uid(&out, pkg)),
        // That is `pm` failing or hanging, which says nothing about root.
        Err(_) => {
            let id = crate::adb::shell_lenient(serial, "id").await;
            (id.is_ok_and(|id| is_root(&id)), None)
        }
    }
}

/// Only root has a use for the uid, so without it the device doesn't start
/// `pm`, which could hang.
fn root_and_uid_command(pkg: &str) -> String {
    format!(
        "id=$(id); echo \"$id\"; case \"$id\" in *uid=0*) {};; esac",
        uid_command(pkg)
    )
}

fn uid_command(pkg: &str) -> String {
    format!("pm list packages -U {pkg}")
}

/// The app's uid as the package manager has it, `None` when it does not know
/// the package.
///
/// Never read it from the data dir: extracting an archive as root gives that
/// dir the owner it had on the device that saved the archive (PILOT-1172).
pub async fn package_uid(serial: &str, pkg: &str) -> anyhow::Result<Option<String>> {
    let listing = crate::adb::shell(serial, &uid_command(pkg)).await?;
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

/// The command that empties `data_dir`, keeping `lib`, the link to the app's
/// native libraries.
///
/// One `rm` takes all the entries, as starting one for each was most of the
/// time this took (PILOT-1678). The `sh` around it keeps two things as they
/// are with an `rm` each: an entry that can't be removed doesn't fail the
/// `find`, and neither does an empty dir, for which some `find`s run the
/// command with no entries.
pub fn clear_command(pkg: &str, data_dir: &str, is_root: bool) -> String {
    let find = format!(
        "find {data_dir} -mindepth 1 -maxdepth 1 ! -name lib \
         -exec sh -c 'rm -rf \"$@\"; true' sh {{}} +"
    );
    if is_root {
        find
    } else {
        format!("run-as {pkg} {find}")
    }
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

    #[test]
    fn root_save_writes_the_archive_itself() {
        assert_eq!(
            save_command(PKG, DIR, TMP, true),
            "tar czf /data/local/tmp/tapsmith-app-state-1.tar.gz --exclude=./cache \
             --exclude=./code_cache -C /data/data/com.example.app ."
        );
    }

    #[test]
    fn run_as_save_streams_to_stdout_and_the_shell_writes_the_file() {
        // The app's uid cannot create files in /data/local/tmp; the shell can.
        assert_eq!(
            save_command(PKG, DIR, TMP, false),
            "run-as com.example.app tar czf - --exclude=./cache --exclude=./code_cache \
             -C /data/data/com.example.app . > /data/local/tmp/tapsmith-app-state-1.tar.gz"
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
    fn clearing_through_run_as_runs_the_same_find() {
        assert_eq!(
            clear_command(PKG, DIR, false),
            format!("run-as {PKG} {}", clear_command(PKG, DIR, true))
        );
    }

    /// Run the root clear command on `dir` with this machine's shell.
    #[cfg(unix)]
    fn clear_here(dir: &std::path::Path) -> bool {
        std::process::Command::new("sh")
            .args(["-c", &clear_command(PKG, dir.to_str().unwrap(), true)])
            .status()
            .unwrap()
            .success()
    }

    #[cfg(unix)]
    #[test]
    fn clearing_removes_everything_but_lib() {
        let dir = tempfile::tempdir().unwrap();
        for sub in ["lib", "files/lib", "shared_prefs"] {
            std::fs::create_dir_all(dir.path().join(sub)).unwrap();
        }
        for file in [
            "lib/a.so", "files/a", ".hidden", "a b", "-rf", "$(x)", "n\nl",
        ] {
            std::fs::write(dir.path().join(file), "x").unwrap();
        }
        assert!(clear_here(dir.path()));
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, ["lib"]);
        assert!(dir.path().join("lib/a.so").exists());
    }

    #[cfg(unix)]
    #[test]
    fn clearing_an_empty_dir_works_and_a_missing_one_fails() {
        let dir = tempfile::tempdir().unwrap();
        assert!(clear_here(dir.path()));
        assert!(!clear_here(&dir.path().join("missing")));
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
