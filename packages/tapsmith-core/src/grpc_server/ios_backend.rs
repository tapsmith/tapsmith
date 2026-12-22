//! iOS device work: `simctl` for simulators plus the XCUITest agent, which is
//! the only path on physical devices.

use super::android_backend::system_dialog_events_from;
use super::device_backend::{
    ActionResult, AgentLaunched, CaptureRoute, CaptureStop, DeviceBackend, PermissionChange,
    SystemAlert,
};
use super::*;

pub(super) struct IosBackend<'a> {
    pub(super) svc: &'a TapsmithServiceImpl,
}

/// Whether the `.app` at `app_path` is an Expo development build: its
/// dev launcher's resources are in the bundle (a Release build has none).
fn is_dev_client_app(app_path: &str) -> bool {
    std::path::Path::new(app_path)
        .join("EXDevLauncher.bundle")
        .exists()
}

impl IosBackend<'_> {
    /// Whether the session's app is an Expo development build, told from the
    /// build the agent was started with.
    async fn app_is_dev_client(&self) -> bool {
        let app_path = self
            .svc
            .ios_agent_config
            .read()
            .await
            .as_ref()
            .and_then(|c| c.app_path.clone());
        app_path.is_some_and(|p| is_dev_client_app(&p))
    }

    /// `launchApp`/`restartApp` with `waitForIdle` hand back an app that has
    /// drawn its first screen, as a reset rung's relaunch does
    /// (`relaunch_app`). The relaunch probe's idle wait ends as soon as the
    /// screen holds still, and a blank launch screen holds still: without
    /// this, a non-waiting read made straight after the launch
    /// (`isVisible()`) answered for the launch screen about half the time.
    /// Bounded by the launch's idle budget and best-effort, as the reset's
    /// wait is: a text-free first screen falls through.
    async fn wait_for_first_render(&self, package_name: &str, idle_timeout_ms: u64) {
        let timeout = Duration::from_millis(idle_timeout_ms).min(IOS_RENDER_READY_TIMEOUT);
        let _ = self
            .svc
            .wait_for_ios_rendered_content(package_name, timeout)
            .await;
    }
}

