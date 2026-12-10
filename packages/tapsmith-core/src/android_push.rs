//! Deliver a push notification to an Android app the way Firebase Cloud
//! Messaging does (`device.sendPush()`, PILOT-1631).
//!
//! Every push an Android app receives arrives through FCM: Google Play
//! services sends the app a `com.google.android.c2dm.intent.RECEIVE`
//! broadcast, which the Firebase SDK's `FirebaseInstanceIdReceiver` hands to
//! the app's `FirebaseMessagingService`. Sending that same broadcast, with the
//! message's fields as intent extras, runs everything after the network: the
//! Firebase SDK, the app's own `onMessageReceived`, the notification the SDK
//! posts for a notification message while the app is in the background, and
//! that notification's tap intent. No FCM server key or network is involved.
//!
//! The receiver is guarded by `com.google.android.c2dm.permission.SEND`, a
//! signature permission only Google Play services holds, so the broadcast
//! must come from root: a root adbd, or `su` on an emulator image that has it
//! (Google APIs and AOSP images; Google Play images and production builds have
//! neither).

use std::collections::BTreeMap;

use anyhow::Result;

use crate::adb;

/// The broadcast FCM delivers a message with.
pub const FCM_RECEIVE_ACTION: &str = "com.google.android.c2dm.intent.RECEIVE";

/// `Intent.FLAG_INCLUDE_STOPPED_PACKAGES | Intent.FLAG_RECEIVER_FOREGROUND`:
/// reach an app a test stopped with `terminateApp()` (a force-stop, which a
/// real FCM message would not reach; a test that stops the app means the
/// swipe-away kill, which it does), and deliver without the
/// background-broadcast queue's delay.
const BROADCAST_FLAGS: u32 = 0x0000_0020 | 0x1000_0000;

/// Why a push could not be delivered. Each says what to do about it.
#[derive(Debug, PartialEq, Eq)]
pub enum PushError {
    NotInstalled { package: String },
    NoFcmReceiver { package: String },
    NoRoot { is_emulator: bool },
    BroadcastFailed { output: String },
}

impl PushError {
    /// The `ActionResponse.error_type` for it.
    pub fn error_type(&self) -> &'static str {
        match self {
            PushError::NotInstalled { .. } => "APP_NOT_INSTALLED",
            PushError::NoFcmReceiver { .. } => "NO_PUSH_RECEIVER",
            PushError::NoRoot { .. } => "ROOT_REQUIRED",
            PushError::BroadcastFailed { .. } => "ACTION_FAILED",
        }
    }
}

impl std::fmt::Display for PushError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PushError::NotInstalled { package } => write!(
                f,
                "Cannot send a push to {package}: it is not installed on the device"
            ),
            PushError::NoFcmReceiver { package } => write!(
                f,
                "Cannot send a push to {package}: it has no Firebase Cloud Messaging receiver \
                 (nothing in it receives {FCM_RECEIVE_ACTION}). On Android, device.sendPush() \
                 delivers the message the way FCM does, so the app must receive pushes through \
                 FCM (firebase-messaging, @react-native-firebase/messaging, expo-notifications, \
                 OneSignal…). Check that the build under test includes it."
            ),
            PushError::NoRoot { is_emulator } => {
                write!(
                    f,
                    "device.sendPush() needs root on Android: the app's FCM receiver only \
                     accepts a message from Google Play services, so Tapsmith sends it as root, \
                     and this device has neither a root adbd nor `su`. "
                )?;
                if *is_emulator {
                    write!(
                        f,
                        "Google Play emulator images (google_apis_playstore) block root: use an \
                         AVD with a Google APIs image instead (`npx tapsmith create-avd`)."
                    )
                } else {
                    write!(
                        f,
                        "Use an emulator with a Google APIs image, or a userdebug build of the \
                         device."
                    )
                }
            }
            PushError::BroadcastFailed { output } => {
                write!(f, "Android refused the push broadcast: {}", output.trim())
            }
        }
    }
}

impl std::error::Error for PushError {}

/// Quote `s` as one word for the device's `sh`.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The receivers `cmd package query-receivers --components` listed
/// (`package/class` lines). "No receivers found" and anything else list none.
pub fn parse_receivers(out: &str) -> Vec<String> {
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.contains(' ') && l.contains('/'))
        .map(str::to_string)
        .collect()
}

/// The shell command that lists the app's FCM receivers.
pub fn query_receivers_command(package: &str) -> String {
    format!(
        "cmd package query-receivers --components -a {FCM_RECEIVE_ACTION} -p {}",
        sh_quote(package)
    )
}

/// How to run a command as root, from what `id` and `su 0 id` said: nothing
/// when adbd already runs as root, `su 0 ` when `su` works, `None` when
/// neither does.
pub fn root_prefix(id_out: &str, su_id_out: Option<&str>) -> Option<&'static str> {
    if id_out.contains("uid=0(") {
        return Some("");
    }
    match su_id_out {
        Some(out) if out.contains("uid=0(") => Some("su 0 "),
        _ => None,
    }
}

/// The `am broadcast` that delivers the message: explicit to the app (Android
/// 8+ drops implicit broadcasts to manifest receivers), every extra a string,
/// as Google Play services sends them. `BTreeMap` keeps the order stable.
pub fn broadcast_command(prefix: &str, package: &str, extras: &BTreeMap<String, String>) -> String {
    let mut cmd = format!(
        "{prefix}am broadcast -a {FCM_RECEIVE_ACTION} -p {} -f {BROADCAST_FLAGS}",
        sh_quote(package)
    );
    for (key, value) in extras {
        cmd.push_str(&format!(" --es {} {}", sh_quote(key), sh_quote(value)));
    }
    cmd
}

/// Whether `am broadcast` delivered: it prints `Broadcast completed` once the
/// receivers ran, and an exception (a refused permission, a bad argument)
/// otherwise.
pub fn broadcast_delivered(out: &str) -> bool {
    out.contains("Broadcast completed") && !out.contains("Exception")
}

/// An adb call that could not finish is not evidence that the app or the
/// device lacks a capability, so it is reported as the failure it is.
fn probe_failed(what: &str, err: &dyn std::fmt::Display) -> PushError {
    PushError::BroadcastFailed {
        output: format!("could not {what}: {err}"),
    }
}

/// Send the FCM message `extras` to `package` on `serial`.
pub async fn send_fcm_message(
    serial: &str,
    package: &str,
    extras: &BTreeMap<String, String>,
) -> Result<(), PushError> {
    if adb::package_install_state(serial, package).await == Some(false) {
        return Err(PushError::NotInstalled {
            package: package.to_string(),
        });
    }
    let receivers = adb::shell_lenient(serial, &query_receivers_command(package))
        .await
        .map(|out| parse_receivers(&out))
        .map_err(|e| probe_failed("look up the app's push receiver", &e))?;
    if receivers.is_empty() {
        return Err(PushError::NoFcmReceiver {
            package: package.to_string(),
        });
    }
    let id_out = adb::shell_lenient(serial, "id")
        .await
        .map_err(|e| probe_failed("check whether adb runs as root", &e))?;
    let su_out = if id_out.contains("uid=0(") {
        None
    } else {
        Some(
            adb::shell_lenient(serial, "su 0 id 2>&1")
                .await
                .map_err(|e| probe_failed("check for `su`", &e))?,
        )
    };
    let Some(prefix) = root_prefix(&id_out, su_out.as_deref()) else {
        return Err(PushError::NoRoot {
            is_emulator: adb::is_emulator(serial).await,
        });
    };
    let out = adb::shell_lenient(
        serial,
        &format!("{} 2>&1", broadcast_command(prefix, package, extras)),
    )
    .await
    .map_err(|e| PushError::BroadcastFailed {
        output: e.to_string(),
    })?;
    if !broadcast_delivered(&out) {
        return Err(PushError::BroadcastFailed { output: out });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_receiver_components() {
        let out = "dev.example/com.google.firebase.iid.FirebaseInstanceIdReceiver\n";
        assert_eq!(
            parse_receivers(out),
            vec!["dev.example/com.google.firebase.iid.FirebaseInstanceIdReceiver"]
        );
        assert!(parse_receivers("No receivers found\n").is_empty());
        assert!(parse_receivers("").is_empty());
    }

    #[test]
    fn root_prefix_prefers_a_root_adbd() {
        assert_eq!(root_prefix("uid=0(root) gid=0(root)", None), Some(""));
        assert_eq!(
            root_prefix(
                "uid=2000(shell) gid=2000(shell)",
                Some("uid=0(root) gid=0(root)")
            ),
            Some("su 0 ")
        );
        assert_eq!(
            root_prefix(
                "uid=2000(shell)",
                Some("/system/bin/sh: su: inaccessible or not found")
            ),
            None
        );
        assert_eq!(root_prefix("uid=2000(shell)", None), None);
    }

    #[test]
    fn broadcast_command_quotes_every_extra() {
        let mut extras = BTreeMap::new();
        extras.insert("gcm.n.title".to_string(), "It's here".to_string());
        extras.insert("order id".to_string(), "a b; rm -rf /".to_string());
        assert_eq!(
            broadcast_command("su 0 ", "dev.example", &extras),
            "su 0 am broadcast -a com.google.android.c2dm.intent.RECEIVE -p 'dev.example' \
             -f 268435488 --es 'gcm.n.title' 'It'\\''s here' --es 'order id' 'a b; rm -rf /'"
        );
    }

    #[test]
    fn broadcast_outcome() {
        assert!(broadcast_delivered(
            "Broadcasting: Intent { act=com.google.android.c2dm.intent.RECEIVE }\n\
             Broadcast completed: result=-1\n"
        ));
        assert!(!broadcast_delivered(
            "Security exception: Permission Denial: not allowed to send broadcast\n"
        ));
        assert!(!broadcast_delivered(""));
    }

    #[test]
    fn messages_say_what_to_do() {
        let no_root = PushError::NoRoot { is_emulator: true }.to_string();
        assert!(no_root.contains("Google APIs image"), "{no_root}");
        let no_receiver = PushError::NoFcmReceiver {
            package: "dev.example".to_string(),
        }
        .to_string();
        assert!(no_receiver.contains("dev.example"), "{no_receiver}");
        assert!(no_receiver.contains("FCM"), "{no_receiver}");
    }
}