#[async_trait::async_trait]
impl DeviceBackend for IosBackend<'_> {
    async fn terminate_app(&self, request_id: String, package: &str) -> ActionResult {
        // Terminate through the XCUITest agent so the runner stays in
        // sync with app state. This prevents the cascading fallback
        // chain in reset_ios_app when the next test calls restartApp.
        // Fall back to simctl terminate if the agent is unreachable.
        let agent_result = self
            .svc
            .send_agent_command_with_timeout(
                &AgentCommand::TerminateApp {
                    package: package.to_string(),
                },
                4_000,
            )
            .await;

        // Fall back to simctl on transport error AND on agent-reported
        // failure (Ok(resp) where !resp.success). The agent can return
        // a structured failure (e.g. app already gone, XCUI error) that
        // would otherwise be silently swallowed. Physical devices have
        // no simctl fallback — if the agent fails, the app state is
        // indeterminate and we surface the error rather than pretending
        // it worked.
        let needs_fallback = match &agent_result {
            Err(_) => true,
            Ok(resp) => !resp.success,
        };
        if needs_fallback {
            if self.svc.is_active_ios_physical().await {
                let msg = match &agent_result {
                    Err(status) => status.message().to_string(),
                    Ok(resp) => resp
                        .error
                        .clone()
                        .unwrap_or_else(|| "terminate_app agent path failed".to_string()),
                };
                return Ok(self
                    .svc
                    .action_error(request_id, "TERMINATE_FAILED", msg)
                    .await);
            }
            let serial = self.svc.active_serial().await?;
            let _ = ios::device::terminate_app(&serial, package).await;
        }

        Ok(TapsmithServiceImpl::success_action_response(request_id))
    }

    async fn app_state(&self, package: &str) -> Result<String, Status> {
        // Route through the XCUITest agent which can query app state
        let command = AgentCommand::GetAppState {
            package: package.to_string(),
        };
        let result = self.svc.send_agent_command(&command).await?;
        Ok(result
            .data
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("stopped")
            .to_string())
    }

    async fn current_package(&self) -> Result<String, Status> {
        // On iOS, return the target package from agent config
        Ok(self
            .svc
            .ios_agent_config
            .read()
            .await
            .as_ref()
            .map(|c| c.target_package.clone())
            .unwrap_or_default())
    }

    async fn current_activity(&self) -> Result<String, Status> {
        // Android-only concept — iOS doesn't have activities
        Ok(String::new())
    }

    async fn change_permission(
        &self,
        request_id: String,
        package: &str,
        permission: &str,
        change: PermissionChange,
    ) -> ActionResult {
        if self.svc.is_active_ios_physical().await {
            // `xcrun simctl privacy` only targets simulators. Physical
            // devices require user interaction (or MDM) to change
            // permission state. Surface a clear error with a workaround
            // pointing to the in-app permission dialog + UIInterruptionMonitor.
            let action = change.as_str();
            return Ok(self
                .svc
                .action_error(
                    request_id,
                    "UNSUPPORTED_ON_PHYSICAL_DEVICE",
                    format!(
                        "device.{action}Permission is not supported on physical iOS devices. \
                         Workaround: trigger the in-app permission dialog during the test and \
                         let the XCUITest UIInterruptionMonitor tap through it automatically."
                    ),
                )
                .await);
        }
        let serial = self.svc.active_serial().await?;
        let result = match change {
            PermissionChange::Grant => {
                ios::device::grant_permission(&serial, package, permission).await
            }
            PermissionChange::Revoke => {
                ios::device::revoke_permission(&serial, package, permission).await
            }
        };
        match result {
            Ok(()) => Ok(TapsmithServiceImpl::success_action_response(request_id)),
            Err(e) => Ok(self
                .svc
                .action_error(request_id, "ACTION_FAILED", e.to_string())
                .await),
        }
    }

    async fn send_push(
        &self,
        request_id: String,
        package: &str,
        apns_payload_json: &str,
        _fcm_extras: &std::collections::BTreeMap<String, String>,
    ) -> ActionResult {
        if self.svc.is_active_ios_physical().await {
            return Ok(self
                .svc
                .action_error(
                    request_id,
                    "UNSUPPORTED_ON_PHYSICAL_DEVICE",
                    "device.sendPush() is not supported on physical iOS devices: Xcode can \
                     simulate a push only on a simulator (`xcrun simctl push`), and a push to \
                     an iPhone has to come from Apple's push service. Run push tests on an \
                     iOS simulator, or have your backend send a real push to the device's \
                     token."
                        .to_string(),
                )
                .await);
        }
        let serial = self.svc.active_serial().await?;
        // `is_app_installed` reads any failed lookup as not installed; only a
        // lookup that could not run at all goes on to the push.
        if let Ok(false) = ios::device::is_app_installed(&serial, package).await {
            return Ok(self
                .svc
                .action_error(
                    request_id,
                    "APP_NOT_INSTALLED",
                    format!(
                        "Cannot send a push to {package}: it is not installed on the simulator"
                    ),
                )
                .await);
        }
        match ios::device::send_push(&serial, package, apns_payload_json).await {
            Ok(()) => Ok(TapsmithServiceImpl::success_action_response(request_id)),
            Err(e) => Ok(self
                .svc
                .action_error(request_id, "ACTION_FAILED", e.to_string())
                .await),
        }
    }

    async fn set_clipboard(&self, request_id: String, text: String) -> ActionResult {
        if self.svc.is_active_ios_physical().await {
            // simctl pbcopy is simulator-only. Physical devices go
            // through the XCUITest agent, which calls
            // `UIPasteboard.general.string = ...`. Writes don't
            // trigger the iOS 16+ paste prompt — only reads do, and
            // even then the runner bundle bypasses the dialog since
            // it isn't a foreground app.
            let command = AgentCommand::SetClipboard { text };
            let result = self.svc.send_agent_command(&command).await;
            return self.svc.make_action_response(request_id, result).await;
        }
        // Use simctl pbcopy to avoid the iOS 16+ paste permission dialog
        // that would crash the XCUITest agent if it accessed UIPasteboard.
        //
        // pbcopy rides the sim's pasteboard-sync service, which wedges
        // intermittently on CI — retry briefly, then fall back to the
        // agent's `UIPasteboard.general.string = ...` (the physical-
        // device path above): clipboard WRITES don't trigger the iOS
        // 16+ paste prompt, so the fallback is prompt-safe on
        // simulators too.
        let serial = self.svc.active_serial().await?;
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            match ios::device::set_clipboard(&serial, &text).await {
                Ok(()) => return Ok(TapsmithServiceImpl::success_action_response(request_id)),
                Err(e) => {
                    warn!(%serial, attempt, error = %e, "simctl pbcopy failed");
                    last_err = Some(e);
                }
            }
        }
        let pbcopy_err = last_err.expect("loop ran at least once");
        info!(%serial, "Falling back to agent UIPasteboard write after pbcopy failures");
        let command = AgentCommand::SetClipboard { text };
        let result = self.svc.send_agent_command(&command).await.map_err(|agent_err| {
            Status::internal(format!(
                "Failed to set clipboard on {serial}: {pbcopy_err} (agent fallback also failed: {agent_err})"
            ))
        })?;
        self.svc.make_action_response(request_id, Ok(result)).await
    }

    async fn get_clipboard(&self) -> Result<String, Status> {
        if self.svc.is_active_ios_physical().await {
            // Route through the XCUITest agent — the runner bundle
            // can call `UIPasteboard.general.string` without hitting
            // the iOS 16+ paste prompt since it isn't a foreground
            // app. On simulators we keep the simctl pbpaste path to
            // match the existing behaviour (and avoid touching the
            // agent at all when we don't need to).
            let command = AgentCommand::GetClipboard {};
            let result = self
                .svc
                .send_agent_command(&command)
                .await
                .map_err(|e| Status::internal(e.to_string()))?;
            return Ok(result
                .data
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string());
        }
        // Use simctl pbpaste to avoid the iOS 16+ paste permission dialog
        // that would crash the XCUITest agent if it accessed UIPasteboard.
        // Same bounded retry as set_clipboard — the sim's
        // pasteboard-sync service wedges intermittently on CI.
        let serial = self.svc.active_serial().await?;
        let mut last_err = None;
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            match ios::device::get_clipboard(&serial).await {
                Ok(t) => return Ok(t),
                Err(e) => {
                    warn!(%serial, attempt, error = %e, "simctl pbpaste failed");
                    last_err = Some(e);
                }
            }
        }
        Err(Status::internal(
            last_err.expect("loop ran at least once").to_string(),
        ))
    }

    async fn set_orientation(&self, request_id: String, orientation: &str) -> ActionResult {
        let command = AgentCommand::SetOrientation {
            orientation: orientation.to_string(),
        };
        let result = self.svc.send_agent_command(&command).await;
        self.svc.make_action_response(request_id, result).await
    }

    async fn get_orientation(&self) -> Result<String, Status> {
        let command = AgentCommand::GetOrientation {};
        let result = self.svc.send_agent_command(&command).await?;
        Ok(result
            .data
            .get("orientation")
            .and_then(|v| v.as_str())
            .unwrap_or("portrait")
            .to_string())
    }

    async fn set_color_scheme(&self, request_id: String, scheme: &str) -> ActionResult {
        match scheme {
            "dark" | "light" => {}
            other => {
                return Err(Status::invalid_argument(format!(
                    "scheme must be 'dark' or 'light', got '{other}'"
                )));
            }
        }
        if self.svc.is_active_ios_physical().await {
            // `xcrun simctl ui appearance` is simulator-only. Physical
            // devices require the user to toggle light/dark mode in
            // Settings; there is no programmatic path.
            return Ok(self
                .svc
                .action_error(
                    request_id,
                    "UNSUPPORTED_ON_PHYSICAL_DEVICE",
                    "device.setColorScheme is not supported on physical iOS devices. \
                     Workaround: set the system appearance on the device manually \
                     (Settings → Display & Brightness) before running the test."
                        .to_string(),
                )
                .await);
        }
        let serial = self.svc.active_serial().await?;
        match ios::device::set_appearance(&serial, scheme).await {
            Ok(()) => Ok(TapsmithServiceImpl::success_action_response(request_id)),
            Err(e) => Ok(self
                .svc
                .action_error(request_id, "ACTION_FAILED", e.to_string())
                .await),
        }
    }

    async fn get_color_scheme(&self) -> Result<String, Status> {
        // Route through agent — it can read UITraitCollection.current
        let command = AgentCommand::GetColorScheme {};
        let result = self.svc.send_agent_command(&command).await?;
        Ok(result
            .data
            .get("scheme")
            .and_then(|v| v.as_str())
            .unwrap_or("light")
            .to_string())
    }

    async fn take_system_dialog_events(
        &self,
        answer_leftover_alerts: bool,
    ) -> Result<Vec<proto::SystemDialogEvent>, Status> {
        // The leftover "Open in" prompts the agent cancelled before a launch,
        // and, at a test boundary, the leftover alerts it answers now.
        let result = self
            .svc
            .send_agent_command(&AgentCommand::TakeSystemDialogEvents {
                answer_leftover_alerts,
            })
            .await?;
        if !result.success {
            return Err(Status::internal(format!(
                "Could not read the system alerts the agent answered: {}",
                result.error.unwrap_or_default()
            )));
        }
        Ok(system_dialog_events_from(&result.data))
    }

    async fn system_alert(&self) -> Result<Option<SystemAlert>, Status> {
        let result = self
            .svc
            .send_agent_command(&AgentCommand::GetSystemAlert {})
            .await?;
        if !result.success {
            return Err(Status::internal(format!(
                "Could not read the system alert on screen: {}",
                result.error.unwrap_or_default()
            )));
        }
        Ok(SystemAlert::from_agent_data(&result.data))
    }

    async fn is_keyboard_shown(&self) -> Result<bool, Status> {
        let command = AgentCommand::IsKeyboardShown {};
        let result = self.svc.send_agent_command(&command).await?;
        Ok(result
            .data
            .get("shown")
            .and_then(|v| v.as_bool())
            .unwrap_or(false))
    }

    async fn hide_keyboard(&self, request_id: String) -> ActionResult {
        let result = self
            .svc
            .send_agent_command(&AgentCommand::HideKeyboard {})
            .await;
        self.svc.make_action_response(request_id, result).await
    }

    async fn open_notifications(&self, request_id: String) -> ActionResult {
        // Notification Center: the agent swipes down from the top-left
        // corner and waits for it to show (PILOT-1632).
        let result = self
            .svc
            .send_agent_command(&AgentCommand::OpenNotifications {})
            .await;
        self.svc.make_action_response(request_id, result).await
    }

    async fn close_notifications(&self, request_id: String) -> ActionResult {
        let result = self
            .svc
            .send_agent_command(&AgentCommand::CloseNotifications {})
            .await;
        self.svc.make_action_response(request_id, result).await
    }

    async fn open_quick_settings(&self, request_id: String) -> ActionResult {
        // iOS has no quick settings — success no-op
        Ok(TapsmithServiceImpl::success_action_response(request_id))
    }

    async fn wake(&self, request_id: String) -> ActionResult {
        // iOS simulator is always awake
        Ok(TapsmithServiceImpl::success_action_response(request_id))
    }

    async fn unlock(&self, request_id: String) -> ActionResult {
        // iOS simulator has no lock screen
        Ok(TapsmithServiceImpl::success_action_response(request_id))
    }

    async fn app_is_running(&self, package: &str) -> Option<bool> {
        let command = AgentCommand::GetAppState {
            package: package.to_string(),
        };
        let result = self.svc.send_agent_command(&command).await.ok()?;
        let state = result.data.get("state").and_then(|v| v.as_str())?;
        Some(!matches!(
            state,
            "stopped" | "not_running" | "notRunning" | "unknown"
        ))
    }

    async fn wait_for_app_ready(
        &self,
        package: &str,
        timeout: Duration,
    ) -> Result<Option<bool>, String> {
        // The agent's rendered-content wait (PILOT-1058); `None` from an
        // agent that predates it, and the SDK polls dumps instead.
        Ok(self
            .svc
            .wait_for_ios_rendered_content(package, timeout)
            .await)
    }

    async fn relaunch_app(
        &self,
        serial: &str,
        package_name: &str,
        wait_for_idle: bool,
        idle_timeout_ms: u64,
    ) -> Result<(), String> {
        self.svc
            .reset_ios_app(serial, package_name, wait_for_idle, idle_timeout_ms)
            .await?;
        // A restart/clear rung hands back an app ready for input, as the
        // Android rung does: the relaunched React Native app is a bare shell
        // until its bundle renders, and the warm deep link or hooks-marker
        // read that follows a reset would misfire into it (PILOT-1058).
        // Best-effort and bounded — a text-free first screen falls through.
        let _ = self
            .svc
            .wait_for_ios_rendered_content(package_name, IOS_RENDER_READY_TIMEOUT)
            .await;
        Ok(())
    }

    async fn wipe_app_data(&self, serial: &str, package_name: &str) -> Result<(), String> {
        if self.svc.is_active_ios_physical().await {
            let app_path = self
                .svc
                .ios_agent_config
                .read()
                .await
                .as_ref()
                .and_then(|c| c.app_path.clone())
                .ok_or_else(|| {
                    "clearing app data on a physical iOS device requires the app \
                             bundle path passed at startAgent time"
                        .to_string()
                })?;
            if let Err(e) = ios::device::uninstall_app_on_device(serial, package_name).await {
                warn!(error = %e, "Uninstall step of physical-iOS clear failed, continuing to reinstall");
            }
            ios::device::install_app_on_device(serial, &app_path)
                .await
                .map_err(|e| format!("reinstall failed: {e}"))?;
            tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
            return Ok(());
        }
        // Terminate first (as launch_app's own clear path does): a
        // running process flushes UserDefaults / caches on exit, which
        // would resurrect state deleted from under it.
        let _ = ios::device::terminate_app(serial, package_name).await;
        match self
            .svc
            .get_app_container_cached(serial, package_name)
            .await
        {
            Ok(ref container) => {
                ios::device::wipe_simulator_app_data(serial, package_name, container).await;
            }
            Err(e) => {
                debug!(error = %e, "Could not get app container (app may not be installed)");
            }
        }
        Ok(())
    }

    async fn deliver_deep_link(
        &self,
        request_id: String,
        uri: &str,
        delivery: DeepLinkDelivery,
        ack_epoch_gt: Option<u64>,
        ack_boot_before: Option<String>,
        ack_nav_gt: Option<u64>,
    ) -> ActionResult {
        let bundle_id = self
            .svc
            .ios_agent_config
            .read()
            .await
            .as_ref()
            .map(|c| c.target_package.clone())
            .filter(|p| !p.is_empty())
            .ok_or_else(|| {
                Status::failed_precondition(
                    "device.openDeepLink requires an active agent session \
                             with a target package. Call startAgent first.",
                )
            })?;
        let serial = self.svc.active_serial().await?;

        if self.svc.is_active_ios_physical().await {
            // Physical: use the agent's XCUIApplication.open(url:).
            let command = AgentCommand::OpenDeepLink {
                url: uri.to_string(),
                package: bundle_id,
                deliver_in_process: true,
                require_ui_change: false,
                ack_epoch_gt,
                ack_boot_before: ack_boot_before.clone(),
                ack_nav_gt,
            };
            let result = TapsmithServiceImpl::require_epoch_ack_echo(
                ack_epoch_gt,
                self.svc.send_agent_command(&command).await,
            );
            return self.svc.make_action_response(request_id, result).await;
        }

        // An Expo development build cold-launched by the app's own link opens
        // on its dev launcher, where no hook can acknowledge anything until
        // the SDK has connected it to Metro: a reset goes warm or not at all,
        // and a navigation link is cold-launched without waiting for its ack.
        let dev_client = !super::is_dev_client_link(uri) && self.app_is_dev_client().await;
        let delivery = if dev_client && ack_epoch_gt.is_some() {
            DeepLinkDelivery::WarmOnly
        } else {
            delivery
        };

        // Simulator: warm-first, cold fallback.
        //
        // Warm attempt: if the app is already running with rendered
        // content, deliver in-process (the physical-device path:
        // activate + XCUIApplication.open(url:)) and require the UI
        // hierarchy to change from its pre-open state within a bounded
        // window. The hierarchy-change requirement is what makes warm
        // delivery verifiable — a warm app trivially "has rendered
        // content", so the cold verify's readiness check would mask a
        // dropped Linking event. This skips the terminate -> cold
        // relaunch cycle (~14-22s on CI) for the common case: per-test
        // soft resets and in-test navigation against a running app.
        //
        // The historical reasons for avoiding this path no longer
        // hold as written: the "open(url:) hangs on quiescence" finding
        // predates the QuiescenceDisabler swizzle (which the agent now
        // applies before delivery), and the "warm delivery doesn't
        // trigger RN navigation" finding was observed with warm
        // `simctl openurl`, not XCUIApplication.open(url:) — which
        // physical devices use for every deep link today. The fallback
        // below keeps behavior identical when warm delivery doesn't
        // land; the worst case is the status quo plus one bounded
        // warm window (IOS_OPEN_DEEP_LINK_WARM_TIMEOUT_MS).
        //
        // A `Cold` delivery skips the warm attempt entirely. The SDK asks
        // for it only on retry attempts (and `openDeepLink`'s
        // `forceColdLaunch`); between-file resets with the in-app hooks
        // are warm. Long all-warm runs are bounded instead by the reset
        // ladder's warm-window valve (`appResetColdEvery`, default 10),
        // which delivers every Nth consecutive warm reset cold: a July
        // 2026 local soak of the full E2E suite showed that sessions
        // running all-warm for ~60+ deliveries accumulate native
        // navigation state that diverges from a cold launch (screen a11y
        // trees stop being flattened, so strict-mode selectors that
        // matched one element start matching two, and element ids go
        // stale).
        if delivery != DeepLinkDelivery::Cold {
            let warm_command = AgentCommand::OpenDeepLink {
                url: uri.to_string(),
                package: bundle_id.clone(),
                deliver_in_process: true,
                // With an epoch or nav ack the in-app hook is the
                // verifier; otherwise fall back to the hierarchy-change
                // heuristic (older app builds without the nav counter).
                require_ui_change: ack_epoch_gt.is_none() && ack_nav_gt.is_none(),
                ack_epoch_gt,
                ack_boot_before: ack_boot_before.clone(),
                ack_nav_gt,
            };
            let warm_result = TapsmithServiceImpl::require_epoch_ack_echo(
                ack_epoch_gt,
                self.svc
                    .send_agent_command_with_timeout(
                        &warm_command,
                        IOS_OPEN_DEEP_LINK_WARM_TIMEOUT_MS,
                    )
                    .await,
            );
            let warm_only = delivery == DeepLinkDelivery::WarmOnly;
            let next = if warm_only {
                "reporting the miss to the caller"
            } else {
                "falling back to cold relaunch"
            };
            match &warm_result {
                Ok(resp) if resp.success => {
                    return self.svc.make_action_response(request_id, warm_result).await;
                }
                Ok(resp) => {
                    info!(
                        %serial, uri = %uri,
                        error = %resp.error.as_deref().unwrap_or("unknown"),
                        "warm in-process deep link did not land; {next}"
                    );
                }
                Err(status) => {
                    info!(
                        %serial, uri = %uri, error = %status.message(),
                        "warm in-process deep link errored; {next}"
                    );
                }
            }
            if warm_only {
                return self.svc.make_action_response(request_id, warm_result).await;
            }
        }

        let ack_nav_gt = if dev_client { None } else { ack_nav_gt };

        // Cold fallback: terminate -> simctl openurl -> agent verify,
        // retried as a unit. The first cold, trust-gated openurl on a
        // fresh sim intermittently fails to foreground the app (the
        // "Open in <app>?" prompt races the launch and the app lands
        // back on SpringBoard). Re-delivering self-heals: a second
        // openurl is warm and already trusted, so it lands. We only
        // succeed once the agent confirms the app actually rendered
        // content (the verify returns false on a never-foregrounded app
        // rather than masking it).
        //
        // simctl openurl to a running app doesn't trigger navigation
        // (the React Native scene handler misses it), so we terminate
        // first — making openurl cold-launch the app with the URL.
        // Fresh simulators can show "Open in <app>?" and block simctl
        // itself, so the daemon taps that dialog while openurl is
        // still pending.
        let max_attempts = IOS_OPEN_DEEP_LINK_MAX_ATTEMPTS;
        let mut last_error = "openDeepLink: app did not reach destination".to_string();
        let mut verify_result: Option<Result<AgentResponse, Status>> = None;
        let mut attempt: u32 = 0;
        // One-shot escalation for the compositor outage: when the
        // agent reports the display is not rendering (black screen
        // with a healthy a11y tree), app relaunches provably don't
        // recover it — only recreating the whole render surface does.
        // Reboot the simulator, bring the agent back, and re-deliver.
        let mut rebooted_for_black_display = false;
        loop {
            attempt += 1;
            if last_error.contains("display is not rendering")
                && !rebooted_for_black_display
                && !self.svc.is_active_ios_physical().await
            {
                rebooted_for_black_display = true;
                warn!(
                    %serial, uri = %uri,
                    "display is not rendering and an app relaunch cannot recover a dead \
                     compositor; rebooting the simulator and restarting the agent"
                );
                // The HID helper's connection to the simulator does not
                // survive the reboot: every touch after it would be rejected
                // (`err send rejected`) (PILOT-1072). Stop it now; a new one
                // starts once the simulator is back.
                #[cfg(target_os = "macos")]
                self.svc.hid_injector.shutdown(&serial).await;
                let _ = ios::device::shutdown_simulator(&serial).await;
                if let Err(e) = ios::device::boot_simulator(&serial).await {
                    warn!(%serial, error = %e, "simulator reboot failed; continuing with re-delivery");
                } else {
                    #[cfg(target_os = "macos")]
                    {
                        let hid = Arc::clone(&self.svc.hid_injector);
                        let udid = serial.to_string();
                        let epoch = hid.stop_epoch(&udid);
                        tokio::spawn(async move { hid.warm(&udid, epoch).await });
                    }
                    // Give SpringBoard a moment past `Booted` before
                    // asking xcodebuild to install/launch the runner.
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    if let Err(e) = self
                        .svc
                        .restart_ios_agent_for_app(&serial, &bundle_id, false, 5_000)
                        .await
                    {
                        warn!(%serial, error = %e, "agent restart after simulator reboot failed");
                    }
                }
                // The reboot is recovery, not a delivery attempt —
                // don't let it consume one.
                attempt -= 1;
            }
            // The terminate MUST actually land: `simctl openurl` to a
            // still-running app foregrounds it without delivering any
            // navigation event to React Native, and the verify below
            // can't tell that apart from a legitimate delivery whose
            // destination renders like the current screen — the app
            // silently stays where it was while the reset "succeeds".
            // The terminate is `simctl terminate`, whose own result confirms
            // the app stopped, falling back to the agent's verifying
            // terminate when it does not (PILOT-1062); when neither confirms
            // the process died (observed under CoreSimulator pressure with
            // agent commands running 10-40s), force it host-side once more
            // before delivering.
            let terminate_confirmed = self
                .svc
                .terminate_ios_app_confirmed(&serial, &bundle_id, 10_000)
                .await;
            if !terminate_confirmed {
                warn!(
                    %serial, uri = %uri,
                    "neither simctl nor the agent confirmed app termination; forcing \
                     simctl terminate so openurl cold-launches the app"
                );
                let _ = ios::device::terminate_app(&serial, &bundle_id).await;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;

            // Only before the first openurl: after a failed attempt, a prompt
            // still up may be Tapsmith's own.
            if attempt == 1 {
                self.svc.cancel_leftover_ios_open_in_prompt().await;
            }

            if let Err(e) = self
                .svc
                .open_ios_simulator_url_with_prompt_handling(&serial, uri)
                .await
            {
                if ios::device::is_retryable_open_url_error(&e.to_string()) {
                    last_error = e.to_string();
                    if attempt >= max_attempts {
                        warn!(
                            %serial, uri = %uri, attempt, max_attempts,
                            error = %e,
                            "simctl openurl kept hitting a transient timeout; giving up"
                        );
                        break;
                    }
                    warn!(
                        %serial, uri = %uri, attempt,
                        error = %e,
                        "simctl openurl hit a transient timeout; re-delivering deep link"
                    );
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    continue;
                }
                return Ok(self
                    .svc
                    .action_error(request_id, "ACTION_FAILED", e.to_string())
                    .await);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;

            let command = AgentCommand::OpenDeepLink {
                url: uri.to_string(),
                package: bundle_id.clone(),
                deliver_in_process: false,
                require_ui_change: false,
                ack_epoch_gt,
                ack_boot_before: ack_boot_before.clone(),
                ack_nav_gt,
            };
            let result = TapsmithServiceImpl::require_epoch_ack_echo(
                ack_epoch_gt,
                self.svc
                    .send_agent_command_with_timeout(&command, IOS_OPEN_DEEP_LINK_VERIFY_TIMEOUT_MS)
                    .await,
            );
            if matches!(&result, Ok(resp) if resp.success) {
                verify_result = Some(result);
                break;
            }
            last_error = match &result {
                Ok(resp) => resp
                    .error
                    .clone()
                    .unwrap_or_else(|| "app did not reach deep-link destination".to_string()),
                Err(status) => status.message().to_string(),
            };
            verify_result = Some(result);
            // A display-not-rendering failure is exempt from the
            // attempt cap until the one-shot reboot escalation (top of
            // loop) has had its chance — re-delivery alone provably
            // can't fix it, so counting it against the cap just gives up.
            let reboot_pending =
                last_error.contains("display is not rendering") && !rebooted_for_black_display;
            if attempt >= max_attempts && !reboot_pending {
                warn!(
                    %serial, uri = %uri, attempt, max_attempts,
                    error = %last_error,
                    "deep link did not reach its destination after retries; giving up"
                );
                break;
            }
            warn!(
                %serial, uri = %uri, attempt,
                error = %last_error,
                "deep link did not reach its destination; re-delivering"
            );
        }

        match verify_result {
            Some(result) => self.svc.make_action_response(request_id, result).await,
            None => Ok(self
                .svc
                .action_error(request_id, "ACTION_FAILED", last_error)
                .await),
        }
    }

    async fn launch_app(
        &self,
        request_id: String,
        serial: String,
        req: &proto::LaunchAppRequest,
    ) -> ActionResult {
        let idle_timeout_ms = if req.idle_timeout_ms > 0 {
            req.idle_timeout_ms
        } else {
            10000
        };
        let is_physical = self.svc.is_active_ios_physical().await;

        if req.clear_data {
            if is_physical {
                // Physical devices have no host-accessible app container
                // filesystem — `get_app_container` / `clear_container`
                // are simulator-only hacks. Instead, we rely on the
                // agent-mediated relaunch below to provide a fresh
                // launch; to actually wipe persistent state on a
                // physical device the user must reinstall the app
                // (future work: wire reinstall via devicectl into
                // clear_data).
                warn!(
                    package = %req.package_name,
                    "clear_data on physical iOS device is best-effort: \
                     persistent AsyncStorage/caches are not wiped. \
                     Reinstall the app via `tapsmith test --force-install` \
                     for a clean slate."
                );
            } else {
                // Terminate the app first to avoid file access conflicts
                // when clearing the data container.
                let _ = ios::device::terminate_app(&serial, &req.package_name).await;
                // Clear the data container (AsyncStorage, caches, etc.)
                // without uninstalling the app.
                match self
                    .svc
                    .get_app_container_cached(&serial, &req.package_name)
                    .await
                {
                    Ok(ref container) => {
                        if let Err(e) = ios::device::clear_simulator_container(
                            &serial,
                            &req.package_name,
                            container,
                        )
                        .await
                        {
                            warn!(error = %e, "Failed to clear app container");
                        }
                    }
                    Err(e) => {
                        debug!(error = %e, "Could not get app container");
                    }
                }
            }
        }

        if let Err(error_message) = self
            .svc
            .reset_ios_app(
                &serial,
                &req.package_name,
                req.wait_for_idle,
                idle_timeout_ms,
            )
            .await
        {
            return Ok(self
                .svc
                .action_error(request_id, "LAUNCH_FAILED", error_message)
                .await);
        }
        if req.wait_for_idle {
            self.wait_for_first_render(&req.package_name, idle_timeout_ms)
                .await;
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

    async fn restart_app(
        &self,
        request_id: String,
        serial: String,
        req: &proto::RestartAppRequest,
    ) -> ActionResult {
        let idle_timeout_ms = if req.idle_timeout_ms > 0 {
            req.idle_timeout_ms
        } else {
            10000
        };

        if let Err(error_message) = self
            .svc
            .reset_ios_app(
                &serial,
                &req.package_name,
                req.wait_for_idle,
                idle_timeout_ms,
            )
            .await
        {
            return Ok(self
                .svc
                .action_error(request_id, "LAUNCH_FAILED", error_message)
                .await);
        }
        if req.wait_for_idle {
            self.wait_for_first_render(&req.package_name, idle_timeout_ms)
                .await;
        }

        Ok(TapsmithServiceImpl::success_action_response(request_id))
    }

    async fn clear_app_data(
        &self,
        request_id: String,
        req: &proto::ClearAppDataRequest,
    ) -> ActionResult {
        if self.svc.is_active_ios_physical().await {
            // Physical devices have no host-accessible app container
            // filesystem, so `get_app_container` / `clear_container`
            // are meaningless. Reinstall the app bundle as the only
            // reliable way to wipe persistent state on a real device.
            // Requires the app path to have been cached during
            // StartAgent (via the StartAgentRequest.ios_app_path
            // field). Without it we can't reinstall and must surface
            // an actionable error.
            let serial = self.svc.active_serial().await?;
            let app_path = self
                .svc
                .ios_agent_config
                .read()
                .await
                .as_ref()
                .and_then(|c| c.app_path.clone());
            let Some(app_path) = app_path else {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "UNSUPPORTED_ON_PHYSICAL_DEVICE",
                        "device.clearAppData on a physical iOS device requires the \
                                 app bundle path to have been passed at startAgent time. \
                                 Tapsmith's CLI does this automatically when `app` is set in \
                                 your config. If you're calling startAgent manually, pass \
                                 the device-signed .app path via StartAgentRequest.ios_app_path."
                            .to_string(),
                    )
                    .await);
            };
            // Uninstall + install is the only devicectl sequence
            // that actually wipes the app's data container on
            // physical iOS (plain `install` preserves the container
            // when replacing an existing bundle). Uninstall also
            // drops the bundle's LaunchServices URL-scheme entry,
            // so we wait briefly after install for LaunchServices
            // to re-index — without this, the first subsequent
            // `openDeepLink` call drops silently.
            if let Err(e) = ios::device::uninstall_app_on_device(&serial, &req.package_name).await {
                warn!(error = %e, "Uninstall step of physical-iOS clearAppData failed, continuing to reinstall");
            }
            if let Err(e) = ios::device::install_app_on_device(&serial, &app_path).await {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "ACTION_FAILED",
                        format!("clearAppData reinstall failed: {e}"),
                    )
                    .await);
            }
            // Give LaunchServices time to re-index the bundle's URL
            // schemes. Without this, the next `openDeepLink` often
            // fires before iOS knows what app handles the scheme.
            tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
            return Ok(Response::new(proto::ActionResponse {
                request_id,
                success: true,
                error_type: String::new(),
                error_message: String::new(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            }));
        }
        let serial = self.svc.active_serial().await?;
        // Stopped first, as `pm clear` stops an Android app: a running app
        // keeps its UserDefaults in memory and writes them back, undoing
        // the clear. The next launchApp starts it again.
        if let Err(message) = self.wipe_app_data(&serial, &req.package_name).await {
            return Ok(self
                .svc
                .action_error(request_id, "ACTION_FAILED", message)
                .await);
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

    async fn supports_cold_deep_link(&self) -> bool {
        !self.svc.is_active_ios_physical().await && !self.app_is_dev_client().await
    }

    async fn save_app_state(
        &self,
        request_id: String,
        serial: String,
        req: &proto::SaveAppStateRequest,
    ) -> ActionResult {
        let pkg = &req.package_name;
        let local_path = &req.path;
        let mut timer = crate::timing::PhaseTimer::new("appstate", "save");

        if self.svc.is_active_ios_physical().await {
            timer.note("target", "physical");
            // Physical devices: use `xcrun devicectl device copy from
            // --domain-type appDataContainer` to pull the app's data
            // container to a scratch directory, then tar it for
            // parity with the simulator output shape.
            warn!(
                %pkg,
                "Keychain state is not captured on physical iOS devices — keychain-backed data (e.g. native auth SDK credentials) will not be saved"
            );
            let scratch =
                tempfile::tempdir().map_err(|e| Status::internal(format!("tempdir: {e}")))?;
            let scratch_path = scratch.path().to_string_lossy().to_string();
            if let Err(e) =
                ios::device::copy_app_container_from_device(&serial, pkg, &scratch_path).await
            {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_SAVE_FAILED",
                        format!("devicectl copy from failed: {e}"),
                    )
                    .await);
            }
            if let Some(parent) = std::path::Path::new(local_path).parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            let output = tokio::process::Command::new("tar")
                .args([
                    "czf",
                    local_path,
                    "--exclude=./Library/Caches",
                    "--exclude=./Library/WebKit",
                    "--exclude=./Library/SplashBoard",
                    "--exclude=./Library/Saved Application State",
                    "--exclude=./tmp",
                    "-C",
                    &scratch_path,
                    ".",
                ])
                .output()
                .await;
            return match output {
                Ok(out) if out.status.success() => {
                    info!(%pkg, %local_path, "iOS physical app state saved");
                    timer.succeed();
                    Ok(TapsmithServiceImpl::success_action_response(request_id))
                }
                Ok(out) => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    Ok(self
                        .svc
                        .action_error(
                            request_id,
                            "APP_STATE_SAVE_FAILED",
                            format!("tar failed: {stderr}"),
                        )
                        .await)
                }
                Err(e) => Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_SAVE_FAILED",
                        format!("Failed to run tar: {e}"),
                    )
                    .await),
            };
        }
        // iOS simulator: app container is on the host filesystem.
        // Use simctl to find it, then tar it directly. Finding it and
        // terminating the app (to flush its data) are independent simctl
        // calls, each up to seconds on a loaded host: run them together.
        let (container, _) = tokio::join!(
            self.svc.get_app_container_cached(&serial, pkg),
            ios::device::terminate_app(&serial, pkg),
        );
        timer.phase("locate_terminate");
        let container = match container {
            Ok(path) => path,
            Err(e) => {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_SAVE_FAILED",
                        format!("Failed to locate app container: {e}"),
                    )
                    .await);
            }
        };

        // cfprefsd writes UserDefaults to disk seconds after the app
        // sets them: put what it holds into the plists first, or the
        // archive misses the app's last writes (a sign-in just before
        // the save). Non-fatal, like the keychain below.
        if let Err(e) = ios::device::write_back_app_preferences(&serial, &container, pkg).await {
            warn!(%pkg, error = %e, "Failed to read UserDefaults from cfprefsd; the archive has the copy on disk, which may miss the app's latest writes");
        }
        timer.phase("prefs");

        // Stage the simulator's device-level keychain db so the
        // archive captures keychain-backed state (Firebase Auth and
        // other SDKs persist credentials there, outside the app
        // container). Staging failures are non-fatal: the archive is
        // still valid, just without keychain state.
        let keychain_staging =
            tempfile::tempdir().map_err(|e| Status::internal(format!("tempdir: {e}")))?;
        let mut keychain_staged = 0;
        if !ios::device::keychain_state_disabled() {
            match ios::device::simulator_keychain_dir(&container) {
                Some(keychain_dir) => {
                    let dest = keychain_staging
                        .path()
                        .join(ios::device::KEYCHAIN_ARCHIVE_MEMBER);
                    match ios::device::stage_keychain_files(&keychain_dir, &dest).await {
                        Ok(count) => keychain_staged = count,
                        Err(e) => {
                            warn!(%pkg, error = %e, "Failed to stage simulator keychain; archive will not include keychain state");
                        }
                    }
                }
                None => {
                    warn!(%pkg, container, "Could not derive simulator keychain dir; archive will not include keychain state");
                }
            }
        }
        timer.phase("keychain");

        // Create tar.gz archive of the data container, excluding
        // caches and ephemeral data that inflates the archive
        // without contributing to app state (auth tokens, prefs,
        // databases). A React Native app container can have tens
        // of MB in Library/Caches and Library/WebKit alone.
        if let Some(parent) = std::path::Path::new(local_path).parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let mut tar_args: Vec<String> = vec![
            "czf".into(),
            local_path.clone(),
            "--exclude=./Library/Caches".into(),
            "--exclude=./Library/WebKit".into(),
            "--exclude=./Library/SplashBoard".into(),
            "--exclude=./Library/Saved Application State".into(),
            "--exclude=./tmp".into(),
            "-C".into(),
            container.clone(),
            ".".into(),
        ];
        if keychain_staged > 0 {
            // Second -C pair appends the staged keychain as a
            // reserved member alongside the container contents.
            tar_args.extend([
                "-C".into(),
                keychain_staging.path().to_string_lossy().to_string(),
                format!("./{}", ios::device::KEYCHAIN_ARCHIVE_MEMBER),
            ]);
        }
        let output = tokio::process::Command::new("tar")
            .args(&tar_args)
            .output()
            .await;
        timer.phase("tar");

        match output {
            Ok(out) if out.status.success() => {
                info!(%pkg, %local_path, "iOS app state saved");
                timer.succeed();
                Ok(TapsmithServiceImpl::success_action_response(request_id))
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_SAVE_FAILED",
                        format!("tar failed: {stderr}"),
                    )
                    .await)
            }
            Err(e) => Ok(self
                .svc
                .action_error(
                    request_id,
                    "APP_STATE_SAVE_FAILED",
                    format!("Failed to run tar: {e}"),
                )
                .await),
        }
    }

    async fn restore_app_state(
        &self,
        request_id: String,
        serial: String,
        req: &proto::RestoreAppStateRequest,
    ) -> ActionResult {
        let pkg = &req.package_name;
        let local_path = &req.path;
        let mut timer = crate::timing::PhaseTimer::new("appstate", "restore");

        if self.svc.is_active_ios_physical().await {
            timer.note("target", "physical");
            // Physical: extract the archive locally, then push each
            // top-level child (`Documents`, `Library`, `tmp`) back
            // into the app container via `devicectl device copy to
            // --remove-existing-content true`. We terminate the app
            // first so iOS isn't actively writing to the directories
            // we're overwriting.
            let scratch =
                tempfile::tempdir().map_err(|e| Status::internal(format!("tempdir: {e}")))?;
            let scratch_path = scratch.path().to_string_lossy().to_string();
            let extract = tokio::process::Command::new("tar")
                .args(["xzf", local_path, "-C", &scratch_path])
                .output()
                .await;
            match extract {
                Ok(out) if !out.status.success() => {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    return Ok(self
                        .svc
                        .action_error(
                            request_id,
                            "APP_STATE_RESTORE_FAILED",
                            format!("tar extract failed: {stderr}"),
                        )
                        .await);
                }
                Err(e) => {
                    return Ok(self
                        .svc
                        .action_error(
                            request_id,
                            "APP_STATE_RESTORE_FAILED",
                            format!("Failed to run tar: {e}"),
                        )
                        .await);
                }
                _ => {}
            }
            // Collect top-level children that actually exist in the
            // archive — we only want to push directories the user
            // actually saved, so empty runs don't wipe the live data.
            let mut sources: Vec<String> = Vec::new();
            for name in ["Documents", "Library", "tmp"] {
                let candidate = std::path::Path::new(&scratch_path).join(name);
                if candidate.exists() {
                    sources.push(candidate.to_string_lossy().to_string());
                }
            }
            if sources.is_empty() {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        "Archive contained no Documents/Library/tmp directories".to_string(),
                    )
                    .await);
            }
            // Wipe the container by uninstalling + reinstalling the
            // app. `devicectl copy to --remove-existing-content`
            // alone would leave the app running and racing with
            // our writes; wiping via reinstall is the same pattern
            // we use for `clearAppData` and avoids every possible
            // "process is holding files" edge case. After the
            // reinstall the container is empty, so the subsequent
            // copy just lays the saved state on top.
            let app_path = self
                .svc
                .ios_agent_config
                .read()
                .await
                .as_ref()
                .and_then(|c| c.app_path.clone());
            let Some(app_path) = app_path else {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        "device.restoreAppState on a physical iOS device requires \
                                 the app bundle path cached at startAgent time. Tapsmith's \
                                 CLI passes this automatically when `app` is set."
                            .to_string(),
                    )
                    .await);
            };
            if let Err(e) = ios::device::uninstall_app_on_device(&serial, pkg).await {
                warn!(error = %e, "Pre-restore uninstall failed, continuing");
            }
            if let Err(e) = ios::device::install_app_on_device(&serial, &app_path).await {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        format!("Pre-restore reinstall failed: {e}"),
                    )
                    .await);
            }
            // Give LaunchServices a moment to re-register the
            // freshly installed bundle before devicectl re-enters
            // its sandbox to push the container contents.
            tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
            if let Err(e) = ios::device::copy_app_container_to_device(&serial, pkg, &sources).await
            {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        format!("devicectl copy to failed: {e}"),
                    )
                    .await);
            }
            info!(%pkg, %local_path, "iOS physical app state restored");
            timer.phase("copy");
            // Reinstalling + pushing the container replaces the app
            // bundle under the running XCUITest runner. The agent's
            // cached XCUIApplication references become stale in a
            // way that causes snapshots to return partial trees
            // after the next launch — elements present in the
            // hierarchy dump are missing from findElement. Restart
            // the agent entirely so the new test session starts
            // against fresh XCUITest bindings.
            if let Err(e) = self
                .svc
                .restart_ios_agent_for_app(&serial, pkg, false, 10_000)
                .await
            {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        format!("Agent restart after restore failed: {e}"),
                    )
                    .await);
            }
            timer.phase("agent_restart");
            timer.succeed();
            return Ok(TapsmithServiceImpl::success_action_response(request_id));
        }
        // iOS simulator: terminate the app, clear the data container,
        // then extract the saved archive. Terminating and locating the
        // container are independent simctl calls: run them together.
        let (container, _) = tokio::join!(
            self.svc.get_app_container_cached(&serial, pkg),
            ios::device::terminate_app(&serial, pkg),
        );
        timer.phase("locate_terminate");
        let container = match container {
            Ok(path) => path,
            Err(e) => {
                return Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        format!("Failed to locate app container: {e}"),
                    )
                    .await);
            }
        };

        // Clear the container in-place rather than rm -rf. Deleting
        // the container directory entirely can cause iOS to lose
        // its internal bundle-id → container UUID mapping, making
        // the app launch into a fresh container instead of the one
        // we extracted into.
        // One that was not cleared fails the restore: loading the archive
        // only adds to what is there, so the app would keep the old values
        // the archive does not have.
        if let Err(e) = ios::device::clear_simulator_container(&serial, pkg, &container).await {
            return Ok(self
                .svc
                .action_error(
                    request_id,
                    "APP_STATE_RESTORE_FAILED",
                    format!("Failed to clear the app's current state first: {e:#}"),
                )
                .await);
        }
        timer.phase("container");

        // Archives saved by newer daemons carry the simulator
        // keychain under a reserved member; older archives don't,
        // and restore exactly as before.
        let has_keychain = match tokio::process::Command::new("tar")
            .args(["tzf", local_path])
            .output()
            .await
        {
            Ok(out) if out.status.success() => {
                ios::device::archive_has_keychain_member(&String::from_utf8_lossy(&out.stdout))
            }
            _ => false,
        };
        timer.phase("list");

        // Exclude both the `./`-prefixed form (how bsdtar stores it
        // when we add it on save) and the bare form, so the keychain
        // member can never be extracted into the app container
        // regardless of how the archive recorded it.
        let member = ios::device::KEYCHAIN_ARCHIVE_MEMBER;
        let member_pattern = format!("./{member}");
        // The archive carries the *source* container's
        // container-manager metadata; keep this container's own
        // (PILOT-462). bsdtar's --exclude is not anchored, so the
        // files are put back after the extract rather than excluded.
        // Spawned, so a cancelled request (its future dropped
        // mid-extract) still finishes the extract and the put-back
        // instead of leaving the archive's record in the container.
        let output = {
            let container = container.clone();
            let local_path = local_path.clone();
            let excludes = [
                member_pattern.clone(),
                format!("{member_pattern}/*"),
                member.to_string(),
                format!("{member}/*"),
            ];
            tokio::spawn(async move {
                ios::device::keeping_container_manager_files(&container, async {
                    let mut tar = tokio::process::Command::new("tar");
                    tar.args(["xzf", local_path.as_str(), "-C", container.as_str()]);
                    for pattern in &excludes {
                        tar.args(["--exclude", pattern.as_str()]);
                    }
                    tar.output().await
                })
                .await
            })
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e)))
        };
        timer.phase("extract");

        match output {
            Ok(out) if out.status.success() => {
                // The app's UserDefaults are read through cfprefsd, which
                // knows nothing of the extracted plists until told.
                if let Err(e) = ios::device::import_app_preferences(&serial, &container, pkg).await
                {
                    return Ok(self
                        .svc
                        .action_error(
                            request_id,
                            "APP_STATE_RESTORE_FAILED",
                            format!("Failed to load the restored UserDefaults: {e}"),
                        )
                        .await);
                }
                timer.phase("prefs");
                if has_keychain && !ios::device::keychain_state_disabled() {
                    let restored =
                        restore_simulator_keychain(&serial, &container, local_path).await;
                    timer.phase("keychain");
                    match restored {
                        Ok(how) => timer.note("keychain", how.as_str()),
                        Err(e) => {
                            // Failing silently here would reproduce the
                            // half-restored auth state this feature
                            // exists to fix — surface it instead.
                            return Ok(self
                                .svc
                                .action_error(
                                    request_id,
                                    "APP_STATE_RESTORE_FAILED",
                                    format!("Keychain restore failed: {e}"),
                                )
                                .await);
                        }
                    }
                } else if has_keychain {
                    debug!(%pkg, "Archive contains keychain state but TAPSMITH_NO_KEYCHAIN_STATE is set; skipping keychain restore");
                    timer.note("keychain", "disabled");
                } else {
                    debug!(%pkg, "Archive has no keychain member (saved by an older version); skipping keychain restore");
                    timer.note("keychain", "none");
                }
                info!(%pkg, %local_path, container, "iOS simulator app state restored");
                timer.succeed();
                Ok(TapsmithServiceImpl::success_action_response(request_id))
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr);
                Ok(self
                    .svc
                    .action_error(
                        request_id,
                        "APP_STATE_RESTORE_FAILED",
                        format!("tar extract failed: {stderr}"),
                    )
                    .await)
            }
            Err(e) => Ok(self
                .svc
                .action_error(
                    request_id,
                    "APP_STATE_RESTORE_FAILED",
                    format!("Failed to run tar: {e}"),
                )
                .await),
        }
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    async fn list_web_views(
        &self,
        request_id: String,
        serial: String,
    ) -> Result<Response<proto::ListWebViewsResponse>, Status> {
        // Note: the iOS TypeScript SDK connects directly to the simulator's
        // webinspectord socket (webkit-inspector.ts) and does not use this
        // RPC. This path exists as a server-side fallback via
        // ios-webkit-debug-proxy for potential future use.
        #[cfg(target_os = "macos")]
        {
            use crate::ios::webkit_debug_proxy::WebkitDebugProxyHandle;

            let mut proxy_guard = self.svc.webkit_debug_proxy.write().await;
            if proxy_guard.is_none() {
                match WebkitDebugProxyHandle::start(serial.clone(), 9221).await {
                    Ok(handle) => {
                        *proxy_guard = Some(handle);
                    }
                    Err(e) => {
                        return Ok(Response::new(proto::ListWebViewsResponse {
                            request_id,
                            webviews: Vec::new(),
                            error_message: format!("Failed to start ios_webkit_debug_proxy: {e}"),
                        }));
                    }
                }
            }
            let port = proxy_guard.as_ref().unwrap().port();
            drop(proxy_guard);

            // Query the proxy's HTTP endpoint for available targets
            match query_cdp_json(port).await {
                Ok(targets) => {
                    let webviews = targets
                        .into_iter()
                        .filter_map(|t| {
                            let ws_url = t.get("webSocketDebuggerUrl")?.as_str()?;
                            Some(proto::WebViewInfo {
                                socket_name: ws_url.to_string(),
                                pid: 0,
                                package_name: String::new(),
                                url: t
                                    .get("url")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                title: t
                                    .get("title")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                            })
                        })
                        .collect();
                    Ok(Response::new(proto::ListWebViewsResponse {
                        request_id,
                        webviews,
                        error_message: String::new(),
                    }))
                }
                Err(e) => Ok(Response::new(proto::ListWebViewsResponse {
                    request_id,
                    webviews: Vec::new(),
                    error_message: format!(
                        "Failed to query ios_webkit_debug_proxy: {e}. \
                                 Ensure Safari Web Inspector is enabled on the device \
                                 and the WebView has isInspectable = true (iOS 16.4+)."
                    ),
                })),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            Ok(Response::new(proto::ListWebViewsResponse {
                request_id,
                webviews: Vec::new(),
                error_message: "iOS WebView testing requires macOS".to_string(),
            }))
        }
    }

    async fn forward_web_view_port(
        &self,
        request_id: String,
        _serial: String,
        req: proto::ForwardWebViewPortRequest,
    ) -> Result<Response<proto::ForwardWebViewPortResponse>, Status> {
        // For iOS, the socket_name IS the webSocketDebuggerUrl —
        // extract the port from it and return it directly since
        // ios_webkit_debug_proxy already exposes targets on localhost.
        let port = extract_port_from_ws_url(&req.socket_name).unwrap_or(0);
        if port == 0 {
            return Ok(Response::new(proto::ForwardWebViewPortResponse {
                request_id,
                success: false,
                local_port: 0,
                error_message: format!(
                    "Failed to extract port from WebSocket URL: {}",
                    req.socket_name
                ),
            }));
        }
        Ok(Response::new(proto::ForwardWebViewPortResponse {
            request_id,
            success: true,
            local_port: port as u32,
            error_message: String::new(),
        }))
    }

    async fn take_screenshot(
        &self,
        request_id: String,
    ) -> Result<Response<proto::ScreenshotResponse>, Status> {
        let command = AgentCommand::Screenshot {};
        // Use a short timeout — screenshots are best-effort for tracing
        // and should not block for 30s if the agent is busy.
        match self
            .svc
            .send_agent_command_with_timeout(&command, 5000)
            .await
        {
            Ok(resp) if resp.success => {
                let b64_str = resp.data.get("data").and_then(|v| v.as_str()).unwrap_or("");
                use base64::Engine;
                match base64::engine::general_purpose::STANDARD.decode(b64_str) {
                    Ok(data) => Ok(Response::new(proto::ScreenshotResponse {
                        request_id,
                        success: true,
                        data,
                        error_message: String::new(),
                        orientation: screenshot_orientation(&resp.data),
                    })),
                    Err(e) => Ok(Response::new(proto::ScreenshotResponse {
                        request_id,
                        success: false,
                        data: Vec::new(),
                        error_message: format!("Failed to decode screenshot data: {e}"),
                        orientation: String::new(),
                    })),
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

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    async fn prearm_network_tracing(&self, req: &proto::SetDeviceRequest) {
        // For physical iOS with tracing enabled, pre-start the Wi-Fi
        // MITM proxy immediately so any subsequent devicectl install
        // / launch / xcodebuild invocation can't race the phone's
        // OCSP check (which routes through the Wi-Fi proxy port on
        // the Mac). When tracing is off, iOS has no reason to route
        // through our proxy at all, so we skip the pre-start entirely
        // — this is the single biggest basic-track failure reduction.
        #[cfg(target_os = "macos")]
        if req.network_tracing_enabled && self.svc.is_active_ios_physical().await {
            self.svc.ensure_ios_physical_proxy(&req.serial).await;
            // Push the current trace.networkHosts allowlist into
            // the live proxy so the next `/tapsmith.pac` fetch from
            // iOS reflects the user's tapsmith.config.ts exactly.
            // Safe to call while the proxy is serving traffic.
            if let Some(proxy) = self.svc.network_proxy.read().await.as_ref() {
                proxy.set_network_hosts(req.network_hosts.clone()).await;
            }
        }
    }

    fn check_start_agent(
        &self,
        request_id: &str,
        req: &proto::StartAgentRequest,
    ) -> Result<(), proto::ActionResponse> {
        if req.ios_xctestrun_path.is_empty() {
            return Err(proto::ActionResponse {
                request_id: request_id.to_string(),
                success: false,
                error_type: "AGENT_NOT_CONFIGURED".to_string(),
                error_message: "iOS agent not configured. \
                    Set iosXctestrun in your Tapsmith config."
                    .to_string(),
                screenshot: Vec::new(),
                app_launched_fresh: false,
                warning: String::new(),
            });
        }
        Ok(())
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    async fn reuse_agent(&self, serial: &str, req: &proto::StartAgentRequest) {
        #[cfg(target_os = "macos")]
        if req.network_tracing_enabled && self.svc.is_active_ios_physical().await {
            self.svc.ensure_ios_physical_proxy(serial).await;
        }
    }

    async fn launch_agent(
        &self,
        request_id: String,
        serial: String,
        req: &proto::StartAgentRequest,
    ) -> Result<AgentLaunched, proto::ActionResponse> {
        // ─── iOS: launch XCUITest agent ───
        let is_physical = self.svc.is_active_ios_physical().await;

        // Test-friendly defaults are applied every time the agent starts (by
        // `start_agent`, alongside it), not just on first boot — reused
        // simulators may have stale config. Skipped entirely on physical
        // devices: the simctl spawns would fail, and the device's defaults are
        // user-owned anyway.

        // Drop any prior iproxy tunnel BEFORE start_agent so the
        // existing host port is free when start_agent tries to bind
        // a fresh tunnel. Without this, a re-started agent on the
        // same physical device would fight its own leftover tunnel.
        agent_comms::clear_stream_cache(&self.svc.agent_stream).await;
        *self.svc.ios_iproxy.write().await = None;

        // Re-affirm the server-wide tracing flag. SetDevice is the
        // primary setter, but StartAgent is called in the same RPC
        // sequence — keeping both in sync is defensive against
        // future clients that skip set_device.
        *self.svc.network_tracing_enabled.write().await = req.network_tracing_enabled;

        // Pre-start the Wi-Fi MITM proxy for physical iOS devices
        // with tracing enabled. Idempotent — skipped if already
        // bound (typically from set_device). Re-primes when prior
        // test's stop_network_capture tore the listener down. When
        // tracing is off, skipped entirely (see SetDevice for why).
        #[cfg(target_os = "macos")]
        if is_physical && req.network_tracing_enabled {
            self.svc.ensure_ios_physical_proxy(&serial).await;
        }

        // PILOT-245: before the agent launches the target app, force
        // gRPC-Core onto the native resolver. Its c-ares resolver emits
        // UDP DNS from the app process, which the TCP-only redirector
        // cannot proxy.
        #[cfg(target_os = "macos")]
        if !is_physical && req.network_tracing_enabled {
            ios::device::prepare_grpc_trust(&serial, &req.target_package).await;
        }

        let agent_port = self.svc.agent.read().await.port();
        // On a simulator, `start_agent` also writes the test-friendly defaults,
        // alongside xcodebuild's start rather than before it, and keeps the app
        // from launching until they are written (PILOT-1134).
        let started = ios::agent_launch::start_agent(
            &serial,
            &req.ios_xctestrun_path,
            &req.target_package,
            agent_port,
            is_physical,
            req.clear_app_data_first,
        )
        .await;
        let started = match started {
            Ok(started) => started,
            Err(e) => {
                error!(error = %e, "Failed to start iOS agent");
                return Err(proto::ActionResponse {
                    request_id,
                    success: false,
                    error_type: "AGENT_START_FAILED".to_string(),
                    error_message: e.to_string(),
                    screenshot: Vec::new(),
                    app_launched_fresh: false,
                    warning: String::new(),
                });
            }
        };
        if let Some(handle) = started.iproxy {
            *self.svc.ios_iproxy.write().await = Some(handle);
        }

        // Store config for potential agent restart in launchApp
        self.svc
            .set_ios_agent_config(IosAgentConfig {
                xctestrun_path: req.ios_xctestrun_path.clone(),
                target_package: req.target_package.clone(),
                app_path: (!req.ios_app_path.is_empty()).then(|| req.ios_app_path.clone()),
            })
            .await;
        Ok(AgentLaunched {
            app_launched_fresh: started.app_launched_fresh,
        })
    }

    async fn connect_agent(&self, agent: &mut AgentConnection, serial: &str) -> anyhow::Result<()> {
        agent.connect_ios(serial).await
    }

    async fn after_agent_connected(&self, serial: &str, target_package: &str) {
        // Best-effort pre-warm of the app-container cache while
        // CoreSimulator is (presumably) healthy: if it wedges later
        // in the session, app-state save/clear fall back to this
        // resolved path instead of failing on a timed-out lookup.
        if !self.svc.is_active_ios_physical().await && !target_package.is_empty() {
            let cache = self.svc.ios_app_container_cache.clone();
            let serial_c = serial.to_string();
            let pkg = target_package.to_string();
            tokio::spawn(async move {
                if let Ok(path) = ios::device::get_app_container(&serial_c, &pkg).await {
                    cache
                        .write()
                        .await
                        .insert(format!("{serial_c}\u{0}{pkg}"), path);
                }
            });
        }
    }

    async fn agent_start_diagnostics(&self, _serial: &str) -> String {
        String::new()
    }

    async fn trust_capture_ca(
        &self,
        request_id: String,
        serial: String,
        mitm_ca: &Arc<MitmAuthority>,
        ca_pem_path: &str,
        warnings: &mut Vec<String>,
        tunnel_all_tls: &mut Option<String>,
    ) -> Result<(), CaptureStop> {
        if !self.svc.is_active_ios_physical().await {
            // Simulator path — install CA into the simulator's trust store
            // once per session; it stays trusted for subsequent captures.
            // Per-UDID set, not a single slot: workers switching between
            // simulators on a shared daemon would otherwise evict each
            // other's entry and re-run the slow install on every switch.
            let already_installed = self
                .svc
                .ios_ca_cert_installed
                .read()
                .await
                .contains(serial.as_str());
            if already_installed {
                debug!(%serial, "MITM CA already installed on simulator this session");
            } else {
                // Retried, then checked against the trust store; a CA not
                // known to be trusted tunnels TLS instead of breaking every
                // HTTPS request the app sends (PILOT-1183).
                let sha256 = mitm_ca.ca_cert_sha256_hex();
                let trust = ios::sim_ca_trust::ensure_trusted(
                    &serial,
                    |timeout| ios::device::install_ca_cert(&serial, ca_pem_path, timeout),
                    || ios::sim_ca_trust::trust_store_has(&serial, &sha256),
                )
                .await;
                match trust {
                    ios::sim_ca_trust::SimCaTrust::Installed => {
                        self.svc
                            .ios_ca_cert_installed
                            .write()
                            .await
                            .insert(serial.clone());
                    }
                    ios::sim_ca_trust::SimCaTrust::AlreadyTrusted { install_error } => {
                        info!(
                            %serial,
                            "CA install failed ({install_error}), but the simulator's trust store already holds the Tapsmith CA; HTTPS stays captured"
                        );
                        self.svc
                            .ios_ca_cert_installed
                            .write()
                            .await
                            .insert(serial.clone());
                    }
                    ios::sim_ca_trust::SimCaTrust::Untrusted { warning } => {
                        error!("{warning}");
                        *tunnel_all_tls = Some(warning.clone());
                        warnings.push(warning);
                    }
                }
            }
        } else {
            // Physical device path (PILOT-185) — the CA is trusted via the
            // mobileconfig the user installed on the device, so there's
            // nothing to install from the host. We just verify the
            // mobileconfig exists and warn loudly if it's missing, since
            // without it the device has no route into our proxy and no
            // trust for our CA.
            #[cfg(target_os = "macos")]
            {
                if !ios::physical_device_proxy::mobileconfig_exists(&serial).await {
                    return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                        request_id,
                        success: false,
                        proxy_port: 0,
                        error_message: format!(
                            "No Tapsmith network profile found for device {serial}. \
                                 Run `tapsmith ios network configure {serial}` first, then \
                                 install the generated .mobileconfig on the device."
                        ),
                        ..Default::default()
                    }));
                }
                // Warn if the host's Wi-Fi IP has drifted from what the
                // mobileconfig was generated against.
                if let Ok(Some(meta)) =
                    ios::physical_device_proxy::read_mobileconfig_meta(&serial).await
                {
                    if let Ok(current_ip) = ios::physical_device_proxy::resolve_host_wifi_ip().await
                    {
                        if ios::physical_device_proxy::is_mobileconfig_stale(&meta, current_ip)
                            .await
                        {
                            let msg = format!(
                                    "Host Wi-Fi IP changed since mobileconfig was generated ({} → {}). \
                                     Run `tapsmith ios network configure {serial} --refresh` and reinstall the profile.",
                                    meta.host_ip, current_ip
                                );
                            warn!("{msg}");
                            warnings.push(msg);
                        }
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                    request_id,
                    success: false,
                    proxy_port: 0,
                    error_message: "Physical iOS network capture requires macOS".to_string(),
                    ..Default::default()
                }));
            }
        }
        Ok(())
    }

    // Each OS uses a different one of these parameters (see the cfg blocks).
    #[allow(unused_variables)]
    async fn start_capture_proxy(
        &self,
        request_id: String,
        serial: String,
        mitm_ca: &Arc<MitmAuthority>,
    ) -> Result<NetworkProxy, CaptureStop> {
        // Pick the proxy bind address based on device type. Simulators and
        // Android both want loopback (they reach the proxy via transparent
        // redirection or adb reverse). Physical iOS devices need a LAN-
        // reachable listener on a deterministic per-UDID port so their
        // installed mobileconfig can route traffic here.
        Ok(if self.svc.is_active_ios_physical().await {
            #[cfg(target_os = "macos")]
            {
                let port = ios::physical_device_proxy::deterministic_port(&serial);
                let bind = std::net::SocketAddr::new(
                    std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED),
                    port,
                );
                NetworkProxy::start_on(Arc::clone(mitm_ca), bind)
                    .await
                    .map_err(|e| {
                        Status::internal(format!("Failed to start proxy on {bind}: {e}"))
                    })?
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                    request_id,
                    success: false,
                    proxy_port: 0,
                    error_message: "Physical iOS network capture requires macOS".to_string(),
                    ..Default::default()
                }));
            }
        } else {
            NetworkProxy::start(Arc::clone(mitm_ca))
                .await
                .map_err(|e| Status::internal(format!("Failed to start proxy: {e}")))?
        })
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    async fn check_capture_reachable(
        &self,
        request_id: String,
        host_port: u16,
    ) -> Result<(), CaptureStop> {
        // Physical iOS: verify the proxy is reachable from the LAN. On
        // modern macOS the Application Firewall's stealth mode silently
        // drops inbound TCP SYNs to user processes, even when the binary
        // is explicitly allowed in the firewall list. The symptom is the
        // device never reaches the proxy — traffic capture silently
        // returns 0 entries and users spend an hour debugging SSID /
        // profile install / Wi-Fi before finding the real cause.
        //
        // Check by connecting to our own LAN IP on the proxy port. If
        // that times out, the firewall (or similar) is blocking and we
        // return a clear error with the exact socketfilterfw fix.
        #[cfg(target_os = "macos")]
        if self.svc.is_active_ios_physical().await {
            if let Ok(lan_ip) = ios::physical_device_proxy::resolve_host_wifi_ip().await {
                let reachable = self_probe_lan_listener(lan_ip, host_port).await;
                if !reachable {
                    // The caller drops the proxy on this error — otherwise the
                    // next start_network_capture call will fail with "already running".
                    return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                        request_id,
                        success: false,
                        proxy_port: 0,
                        error_message: format!(
                            "Tapsmith proxy is bound to {lan_ip}:{host_port} but inbound LAN \
                             connections are being blocked — the iPhone will never reach it.\n\n\
                             Most likely cause: macOS Application Firewall stealth mode is \
                             silently dropping unsolicited inbound TCP SYNs, even for \
                             allow-listed binaries. Disable it with:\n  \
                             sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode off\n\n\
                             Or disable the firewall entirely for this session:\n  \
                             sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate off"
                        ),
                        ..Default::default()
                    }));
                }
            }
        }
        Ok(())
    }

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    async fn route_capture_traffic(
        &self,
        request_id: String,
        serial: String,
        req: &proto::StartNetworkCaptureRequest,
        proxy: &NetworkProxy,
        mitm_ca: &Arc<MitmAuthority>,
        host_port: u16,
        _http_ports: &[u16],
        warnings: &mut Vec<String>,
    ) -> Result<CaptureRoute, CaptureStop> {
        let route: proto::NetworkCaptureRoute;
        #[cfg(target_os = "macos")]
        let mut pending_lease: Option<ios::system_proxy::PendingLease> = None;
        if !self.svc.is_active_ios_physical().await {
            // PILOT-182: route the simulator's traffic into the MITM
            // proxy via the macOS Network Extension redirector instead
            // of a global system proxy. Per-PID filtering gives each
            // worker daemon full isolation from other concurrent
            // workers (and from the user's host traffic).
            //
            // If the redirector fails to start (SE not approved, brew
            // missing, launcher binary unreachable, …), there is NO
            // path for traffic to reach the proxy — capture is
            // effectively dead. Early-return `success: false` so the
            // runner prints "Network capture disabled" instead of the
            // misleading "warning". The local `proxy` is dropped at
            // end of scope, releasing the TCP listener.
            #[cfg(target_os = "macos")]
            {
                // The system-proxy fallback is host-wide: it records every
                // process on the Mac (browsers, trustd, other simulators)
                // and nothing in the captured entries says which. It is
                // refused when the caller needs per-device attribution (the
                // runner, for a multi-device group) and, unless opted in,
                // outside CI — a developer Mac has the Network Extension, so
                // falling back there hides a real failure behind a capture
                // of the developer's own browsing (PILOT-319).
                let decision = ios::system_proxy::fallback_decision(
                    req.require_isolation,
                    ios::system_proxy::fallback_allowed_from_env(),
                );
                // A recent NE failure skips the doomed launch (each waits
                // out a 10–20 s dial-back) and goes straight to the decision
                // above; see `cached_ne_failure` for why it expires and why
                // multi-device callers never use it. A launch that was only
                // late is kept, and taken over here if the extension has
                // dialled back since (`ios_redirect::ne_attempt`).
                let cached_ne = ios::system_proxy::cached_ne_failure(
                    self.svc.ios_ne_unavailable.read().await.as_ref(),
                    req.require_isolation,
                    std::time::Instant::now(),
                );
                let ne_known_bad = cached_ne.is_some();
                let pending = self.svc.ios_ne_pending.write().await.take();
                let attempt = crate::ios_redirect::ne_attempt(
                    pending.as_ref().map(|p| (p.udid() == serial, p.age())),
                    ne_known_bad,
                    ios::system_proxy::NE_RETRY_AFTER,
                    crate::ios_redirect::full_dial_back_wait(),
                );
                let ne_result = match (attempt, pending) {
                    (crate::ios_redirect::NeAttempt::Resume(wait), Some(pending)) => {
                        crate::ios_redirect::IosRedirect::resume(
                            pending,
                            wait,
                            proxy.state_handle(),
                            Arc::clone(mitm_ca),
                        )
                        .await
                    }
                    (attempt, pending) => {
                        // Stop a stale (or other simulator's) launch before a
                        // fresh one rebinds its socket path.
                        drop(pending);
                        match (attempt, &cached_ne) {
                            (crate::ios_redirect::NeAttempt::UseCached, Some(cached)) => {
                                debug!(
                                    "Skipping NE attempt (previously failed: {})",
                                    cached.message
                                );
                                Err(crate::ios_redirect::StartError::from(anyhow::anyhow!(
                                    "{}",
                                    cached.message
                                )))
                            }
                            _ => {
                                crate::ios_redirect::IosRedirect::start(
                                    serial.clone(),
                                    proxy.state_handle(),
                                    Arc::clone(mitm_ca),
                                )
                                .await
                            }
                        }
                    }
                };
                match ne_result {
                    Ok(redirect) => {
                        *self.svc.ios_redirect.write().await = Some(redirect);
                        *self.svc.ios_ne_unavailable.write().await = None;
                        route = proto::NetworkCaptureRoute::IosNetworkExtension;
                        info!(
                            %serial, host_port,
                            "iOS redirector session established"
                        );
                    }
                    Err(failure) => {
                        // A cached failure keeps its own kind: the error built
                        // from its message above is not typed.
                        let connect_timeout = failure.is_connect_timeout()
                            || cached_ne.as_ref().is_some_and(|c| c.connect_timeout);
                        let e = format!("{:#}", failure.error);
                        let pending = failure.pending;
                        if !ne_known_bad && !req.require_isolation {
                            *self.svc.ios_ne_unavailable.write().await =
                                Some(ios::system_proxy::NeFailure {
                                    message: e.clone(),
                                    at: std::time::Instant::now(),
                                    connect_timeout,
                                });
                            warn!("Network Extension redirector unavailable: {e}");
                        }
                        if decision == ios::system_proxy::FallbackDecision::RefuseIsolation
                            || decision == ios::system_proxy::FallbackDecision::RefuseLocal
                        {
                            // Capture stays off until the extension answers:
                            // keep a late launch for the next start to take.
                            *self.svc.ios_ne_pending.write().await = pending;
                            let msg = ios::system_proxy::ne_refusal_message(
                                decision,
                                &serial,
                                &e,
                                connect_timeout,
                            );
                            warn!("{msg}");
                            return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                                request_id,
                                success: false,
                                proxy_port: 0,
                                error_message: msg,
                                ..Default::default()
                            }));
                        }
                        // The fallback routes this capture: a late dial-back
                        // has nothing to take over.
                        drop(pending);
                        // `acquire` releases a lease whose caller was
                        // cancelled mid-acquire; from here until the capture
                        // is published the guard does the same.
                        match ios::system_proxy::acquire(host_port).await {
                            Ok(lease) => {
                                pending_lease = Some(ios::system_proxy::PendingLease::new(lease));
                                route = proto::NetworkCaptureRoute::IosSystemProxy;
                                warnings.push(system_proxy_fallback_warning(&serial));
                            }
                            Err(proxy_err) => {
                                let msg = format!(
                                    "iOS network capture unavailable for {serial}: Network \
                                         Extension failed ({e}), system proxy fallback also \
                                         failed ({proxy_err})"
                                );
                                error!("{msg}");
                                return Err(CaptureStop::Respond(
                                    proto::StartNetworkCaptureResponse {
                                        request_id,
                                        success: false,
                                        proxy_port: 0,
                                        error_message: msg,
                                        ..Default::default()
                                    },
                                ));
                            }
                        }
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(CaptureStop::Respond(proto::StartNetworkCaptureResponse {
                    request_id,
                    success: false,
                    proxy_port: 0,
                    error_message: "iOS network capture requires macOS".to_string(),
                    ..Default::default()
                }));
            }
        } else {
            // PILOT-185 physical-device path — the device already has the
            // mobileconfig installed, so its outbound HTTP traffic is
            // directed at us via the standard HTTP proxy protocol. The
            // existing `handle_connection` path inside NetworkProxy
            // transparently handles CONNECT / GET-with-absolute-URL
            // requests from the device, so no redirector is needed.
            route = proto::NetworkCaptureRoute::IosDeviceProxy;
            info!(
                %serial,
                host_port,
                "Physical iOS proxy listening for device HTTP_PROXY traffic"
            );
        }
        // Neither simulator route sees the app's requests to a server on the
        // Mac's loopback interface (PILOT-320), so at least notice them.
        #[cfg(target_os = "macos")]
        if route != proto::NetworkCaptureRoute::IosDeviceProxy {
            let udid = serial.clone();
            let dev_ports = ios::loopback_watch::DevServerPorts::default();
            proxy.watch_loopback(ios::loopback_watch::SAMPLE_INTERVAL, move || {
                let udid = udid.clone();
                let dev_ports = std::sync::Arc::clone(&dev_ports);
                async move { ios::loopback_watch::sample(&udid, host_port, &dev_ports).await }
            });
        }
        Ok(CaptureRoute {
            route,
            #[cfg(target_os = "macos")]
            pending_lease,
        })
    }

    async fn release_capture_route(
        &self,
        serial: &str,
        _reverse_ports: Vec<u16>,
        _ca_cert_path: Option<String>,
        _used_iptables: bool,
    ) {
        // PILOT-182 simulators: the redirector session handle was
        // dropped above, BEFORE `proxy.stop()`. Drop closes the
        // control channel, which tells the SE to remove this
        // worker's per-PID filter; the accept + refresh tasks abort
        // and the Unix socket file is unlinked.
        //
        // PILOT-185 physical devices: the ios_redirect slot is
        // always None on that path — the device's own HTTP proxy
        // setting (installed via mobileconfig) is the routing
        // mechanism and it persists across runs by design.
        info!(%serial, "iOS proxy stopped");
    }

    async fn release_capture_route_on_shutdown(
        &self,
        serial: &str,
        _reverse_ports: Vec<u16>,
        _ca_cert_path: Option<String>,
        _used_iptables: bool,
    ) {
        info!(%serial, "iOS proxy stopped on shutdown");
    }
}

/// The device turn the agent's `screenshot` reply records (PILOT-1235): one
/// of the names `ScreenshotResponse.orientation` documents, or empty when the
/// reply has none (an older agent) or an unknown one.
fn screenshot_orientation(data: &serde_json::Value) -> String {
    match data.get("orientation").and_then(|v| v.as_str()) {
        Some(turn @ ("portrait" | "landscapeLeft" | "landscapeRight" | "portraitUpsideDown")) => {
            turn.to_string()
        }
        _ => String::new(),
    }
}

#[cfg(test)]
mod screenshot_orientation_tests {
    use super::is_dev_client_app;
    use super::screenshot_orientation;
    use serde_json::json;

    #[test]
    fn a_dev_client_app_is_told_by_its_launcher_resources() {
        let app = tempfile::tempdir().unwrap();
        let path = app.path().to_string_lossy().to_string();
        assert!(!is_dev_client_app(&path));
        std::fs::create_dir(app.path().join("EXDevLauncher.bundle")).unwrap();
        assert!(is_dev_client_app(&path));
    }

    #[test]
    fn passes_a_known_turn_through() {
        for turn in [
            "portrait",
            "landscapeLeft",
            "landscapeRight",
            "portraitUpsideDown",
        ] {
            assert_eq!(
                screenshot_orientation(&json!({ "data": "", "orientation": turn })),
                turn
            );
        }
    }

    #[test]
    fn is_empty_without_one() {
        assert_eq!(screenshot_orientation(&json!({ "data": "" })), "");
        assert_eq!(
            screenshot_orientation(&json!({ "orientation": "sideways" })),
            ""
        );
        assert_eq!(screenshot_orientation(&json!({ "orientation": 3 })), "");
    }
}

#[cfg(test)]
mod system_alert_tests {
    use super::super::android_backend::system_dialog_events_from;
    use super::SystemAlert;
    use serde_json::json;

    #[test]
    fn reads_the_agents_alert() {
        let alert = SystemAlert::from_agent_data(&json!({
            "present": true,
            "title": "Open in “priya-app”?",
            "buttons": ["Cancel", "Open"],
        }));
        assert_eq!(
            alert,
            Some(SystemAlert {
                title: "Open in “priya-app”?".into(),
                buttons: vec!["Cancel".into(), "Open".into()],
            })
        );
    }

    #[test]
    fn is_none_without_an_alert() {
        assert_eq!(
            SystemAlert::from_agent_data(&json!({ "present": false })),
            None
        );
        // An answer in a shape the agent never sends is no alert either.
        assert_eq!(SystemAlert::from_agent_data(&json!({})), None);
        assert_eq!(
            SystemAlert::from_agent_data(&json!({ "present": "yes" })),
            None
        );
    }

    #[test]
    fn keeps_an_untitled_alert_and_skips_odd_buttons() {
        let alert = SystemAlert::from_agent_data(&json!({
            "present": true,
            "buttons": ["OK", 3, null],
        }));
        assert_eq!(
            alert,
            Some(SystemAlert {
                title: String::new(),
                buttons: vec!["OK".into()],
            })
        );
    }

    #[test]
    fn reads_a_cancelled_open_in_prompt_as_an_event() {
        let events = system_dialog_events_from(&json!({ "events": [{
            "title": "Open in “priya-app”?",
            "owner": "com.apple.springboard",
            "ownedByTarget": false,
            "kind": "open-in-prompt",
            "button": "Cancel",
            "timestampMs": 1_795_134_792_297_i64,
        }]}));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "open-in-prompt");
        assert_eq!(events[0].button, "Cancel");
        assert_eq!(events[0].owner, "com.apple.springboard");
        assert!(!events[0].owned_by_target);
        assert_eq!(events[0].timestamp_ms, 1_795_134_792_297);
    }
}
