import XCTest
import Foundation
import ImageIO

/// Routes incoming JSON commands to the appropriate handler.
///
/// JSON protocol:
///   Request:  {"id": "uuid", "method": "methodName", "params": {...}}
///   Response: {"id": "uuid", "result": {...}}
///         or: {"id": "uuid", "error": {"type": "...", "message": "..."}}
///
/// Mirrors the Android agent's CommandHandler.kt.
class CommandHandler {
    private var app: XCUIApplication
    private var elementFinder: ElementFinder
    private var snapshotFinder: SnapshotElementFinder
    private var actionExecutor: ActionExecutor
    private var waitEngine: WaitEngine
    private var hierarchyDumper: HierarchyDumper
    /// The finder of `device.systemAlert()`'s locators (PILOT-1379): it
    /// searches SpringBoard's frontmost alert, and its ids carry
    /// SystemAlertScope.idPrefix. Kept across app relaunches, which do not
    /// change SpringBoard.
    private let systemAlertFinder = SnapshotElementFinder(
        app: XCUIApplication(bundleIdentifier: "com.apple.springboard"),
        root: { $0.alerts.firstMatch },
        scope: .systemAlert
    )
    /// The finder of `device.notifications()`'s locators (PILOT-1632): it
    /// searches SpringBoard's notification banners and Notification Center
    /// (SpringBoardNotifications.root), and its ids carry its scope's idPrefix.
    private let notificationsFinder = SnapshotElementFinder(
        app: XCUIApplication(bundleIdentifier: "com.apple.springboard"),
        root: { SpringBoardNotifications.root(in: $0) },
        scope: .notifications
    )

    /// The finder of a SpringBoard scope's locators.
    private func springBoardFinder(_ scope: SpringBoardScope) -> SnapshotElementFinder {
        scope == .notifications ? notificationsFinder : systemAlertFinder
    }

    /// Cache of last clipboard text set via setClipboard.
    private var lastClipboardText = ""
    /// When the daemon gives up on the command being handled: its
    /// `readTimeoutMs`, counted from the command's arrival (PILOT-223 — the
    /// occlusion wait never touches past it). nil from an older daemon.
    private var commandReadDeadline: Date?
    /// Whether the software keyboard may be up (PILOT-622; see
    /// `KeyboardFirstGate`). A keyboard the app raises by itself
    /// (`autoFocus`) is not seen until the test types into the field.
    private var keyboardFirstGate = KeyboardFirstGate()
    /// The screen as the last touch plan's app snapshot saw it (it follows a
    /// rotation, unlike the cached `screenSize`); nil before a plan read one.
    private var plannedScreenSize: CGSize?
    /// Which targets the status bar can be over, learned from what SpringBoard
    /// showed (`OcclusionAnalyzer.StatusBarGate`).
    private var statusBarGate = OcclusionAnalyzer.StatusBarGate()
    /// The whole screen in native portrait space, as `waitForIdle` samples it
    /// (`IdleSettle.screenRegion`). Kept across a rotation, which clears the
    /// cached screen size but leaves the native space as it was.
    private var idleRegion: CGRect?

    // Interactive-mirror live-drag: iOS can't stream touches, so buffer the
    // path during the drag and dispatch it as one gesture on touchUp.
    // touchDown/Move/Up/Cancel arrive on gRPC pool threads, so all access to
    // touchPath is guarded by touchPathLock (Swift Array is not thread-safe).
    private var touchPath: [(CGPoint, TimeInterval)] = []
    private let touchPathLock = NSLock()

    init(
        app: XCUIApplication,
        elementFinder: ElementFinder,
        snapshotFinder: SnapshotElementFinder,
        actionExecutor: ActionExecutor,
        waitEngine: WaitEngine,
        hierarchyDumper: HierarchyDumper
    ) {
        self.app = app
        self.elementFinder = elementFinder
        self.snapshotFinder = snapshotFinder
        self.actionExecutor = actionExecutor
        self.waitEngine = waitEngine
        self.hierarchyDumper = hierarchyDumper
    }

    private func targetBundleId(fallback params: [String: Any]? = nil) -> String {
        if let bundleId = params?["bundleId"] as? String, !bundleId.isEmpty { return bundleId }
        if let package = params?["package"] as? String, !package.isEmpty { return package }
        return ProcessInfo.processInfo.environment["TAPSMITH_TARGET_BUNDLE_ID"] ?? ""
    }

    /// Accept SpringBoard's custom URL-scheme confirmation ("Open in <app>?")
    /// if it is covering the app after a deep-link launch.
    ///
    /// We tap Open, not Cancel: on a fresh simulator the confirmation can gate
    /// URL delivery, so cancelling leaves the deep link undelivered.
    @discardableResult
    private func acceptOpenInAppDialogIfPresent(
        springboard: XCUIApplication? = nil,
        timeout: TimeInterval = 0.0
    ) -> Bool {
        let sb = springboard ?? XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let openButton = sb.buttons["Open"]
        var exists = false
        _ = ObjCExceptionCatcher.catchException {
            exists = openButton.waitForExistence(timeout: timeout)
        }
        if exists {
            _ = ObjCExceptionCatcher.catchException {
                openButton.tap()
            }
            Thread.sleep(forTimeInterval: 0.2)
            return true
        }
        return false
    }

    /// What a warm delivery's wait loop does about an "Open in" prompt: Open
    /// when the delivery may have raised it (`acceptOpenInAppDialogIfPresent`),
    /// Cancel when it cannot have (SystemAlert.deliveryMayRaiseOwnPrompt), so
    /// a leftover is not opened. Either way one query when none is up.
    private func answerOpenInPrompt(springboard: XCUIApplication, ownPossible: Bool) -> Bool {
        if ownPossible {
            return acceptOpenInAppDialogIfPresent(springboard: springboard, timeout: 0.0)
        }
        var up = false
        _ = ObjCExceptionCatcher.catchException { up = springboard.buttons["Open"].exists }
        return up && cancelLeftoverOpenInPrompt()
    }

    /// SpringBoard's frontmost alert, read in one snapshot, or nil when none is
    /// up (or SpringBoard cannot be read). Costs one existence query when no
    /// alert is up, so callers keep it off hot paths: a launch, a failure.
    private func readSpringBoardAlert() -> SystemAlert? {
        readSpringBoardAlertState().alert
    }

    /// SpringBoard's frontmost alert, read in one snapshot: none up, the read
    /// failed, or the alert. For checks that must not take a failed read for
    /// a closed alert (tapSystemAlert).
    private func readSpringBoardAlertState() -> SystemAlertRead {
        var read = SystemAlertRead.unreadable
        _ = ObjCExceptionCatcher.catchException {
            let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
            guard alert.exists else {
                read = .none
                return
            }
            guard let snapshot = try? alert.snapshot() else { return }
            var texts: [String] = []
            var buttons: [String] = []
            func walk(_ node: XCUIElementSnapshot) {
                switch node.elementType {
                case .button:
                    if !node.label.isEmpty { buttons.append(node.label) }
                    return
                case .staticText:
                    if !node.label.isEmpty { texts.append(node.label) }
                default:
                    break
                }
                node.children.forEach(walk)
            }
            walk(snapshot)
            read = .up(SystemAlert(title: snapshot.label.isEmpty ? (texts.first ?? "") : snapshot.label,
                                   buttons: buttons))
        }
        return read
    }

    /// The alerts the agent answered on its own, for `takeSystemDialogEvents`.
    private var systemAlertEvents = SystemAlertEvents()

    /// How long, after cancelling a prompt, SpringBoard takes to show the next
    /// queued one.
    private static let queuedPromptSettle: TimeInterval = 0.7

    /// When `waitForAppReady` next looks for a leftover "Open in" prompt.
    private var leftoverPromptCheck = LeftoverPromptCheck()

    /// Cancel a leftover "Open in “App”?" prompt before a launch, before a
    /// reset delivers Tapsmith's own link, or before the session's first use
    /// of an app it found already running. True when one was cancelled.
    ///
    /// Tapsmith's own deep links answer this prompt inside the daemon's
    /// openurl flow, so one that is up when a launch starts came from
    /// somewhere else: `npx expo run:ios` ends with `simctl openurl`, and the
    /// prompt it leaves survives every relaunch, covering the app for the
    /// whole run. Cancel, not Open: Open would deliver a URL no test asked
    /// for (for an Expo dev client, a dev-server URL that can switch the
    /// bundle it loads), and the launch that follows brings the app up
    /// anyway. Recorded for the daemon to report (`takeSystemDialogEvents`).
    @discardableResult
    private func cancelLeftoverOpenInPrompt() -> Bool {
        leftoverPromptCheck.checked(at: Date())
        var cancelled = false
        for _ in 0..<SystemAlert.maxLeftoverPromptsPerCheck {
            guard let alert = readSpringBoardAlert(), alert.isOpenInPrompt else { break }
            NSLog("[SystemDialog] Cancelling a leftover %@ before using the app", alert.description)
            pressLeftoverAlertButton(alert, button: "Cancel", kind: SystemAlertEvents.openInPromptKind)
            cancelled = true
        }
        return cancelled
    }

    /// Answer every SpringBoard alert that is up now, the daemon having said
    /// it is a leftover: a test has ended, or an app reset is about to begin,
    /// so nothing the next test does can have raised it. A permission prompt
    /// a test raised and never answered otherwise stays up across resets,
    /// runs and even the app's uninstall, covering every later test. Each is
    /// answered per `SystemAlert.leftoverAnswer` (an allow-style button,
    /// never a denial); one with no such button is left up, to be named in
    /// errors. Recorded for the daemon to report. Never called on the
    /// agent's own: an alert up in the middle of a test is the test's.
    private func answerLeftoverSystemAlerts() {
        for _ in 0..<SystemAlert.maxLeftoverPromptsPerCheck {
            guard let alert = readSpringBoardAlert() else { return }
            guard let button = alert.leftoverAnswer else {
                NSLog("[SystemDialog] Leaving a leftover %@ up: no button is safe to press", alert.description)
                return
            }
            NSLog("[SystemDialog] Pressing %@ on a leftover %@", button, alert.description)
            pressLeftoverAlertButton(
                alert,
                button: button,
                kind: alert.isOpenInPrompt ? SystemAlertEvents.openInPromptKind : SystemAlertEvents.leftoverAlertKind
            )
        }
    }

    /// Press `button` on SpringBoard's frontmost alert (`alert`, as just read),
    /// wait up to 2 s for it to close, and record it for the daemon.
    private func pressLeftoverAlertButton(_ alert: SystemAlert, button: String, kind: String) {
        var gone = false
        _ = ObjCExceptionCatcher.catchException {
            let element = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
            element.buttons[button].tap()
            let deadline = Date(timeIntervalSinceNow: 2.0)
            while Date() < deadline {
                if !element.exists { gone = true; return }
                Thread.sleep(forTimeInterval: 0.1)
            }
        }
        systemAlertEvents.record(
            title: alert.title,
            button: button,
            kind: kind,
            timestampMs: Int64((Date().timeIntervalSince1970 * 1000).rounded())
        )
        // Another alert (a queued openurl's prompt, a second permission
        // request) comes up a moment after this one closes: give it that
        // moment before the caller reads again. After every press, whether
        // or not the poll saw the alert go (it can miss the moment between
        // two alerts). Paid only after a press.
        if !gone { NSLog("[SystemDialog] the alert was still up 2 s after %@", button) }
        Thread.sleep(forTimeInterval: Self.queuedPromptSettle)
    }

    /// True when the app's accessibility tree has rendered interactive content.
    ///
    /// Uses `app.snapshot()` — the same mechanism as `GetUiHierarchy` — rather
    /// than direct element queries (`app.staticTexts.firstMatch.exists`). After
    /// a deep link the daemon cold-launches the target app out of process via
    /// `simctl openurl`; XCUITest has not "attached" to a process it did not
    /// launch, so `XCUIApplication.state` and direct element existence queries
    /// are unreliable during that window (they report not-running / empty even
    /// while the app is foreground and fully rendered). `snapshot()` works in
    /// that same window, which is why hierarchy dumps succeed when the state
    /// query does not.
    private func appHasRenderedContent(_ app: XCUIApplication) -> Bool {
        var has = false
        _ = ObjCExceptionCatcher.catchException {
            guard let snapshot = try? app.snapshot() else { return }
            has = snapshotContainsContent(snapshot)
        }
        return has
    }

    /// Recursively check whether a snapshot tree contains any rendered,
    /// user-meaningful element: text, input or control, or a labelled or
    /// identified container (`AppReadiness.isRenderedContent`).
    private func snapshotContainsContent(_ snapshot: XCUIElementSnapshot) -> Bool {
        if AppReadiness.isRenderedContent(
            Self.isReadinessContentType(snapshot.elementType),
            snapshot.elementType == .application,
            snapshot.label,
            snapshot.identifier
        ) {
            return true
        }
        for child in snapshot.children where snapshotContainsContent(child) {
            return true
        }
        return false
    }

    /// The element types that count as drawn content on their own.
    static func isReadinessContentType(_ type: XCUIElement.ElementType) -> Bool {
        switch type {
        case .staticText, .textField, .secureTextField, .textView, .searchField,
             .button, .link, .image, .switch:
            return true
        default:
            return false
        }
    }

    /// One `waitForAppReady` check (PILOT-1567): the app's snapshot read for
    /// content and fingerprinted for a still screen (`AppReadiness.inspect`).
    /// `nil` when the snapshot could not be read, which the wait counts as a
    /// change.
    private func appReadinessCheck(_ app: XCUIApplication) -> AppReadiness.Check? {
        var check: AppReadiness.Check?
        _ = ObjCExceptionCatcher.catchException {
            guard let snapshot = try? app.snapshot() else { return }
            check = AppReadiness.inspect(ReadinessSnapshot(snapshot: snapshot))
        }
        return check
    }

    /// Wait between polls by running the main RunLoop rather than blocking
    /// it: XCTest delivers its accessibility (XPC) replies on this RunLoop,
    /// so a `Thread.sleep` here can hold back the very update a poll is
    /// waiting to see. Falls back to sleeping when the RunLoop has no input
    /// source to run (it would otherwise return at once and spin).
    private static func pollWait(_ seconds: TimeInterval) {
        let until = Date(timeIntervalSinceNow: seconds)
        while Date() < until {
            if !RunLoop.current.run(mode: .default, before: until) {
                Thread.sleep(until: until)
                return
            }
        }
    }

    private func safeAppState(_ app: XCUIApplication) -> XCUIApplication.State {
        var state: XCUIApplication.State = .unknown
        _ = ObjCExceptionCatcher.catchException {
            state = app.state
        }
        return state
    }

    /// Dismiss SpringBoard's "Open in <app>?" confirmation and wait for the
    /// target app to actually render content after a deep-link launch.
    ///
    /// Readiness is detected via `app.snapshot()` (content present) and SpringBoard
    /// queries (dialog accepted) — both work for the out-of-process, simctl-launched
    /// target app. We deliberately do NOT gate on `XCUIApplication.state`: it is
    /// unreliable until XCUITest attaches to the externally-launched process, and
    /// gating on it caused deep links that had actually reached their destination
    /// to be reported as failures.
    ///
    /// Returns true ONLY when the app has rendered content. On timeout it returns
    /// false — the first cold, trust-gated openurl on a fresh sim intermittently
    /// fails to foreground the app (it lands back on SpringBoard with no dialog),
    /// and the daemon re-delivers the deep link when we report not-delivered. We
    /// must NOT treat "no dialog" as success, or a never-launched app would be
    /// reported as ready and the next action would run against SpringBoard.
    private func waitForDeepLinkDestination(_ app: XCUIApplication, timeout: TimeInterval) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            // One SpringBoard query per iteration: acceptOpenInAppDialogIfPresent
            // with timeout 0.0 is `.exists` + tap in a single call. If it taps a
            // dialog, loop again; otherwise check for rendered content.
            if self.acceptOpenInAppDialogIfPresent(springboard: springboard, timeout: 0.0) {
                // Dialog accepted — re-check on the next iteration.
            } else if appHasRenderedContent(app) {
                return true
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

    enum HooksEpochOutcome {
        case acknowledged(UInt64)
        case hookError(String)
        case timedOut
    }

    /// Parse the `@tapsmith/react-native` marker
    /// (`tapsmith-hooks:<v>;epoch=<n>;url=<prefix>[;err=<msg>]`) out of a
    /// snapshot, if the app renders one.
    private func hooksMarker(
        in snapshot: XCUIElementSnapshot
    ) -> (epoch: UInt64, nav: UInt64?, boot: String?, err: String?)? {
        let candidates = [snapshot.label, snapshot.identifier, String(describing: snapshot.value ?? "")]
        for text in candidates {
            guard let range = text.range(of: NonAppElements.hooksMarkerPrefix) else { continue }
            let body = text[range.upperBound...]
            let fields = body.split(separator: ";")
            // A different protocol version has unknown semantics — treat it as
            // no marker (same rule as the daemon and SDK parsers).
            guard let version = fields.first, version == "1" else { continue }
            var epoch: UInt64?
            var nav: UInt64?
            var boot: String?
            var err: String?
            for field in fields.dropFirst() {
                let parts = field.split(separator: "=", maxSplits: 1).map(String.init)
                guard parts.count == 2 else { continue }
                if parts[0] == "epoch" { epoch = UInt64(parts[1]) }
                if parts[0] == "nav" { nav = UInt64(parts[1]) }
                if parts[0] == "boot", !parts[1].isEmpty { boot = parts[1] }
                if parts[0] == "err", !parts[1].isEmpty {
                    err = parts[1].removingPercentEncoding ?? parts[1]
                }
            }
            if let epoch { return (epoch, nav, boot, err) }
        }
        for child in snapshot.children {
            if let found = hooksMarker(in: child) { return found }
        }
        return nil
    }

    /// The in-app hooks acknowledged a plain navigation deep link when the
    /// marker's `nav` counter (bumped for every URL the process receives)
    /// advanced past the value read before delivery — or, on a fresh process
    /// (`boot` changed), reports any nav ≥ 1 (the launch URL was handled).
    private func waitForHooksNav(
        _ app: XCUIApplication,
        greaterThan navBefore: UInt64,
        bootBefore: String?,
        timeout: TimeInterval,
        ownPromptPossible: Bool = true
    ) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            // Read the marker first: a warm delivery is usually
            // acknowledged within a poll or two of the request, and the
            // SpringBoard query for the "Open in" prompt costs ~70 ms that
            // only a delivery the prompt is still gating needs to pay.
            var acknowledged = false
            _ = ObjCExceptionCatcher.catchException {
                guard let snapshot = try? app.snapshot(),
                      let marker = self.hooksMarker(in: snapshot),
                      let nav = marker.nav else { return }
                if let bootBefore, let boot = marker.boot, boot != bootBefore {
                    acknowledged = nav >= 1
                } else {
                    acknowledged = nav > navBefore
                }
            }
            if acknowledged { return true }
            // Dialog accepted: re-check at once.
            if self.answerOpenInPrompt(springboard: springboard, ownPossible: ownPromptPossible) { continue }
            Self.pollWait(DeepLinkVerify.pollInterval(elapsed: timeout - deadline.timeIntervalSinceNow))
        }
        return false
    }

    /// Wait until the in-app hooks marker reports an epoch greater than
    /// `epochBefore` — the ack that a declared reset actually ran.
    /// The in-app hook acknowledged a reset when its epoch advanced past the
    /// value read before the request — or, when the marker's per-process
    /// `boot` token changed (the app was relaunched, so the counter restarted
    /// at 0), when the fresh process reports any epoch ≥ 1.
    private func hooksAcknowledged(
        epoch: UInt64, boot: String?, epochBefore: UInt64, bootBefore: String?
    ) -> Bool {
        if let bootBefore, let boot, boot != bootBefore { return epoch >= 1 }
        return epoch > epochBefore
    }

    private func waitForHooksEpoch(
        _ app: XCUIApplication,
        greaterThan epochBefore: UInt64,
        bootBefore: String?,
        timeout: TimeInterval,
        ownPromptPossible: Bool = true
    ) -> HooksEpochOutcome {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            // Marker first, the "Open in" prompt only when it has not
            // acknowledged yet (see waitForHooksNav).
            var outcome: HooksEpochOutcome?
            _ = ObjCExceptionCatcher.catchException {
                guard let snapshot = try? app.snapshot(),
                      let marker = self.hooksMarker(in: snapshot),
                      self.hooksAcknowledged(
                          epoch: marker.epoch, boot: marker.boot,
                          epochBefore: epochBefore, bootBefore: bootBefore
                      ) else { return }
                if let err = marker.err {
                    outcome = .hookError(err)
                } else {
                    outcome = .acknowledged(marker.epoch)
                }
            }
            if let outcome { return outcome }
            // Dialog accepted: re-check at once.
            if self.answerOpenInPrompt(springboard: springboard, ownPossible: ownPromptPossible) { continue }
            Self.pollWait(DeepLinkVerify.pollInterval(elapsed: timeout - deadline.timeIntervalSinceNow))
        }
        return .timedOut
    }

    /// Wait for the UI hierarchy to change from its pre-deep-link state after
    /// a warm in-process delivery (`XCUIApplication.open(url:)` to an
    /// already-running app).
    ///
    /// `waitForDeepLinkDestination` is the wrong verify for the warm case: a
    /// warm app trivially "has rendered content", so it would report success
    /// even when the app dropped the Linking event and never navigated — the
    /// historical simulator failure mode this verify exists to catch. Instead
    /// we require the hierarchy to differ from the pre-open dump AND contain
    /// content. The content requirement keeps us polling through transitional
    /// screens that hide their accessibility elements (e.g. the test-app's
    /// `__reset` spinner), matching the cold verify's readiness bar.
    ///
    /// A deep link whose destination renders identically to the current screen
    /// never satisfies the change requirement and times out; the daemon then
    /// falls back to the cold path, which handles that case correctly. That
    /// trade (bounded extra latency, never a wrong verdict) is deliberate.
    private func waitForDeepLinkNavigation(
        _ app: XCUIApplication,
        before: String,
        timeout: TimeInterval,
        ownPromptPossible: Bool = true
    ) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let dumper = HierarchyDumper(app: app)
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            // Same shape as waitForDeepLinkDestination: one SpringBoard query
            // per iteration in case "Open in <app>?" gates the warm delivery.
            if self.answerOpenInPrompt(springboard: springboard, ownPossible: ownPromptPossible) {
                // Dialog accepted — re-check on the next iteration.
            } else {
                var navigated = false
                _ = ObjCExceptionCatcher.catchException {
                    guard let snapshot = try? app.snapshot() else { return }
                    if self.snapshotContainsContent(snapshot)
                        && dumper.dump(from: snapshot) != before {
                        navigated = true
                    }
                }
                if navigated {
                    return true
                }
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

    /// Whether the simulator display is showing (near-)pure black where the
    /// app's content should be.
    ///
    /// CI simulators intermittently stop compositing the app's window while
    /// the process, its accessibility tree, and even tap dispatch keep
    /// working (observed on GitHub macOS runners, July 2026). Warm deep-link
    /// delivery verifies navigation via the accessibility tree, so without a
    /// pixel check it reports success against a black display and carries
    /// the broken state into subsequent tests; the cold path's terminate +
    /// relaunch recreates the render surface and recovers.
    ///
    /// Reads the screen less the top and bottom 12% (the status bar and home
    /// indicator keep rendering over a dead app window) and applies
    /// `DeepLinkVerify.appearsBlack`. A false positive merely costs a cold
    /// relaunch, never a wrong verdict.
    private func displayAppearsBlack() -> Bool {
        // The content band alone, through XCTest's region screenshot as a
        // low-quality JPEG: every warm link runs this, and a full-screen PNG
        // costs ~115 ms. JPEG noise stays far below the threshold.
        if case .success = RegionScreenshot.jpegAPI {
            let band = DeepLinkVerify.contentBand(screen: snapshotFinder.screenSize)
            if !band.isEmpty, let image = RegionScreenshot.capture(band, of: XCUIScreen.main, with: RegionScreenshot.jpegAPI) {
                return DeepLinkVerify.appearsBlack(image, excludingEnds: 0)
            }
        }
        guard let cgImage = XCUIScreen.main.screenshot().image.cgImage else { return false }
        return DeepLinkVerify.appearsBlack(cgImage, excludingEnds: DeepLinkVerify.excludedEndFraction)
    }

    /// Hand `url` to the running app `bundleId`, and say how ("daemon",
    /// "daemon-timeout" or "xctest", for the timing log).
    ///
    /// On a simulator this is testmanagerd's open-URL request
    /// (`DaemonOpenURL`), which returns once the app has the URL;
    /// `XCUIApplication.open(_:)` makes the same request and then sleeps a
    /// fixed second. Only when the request can't be made, or reports that it
    /// failed, does this fall back to `open(_:)`. A request that times out
    /// may still land, so it is not repeated: the caller's verify decides,
    /// and its miss sends the daemon down its cold path. Physical devices
    /// keep `open(_:)` until the request is proven there.
    @available(iOS 16.4, *)
    private func deliverWarmURL(_ url: URL, bundleId: String, app: XCUIApplication) -> String {
        #if targetEnvironment(simulator)
        switch DaemonOpenURL.open(url, bundleId: bundleId, timeout: Self.daemonOpenURLTimeout) {
        case .delivered:
            return "daemon"
        case .timedOut:
            NSLog("[TapsmithAgent] open-URL request for %@ had no answer in %.0f s; not delivering it again", url.absoluteString, Self.daemonOpenURLTimeout)
            return "daemon-timeout"
        case .failed(let why):
            NSLog("[TapsmithAgent] open-URL request for %@ failed (%@); delivering through XCUIApplication.open", url.absoluteString, why)
        case .unavailable(let why):
            if !Self.loggedDaemonOpenURLUnavailable {
                Self.loggedDaemonOpenURLUnavailable = true
                NSLog("[TapsmithAgent] XCTest's open-URL request is unavailable (%@); warm deep links use XCUIApplication.open, ~1 s slower", why)
            }
        }
        #endif
        _ = ObjCExceptionCatcher.catchException {
            app.open(url)
        }
        return "xctest"
    }

    /// How long a warm delivery waits for testmanagerd to answer. A warm
    /// app answers in tens of milliseconds; this plus the 8 s ack wait stays
    /// under the daemon's 11 s warm-attempt timeout.
    private static let daemonOpenURLTimeout: TimeInterval = 2.0
    private static var loggedDaemonOpenURLUnavailable = false

    /// Milliseconds spent in each phase of one command, reported back to the
    /// daemon for its timing log.
    private struct PhaseClock {
        private var last = Date()
        private(set) var laps: [String: Int] = [:]

        mutating func lap(_ name: String) {
            let now = Date()
            laps[name] = Int((now.timeIntervalSince(last) * 1000).rounded())
            last = now
        }
    }

    /// Dismiss any blocking iOS system dialog currently covering the app
    /// (e.g. "Save Password?", "Allow Notifications?", iCloud Keychain
    /// prompts). Returns true if a dialog was tapped through. Intended for
    /// physical iOS devices where iOS system UI can cover the app between
    /// test actions; simulators rarely show these dialogs, and the
    /// findElement call site is compiled out there (PILOT-290).
    ///
    /// Follows SystemDialogPolicy: permission prompts are ACCEPTED, never
    /// denied — a single denial of e.g. the notification prompt is
    /// permanent for that bundle id, with no supported reset short of
    /// reinstalling the app.
    ///
    /// Some dialogs are hosted by SpringBoard (notifications, location
    /// permission prompts). Others — notably iCloud Keychain's "Save
    /// Password?" prompt — are presented as a remote view controller
    /// inside the target app's process via AuthenticationServices, so
    /// they appear under the target app's hierarchy, not SpringBoard.
    /// We check both, but allow-style labels are only probed on
    /// SpringBoard: in the app's own hierarchy they could match ordinary
    /// in-app buttons ("Continue", "OK") and derail the test.
    /// When the simulator-side "Save Password?" probe last ran. It costs one
    /// extra query per first-snapshot miss, so it is rate-limited.
    private var lastSavePasswordProbe = Date.distantPast
    private let savePasswordProbeInterval: TimeInterval = 1.5

    /// Dismiss iOS 26's iCloud Keychain "Save Password?" sheet if it is up.
    /// Simulators do show this one system prompt after a sign-in. It is
    /// presented inside the target app's process, so it appears in the app's
    /// own hierarchy (an XCUIElementTypeSheet) and replaces the accessibility
    /// tree underneath — post-login assertions then see nothing but the
    /// sheet — and it never trips the UIInterruptionMonitor because snapshot
    /// queries are not interactions. The daemon disables autofill with
    /// `defaults write`, but under CoreSimulator pressure those writes time
    /// out and the sheet comes back. Only the "Not Now" button of a sheet
    /// titled "Save Password?" is ever tapped — scoped to the sheet so an
    /// app that happens to render those labels itself is left alone, and a
    /// dismissal, never a permission denial (PILOT-290). Probes at most once
    /// per `savePasswordProbeInterval` so the miss path stays cheap.
    @discardableResult
    private func dismissSavePasswordSheetIfPresent() -> Bool {
        let now = Date()
        guard now.timeIntervalSince(lastSavePasswordProbe) >= savePasswordProbeInterval else {
            return false
        }
        lastSavePasswordProbe = now
        let sheet = app.sheets
            .containing(.staticText, identifier: "Save Password?")
            .firstMatch
        guard sheet.exists else { return false }
        let notNow = sheet.buttons["Not Now"]
        guard notNow.exists else { return false }
        NSLog("[SystemDialog] Dismissing iCloud Keychain 'Save Password?' sheet via Not Now")
        notNow.tap()
        Thread.sleep(forTimeInterval: 0.2)
        return true
    }

    @discardableResult
    private func dismissBlockingSystemDialogs() -> Bool {
        if acceptOpenInAppDialogIfPresent(timeout: 0.1) {
            return true
        }

        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let sweeps: [(XCUIApplication, [String])] = [
            (app, SystemDialogPolicy.dismissButtonLabels),
            (springboard, SystemDialogPolicy.allowButtonLabels + SystemDialogPolicy.dismissButtonLabels),
        ]
        for (source, labels) in sweeps {
            for label in labels {
                let button = source.buttons[label]
                if button.exists && button.isHittable {
                    button.tap()
                    Thread.sleep(forTimeInterval: 0.25)
                    return true
                }
            }
        }
        return false
    }

    /// Recreate the XCUIApplication and helper objects so the runner can
    /// rebind to a freshly relaunched app process without restarting xctrunner.
    private func rebindApp(bundleId: String? = nil) -> XCUIApplication {
        let resolvedBundleId = bundleId ?? targetBundleId()
        let refreshedApp = resolvedBundleId.isEmpty
            ? XCUIApplication()
            : XCUIApplication(bundleIdentifier: resolvedBundleId)
        // Re-apply instance-level quiescence disable on the new app object.
        // Class-level swizzling persists, but setWaitForQuiescence:false
        // is per-process-instance and needs to be set on each new XCUIApplication.
        QuiescenceDisabler.disable(for: refreshedApp)
        app = refreshedApp
        elementFinder = ElementFinder(app: refreshedApp)
        snapshotFinder = SnapshotElementFinder(app: refreshedApp)
        snapshotFinder.commandDeadline = commandReadDeadline
        actionExecutor = ActionExecutor(app: refreshedApp)
        // Eagerly cache the screen size, but tolerate a transient XCUITest
        // failure: `screenSize` probes `app.windows.firstMatch.frame`, a
        // direct query whose failure XCTestIssueRelay raises as an NSException
        // while SpringBoard is still settling (e.g. right after a deep-link launch).
        // On failure leave the cache unset — ActionExecutor resolves it lazily
        // on next use — so re-binding never fails a command that already
        // succeeded.
        _ = ObjCExceptionCatcher.catchException {
            actionExecutor.cachedScreenSize = snapshotFinder.screenSize
        }
        waitEngine = WaitEngine(app: refreshedApp)
        hierarchyDumper = HierarchyDumper(app: refreshedApp, bundleId: resolvedBundleId)
        return refreshedApp
    }

    func handle(rawJson: String) -> String {
        guard let data = rawJson.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return errorResponse(id: nil, type: "PARSE_ERROR", message: "Invalid JSON")
        }

        let id = json["id"] as? String
        guard let method = json["method"] as? String else {
            return errorResponse(id: id, type: "INVALID_REQUEST", message: "Missing 'method' field")
        }

        let params = json["params"] as? [String: Any] ?? [:]
        commandReadDeadline = (params["readTimeoutMs"] as? NSNumber)
            .map { Date(timeIntervalSinceNow: $0.doubleValue / 1000) }
        snapshotFinder.commandDeadline = commandReadDeadline
        systemAlertFinder.commandDeadline = commandReadDeadline
        notificationsFinder.commandDeadline = commandReadDeadline

        do {
            var result: [String: Any]?
            var swiftError: Error?

            // Wrap in ObjC @try/@catch to prevent NSExceptions from
            // XCUITest private APIs from crashing the agent process.
            // Swift's do/catch only catches Swift Error types — ObjC
            // NSExceptions bypass it entirely and terminate the process.
            let objcError = ObjCExceptionCatcher.catchException {
                do {
                    result = try self.dispatch(method: method, params: params)
                } catch {
                    swiftError = error
                }
            }

            if let error = swiftError {
                throw error
            }
            if let objcError = objcError {
                let msg = objcError.localizedDescription
                NSLog("[TapsmithCommand] ObjC exception in method '\(method)': \(msg)")
                return errorResponse(id: id, type: "INTERNAL_ERROR", message: msg)
            }
            guard let result = result else {
                return errorResponse(id: id, type: "INTERNAL_ERROR", message: "Command dispatch returned no result")
            }
            return successResponse(id: id, result: result)
        } catch let error as AgentError {
            return errorResponse(id: id, type: error.type, message: error.message)
        } catch {
            NSLog("[TapsmithCommand] Error handling method '\(method)': \(error)")
            return errorResponse(id: id, type: "INTERNAL_ERROR", message: error.localizedDescription)
        }
    }

    /// An action's time budget from its params, in ms. JSON numbers arrive as
    /// NSNumber; absent (the SDK's explicit zero timeout) means no waiting.
    private func actionTimeoutMs(_ params: [String: Any]) -> Int64 {
        (params["timeout"] as? NSNumber)?.int64Value ?? 0
    }

    /// Resolve a top-level selector the way `findElement` does: one snapshot
    /// first; on a miss, clear a blocking system dialog and retry, then poll
    /// the wait engine for up to `timeoutMs` (only when it is at least 1 s).
    private func findTopLevelElement(_ selector: ElementSelector, timeoutMs timeout: Int64) throws -> ElementInfo {
        do {
            return try snapshotFinder.findElement(selector)
        } catch {
            // Before falling through to the wait engine, check for a
            // blocking iOS system dialog covering the target — iCloud
            // Keychain can pop up after a sign-in tap and obscure
            // post-login UI. If we tap one away, try the snapshot
            // once more before polling.
            //
            // Physical devices sweep every known dialog (Save
            // Password, Allow Notifications, …). Simulators only
            // handle the Keychain "Save Password?" sheet, the one
            // system prompt they do show (iOS 26): the full sweep
            // would probe two extra hierarchies on a hot path where
            // first-snapshot misses are routine, and it historically
            // denied permission prompts here, permanently poisoning
            // simulator notification state (PILOT-290).
            #if targetEnvironment(simulator)
            let dismissed = dismissSavePasswordSheetIfPresent()
            #else
            let dismissed = dismissBlockingSystemDialogs()
            #endif
            if dismissed, let retried = try? snapshotFinder.findElement(selector) {
                return retried
            }
            guard timeout >= 1000 else { throw error }
            // Element not in current snapshot — poll with wait engine
            return try waitEngine.waitForElement(
                selector,
                timeoutMs: timeout,
                elementFinder: elementFinder,
                snapshotFinder: snapshotFinder
            )
        }
    }

    // MARK: - The app out of the front

    /// Whether the app under test is in front. One that is not (sent to the
    /// background, to read a notification on the home screen) is not read:
    /// a snapshot of a suspended app waits out the accessibility timeout,
    /// past the daemon's deadline, and holds up every command after it
    /// (seen on iOS 18.5 and 26.4, PILOT-1632). The home key waits for
    /// XCTest to report the app out of the front (ActionExecutor.pressKey).
    /// Only a background state counts: XCTest reads an app it did not
    /// launch itself (`simctl openurl`, `simctl launch`) as not running
    /// while it is in front, and a snapshot reads it then.
    private func appIsInFront() -> Bool {
        var state = XCUIApplication.State.runningForeground
        _ = ObjCExceptionCatcher.catchException { state = self.app.state }
        return state != .runningBackground && state != .runningBackgroundSuspended
    }

    /// The hierarchy when the app is not in front: the notifications on
    /// screen, if any, else empty. SpringBoard's whole tree is not read in
    /// its place: on iOS 26's home screen a snapshot of it takes seconds.
    private func springBoardHierarchy() -> String {
        // What is on screen of the notifications, when anything is (a banner,
        // Notification Center): a snapshot of that window only, which is quick.
        springBoardHierarchy(from: try? notificationsFinder.takeSnapshot())
    }

    /// `springBoardHierarchy()` from a snapshot of the notifications already
    /// taken (nil: none is up).
    private func springBoardHierarchy(from snapshot: XCUIElementSnapshot?) -> String {
        let empty = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<hierarchy>\n</hierarchy>\n"
        guard let snapshot else { return empty }
        return HierarchyDumper.appendingNonAppTree(hierarchyDumper.dump(from: snapshot), to: empty)
    }

    // MARK: - Notification Center (device.openNotifications(), PILOT-1632)

    /// Open Notification Center: a swipe down from the screen's top edge,
    /// on its left side (the right side opens Control Center), then wait
    /// for it to show. Nothing to do when it is already open.
    private func openNotificationCenter() throws {
        if SpringBoardNotifications.isListOpen() { return }
        // SpringBoard now and then lets an edge swipe pass (one coming
        // straight after the app left the front): try it again.
        var opened = false
        for _ in 0..<3 where !opened {
            // A banner at the top takes the edge swipe (QA on iOS 26.4): it
            // goes by itself within seconds, so let it, first.
            SpringBoardNotifications.waitForBannerGone(timeout: SpringBoardNotifications.bannerLife)
            try swipeScreen(from: CGPoint(x: 0.15, y: 0), to: CGPoint(x: 0.15, y: 0.6), what: "Opening Notification Center")
            opened = SpringBoardNotifications.waitForList(open: true, timeout: SpringBoardNotifications.settleTimeout)
        }
        // The cover sheet's window exists from the start of its slide: let
        // it come to rest, so the rows are found, and touched, where they stay.
        if opened { Thread.sleep(forTimeInterval: SpringBoardNotifications.slideSettle) }
        guard opened else {
            throw AgentError.actionFailed(
                "Notification Center did not open after a swipe down from the top-left of the screen. " +
                    "It opens only when SpringBoard takes the swipe: is the screen asleep, or a full-screen system view in front?"
            )
        }
    }

    /// Close Notification Center: a swipe up from the screen's bottom edge,
    /// then wait for it to go. Nothing to do when it is not open.
    private func closeNotificationCenter() throws {
        guard SpringBoardNotifications.isListOpen() else { return }
        try swipeScreen(from: CGPoint(x: 0.5, y: 1), to: CGPoint(x: 0.5, y: 0.4), what: "Closing Notification Center")
        guard SpringBoardNotifications.waitForList(open: false, timeout: SpringBoardNotifications.settleTimeout) else {
            throw AgentError.actionFailed("Notification Center did not close after a swipe up from the bottom of the screen.")
        }
    }

    /// Touch a point of the screen as SpringBoard lays it out (its own
    /// interface space), through the agent's synthesized touch, held as a
    /// finger's tap is.
    private func touchScreen(at point: CGPoint, what: String) throws {
        let screen = try springBoardScreen(what: what)
        let native = HidTouch.nativePoint(point, screen: screen, device: ActionExecutor.currentDeviceTurn()) ?? point
        guard EventSynthesizer.tap(at: native, hold: 0.1) else {
            throw AgentError.actionFailed("\(what) failed: the agent could not synthesize the touch")
        }
    }

    /// Swipe right across `frame` (SpringBoard's interface space), through
    /// the agent's synthesized touch.
    private func swipeAcross(_ frame: CGRect, what: String) throws {
        let screen = try springBoardScreen(what: what)
        let turn = ActionExecutor.currentDeviceTurn()
        let from = CGPoint(x: frame.minX + frame.width * 0.15, y: frame.midY)
        let to = CGPoint(x: min(frame.maxX - 4, screen.width - 2), y: frame.midY)
        let start = HidTouch.nativePoint(from, screen: screen, device: turn) ?? from
        let end = HidTouch.nativePoint(to, screen: screen, device: turn) ?? to
        guard EventSynthesizer.drag(from: start, to: end, holdDuration: 0.05) else {
            throw AgentError.actionFailed("\(what) failed: the agent could not synthesize the swipe")
        }
    }

    /// The screen's size as SpringBoard lays it out: the app may not be running.
    private func springBoardScreen(what: String) throws -> CGSize {
        var screen = actionExecutor.cachedScreenSize ?? .zero
        if screen.width <= 0 || screen.height <= 0 {
            _ = ObjCExceptionCatcher.catchException {
                screen = (try? XCUIApplication(bundleIdentifier: "com.apple.springboard").snapshot().frame.size) ?? .zero
            }
        }
        guard screen.width > 0, screen.height > 0 else {
            throw AgentError.actionFailed("\(what) failed: the screen's size could not be read")
        }
        return screen
    }

    /// A swipe from one point of the screen to another, given as fractions
    /// of the screen as the user sees it (0 and 1 are its edges, which a
    /// system edge gesture starts from), through the agent's synthesized
    /// touch, which does not wait for SpringBoard to go idle.
    private func swipeScreen(from: CGPoint, to: CGPoint, what: String) throws {
        let screen = try springBoardScreen(what: what)
        let turn = ActionExecutor.currentDeviceTurn()
        let point = { (f: CGPoint) in
            CGPoint(x: min(max(f.x * screen.width, 1), screen.width - 1), y: min(max(f.y * screen.height, 1), screen.height - 1))
        }
        let start = HidTouch.nativePoint(point(from), screen: screen, device: turn) ?? point(from)
        let end = HidTouch.nativePoint(point(to), screen: screen, device: turn) ?? point(to)
        guard EventSynthesizer.drag(from: start, to: end, holdDuration: 0.05) else {
            throw AgentError.actionFailed("\(what) failed: the agent could not synthesize the swipe")
        }
    }

    // MARK: - SpringBoard scopes (device.systemAlert(), device.notifications())

    /// A command whose selector or element id addresses a place in
    /// SpringBoard (SpringBoardScope): the frontmost alert, or the
    /// notifications. Finding (every reader and assertion) and tapping work;
    /// anything else is refused, as the agent's other gestures plan against
    /// the app's own tree.
    private func dispatchSpringBoardScope(_ scope: SpringBoardScope, method: String, params: [String: Any]) throws -> [String: Any] {
        let finder = springBoardFinder(scope)
        switch method {
        case "findElement", "waitForElement":
            let timeout = (params["timeout"] as? NSNumber)?.int64Value ?? 10000
            return try findSpringBoardElement(finder, SelectorParser.parse(params), timeoutMs: timeout).toDict()
        case "findElements":
            // Nothing on screen: nothing matches. A failed read is an error,
            // so an alert that is up never reads as gone.
            let elements: [ElementInfo]
            do {
                elements = try finder.findElements(SelectorParser.parse(params))
            } catch where scope.isNone(error) {
                elements = []
            }
            return ["elements": elements.map { $0.toDict() }]
        case "tap":
            try tapSpringBoardElement(finder, params)
            return ["success": true]
        case "resolveActionPoint":
            // The daemon's HID gestures ask here first. A tap is made here,
            // through XCTest, which touches SpringBoard's element wherever it
            // is drawn; the daemon's other gestures are refused.
            guard (params["forTap"] as? Bool) == true else {
                throw AgentError.actionFailed(scope.refusal(method: "A double tap or long press"))
            }
            // A banner is touched by the daemon's HID tap where it can (a
            // simulator): a real finger's touch. A notification in
            // Notification Center is opened by the agent instead, with a
            // swipe (tapSpringBoardElement).
            if scope == .notifications, !SpringBoardNotifications.isListOpen(),
               let point = try notificationTouchPoint(finder, params) {
                return ["x": Double(point.x), "y": Double(point.y), "holdMs": 60, "tap": true]
            }
            try tapSpringBoardElement(finder, params)
            return ["tapped": true]
        default:
            throw AgentError.actionFailed(scope.refusal(method: method))
        }
    }

    /// The first element of the scope `selector` matches, looked for until
    /// `timeoutMs` has passed (and never past the daemon's read deadline),
    /// as an alert or a banner can come up a moment after the action that
    /// raises it.
    private func findSpringBoardElement(_ finder: SnapshotElementFinder, _ selector: ElementSelector, timeoutMs: Int64) throws -> ElementInfo {
        var deadline = Date(timeIntervalSinceNow: Double(max(0, timeoutMs)) / 1000)
        if let read = commandReadDeadline { deadline = min(deadline, read.addingTimeInterval(-0.5)) }
        while true {
            do {
                return try finder.findElement(selector)
            } catch let error as AgentError {
                // Only "not there yet" is waited out: an invalid selector or
                // a failed read is the answer now.
                guard case .elementNotFound = error, Date().addingTimeInterval(0.2) < deadline else { throw error }
                Thread.sleep(forTimeInterval: 0.2)
            }
        }
    }

    /// The native-portrait point at the centre of the notification `params`
    /// name (its id, or its selector), for the daemon's HID tap; nil when it
    /// cannot be mapped (then the agent taps it itself).
    private func notificationTouchPoint(_ finder: SnapshotElementFinder, _ params: [String: Any]) throws -> CGPoint? {
        let elementId: String
        if let id = params["elementId"] as? String, !id.isEmpty {
            elementId = id
        } else {
            elementId = try findSpringBoardElement(finder, SelectorParser.parse(params), timeoutMs: actionTimeoutMs(params)).elementId
        }
        let stale = AgentError.elementNotFound("The notification's element has gone stale: it left the screen before it was tapped")
        // As tapSpringBoardElement: the found frame is cached, so check that a
        // notification is still up before the daemon taps it, or the tap
        // lands on the app under an expired banner.
        guard let frame = finder.foundFrame(elementId), !frame.isEmpty,
              let root = finder.scopedRootElement()
        else { throw stale }
        var up = false
        _ = ObjCExceptionCatcher.catchException { up = root.exists }
        guard up else { throw stale }
        let screen = try springBoardScreen(what: "Tapping the notification")
        return HidTouch.nativePoint(CGPoint(x: frame.midX, y: frame.midY), screen: screen, device: ActionExecutor.currentDeviceTurn())
    }

    /// Tap a scope's element, by its id or its selector, through XCTest:
    /// SpringBoard's element, not a point in the app.
    private func tapSpringBoardElement(_ finder: SnapshotElementFinder, _ params: [String: Any]) throws {
        let scope = finder.scope ?? .systemAlert
        let elementId: String
        if let id = params["elementId"] as? String, !id.isEmpty {
            elementId = id
        } else {
            elementId = try findSpringBoardElement(finder, SelectorParser.parse(params), timeoutMs: actionTimeoutMs(params)).elementId
        }
        let stale = AgentError.elementNotFound(
            scope == .notifications
                ? "The notification's element has gone stale: it left the screen before it was tapped"
                : "The system alert's element has gone stale: the alert closed before it was tapped"
        )
        if scope == .notifications {
            // A notification is touched where it was found, through the
            // agent's synthesized touch with a hold: on iOS 26 XCTest's own
            // tap on Notification Center's notification does not open it.
            guard let frame = finder.foundFrame(elementId), !frame.isEmpty,
                  let root = finder.scopedRootElement()
            else { throw stale }
            var up = false
            _ = ObjCExceptionCatcher.catchException { up = root.exists }
            guard up else { throw stale }
            if SpringBoardNotifications.isListOpen() {
                // Notification Center is the cover sheet, which takes a tap
                // on a notification only as a hint to swipe it ("Open"
                // slides in; measured on iOS 26.4, and nothing on 18.5): a
                // swipe to the right across it opens it, as a user's does.
                // On a loaded host SpringBoard can take the swipe as a short
                // drag and only reveal "Open" (QA: 2 in 12 on iOS 26.4): the
                // list then stays up, so swipe once more.
                try swipeAcross(frame, what: "Opening the notification")
                if !SpringBoardNotifications.waitForList(open: false, timeout: SpringBoardNotifications.openTimeout) {
                    try swipeAcross(frame, what: "Opening the notification")
                    guard SpringBoardNotifications.waitForList(open: false, timeout: SpringBoardNotifications.openTimeout) else {
                        throw AgentError.actionFailed(
                            "The notification did not open: Notification Center is still showing after two swipes across it. " +
                                "tap() opens a notification in Notification Center by swiping it; Notification Center's own " +
                                "elements (its date and clock) do not open anything. On a heavily loaded machine SpringBoard can " +
                                "also take the swipes as short drags."
                        )
                    }
                }
            } else {
                try touchScreen(at: CGPoint(x: frame.midX, y: frame.midY), what: "Tapping the notification")
            }
            touchBarrier()
            return
        }
        try tapSystemAlert(finder, elementId: elementId, timeoutMs: actionTimeoutMs(params), stale: stale)
    }

    /// Tap a system alert's element (`elementId`, from `finder`) once the
    /// alert's picture holds still (SystemAlertTap, PILOT-1635), then wait,
    /// within the action's budget, for the alert to close or change. Throws
    /// when it does not: a tap SpringBoard dropped must not read as success.
    private func tapSystemAlert(_ finder: SnapshotElementFinder, elementId: String, timeoutMs: Int64, stale: Error) throws {
        let start = Date()
        let deadline = SystemAlertTap.deadline(start: start, timeoutMs: timeoutMs, readDeadline: commandReadDeadline)
        let heldStill = waitForSystemAlertToHoldStill(finder, until: min(deadline, Date().addingTimeInterval(SystemAlertTap.settleCap)))
        // The alert as it is once it has finished appearing, which the
        // answer is told from: a read taken while it still presented could
        // differ from it with no tap taken.
        let before: SystemAlert
        switch readSpringBoardAlertDefinitely() {
        case .up(let alert): before = alert
        case .none: throw stale
        case .unreadable: throw AgentError.actionFailed(SystemAlertTap.unreadableMessage(tapped: false))
        }
        try tapSystemAlertOnce(finder, elementId: elementId, stale: stale)
        let (now, answered) = waitForSystemAlertAnswer(before, until: SystemAlertTap.answerWaitEnd(
            tappedAt: Date(), deadline: deadline, readDeadline: commandReadDeadline))
        guard answered else {
            throw AgentError.actionFailed(
                now == .unreadable
                    ? SystemAlertTap.unreadableMessage(tapped: true)
                    : SystemAlertTap.notTakenMessage(before, seconds: Date().timeIntervalSince(start), heldStill: heldStill)
            )
        }
        touchBarrier()
    }

    /// SpringBoard's alert, read again while a read fails, for up to
    /// `SystemAlertTap.rereadWindow` (and never starting one too late to
    /// finish before the daemon's read deadline): a loaded host can fail one
    /// accessibility query.
    private func readSpringBoardAlertDefinitely() -> SystemAlertRead {
        var end = Date().addingTimeInterval(SystemAlertTap.rereadWindow)
        if let read = commandReadDeadline { end = min(end, SystemAlertTap.lastReadStart(readDeadline: read)) }
        while true {
            let read = readSpringBoardAlertState()
            if read != .unreadable || Date().addingTimeInterval(SystemAlertTap.answerPoll) >= end { return read }
            Thread.sleep(forTimeInterval: SystemAlertTap.answerPoll)
        }
    }

    /// One tap on the alert's element: its live element when it is bound to
    /// one, else the frame it was found at (`first()`, `nth()`, a role with
    /// no name), as an app element's is, while the alert is up; `stale` when
    /// it is not.
    private func tapSystemAlertOnce(_ finder: SnapshotElementFinder, elementId: String, stale: Error) throws {
        let failure: Error?
        if let element = try? finder.getElement(elementId) {
            var exists = false
            _ = ObjCExceptionCatcher.catchException { exists = element.exists }
            guard exists else { throw stale }
            failure = ObjCExceptionCatcher.catchException { element.tap() }
        } else if let frame = finder.foundFrame(elementId), !frame.isEmpty, let root = finder.scopedRootElement() {
            var up = false
            _ = ObjCExceptionCatcher.catchException { up = root.exists }
            guard up else { throw stale }
            failure = ObjCExceptionCatcher.catchException {
                root.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: frame.midX - root.frame.minX, dy: frame.midY - root.frame.minY))
                    .tap()
            }
        } else {
            throw stale
        }
        if let failure {
            throw AgentError.actionFailed("Tapping a system alert's element failed: \(failure.localizedDescription)")
        }
    }

    /// Wait, until `end`, for the alert's pictures to stay alike for
    /// `SystemAlertTap.stillSpan` (SystemAlertTap.StillImage): SpringBoard takes no touch while it
    /// animates in. True when they were; false when it gave up at `end`, or
    /// no picture could be taken (the error for an unanswered tap then
    /// names the animation).
    private func waitForSystemAlertToHoldStill(_ finder: SnapshotElementFinder, until end: Date) -> Bool {
        var still = SystemAlertTap.StillImage()
        repeat {
            var image: Data?
            _ = ObjCExceptionCatcher.catchException {
                guard let root = finder.scopedRootElement(), root.exists else { return }
                image = root.screenshot().pngRepresentation
            }
            // No alert, or no picture of it: nothing to wait for.
            guard image != nil else { return false }
            if still.holds(after: image, at: Date()) { return true }
            Thread.sleep(forTimeInterval: SystemAlertTap.settleInterval)
        } while Date() < end
        return false
    }

    /// Wait, until `end`, for the alert to answer a tap: two reads in a row
    /// that show the same answer (SystemAlertTap.SteadyAnswer). Returns the
    /// last read, and whether it was such an answer.
    private func waitForSystemAlertAnswer(_ before: SystemAlert, until end: Date) -> (SystemAlertRead, Bool) {
        var steady = SystemAlertTap.SteadyAnswer(before: before)
        while true {
            let now = readSpringBoardAlertState()
            if steady.shows(after: now) { return (now, true) }
            if Date().addingTimeInterval(SystemAlertTap.answerPoll) >= end { return (now, false) }
            Thread.sleep(forTimeInterval: SystemAlertTap.answerPoll)
        }
    }

    // MARK: - Element Resolution

    /// Resolve an element from params, supporting both elementId (cached) and selector-based lookup.
    ///
    /// **Cost:** elementId path is several live `XCUIElement` property
    /// reads (~6–10 IPC) via `getElementInfo`; selector path is one
    /// `app.snapshot()` IPC + tree walk. The selector path is usually
    /// cheaper for repeated lookups against a fresh state because it
    /// re-reads the whole tree in one IPC instead of N attribute IPCs.
    /// Loops that re-resolve the same element across iterations (e.g.
    /// the `clearText` backspace loop) should prefer the selector
    /// form so each pass sees a fresh snapshot.
    private func resolveElement(_ params: [String: Any]) throws -> ElementInfo {
        if let elementId = params["elementId"] as? String, !elementId.isEmpty {
            // Try snapshot finder cache first, then fall back to old cache
            if let info = try? snapshotFinder.getElementInfo(elementId) {
                return info
            }
            // The live-query read can fail on newer iOS 26 runtimes even for
            // an id minted milliseconds earlier (the lazily-built XCUIElement
            // query evaluates differently live than the snapshot walk did,
            // and some selector shapes never get a query at all). The
            // find-time snapshot BOUNDS are cached unconditionally — recover
            // with a minimal ElementInfo so the coordinate-driven action
            // paths (planTouch) proceed instead of surfacing a spurious
            // "gone stale" for an element that is still on screen.
            // Guard degenerate frames: a cached CGRect.null has an infinite
            // origin, and Int(x) is a Swift runtime FATAL ERROR for both
            // non-finite and beyond-Int-range values — crashing the whole
            // agent over one bad cached frame. 100k pt is far beyond any
            // real screen.
            if let frame = snapshotFinder.getBounds(elementId),
               !frame.isNull, frame.origin.x.isFinite, frame.origin.y.isFinite,
               frame.size.width.isFinite, frame.size.height.isFinite,
               abs(frame.origin.x) < 100_000, abs(frame.origin.y) < 100_000,
               abs(frame.width) < 100_000, abs(frame.height) < 100_000 {
                return ElementInfo(
                    elementId: elementId,
                    className: "",
                    text: nil,
                    contentDescription: nil,
                    resourceId: nil,
                    hint: nil,
                    bounds: ElementBounds(
                        left: Int(frame.origin.x),
                        top: Int(frame.origin.y),
                        right: Int(frame.origin.x + frame.width),
                        bottom: Int(frame.origin.y + frame.height)
                    ),
                    isEnabled: true,
                    isChecked: false,
                    isFocused: false,
                    isClickable: true,
                    isFocusable: false,
                    isScrollable: false,
                    isVisible: true,
                    isSelected: false,
                    childCount: 0,
                    role: "",
                    viewportRatio: 1.0
                )
            }
            return try elementFinder.getElementInfo(elementId)
        }
        let selector = SelectorParser.parse(params)
        if selector.xpath != nil {
            return try elementFinder.findElement(selector)
        }
        // Use snapshot-based finding for speed (single IPC call)
        return try snapshotFinder.findElement(selector)
    }

    /// Resolve one end of a drag (source/target) from its params: a cached
    /// elementId when present, else a selector resolved against the given
    /// timeout. Mirrors `resolveElement` but the timeout lives on the parent
    /// dragAndDrop command, not these nested objects.
    private func resolveDragEnd(_ params: [String: Any], timeoutMs: Int64) throws -> ElementInfo {
        if let elementId = params["elementId"] as? String, !elementId.isEmpty {
            if let info = try? snapshotFinder.getElementInfo(elementId) {
                return info
            }
            return try elementFinder.getElementInfo(elementId)
        }
        let selector = SelectorParser.parse(params)
        do {
            return try snapshotFinder.findElement(selector)
        } catch {
            return try waitEngine.waitForElement(
                selector,
                timeoutMs: timeoutMs,
                elementFinder: elementFinder,
                snapshotFinder: snapshotFinder
            )
        }
    }

    /// A screenshot of the part of the screen at `frame` (points), as PNG;
    /// nil when no part of `frame` is on screen.
    private static func screenshotPNG(of frame: CGRect) -> Data? {
        let image = XCUIScreen.main.screenshot().image
        guard let native = image.cgImage else { return nil }
        // `frame` is in the app's interface space, which is the upright
        // image's: crop that, not the native portrait pixels.
        let cgImage = UprightScreenshot.upright(native, orientation: Self.cgOrientation(image.imageOrientation)) ?? native
        let scale = image.scale
        let pixels = CGRect(
            x: frame.minX * scale, y: frame.minY * scale,
            width: frame.width * scale, height: frame.height * scale
        ).integral.intersection(CGRect(x: 0, y: 0, width: cgImage.width, height: cgImage.height))
        guard !pixels.isNull, pixels.width > 0, pixels.height > 0,
              let cropped = cgImage.cropping(to: pixels) else { return nil }
        return UprightScreenshot.png(cropped)
    }

    /// `screenshot` as PNG, upright (`UprightScreenshot`), and the device's
    /// turn as it records it (nil for one no device turn makes). An upright
    /// screenshot is sent as XCTest encoded it.
    static func uprightPNG(_ screenshot: XCUIScreenshot) -> (png: Data, turn: String?) {
        let image = screenshot.image
        let orientation = cgOrientation(image.imageOrientation)
        if let native = image.cgImage,
           let upright = UprightScreenshot.upright(native, orientation: orientation),
           let png = UprightScreenshot.png(upright) {
            return (png, UprightScreenshot.turn(of: orientation))
        }
        // Upright already, or the redraw failed: as XCTest encoded it, and a
        // turn only if the pixels really are upright.
        return (screenshot.pngRepresentation, orientation == .up ? UprightScreenshot.turn(of: .up) : nil)
    }

    private static func cgOrientation(_ orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch orientation {
        case .up: return .up
        case .down: return .down
        case .left: return .left
        case .right: return .right
        case .upMirrored: return .upMirrored
        case .downMirrored: return .downMirrored
        case .leftMirrored: return .leftMirrored
        case .rightMirrored: return .rightMirrored
        @unknown default: return .up
        }
    }

    /// Get the XCUIElement for an element ID, checking both caches.
    ///
    /// **Cost:** O(1) cache lookup, no IPC. The IPC happens later when
    /// the caller reads a property off the returned element — each
    /// `.value`, `.label`, `.frame`, `.isHittable` access crosses
    /// the test runner ↔ app boundary. Batch property reads or
    /// prefer `resolveElement` (which dumps everything in one
    /// snapshot pass) when you need more than one attribute.
    private func getXCUIElement(_ elementId: String) throws -> XCUIElement {
        if let elem = try? snapshotFinder.getElement(elementId) {
            return elem
        }
        return try elementFinder.getElement(elementId)
    }


    // MARK: - Occlusion-aware touch planning (PILOT-223)

    /// How an element-addressed touch should be delivered.
    private enum TouchPlan {
        /// No UI tree could be read to plan a point, but XCUITest's hit test
        /// passed: tap through the element itself.
        case hittableElement(XCUIElement)
        /// Touch at this screen point; nothing in the snapshot covers it.
        /// `visible` is the uncovered part of the element around it. A tap
        /// there holds its touch `hold` seconds (`TapTiming`, by the element's
        /// type).
        case point(CGPoint, visible: CGRect, hold: TimeInterval)
        /// No part of the element is on screen.
        case offScreen
    }

    /// How long a touch-plan pass usually takes in this session (`planTouch`).
    private var usualPass = UsualPass()

    /// Decide where a touch on `element` can land, waiting up to `timeoutMs`
    /// for anything covering it to go away (Playwright waits out a click's
    /// intercepting element the same way). Throws ELEMENT_COVERED, naming the
    /// cover, when it is still there at the deadline — never plans a touch
    /// that would land on the cover.
    ///
    /// Every touch is planned at a point, taps included: a tap through
    /// `XCUIElement.tap()` holds its touch as long as XCTest chooses, which
    /// React Native cancels when a scroll view beside the target moves under
    /// it (`TapTiming`). `.hittableElement` is only the plan when no UI tree
    /// can be read.
    ///
    /// **Cost** per pass: `isHittable` (one hit-test IPC), one `snapshot()`
    /// of the element plus one of the app.
    private func planTouch(
        _ element: ElementInfo,
        timeoutMs: Int64,
        reserveMs: Int64 = 0
    ) throws -> TouchPlan {
        var clock = TouchPlanClock(
            start: Date(),
            timeoutMs: timeoutMs,
            readDeadline: commandReadDeadline,
            reserveSeconds: Double(max(0, reserveMs)) / 1000
        )
        while true {
            let passStart = Date()
            let xcElem = try? getXCUIElement(element.elementId)
            let hittable = xcElem?.isHittable ?? false
            let read = occlusionVerdict(for: element, xcElem: xcElem, isHittable: hittable)
            // Checked after the pass: a slow pass that ends past the deadline
            // fails now instead of paying for another one.
            try refuseIfLate(clock)
            var sleep = clock.sleepBeforeNextPass(at: Date())
            let hold = read?.hold ?? TapTiming.frameSpanningHold
            switch read?.verdict {
            case .clear(let point, let visible)?:
                // A slow pass read the screen as it was when it began (the
                // hit test first): look again, hit test included.
                let now = Date()
                let usual = usualPass.seconds
                usualPass.record(now.timeIntervalSince(passStart))
                if clock.shouldCheckClearAgain(passStart: passStart, at: now, usualPass: usual) {
                    let ms = Int(now.timeIntervalSince(passStart) * 1000)
                    NSLog("[TapsmithCommand] \(element.elementId): the check took \(ms)ms; checking again before touching")
                    continue
                }
                return .point(point, visible: visible, hold: hold)
            case .unlocated(let point, let visible)?:
                // Moved between the two reads (animating): read again for a
                // moment — whatever the budget — and fall back to the old
                // coordinate tap only if it does not settle.
                if clock.shouldFallBackWhenUnlocated(at: Date()) {
                    return .point(point, visible: visible, hold: hold)
                }
                sleep = TouchPlanClock.pollSeconds
            case .offScreen?:
                return .offScreen
            case .gone?:
                // "stale" makes the SDK re-resolve an id-addressed handle.
                throw AgentError.elementNotFound(
                    "Element not found any more — it went away before it could be touched (it may have gone stale)"
                )
            case .covered(let cover)?:
                guard sleep != nil else {
                    throw AgentError.elementCovered(coveredMessage(cover, timeoutMs: timeoutMs))
                }
                NSLog("[TapsmithCommand] \(element.elementId) is covered by \(cover); waiting")
            case nil:
                // No tree to check against. A hittable element lets XCUITest
                // pick its own hit point (a coordinate from its bounds could
                // be under the keyboard); an unhittable one is never touched
                // blind — it could be anything on top.
                if hittable, let xcElem { return .hittableElement(xcElem) }
                guard sleep != nil else {
                    throw AgentError.actionFailed(
                        "Element is not hittable, and the UI hierarchy could not be read to check what covers it"
                    )
                }
            }
            if let sleep { Thread.sleep(forTimeInterval: sleep) }
        }
    }

    /// `planTouch`, then wait for the target to stop changing on screen before
    /// it is touched — Playwright's "stable" actionability check, which click,
    /// dblclick and tap all make (PILOT-791). A touch that lands while a
    /// popover is still animating in highlights the button without firing its
    /// action.
    ///
    /// A coordinate plan is made again when the target changed during the
    /// wait: its point and cover check describe the screen from before the
    /// wait, and a target that was moving (a row in a list still flinging) or
    /// a cover that came over it would otherwise be touched where it used to
    /// be. The new plan has what is left of `timeoutMs`, and is not settled
    /// again. An element plan needs no new plan: `XCUIElement.tap()` works out
    /// its own hit point when it touches.
    ///
    /// First, the app's UIKit animations must be over (`AnimationsIdle`): a
    /// touch during a presentation transition is dropped, and the pixel
    /// settle can call a fading target still (PILOT-1129).
    private func planSettledTouch(
        _ element: ElementInfo,
        timeoutMs: Int64,
        reserveMs: Int64 = 0
    ) throws -> TouchPlan {
        let started = Date()
        waitForAnimationsIdle(reserveMs: reserveMs)
        let afterIdle = max(0, timeoutMs - Int64(Date().timeIntervalSince(started) * 1000))
        let plan = try planTouch(element, timeoutMs: afterIdle, reserveMs: reserveMs)
        let outcome = settleBeforeTouch(plan, reserveMs: reserveMs)
        guard case .point = plan, outcome.sawChange else {
            forgetTouchIfKeyboardWent()
            return plan
        }
        let remaining = max(0, timeoutMs - Int64(Date().timeIntervalSince(started) * 1000))
        NSLog("[TapsmithCommand] \(element.elementId) changed while settling; planning the touch again")
        let again = try planTouch(element, timeoutMs: remaining, reserveMs: reserveMs)
        forgetTouchIfKeyboardWent()
        return again
    }

    /// A keyboard the keyboard-first step gave up on can still leave before
    /// the touch (a slow app, a step cut short): then the touch did not close
    /// it. Judged on the snapshot the touch was planned on, so it costs none.
    private func forgetTouchIfKeyboardWent() {
        guard keyboardFirstGate.touchPending, let last = snapshotFinder.lastSnapshotTaken() else { return }
        let planner = KeyboardDismissPlanner(
            snapshot: last, screenSize: screenSize(of: last), device: ActionExecutor.currentDeviceTurn()
        )
        if planner.keyboardRegion == nil { keyboardFirstGate.forgetTouch() }
    }

    /// Wait for the app's UIKit animations (a view controller presentation or
    /// dismissal, any UIView animation) to end, at most
    /// `AnimationsIdle.maxWaitSeconds` and never past the daemon's read
    /// deadline (less `reserveMs` for a long press's hold). Returns at once
    /// when nothing animates, or when XCTest can't be asked.
    private func waitForAnimationsIdle(reserveMs: Int64) {
        guard let request = AnimationsIdle.request(for: app) else { return }
        let deadline = AnimationsIdle.deadline(
            now: Date(),
            readDeadline: commandReadDeadline,
            reserveSeconds: Double(max(0, reserveMs)) / 1000
        )
        if AnimationsIdle.wait(deadline: deadline, request: request) == .timedOut {
            NSLog("[TapsmithCommand] app still animating at the wait's deadline; touching anyway")
        }
    }

    /// Wait for the planned touch's target to stop changing on screen
    /// (`TouchSettle`). Bounded by `TouchSettle.maxWaitSeconds` and by the
    /// daemon's read deadline (less `reserveMs` for a long press's hold); a
    /// target that never settles is touched at the bound.
    @discardableResult
    private func settleBeforeTouch(_ plan: TouchPlan, reserveMs: Int64 = 0) -> TouchSettle.Outcome {
        let deadline = TouchSettle.deadline(
            now: Date(),
            readDeadline: commandReadDeadline,
            reserveSeconds: Double(max(0, reserveMs)) / 1000
        )
        switch plan {
        case .hittableElement(let xcElem):
            return actionExecutor.waitUntilSettled(xcElem, deadline: deadline)
        case .point(_, let visible, _):
            // The plan's rect is in the app's interface space, as the
            // snapshot it was made from shows it; the screenshots read the
            // device's native portrait space. When the way the screen is
            // turned can't be told (a wide window on a device lying flat),
            // every place the target could be is watched (`TouchSpace`).
            return actionExecutor.waitUntilSettled(region: plannedTouchSpace().settleRect(visible), deadline: deadline)
        case .offScreen:
            return .unreadable
        }
    }

    /// `waitForIdle`: wait until the screen holds still, a quarter of a
    /// second at most (`IdleSettle`).
    private func waitForScreenIdle(timeoutMs: Int64) {
        let deadline = IdleSettle.deadline(now: Date(), timeoutMs: timeoutMs, readDeadline: commandReadDeadline)
        // Only a screen size already cached: reading it afresh queries the
        // app's window, which can wait on the app.
        if let region = IdleSettle.screenRegion(actionExecutor.cachedScreenSize) { idleRegion = region }
        guard let region = idleRegion else {
            IdleSettle.sleepUntil(deadline, now: Date.init, sleep: Thread.sleep(forTimeInterval:))
            return
        }
        IdleSettle.wait(
            deadline: deadline,
            now: Date.init,
            sleep: Thread.sleep(forTimeInterval:),
            sample: { RegionScreenshot.captureData(region, of: XCUIScreen.main, with: RegionScreenshot.settleJPEGAPI) }
        )
    }

    private func refuseIfLate(_ clock: TouchPlanClock) throws {
        guard clock.isTooLateToAct(at: Date()) else { return }
        throw AgentError.actionFailed(
            "Ran out of time checking whether the element is covered: the daemon would give up before the touch finished, so not touching it"
        )
    }

    /// What the UI tree says about touching the element, and how long a tap
    /// on it holds its touch (`TapTiming`, by its type and what it sits in:
    /// an alert, a segmented control…). nil when no tree could be read.
    ///
    /// Where the system status bar is (a SpringBoard snapshot) is read on
    /// every pass, but only for a target it can be over (`statusBarGate`).
    private func occlusionVerdict(
        for element: ElementInfo,
        xcElem: XCUIElement?,
        isHittable: Bool
    ) -> (verdict: OcclusionAnalyzer.Verdict, hold: TimeInterval)? {
        let target = occlusionTarget(for: element, xcElem: xcElem)
        let screenSize = snapshotFinder.screenSize
        // takeSnapshot retries a transiently failing or empty snapshot.
        guard let appSnapshot = try? snapshotFinder.takeSnapshot() else { return nil }
        plannedScreenSize = self.screenSize(of: appSnapshot)
        let analyzer = OcclusionAnalyzer(snapshot: appSnapshot, screenSize: screenSize, device: ActionExecutor.currentDeviceTurn())
        let hold = TapTiming.hold(for: target.elementType, within: analyzer.ancestorTypes(of: target))
        var bar: CGRect?
        if statusBarGate.mayCover(target.frame, screen: analyzer.screen) {
            bar = systemStatusBarRegion(screen: self.screenSize(of: appSnapshot), purpose: "tap")
            statusBarGate.learn(bar, screen: analyzer.screen)
        }
        // A target identified from what was cached (its live read was another
        // element's, or none) is judged by the tree alone: the live element's
        // hit test was not this element's (PILOT-952).
        return (analyzer.analyze(target, isHittable: target.isLive && isHittable, statusBar: bar), hold)
    }

    /// The element as the occlusion analyzer identifies it: read live, or from
    /// what was cached when it was found.
    private func occlusionTarget(for element: ElementInfo, xcElem: XCUIElement?) -> OcclusionAnalyzer.Target {
        let target: OcclusionAnalyzer.Target
        // A row's element bound by its place among others is read again
        // here, and the table can have reused its cells since getElement
        // checked it: plan on this read only if it is still where the match
        // was found (RowBinding, PILOT-952). Nor on a read its own query
        // could not have returned: the element changed while XCTest read it
        // (React Native relabelling a reused view as the element that
        // replaced it), and touching it would touch the replacement
        // (LiveQueryPin, PILOT-1065).
        if let snap = try? xcElem?.snapshot(),
           snapshotFinder.isFoundElement(
               element.elementId, liveFrame: snap.frame, liveLabel: snap.label, liveIdentifier: snap.identifier,
               livePlaceholder: snap.placeholderValue ?? ""
           ) {
            target = .init(frame: snap.frame, elementType: snap.elementType, label: snap.label, identifier: snap.identifier)
        } else {
            // The live element can't be read (it unmounted, or an iOS 26 live
            // query that fails for an element still on screen): identify it
            // by what was cached when it was found. If that no longer matches
            // anything, the analyzer reports it gone.
            let b = element.bounds
            let frame = snapshotFinder.getBounds(element.elementId)
                ?? CGRect(x: b.left, y: b.top, width: b.width, height: b.height)
            let identity = snapshotFinder.getIdentity(element.elementId)
            target = .init(
                frame: frame,
                elementType: identity?.elementType,
                label: identity?.label,
                identifier: identity?.identifier,
                isLive: false
            )
        }
        return target
    }

    /// Where a pinch's fingers go on `element`: inside the part of it that is
    /// on screen and not clipped by the keyboard or bars, with no interactive
    /// control drawn over where either finger touches down (PILOT-825).
    /// `planTouch` checks covers only at the area's centre, so the touch-down
    /// points are checked here, waiting up to `timeoutMs` for a cover to go like a tap does.
    /// Throws ELEMENT_COVERED when one outlasts it. Without a readable UI tree
    /// nothing can be checked, so the pinch is refused rather than sent blind.
    private func planPinch(_ element: ElementInfo, scale: Double, timeoutMs: Int64, reserveMs: Int64) throws -> PinchPlan {
        let started = Date()
        while true {
            let remaining = max(0, timeoutMs - Int64(Date().timeIntervalSince(started) * 1000))
            let visible: CGRect
            switch try planSettledTouch(element, timeoutMs: remaining, reserveMs: reserveMs) {
            case .point(_, let area, _):
                visible = area
            case .hittableElement:
                throw AgentError.actionFailed(
                    "The UI hierarchy could not be read to check what covers the element, so it was not pinched"
                )
            case .offScreen:
                throw AgentError.actionFailed("Element is not on screen, so it cannot be pinched; scroll it into view first")
            }
            let plan = try ActionExecutor.pinchPlan(in: visible, scale: scale)
            let target = occlusionTarget(for: element, xcElem: try? getXCUIElement(element.elementId))
            guard let appSnapshot = try? snapshotFinder.takeSnapshot() else {
                throw AgentError.actionFailed(
                    "The UI hierarchy could not be read to check what covers the element, so it was not pinched"
                )
            }
            let analyzer = OcclusionAnalyzer(snapshot: appSnapshot, screenSize: snapshotFinder.screenSize, device: ActionExecutor.currentDeviceTurn())
            guard let cover = analyzer.interactiveCover(of: target, at: plan.touchDownPoints) else { return plan }
            let elapsedMs = Int64(Date().timeIntervalSince(started) * 1000)
            if elapsedMs + Int64(TouchPlanClock.pollSeconds * 1000) >= timeoutMs {
                throw AgentError.elementCovered(
                    coveredMessage(cover, timeoutMs: timeoutMs) + " — a pinch's fingers touch down away from the element's centre"
                )
            }
            NSLog("[TapsmithCommand] pinch on \(element.elementId) would touch \(cover); waiting")
            Thread.sleep(forTimeInterval: TouchPlanClock.pollSeconds)
        }
    }

    private func coveredMessage(_ cover: String, timeoutMs: Int64) -> String {
        var message = "Element is covered by \(cover), so a touch would land on it instead"
        if timeoutMs > 0 { message += " (still covered after waiting \(timeoutMs)ms)" }
        if cover == "the keyboard" {
            message += ". Dismiss the keyboard first (device.hideKeyboard()) or scroll the element into view."
        } else if cover == OcclusionAnalyzer.statusBarName {
            message += ". The system status bar takes touches in its band: scroll the element down out of it, or lay the screen out below the safe area."
        } else if cover.hasSuffix(OcclusionAnalyzer.plainBarSuffix) {
            message += ". Scroll it out from under the bar first (await locator.scrollIntoView(), or scroll() the list)."
        }
        return message
    }

    /// Tap a resolved element: a synthesized tap at a point the snapshot
    /// shows uncovered (PILOT-223: an unguarded coordinate tap tapped
    /// covers), held as long as the element's type needs (`TapTiming`).
    /// Not `XCUIElement.tap()`, whose hold XCTest picks: React Native cancels
    /// a held press when a scroll view beside it moves (a carousel paging
    /// itself), and XCTest's taps lost 1 in 40 there. It is only the fallback
    /// when no UI tree can be read to plan a point.
    ///
    /// `beforeTouch` runs once the touch is planned and settled, just before
    /// it is made (when the screen is as the touch will find it).
    /// `scrollsIntoView`: an element that is off screen is tapped through
    /// `XCUIElement.tap()`, which scrolls it into view first, rather than
    /// refused (selectOption's trigger, which `XCUIElement.tap()` opened
    /// before taps were planned). Returns how far that scroll moved the
    /// element (zero when it did not scroll), so what `beforeTouch` read can
    /// be moved with it.
    @discardableResult
    private func tapResolvedElement(
        _ element: ElementInfo,
        timeoutMs: Int64,
        scrollsIntoView: Bool = false,
        beforeTouch: (() -> Void)? = nil
    ) throws -> CGVector {
        // Surface a stale id up front (the SDK's re-resolve retry keys on the
        // "gone stale" message) — but only once nothing else can tap: the
        // bounds-cache recovery path in resolveElement hands us ids with no
        // live query that the coordinate fallback can still tap.
        var staleError: Error?
        do { _ = try getXCUIElement(element.elementId) } catch { staleError = error }

        // A SwiftUI Toggle only flips from its knob: touch that (PILOT-790).
        let element = switchKnob(of: element) ?? element
        putKeyboardAwayIfItWouldEatTheTouch(element)
        switch try planSettledTouch(element, timeoutMs: timeoutMs) {
        case .hittableElement(let xcElem):
            beforeTouch?()
            xcElem.tap()
        case .point(let point, _, let hold):
            beforeTouch?()
            actionExecutor.tap(at: point, in: plannedTouchSpace(), hold: hold)
        case .offScreen:
            if scrollsIntoView, staleError == nil, let xcElem = try? getXCUIElement(element.elementId), xcElem.exists {
                let before = xcElem.frame
                beforeTouch?()
                xcElem.tap()
                guard let after = try? xcElem.snapshot().frame else { return .zero }
                return CGVector(dx: after.minX - before.minX, dy: after.minY - before.minY)
            }
            // An id with the bounds it was found at but no live element is
            // one found that way by design (a row's accessory indicator,
            // PILOT-895, or a getByLabel match): off screen, not stale.
            let foundWithoutLiveElement = snapshotFinder.getBounds(element.elementId) != nil
            throw (foundWithoutLiveElement ? nil : staleError)
                ?? AgentError.actionFailed("Element is not hittable (may be off-screen or hidden)")
        }
        return .zero
    }

    /// The knob of a SwiftUI Toggle, as an element of its own, when `element`
    /// is a switch that held one when it was found (NonAppElements
    /// .isSwitchPart, PILOT-790): a Form Toggle ignores a touch on the rest of
    /// its row, where `XCUIElement.tap()` lands (the row's centre). Its touch
    /// is then planned like any other, covers and all. nil for a UISwitch,
    /// which holds no switch, and for any other element.
    ///
    /// The knob is the switch inside the live Toggle. A Toggle found by a
    /// locator that keeps no live element (`getByLabel`) is found again as
    /// the switch with its label and identifier still at the frame it was
    /// found at. One that moved or went away gets no knob, so the touch is
    /// planned on it as found and reported stale (`planTouch`) rather than
    /// sent to another Toggle that took its place.
    ///
    /// **Cost**, for such a Toggle only: a query for the knob and one
    /// snapshot of it; without a live Toggle, first a snapshot of each switch
    /// carrying its label until the one at its frame.
    private func switchKnob(of element: ElementInfo) -> ElementInfo? {
        guard let identity = snapshotFinder.getIdentity(element.elementId), identity.holdsSwitchPart,
              let toggle = liveToggle(of: element, identity: identity) else { return nil }
        let switchTypes = [XCUIElement.ElementType.switch, .toggle].map { NSNumber(value: $0.rawValue) }
        let knob = toggle.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType IN %@", switchTypes))
            .firstMatch
        guard let snap = try? knob.snapshot(), Self.isUsable(snap.frame) else { return nil }
        return snapshotFinder.cachePart(knob, of: element, frame: snap.frame, elementType: snap.elementType)
    }

    /// The live Toggle `element` was found as: its own live element, or else
    /// the switch with the label and identifier it was found with, at the
    /// frame it was found at.
    private func liveToggle(of element: ElementInfo, identity: SnapshotElementFinder.CachedIdentity) -> XCUIElement? {
        if let live = try? getXCUIElement(element.elementId), live.exists { return live }
        guard let found = snapshotFinder.getBounds(element.elementId) else { return nil }
        var predicates = [
            NSPredicate(format: "elementType == %@", NSNumber(value: identity.elementType.rawValue)),
            NSPredicate(format: "label == %@", identity.label),
        ]
        if !identity.identifier.isEmpty {
            predicates.append(NSPredicate(format: "identifier == %@", identity.identifier))
        }
        let candidates = app.descendants(matching: .any)
            .matching(NSCompoundPredicate(andPredicateWithSubpredicates: predicates))
        for candidate in candidates.allElementsBoundByIndex {
            if let snap = try? candidate.snapshot(), OcclusionAnalyzer.framesMatch(snap.frame, found) {
                return candidate
            }
        }
        return nil
    }

    /// A frame that can be turned into whole-point bounds (Int of a null or
    /// infinite rect's origin is a fatal error).
    private static func isUsable(_ frame: CGRect) -> Bool {
        !frame.isNull && !frame.isInfinite && frame.width > 0 && frame.height > 0
            && abs(frame.origin.x) < 100_000 && abs(frame.origin.y) < 100_000
    }

    /// Double-tap a resolved element. Prefer coordinate synthesis: it encodes
    /// both taps in one event record with precise offsets, so the inter-tap
    /// gap cannot be stretched past the app's double-tap window by CI load.
    /// XCUIElement.doubleTap() (whose two taps are subject to scheduling
    /// jitter) is the fallback when no part of the element is on screen.
    private func doubleTapResolvedElement(_ element: ElementInfo, intervalMs: Int, timeoutMs: Int64) throws {
        // An evicted id needs no up-front lookup to raise "stale": with no
        // live query and nothing cached to recognise it by, planTouch reports
        // it gone. Ids that never had a query (placeholder, className, …)
        // still take the coordinate path.
        putKeyboardAwayIfItWouldEatTheTouch(element)
        switch try planSettledTouch(element, timeoutMs: timeoutMs) {
        case .point(let point, _, let hold):
            actionExecutor.doubleTap(at: point, in: plannedTouchSpace(), intervalMs: intervalMs, hold: hold)
        case .hittableElement, .offScreen:
            try actionExecutor.doubleTap(try getXCUIElement(element.elementId))
        }
    }

    /// Where a focusing tap (type, clear, focus) may land. Those taps land at
    /// a coordinate, so like the gestures they wait out a cover and then
    /// throw ELEMENT_COVERED rather than focus-tapping the keyboard (a stray
    /// key into the field that has focus) or an overlay.
    private enum FocusTarget: Equatable {
        /// Tap inside this uncovered part of the element.
        case area(CGRect)
        /// Tap through the XCUIElement: hittable with no tree to pick a point
        /// from, or off screen — its hittability guard refuses the latter
        /// (the find-time bounds could be anything by now).
        case element
    }

    /// `focusTarget` for a field that may already have focus. One immediate
    /// check first: when a focusing tap can land, the field gets it (it puts
    /// the caret at the end). When it cannot — typically the field is behind
    /// the keyboard it raised — and a live query confirms the field is the
    /// focused input, nil: input already goes to it. Otherwise wait out the
    /// cover as usual. Only the live query decides: `isFocused` can come from
    /// a stale hint after the app moved focus itself (skipping the tap then
    /// would type into another field), or be absent altogether (an id served
    /// from the bounds cache).
    private func focusTargetUnlessFocused(_ element: ElementInfo, timeoutMs: Int64) throws -> FocusTarget? {
        do {
            return try focusTarget(element, timeoutMs: 0)
        } catch {
            if isLiveFocused(element) { return nil }
            guard timeoutMs > 0 else { throw error }
            return try focusTarget(element, timeoutMs: timeoutMs)
        }
    }

    private func isLiveFocused(_ element: ElementInfo) -> Bool {
        guard let live = snapshotFinder.liveFocusedTextInputFrame() else { return false }
        let b = element.bounds
        let frame = CGRect(x: b.left, y: b.top, width: b.width, height: b.height)
        // Bounds are integer-truncated.
        return OcclusionAnalyzer.framesMatch(live, frame, tolerance: 1.5)
    }

    private func focusTarget(_ element: ElementInfo, timeoutMs: Int64) throws -> FocusTarget {
        switch try planTouch(element, timeoutMs: timeoutMs) {
        case .point(_, let visible, _):
            return .area(visible)
        case .hittableElement, .offScreen:
            return .element
        }
    }

    /// Leave a field clearText emptied with the keyboard focus, as it is now
    /// (the first focusing tap can have moved it): tapped again only when it
    /// no longer has the focus. Best effort.
    private func refocusUnlessFocused(_ element: ElementInfo) {
        if isLiveFocused(element) { return }
        try? refocusForTyping(element, settleTime: 0.1)
    }

    /// Refocus a field mid-command (a typeText retry, clearText's refocuses),
    /// planned against the element as it is now: the first focusing tap can
    /// have moved it (a KeyboardAvoidingView lifting it above the keyboard),
    /// so an area captured before that tap would now be under the keyboard.
    /// One check, no waiting — a covered field throws ELEMENT_COVERED and an
    /// off-screen one refuses, never a blind tap.
    private func refocusForTyping(_ element: ElementInfo, settleTime: TimeInterval) throws {
        let plan: TouchPlan
        do {
            plan = try planTouch(element, timeoutMs: 0)
        } catch {
            // Still the focused input (typically behind the keyboard it
            // raised): input reaches it without a tap.
            if isLiveFocused(element) { return }
            throw error
        }
        switch plan {
        case .point(_, let visible, _):
            try focusElementForTyping(element, settleTime: settleTime, within: visible)
        case .hittableElement:
            try focusElementForTyping(element, settleTime: settleTime, within: nil)
        case .offScreen:
            throw AgentError.actionFailed("Element is not hittable — cannot refocus it")
        }
    }

    /// Tap inside a text input, biased toward the trailing edge so refocusing
    /// during retries keeps the insertion point at the end of the current
    /// value instead of moving it into the middle of existing text, inside
    /// `area` (the element's uncovered part, from `focusTarget`). Without an
    /// area, XCUITest taps the element itself (refused when unhittable).
    ///
    /// The tap is checked (PILOT-829): when no text input took focus from it,
    /// points further in are tried, and a field that still has no focus
    /// fails the command instead of typing into nothing (`TypingFocus`).
    private func focusElementForTyping(
        _ element: ElementInfo,
        settleTime: TimeInterval,
        within area: CGRect?
    ) throws {
        keyboardFirstGate.arm()
        let target = TypingFocus.Input(
            frame: CGRect(
                x: element.bounds.left, y: element.bounds.top,
                width: element.bounds.width, height: element.bounds.height
            ),
            className: element.className,
            identifier: element.resourceId ?? "",
            placeholder: element.hint ?? ""
        )
        let focusedBefore = snapshotFinder.liveFocusedTypingInput()
        // A further tap on a field that did take focus moves its caret, so
        // each tap gets at least this long to report focus, whatever the
        // caller's settle time.
        let focusWait = max(settleTime, 0.5)
        var tried: [CGPoint] = []
        if let area {
            let first = TypingFocus.trailingPoint(in: area)
            tapToFocus(element, at: first)
            tried.append(first)
            if waitForTypingFocus(target, tappedAt: first, focusedBefore: focusedBefore,
                                  maxWait: focusWait, settleTime: settleTime) { return }
            // Planned again, one check and no waiting: the first tap can have
            // moved the field or raised a keyboard over its old spot.
            let plan = try? planTouch(element, timeoutMs: 0)
            var fallbacks: [CGPoint] = []
            if case .point(_, let visible, _)? = plan {
                fallbacks = TypingFocus.fallbackPoints(in: visible, after: first)
            }
            for point in fallbacks + [nil] {
                let last = tried[tried.count - 1]
                NSLog("[typeText] focus tap at \(Self.describe(last)) did not focus the field")
                // Focus may have been reported since the last check.
                if typingFocusVerdict(target, tappedAt: last, focusedBefore: focusedBefore) == .focused {
                    waitForKeyboardAppearance(maxWait: settleTime)
                    return
                }
                guard let point else { break }
                tapToFocus(element, at: point)
                tried.append(point)
                if waitForTypingFocus(target, tappedAt: point, focusedBefore: focusedBefore,
                                      maxWait: focusWait, settleTime: settleTime) { return }
            }
        } else {
            let xcElem = try getXCUIElement(element.elementId)
            guard xcElem.isHittable else {
                throw AgentError.actionFailed("Element is not hittable — cannot type text")
            }
            xcElem.tap()
            snapshotFinder.recordFocusedTextInputHint(element)
            if waitForTypingFocus(target, tappedAt: nil, focusedBefore: focusedBefore,
                                  maxWait: focusWait, settleTime: settleTime) { return }
        }
        // The taps recorded the field as focused; it is not.
        snapshotFinder.clearFocusedTextInputHint()
        let at = tried.isEmpty ? "the element" : tried.map(Self.describe).joined(separator: ", ")
        throw notFocusedError(tried: at)
    }

    private func tapToFocus(_ element: ElementInfo, at point: CGPoint) {
        actionExecutor.tap(at: point, in: plannedTouchSpace(), hold: tapHold(on: element))
        snapshotFinder.recordFocusedTextInputHint(element)
    }

    /// The hold for a tap on `element` planned without a UI tree read (a
    /// focusing tap): by the type it was found with, unknown when that was not
    /// kept.
    private func tapHold(on element: ElementInfo) -> TimeInterval {
        TapTiming.hold(for: snapshotFinder.getIdentity(element.elementId)?.elementType)
    }

    private static func describe(_ point: CGPoint) -> String {
        "(\(Int(point.x.rounded())), \(Int(point.y.rounded())))"
    }

    /// Names a SpringBoard alert when one is up: it takes the focusing taps,
    /// and is the likelier cause than the field.
    private func notFocusedError(tried: String) -> AgentError {
        let message = "Tapping the field at \(tried) did not give it keyboard focus, so nothing was typed. "
        if let alert = readSpringBoardAlert() {
            return .actionFailed(message + alert.coveringSentence)
        }
        return .actionFailed(
            message + "The field may not accept text input there, or may not be editable."
        )
    }

    /// Wait, up to `maxWait`, for a focusing tap on `target` to take
    /// (`TypingFocus.verdict`), then for the keyboard until `settleTime`
    /// after the tap. False when it never took focus. An unverifiable result
    /// counts only if it still holds at the deadline: a keyboard can be on
    /// its way out after a tap that removed focus.
    private func waitForTypingFocus(
        _ target: TypingFocus.Input,
        tappedAt: CGPoint?,
        focusedBefore: TypingFocus.Input?,
        maxWait: TimeInterval,
        settleTime: TimeInterval
    ) -> Bool {
        let start = CFAbsoluteTimeGetCurrent()
        let deadline = start + maxWait
        while true {
            let verdict = typingFocusVerdict(target, tappedAt: tappedAt, focusedBefore: focusedBefore)
            if verdict == .focused {
                waitForKeyboardAppearance(maxWait: max(0, start + settleTime - CFAbsoluteTimeGetCurrent()))
                return true
            }
            if CFAbsoluteTimeGetCurrent() >= deadline { return verdict == .unverifiable }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    /// One check of whether `target` has keyboard focus now.
    private func typingFocusVerdict(
        _ target: TypingFocus.Input,
        tappedAt: CGPoint?,
        focusedBefore: TypingFocus.Input?
    ) -> TypingFocus.Verdict {
        let focused = snapshotFinder.liveFocusedTypingInput()
        // The keyboard only matters when no input reports focus; a tree that
        // cannot be read is no evidence the tap missed.
        let keyboard = focused == nil ? (keyboardPresence().map { $0 == .onScreen } ?? true) : false
        return TypingFocus.verdict(element: target, tappedAt: tappedAt, focusedBefore: focusedBefore,
                                   focusedAfter: focused, keyboardOnScreen: keyboard)
    }

    private func waitForKeyboardAppearance(maxWait: TimeInterval) {
        let deadline = CFAbsoluteTimeGetCurrent() + maxWait
        while CFAbsoluteTimeGetCurrent() < deadline {
            let snap = try? app.snapshot()
            let dict = snap.map { $0.dictionaryRepresentation } ?? [:]
            if hasKeyboardInSnapshot(dict) { return }
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    /// Before typing into a field that holds text, put the caret after its
    /// last character (PILOT-1653): `type()` appends, but a focusing tap puts
    /// the caret where it lands, mid-text in a value wider than the tap's
    /// distance from the field's end (or in a multi-line one). The focused
    /// input's caret is read (`liveFocusedInputCaret`); unless it is at the
    /// end, or the whole value is selected (a select-on-focus field: typing
    /// replaces it, as for a user), ⌘↓ moves it to the end of the text, and
    /// it is read again until it shows there. ⌘↓ may be sent again (a caret
    /// at the end stays there). A caret that never shows at the end fails
    /// the action before anything is typed: typing there would put the text
    /// in the middle of the field's value.
    ///
    /// A focused input that reports no selection gets ⌘↓ unchecked, and
    /// typing goes on as before. When no text input reports the keyboard
    /// focus (a focus taken on the keyboard's evidence alone), nothing is
    /// sent: ⌘↓ to whatever has it could scroll a view to its end.
    ///
    /// Stops, failing the action, when the command's read deadline comes
    /// close (`TypingCheck.moveCaretToEnd`): no ⌘↓, and no typing, once the
    /// daemon is about to stop waiting for the answer.
    ///
    /// True when the field's whole value is selected, left for typing to
    /// replace.
    @discardableResult
    private func moveCaretToEndForTyping() throws -> Bool {
        let endKey = XCUIKeyboardKey.downArrow.rawValue
        let outcome = TypingCheck.moveCaretToEnd(
            read: { snapshotFinder.liveFocusedInputCaret() },
            sendEnd: { _ = EventSynthesizer.keyPress(key: endKey, modifiers: .command) },
            now: { Date() },
            sleep: { Thread.sleep(forTimeInterval: $0) },
            readDeadline: commandReadDeadline,
            log: { NSLog("[typeText] \($0)") }
        )
        func at(_ last: NSRange?, _ length: Int) -> String {
            guard let last else { return "" }
            return " (the caret is at character \(last.location) of \(length)" +
                (last.length > 0 ? " with \(last.length) selected)" : ")")
        }
        switch outcome {
        case .noFocusedInput:
            NSLog("[typeText] no text input reports the keyboard focus: the caret is left where it is")
            return false
        case .movedUnchecked, .atEnd:
            return false
        case .wholeSelected:
            return true
        case .stuck(let last, let length):
            throw AgentError.actionFailed(
                "typeText could not move the caret to the end of the field's text, so nothing was typed: " +
                    "after ⌘↓ (\(TypingCheck.caretMoveTries) tries) it is still at character \(last.location) of \(length)" +
                    (last.length > 0 ? " with \(last.length) selected" : "") +
                    ". Typing there would put the text in the middle of the field's value; use clearAndType() to replace it"
            )
        case .outOfTime(let last, let length):
            throw AgentError.actionFailed(
                "typeText ran out of time moving the caret to the end of the field's text, so nothing was typed" +
                    at(last, length)
            )
        }
    }

    /// Type `text` with a typing delay, checking that it arrives
    /// (PILOT-1012; the rules are in `TypingCheck`). The first key goes
    /// alone and is waited for: a field just focused can drop keys while the
    /// keyboard reacts to the first one (a slow CI simulator turned "test"
    /// into "tet"). The rest goes as one burst of key events at the delay's
    /// rate, and the field is read back once it holds the text, or holds
    /// still short of it. A field showing the keys short or out of order (a
    /// React Native controlled input falling behind) is emptied and typed
    /// again a key at a time, each waited for; one showing something the
    /// keys cannot have produced fails the action.
    private func typeTextChecked(
        _ text: String,
        selectorParams: [String: Any],
        initialElement: ElementInfo,
        delayMs: Int
    ) throws {
        let secure = initialElement.className == "XCUIElementTypeSecureTextField"
        let plan = TypingCheck.plan(text, multiline: initialElement.className == "XCUIElementTypeTextView")
        var before = initialElement.text ?? ""
        if let first = plan.keys.first {
            // From the first key on, part of the text can be in the field: no
            // error may read as a stale element (`TypingCheck.notStale`).
            do {
                let field: ElementInfo
                (field, before) = try typeFirstKey(
                    String(first), before: before, secure: secure, selectorParams: selectorParams
                )
                let rest = String(plan.keys.dropFirst())
                // Wait out the delay before the focus check: an app can move
                // the focus on a while after the key shows (a React Native
                // field moves it from its JavaScript change handler), and
                // the next key goes no sooner anyway.
                let firstShownAt = Date()
                if !rest.isEmpty {
                    Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(
                        lastSentAt: firstShownAt, delayMs: delayMs, now: Date()
                    ))
                }
                if !rest.isEmpty, focusMovedOn(from: field) {
                    // A field that moves the focus on by itself (one box per
                    // digit): keys sent while the focus moves are lost, and
                    // the text ends up spread over several fields.
                    NSLog("[typeText] the focus moved on after the first key: typing the rest a key at a time")
                    try typeFollowingFocus(rest, from: field, before: before, typedBefore: String(first),
                                           delayMs: delayMs, lastSentAt: firstShownAt)
                } else {
                    if !rest.isEmpty && !sendRest(rest, delayMs: delayMs, lastSentAt: firstShownAt) {
                        NSLog("[typeText] the burst of \(rest.count) key(s) could not be synthesized")
                    }
                    try checkTyped(plan.keys, before: before, secure: secure, delayMs: delayMs,
                                   selectorParams: selectorParams)
                }
            } catch let error as AgentError where TypingCheck.readsAsStale(error.message) {
                throw AgentError.actionFailed(TypingCheck.notStale(error.message))
            }
        }
        // Return submits a single-line field, which then usually gives up
        // focus: nothing after it reaches the field, so nothing is checked.
        if plan.submit {
            if !actionExecutor.typeViaEventSynthesizer("\n") {
                throw AgentError.actionFailed("typeText failed to synthesize Return key")
            }
            Thread.sleep(forTimeInterval: max(0.05, TimeInterval(delayMs) / 1000.0))
        }
    }

    /// With no typing delay, read the field back once after typing and,
    /// when keys were lost or came out of order (an iPad field just focused
    /// lost the second key while its keyboard came up, PILOT-1281; a React
    /// Native field re-rendering on its first character moved a key to the
    /// end, PILOT-1545) and the field still has the focus, empty it
    /// (`emptyField`) and type the text again, then read it back: up to
    /// `TypingCheck.retypeTries` times, the first as a typing delay types (the
    /// first key alone and waited for, then the rest as one burst of key
    /// events: a key at a time costs about 0.3 s a key), the last a key at a
    /// time, each waited for. A
    /// retype that ends where the first typing did is the field's own doing
    /// (it filters a key out) and is left as it is. Anything else the field
    /// shows is left as it is, as unchecked typing always left it: a field
    /// can format, filter or limit what is typed, and the app can move the
    /// focus on or remove the field. Fails only once the field was changed
    /// for the repair: when it cannot be emptied, or the text does not go in.
    ///
    /// `afterBurst`: the rest went as a burst of key events (PILOT-1641).
    /// The field is read back once it holds still, however long a slow app
    /// takes to catch up (`readBackUntilStill`). A field that moves the focus
    /// on only after the check that follows the first key (its app is slow
    /// to, a React Native code box moving it from its change handler) shows
    /// keys short, the rest gone to the next fields or lost between them:
    /// given `TypingCheck.focusHandOffWait` for the focus to move, the text
    /// is typed again following the focus, emptying each field it reaches,
    /// and read back across them, as a typing delay does (`checkTyped`).
    private func repairDroppedKeys(_ text: String, selectorParams: [String: Any], afterBurst: Bool = false) throws {
        guard let shown = try readBackUntilStill(text, selectorParams: selectorParams, afterBurst: afterBurst)
        else { return }
        if afterBurst, TypingCheck.read(shown, before: "", typed: text, secure: false) == .short,
           let target = try? resolveElement(selectorParams), !target.className.isEmpty,
           focusMovesOn(from: target, within: TypingCheck.focusHandOffWait) {
            NSLog("[typeText] the focus moved on during the burst: typing it again following the focus")
            do {
                try refocusForTyping(target, settleTime: 0.25)
            } catch let error as AgentError {
                throw AgentError.actionFailed("typeText could not refocus the field to type into it again (\(error.type))")
            }
            try typeFollowingFocus(text, from: target, before: "", typedBefore: "", clearing: true,
                                   delayMs: 0, lastSentAt: nil)
            return
        }
        guard TypingCheck.repairs(TypingCheck.read(shown, before: "", typed: text, secure: false),
                                  shown: shown, before: "", typed: text),
              let field = try? resolveElement(selectorParams), !field.className.isEmpty, isLiveFocused(field)
        else { return }
        let first = TypingCheck.describe(shown, secure: false)
        var tries = 0
        while true {
            tries += 1
            NSLog("[typeText] the field shows \(first) after typing: typing it again (try \(tries): \(tries < TypingCheck.retypeTries ? "the first key alone, then the rest" : "a key at a time"))")
            // The field was read focused, showing `shown`, just before the
            // first try.
            let emptied = emptyField(selectorParams, secure: false, focusedShowing: tries == 1 ? shown : nil)
            guard case .empty = emptied else {
                throw AgentError.actionFailed(
                    "typeText: the field showed \(first) after typing, and could not be emptied to type it again: " +
                        emptied.describe(secure: false)
                )
            }
            if tries < TypingCheck.retypeTries, let key = text.first {
                // As a typing delay types: the first key alone, waited for,
                // then the rest as one burst of key events.
                try typeLenientFirstKey(String(key), selectorParams: selectorParams)
                _ = EventSynthesizer.typeKeys(String(text.dropFirst()), charactersPerSecond: TypingCheck.maxCharactersPerSecond)
            } else {
                try typeKeyByKey(text, secure: false, delayMs: 0, selectorParams: selectorParams)
            }
            let (_, now) = try waitForTyped(text, before: "", secure: false, selectorParams: selectorParams,
                                            within: TypingCheck.keyWait + TypingCheck.stillWait)
            switch TypingCheck.afterRetype(now, typed: text, firstShown: shown, tries: tries) {
            case .done:
                return
            case .leave:
                NSLog("[typeText] typed again, the field shows \(first) again: it filters what is typed; leaving it")
                return
            case .again where TypingCheck.hasTimeLeft(now: Date(), readDeadline: commandReadDeadline):
                continue
            case .again, .fail:
                throw AgentError.actionFailed(
                    "typeText: the field shows \(TypingCheck.describe(now, secure: false)), not " +
                        "\(TypingCheck.describe(text, secure: false)), after typing it \(tries + 1) time(s) " +
                        "(first it showed \(first))"
                )
            }
        }
    }

    private enum FieldRead {
        case text(String)
        /// No element matched: the field is gone.
        case gone
        /// The read failed (a snapshot error) or knows the field only by the
        /// bounds it had.
        case unreadable
    }

    private func readField(_ selectorParams: [String: Any]) -> FieldRead {
        do {
            let field = try resolveElement(selectorParams)
            return field.className.isEmpty ? .unreadable : .text(field.text ?? "")
        } catch AgentError.elementNotFound(let message) where message.hasPrefix("No element found matching") {
            return .gone
        } catch {
            return .unreadable
        }
    }

    /// Read the field until it shows `text`, shows a character never typed
    /// (it formats what is typed: nothing to repair), or holds the same value
    /// for `TypingCheck.stillWait`. Nil when it cannot be read, or is still
    /// changing when `TypingCheck.burstWait` ends (keys still arriving).
    /// After a burst of key events (`afterBurst`), which a slow app can take
    /// a while to catch up on (as long as the text is long), it reads on
    /// while the field keeps changing, up to the command's read deadline
    /// (`TypingCheck.settleDeadline`): a field still changing then fails the
    /// action rather than pass unchecked; one that has not changed since the
    /// first read is taken as it is.
    private func readBackUntilStill(_ text: String, selectorParams: [String: Any],
                                    afterBurst: Bool = false) throws -> String? {
        let start = Date()
        let deadline = afterBurst
            ? TypingCheck.settleDeadline(now: start, readDeadline: commandReadDeadline)
            : start.addingTimeInterval(TypingCheck.burstWait)
        var last: String?
        var since = start
        var changed = false
        while true {
            let shown: String
            switch readField(selectorParams) {
            case .text(let value):
                shown = value
            case .gone:
                return nil
            case .unreadable:
                // One read can fail (a snapshot mid-animation): read again.
                if Date() >= deadline { return nil }
                Thread.sleep(forTimeInterval: 0.05)
                continue
            }
            if shown == text || TypingCheck.read(shown, before: "", typed: text, secure: false) == .changed {
                return shown
            }
            if shown != last {
                changed = changed || last != nil
                last = shown
                since = Date()
            } else if Date().timeIntervalSince(since) >= TypingCheck.stillWait {
                return shown
            }
            if Date() >= deadline {
                guard afterBurst else { return nil }
                guard changed else { return shown }
                throw AgentError.actionFailed(
                    "typeText: the field was still changing \(Int(Date().timeIntervalSince(start).rounded())) s " +
                        "after the keys went in, when the action's time ran out " +
                        "(it showed \(TypingCheck.describe(shown, secure: false)))"
                )
            }
            Thread.sleep(forTimeInterval: 0.02)
        }
    }

    /// How emptying a field ended (`emptyField`).
    private enum Emptied {
        case empty
        /// It still shows this after the last round (an unreadable field: nil).
        case left(String?)
        /// It lost the keyboard focus and could not be given it back.
        case lostFocus(String?)
        /// No element matches any more.
        case gone
        /// It read empty, but did not stay empty.
        case unsettled

        /// What the field was left showing, for an error: "it still shows …".
        func describe(secure: Bool) -> String {
            switch self {
            case .empty: return "it is empty"
            case .left(let value?):
                return "it still shows \(TypingCheck.describe(value, secure: secure))"
            case .left(nil): return "it could not be read"
            case .lostFocus(let value):
                return "it lost the keyboard focus" +
                    (value.map { " still showing " + TypingCheck.describe($0, secure: secure) } ?? "")
            case .gone: return "it is gone"
            case .unsettled: return "it does not stay empty (it puts its text back)"
            }
        }
    }

    /// The most deletes one emptying round sends.
    private static let deletesPerRound = 256

    /// Empty the field `selectorParams` finds, which has the keyboard focus
    /// (PILOT-1545; the rules are in `TypingCheck`): select all and delete;
    /// once it holds still, when anything is left, move the caret to the
    /// end and delete what is left; again while each round leaves fewer
    /// characters, up to `TypingCheck.emptyBudget` and the command's read
    /// deadline. A field that lost the focus is focused again first.
    /// Typing's repairs and clearText share it. A caller that has just read
    /// the field focused, showing `shows`, saves the first round's reads.
    private func emptyField(_ selectorParams: [String: Any], secure: Bool, focusedShowing shows: String? = nil) -> Emptied {
        let deadline = TypingCheck.deadline(now: Date(), budget: TypingCheck.emptyBudget, readDeadline: commandReadDeadline)
        var emptying = TypingCheck.Emptying()
        var left: String?
        // After a round's keys, read the field until it holds still: what it
        // shows then, or the last value read at the round's end. `from` is
        // what it showed before the keys: still showing that, it may not
        // have taken them yet.
        // An empty read at the round's end still gets its whole hold (it fits
        // in `TypingCheck.readDeadlineMargin`); an empty value that has not
        // held is returned as unsettled, never taken for emptied.
        func settle(from: String?) -> (read: FieldRead, settled: Bool) {
            let roundEnd = min(deadline, Date(timeIntervalSinceNow: TypingCheck.emptyRoundWait))
            let emptyEnd = roundEnd.addingTimeInterval(TypingCheck.emptyHoldWait)
            var watch = TypingCheck.StillWatch(unchanged: from)
            var last: FieldRead = .unreadable
            while true {
                let read = readField(selectorParams)
                switch read {
                case .gone:
                    return (.gone, true)
                case .unreadable:
                    break
                case .text(let value):
                    last = read
                    if watch.settled(value, at: Date()) { return (read, true) }
                }
                let now = Date()
                if now >= roundEnd {
                    guard case .text("") = last, now < emptyEnd else { return (last, false) }
                }
                Thread.sleep(forTimeInterval: 0.02)
            }
        }
        var known = shows
        while true {
            let from: String?
            if let shown = known {
                from = shown
                known = nil
            } else {
                guard let field = try? resolveElement(selectorParams) else { return .gone }
                from = field.className.isEmpty ? nil : field.text ?? ""
                // A field just tapped can take a moment to report the focus:
                // a second tap on it would select a word.
                let focusBy = Date(timeIntervalSinceNow: 0.5)
                var focused = isLiveFocused(field)
                while !focused, Date() < focusBy {
                    Thread.sleep(forTimeInterval: 0.05)
                    focused = isLiveFocused(field)
                }
                if !focused {
                    do {
                        try refocusForTyping(field, settleTime: 0.2)
                    } catch {
                        return .lostFocus(left)
                    }
                    guard let now = try? resolveElement(selectorParams), isLiveFocused(now) else { return .lostFocus(left) }
                }
            }
            // ⌘A and delete: the whole value in one key when the field takes
            // select-all, else the character before the caret.
            _ = EventSynthesizer.keyPress(key: "a", modifiers: .command)
            _ = EventSynthesizer.typeKeys("\u{8}", charactersPerSecond: TypingCheck.maxCharactersPerSecond)
            var (read, settled) = settle(from: from)
            if case .text(let value) = read, !value.isEmpty, Date() < deadline {
                // Something is left: the field does not take select-all, or
                // its caret is mid-text (a focusing tap puts it at the
                // nearest word end), so deletes from the caret stop short.
                // ⌘↓ puts the caret at the end of the text.
                _ = EventSynthesizer.keyPress(key: XCUIKeyboardKey.downArrow.rawValue, modifiers: .command)
                // Only as many deletes as the time left lets go out at the
                // key rate, less a second for the read-back after them.
                let fitting = Int(max(0, deadline.timeIntervalSinceNow - 1) * Double(TypingCheck.maxCharactersPerSecond))
                let batch = min(value.count, Self.deletesPerRound, fitting)
                if batch > 0 {
                    _ = EventSynthesizer.typeKeys(
                        String(repeating: "\u{8}", count: batch),
                        charactersPerSecond: TypingCheck.maxCharactersPerSecond
                    )
                }
                (read, settled) = settle(from: value)
            }
            switch read {
            case .gone:
                return .gone
            case .unreadable:
                left = nil
            case .text(let value):
                left = value
            }
            if left?.isEmpty == true, !settled {
                // Empty, but not for long enough to count (it put a value
                // back, or flickers): no progress this round.
                NSLog("[emptyField] the field read empty but did not stay empty")
                if case .stuck = emptying.after(left: Int.max) { return .unsettled }
                if Date() < deadline { continue }
                return .unsettled
            }
            switch emptying.after(left: left?.count ?? Int.max) {
            case .done:
                return .empty
            case .again where Date() < deadline:
                NSLog("[emptyField] the field still shows \(TypingCheck.describe(left ?? "", secure: secure)): another round")
                continue
            case .again, .stuck:
                return .left(left)
            }
        }
    }

    /// Send the keys after the first, `delayMs` apart: one burst of key
    /// events, or, for a delay over a second, a key at a time
    /// (`TypingCheck.burstsAtOnce`).
    /// The delay counts from `lastSentAt` (when the first key showed).
    private func sendRest(_ keys: String, delayMs: Int, lastSentAt: Date) -> Bool {
        var lastSentAt = lastSentAt
        if TypingCheck.burstsAtOnce(delayMs: delayMs) {
            Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(lastSentAt: lastSentAt, delayMs: delayMs, now: Date()))
            return EventSynthesizer.typeKeys(keys, charactersPerSecond: TypingCheck.charactersPerSecond(delayMs: delayMs))
        }
        var sent = true
        for key in keys {
            Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(lastSentAt: lastSentAt, delayMs: delayMs, now: Date()))
            sent = EventSynthesizer.typeKeys(String(key), charactersPerSecond: TypingCheck.maxCharactersPerSecond) && sent
            lastSentAt = Date()
        }
        return sent
    }

    private static let firstKeyNotSynthesized = AgentError.actionFailed("typeText failed to synthesize input")
    /// The first key was not sent: the command's read deadline came close
    /// first (`typeFirstKey`).
    private static let firstKeyOutOfTime = AgentError.actionFailed(
        "typeText ran out of time before the first key went in, so nothing was typed"
    )

    /// `typeFirstKey(lenient: true)` for the no-delay paths: a field that
    /// cannot be read is left to the read-back after the rest, but a key
    /// that could not be synthesized at all fails the command, as does one
    /// never sent because the command ran out of time.
    /// The field as read once the key showed; nil when it could not be read.
    /// What the field held before the key: `before`, or nothing when the key
    /// replaced it (its text was selected).
    @discardableResult
    private func typeLenientFirstKey(
        _ key: String, before: String = "", selectorParams: [String: Any]
    ) throws -> (field: ElementInfo?, before: String) {
        do {
            let (field, base) = try typeFirstKey(key, before: before, secure: false, selectorParams: selectorParams,
                                                 lenient: true)
            return (field, base)
        } catch let error as AgentError
            where error.message == Self.firstKeyNotSynthesized.message || error.message == Self.firstKeyOutOfTime.message {
            throw error
        } catch {
            // Unreadable field: judged by the read-back.
            return (nil, before)
        }
    }

    /// With no typing delay, send the keys after the first (`rest` of
    /// `text`) as bursts of key events at `TypingCheck.maxCharactersPerSecond`
    /// (`TypingCheck.bursts`), each confirmed played before the next. A
    /// burst whose send reports failure may still have played (its
    /// confirmation timed out), so it is never sent again: the command
    /// fails, as it always did when the input could not be synthesized,
    /// unless the field shows the whole text once it holds still.
    private func sendNoDelayBurst(_ rest: String, text: String, selectorParams: [String: Any]) throws {
        var unsent = rest.count
        for burst in TypingCheck.bursts(rest) {
            // No burst once the daemon has stopped waiting for the answer:
            // a caller that took the timeout as nothing typed could type the
            // text again.
            guard TypingCheck.hasTimeLeft(now: Date(), readDeadline: commandReadDeadline) else {
                throw AgentError.actionFailed("typeText ran out of time typing with no delay, with \(unsent) key(s) still to type")
            }
            unsent -= burst.count
            if EventSynthesizer.typeKeys(burst, charactersPerSecond: TypingCheck.maxCharactersPerSecond) { continue }
            NSLog("[typeText] a burst of \(burst.count) key(s) could not be synthesized")
            guard try readBackUntilStill(text, selectorParams: selectorParams, afterBurst: true) == text else {
                throw AgentError.actionFailed("typeText failed to synthesize input")
            }
            return
        }
    }

    /// Send the first key and wait for the field to show it, sending it again
    /// (after refocusing the field) when nothing arrived.
    /// The field as read when it showed the key, and what it held before the
    /// key: `before`, or nothing when the key replaced it (a selection,
    /// `TypingCheck.replacedSelection`).
    /// `lenient` (typing with no delay, PILOT-1545): the key is sent once
    /// and waited for, and whatever the field then shows, typing goes on:
    /// the read-back after the rest judges it, and a field that formats
    /// what is typed is left to, as it always was with no delay. A send
    /// that reported failure is never sent again (it may still play): unless
    /// a readable field shows it within the wait, the command fails.
    private func typeFirstKey(
        _ key: String, before: String, secure: Bool, selectorParams: [String: Any], lenient: Bool = false
    ) throws -> (field: ElementInfo, before: String) {
        var shown = before
        var field: ElementInfo?
        var base = before
        func landed() throws -> Bool {
            let fresh = try resolveElement(selectorParams)
            field = fresh
            shown = fresh.text ?? ""
            switch TypingCheck.read(shown, before: before, typed: key, secure: secure) {
            case .complete:
                return true
            case .changed where TypingCheck.replacedSelection(shown, before: before, key: key, secure: secure):
                NSLog("[typeText] the first key replaced the field's text (it was selected): typing on as into an empty field")
                base = ""
                return true
            case .changed where lenient:
                // The field no longer shows what it held as it did: emptied
                // by the app (the typed text goes after nothing), or the key
                // went in among it (the read-back repairs the order).
                base = TypingCheck.heldAfterFirstKey(shown, before: before, key: key, secure: secure)
                return true
            case .changed where secure && shown.count < before.count:
                throw AgentError.actionFailed(
                    "typeText: the secure field dropped the \(before.count) character(s) it held as the first key " +
                        "went in (iOS empties a secure field typed into after it takes focus); use clearAndType() to replace its text"
                )
            case .changed:
                throw AgentError.actionFailed(
                    "typeText: after the first key the field shows \(TypingCheck.describe(shown, secure: secure)), " +
                        "not \(TypingCheck.describe(before + key, secure: secure)): it changed what was typed"
                )
            case .short, .scrambled:
                return false
            }
        }
        for attempt in 1...TypingCheck.firstKeyTries {
            // No key once the daemon is about to stop waiting for the answer
            // (the caret work, a refocus, can take that long): a caller that
            // took the timeout as nothing typed could type the text again.
            guard TypingCheck.hasTimeLeft(now: Date(), readDeadline: commandReadDeadline) else {
                throw Self.firstKeyOutOfTime
            }
            let sendFailed = !EventSynthesizer.typeKeys(key, charactersPerSecond: TypingCheck.maxCharactersPerSecond)
            if sendFailed { NSLog("[typeText] the first key could not be synthesized") }
            let deadline = Date(timeIntervalSinceNow: TypingCheck.firstKeyWait)
            do {
                repeat {
                    if try landed(), let field, !(lenient && sendFailed && field.className.isEmpty) { return (field, base) }
                    Thread.sleep(forTimeInterval: 0.02)
                } while Date() < deadline
            } catch where lenient && sendFailed {
                throw Self.firstKeyNotSynthesized
            }
            // Lenient (no delay): a send reported failed may still play (its
            // confirmation timed out), so it is never sent again, by any path:
            // it shows in a readable field within the wait, or the command
            // fails as it always did when the input could not be synthesized.
            if lenient, sendFailed { throw Self.firstKeyNotSynthesized }
            if lenient {
                guard let field else { throw AgentError.actionFailed("typeText could not read the field after the first key") }
                return (field, base)
            }
            guard TypingCheck.resendsFirstKey(before: before, key: key, secure: secure) else {
                guard secure else {
                    throw AgentError.actionFailed(
                        "typeText: the field still shows \(TypingCheck.describe(shown, secure: false)) after the first key, " +
                            "the same character: the key may have replaced the field's selected text, or been lost, " +
                            "and the two cannot be told apart; use clearAndType() to replace its text"
                    )
                }
                throw AgentError.actionFailed(
                    "typeText: the secure field still shows \(before.count) character(s) after the first key: " +
                        "iOS may have emptied it as the key went in (it empties a secure field typed into after it " +
                        "takes focus); use clearAndType() to replace its text"
                )
            }
            guard attempt < TypingCheck.firstKeyTries else { break }
            NSLog("[typeText] the first key did not arrive (try \(attempt)); refocusing the field and sending it again")
            let refreshed = try resolveElement(selectorParams)
            do {
                try refocusForTyping(refreshed, settleTime: 0.25)
            } catch let error as AgentError {
                // The type alone names the cause without echoing a cover's
                // label (which could contain anything).
                throw AgentError.actionFailed("typeText could not refocus the field to type into it (\(error.type))")
            }
            // The refocusing tap put the caret where it landed: the key goes
            // after the field's text, or not at all (PILOT-1653).
            if !before.isEmpty {
                try moveCaretToEndForTyping()
            }
        }
        throw AgentError.actionFailed(
            "typeText could not deliver the first key: the field still shows " +
                "\(TypingCheck.describe(shown, secure: secure)) after \(TypingCheck.firstKeyTries) tries"
        )
    }

    /// Whether `field` lost the keyboard focus to another text input as it
    /// took the first key.
    private func focusMovedOn(from field: ElementInfo) -> Bool {
        guard !isLiveFocused(field) else { return false }
        return snapshotFinder.liveFocusedInputState() != nil
    }

    /// Whether the focus moves on from `field` to another input within
    /// `wait`: a React Native field moves it from its JavaScript change
    /// handler, a while after its value shows.
    private func focusMovesOn(from field: ElementInfo, within wait: TimeInterval) -> Bool {
        let by = Date(timeIntervalSinceNow: wait)
        while true {
            if focusMovedOn(from: field) { return true }
            if Date() >= by { return false }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    /// Type `keys` a key at a time into whichever input has the focus, as it
    /// moves on by itself: each key once the focused input holds still (keys
    /// sent while the focus moves are lost), then waited for until the
    /// focused input shows a change or the focus moves on. A key that changed
    /// nothing is sent again (a field just focused can drop keys for a
    /// while), unless its send reported failure: that one may still play, so
    /// the action fails instead (`TypingCheck.resendsFollowingKey`). Stops,
    /// failing the action, when the command's read deadline comes close.
    /// A key that changed the input it went to is given the moment
    /// the app takes to move the focus on (a React Native field moves it from
    /// its JavaScript change handler, after the value shows), so the next key
    /// is not sent to the input being left. Each input the focus reaches is
    /// emptied first with `clearing` (typing the text again after a burst
    /// went astray), once: a field that takes several keys keeps the ones
    /// typed into it. Keys go at least `delayMs` apart, counting from
    /// `lastSentAt`. The inputs the focus went through, `field` first, are
    /// read back at the end: in the order the focus reached them they must
    /// hold `before`, `typedBefore` (already typed into `field`) and `keys`.
    private func typeFollowingFocus(
        _ keys: String, from field: ElementInfo, before: String, typedBefore: String, clearing: Bool = false,
        delayMs: Int, lastSentAt: Date?
    ) throws {
        func now() -> TypingCheck.FocusedInput? { snapshotFinder.liveFocusedInputState() }
        let b = field.bounds
        var visited = [CGRect(x: b.left, y: b.top, width: b.width, height: b.height)]
        var typedKeys = 0
        var lastSentAt = lastSentAt
        // The inputs emptied (or found empty) so far, when `clearing`.
        var cleared: [CGRect] = []
        // Keys must not go on arriving after the daemon has stopped waiting
        // for the answer: a caller that took the timeout as nothing typed
        // could type the text again.
        func checkTimeLeft() throws {
            guard TypingCheck.hasTimeLeft(now: Date(), readDeadline: commandReadDeadline) else {
                throw AgentError.actionFailed(
                    "typeText ran out of time typing a key at a time while the focus moved on by itself, " +
                        "with \(keys.count - typedKeys) key(s) still to type"
                )
            }
        }
        for key in keys {
            // The delay first, so the focus is read just before the key goes.
            Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(lastSentAt: lastSentAt, delayMs: delayMs, now: Date()))
            try checkTimeLeft()
            var at = now()
            let stillBy = Date(timeIntervalSinceNow: TypingCheck.focusStillWait)
            while Date() < stillBy {
                Thread.sleep(forTimeInterval: 0.015)
                let again = now()
                if again == at { break }
                at = again
            }
            // Each input once, when the focus first reaches it, even one
            // found empty: what is in it later was typed here.
            if clearing, let input = at, !TypingCheck.contains(cleared, input.frame) {
                cleared.append(input.frame)
                if !input.value.isEmpty {
                    _ = EventSynthesizer.keyPress(key: "a", modifiers: .command)
                    _ = EventSynthesizer.typeKeys("\u{8}", charactersPerSecond: TypingCheck.maxCharactersPerSecond)
                    let emptyBy = Date(timeIntervalSinceNow: TypingCheck.keyWait)
                    repeat {
                        at = now()
                        if at?.value.isEmpty == true { break }
                        Thread.sleep(forTimeInterval: 0.01)
                    } while Date() < emptyBy
                    // Keys typed after what is left would read back wrong.
                    if let left = at, !left.value.isEmpty {
                        throw AgentError.actionFailed(
                            "typeText could not empty a field the focus moved on to, to type into it again: it still shows " +
                                TypingCheck.describe(left.value, secure: false)
                        )
                    }
                }
            }
            // Keys sent with no text input focused go nowhere.
            guard let focused = at else {
                throw AgentError.actionFailed(
                    "typeText: the focus moved on by itself while typing, then left the text fields " +
                        "with \(keys.count - typedKeys) key(s) still to type"
                )
            }
            visited.append(focused.frame)
            // A change to the focused input, or the focus moving on: to
            // another input, or out of them all (an app that blurs or submits
            // on its last digit).
            var after: TypingCheck.FocusedInput??
            for attempt in 0..<TypingCheck.keyTries {
                if attempt > 0 {
                    // Sending it again: keep the delay, and take a change
                    // that came meanwhile as the last send arriving late.
                    Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(lastSentAt: lastSentAt, delayMs: delayMs, now: Date()))
                    let read = now()
                    if read != focused { after = .some(read); break }
                    try checkTimeLeft()
                }
                let sent = EventSynthesizer.typeKeys(String(key), charactersPerSecond: TypingCheck.maxCharactersPerSecond)
                if !sent { NSLog("[typeText] a key typed following the focus could not be synthesized") }
                lastSentAt = Date()
                let keyBy = Date(timeIntervalSinceNow: TypingCheck.followingKeyWait(sent: sent))
                repeat {
                    let read = now()
                    if read != focused { after = .some(read); break }
                    Thread.sleep(forTimeInterval: 0.01)
                } while Date() < keyBy
                if after != nil { break }
                // A send reported failed may still play: never sent again.
                guard TypingCheck.resendsFollowingKey(sent: sent) else {
                    throw AgentError.actionFailed(
                        "typeText failed to synthesize input while the focus moved on by itself, " +
                            "with \(keys.count - typedKeys) key(s) still to type"
                    )
                }
            }
            guard let after else {
                throw AgentError.actionFailed(
                    "typeText: the focus moved on by itself while typing, and a key changed nothing " +
                        "after \(TypingCheck.keyTries) tries"
                )
            }
            typedKeys += 1
            // The key changed the input it went to, which still has the
            // focus: give the app its moment to move the focus on.
            if let after, after.frame == focused.frame {
                let handOffBy = Date(timeIntervalSinceNow: TypingCheck.focusHandOffWait)
                while Date() < handOffBy, now()?.frame == focused.frame {
                    Thread.sleep(forTimeInterval: 0.015)
                }
            }
        }
        try checkTypedAcross(TypingCheck.inVisitOrder(visited), before: before, typed: typedBefore + keys)
    }

    /// Read back the inputs at `frames` (the inputs typing went through, in
    /// order) until together they hold `before` + `typed`, or hold still
    /// short of it. Skipped, with a log line, when one of them can no longer
    /// be found where the focus met it (the layout moved).
    private func checkTypedAcross(_ frames: [CGRect], before: String, typed: String) throws {
        let deadline = Date(timeIntervalSinceNow: TypingCheck.burstWait)
        var last: String?
        var since = Date()
        while true {
            guard let inputs = textInputs(at: frames) else {
                NSLog("[typeText] an input the focus went through moved; not reading the text back")
                return
            }
            let secure = inputs.contains { $0.secure }
            let shown = inputs.map(\.value).joined()
            let reading = TypingCheck.read(shown, before: before, typed: typed, secure: secure)
            if reading == .complete { return }
            if shown != last {
                last = shown
                since = Date()
            }
            if Date().timeIntervalSince(since) >= TypingCheck.stillWait || Date() >= deadline {
                throw AgentError.actionFailed(
                    "typeText: the focus moved on by itself while typing, and the \(frames.count) fields it went " +
                        "through show \(TypingCheck.describe(shown, secure: secure)) together, " +
                        "not \(TypingCheck.describe(before + typed, secure: secure))"
                )
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    /// The value of the text input at each of `frames`, from one snapshot (an
    /// empty field's placeholder reads as empty). Nil when any is missing.
    private func textInputs(at frames: [CGRect]) -> [(value: String, secure: Bool)]? {
        guard let root = try? app.snapshot() else { return nil }
        let types: Set<XCUIElement.ElementType> = [.textField, .secureTextField, .textView, .searchField]
        var inputs: [XCUIElementSnapshot] = []
        func walk(_ node: XCUIElementSnapshot) {
            if types.contains(node.elementType) { inputs.append(node) }
            node.children.forEach(walk)
        }
        walk(root)
        var values: [(value: String, secure: Bool)] = []
        for frame in frames {
            guard let input = inputs.first(where: { OcclusionAnalyzer.framesMatch($0.frame, frame, tolerance: 1.5) })
            else { return nil }
            let value = TypingCheck.shownValue(input.value as? String ?? "", placeholder: input.placeholderValue)
            values.append((value, input.elementType == .secureTextField))
        }
        return values
    }

    /// Read the field back once the burst is in, and repair a short or
    /// scrambled result by typing the text again a key at a time.
    private func checkTyped(
        _ keys: String, before: String, secure: Bool, delayMs: Int, selectorParams: [String: Any]
    ) throws {
        let window = TypingCheck.burstWait + TypingCheck.typingDuration(count: keys.count, delayMs: delayMs)
        var (reading, shown) = try waitForTyped(keys, before: before, secure: secure,
                                                selectorParams: selectorParams, within: window)
        var tries = 0
        while reading != .complete {
            guard TypingCheck.retypes(reading, before: before, secure: secure), tries < TypingCheck.retypeTries else {
                throw AgentError.actionFailed(
                    "typeText: the field shows \(TypingCheck.describe(shown, secure: secure)), " +
                        "not \(TypingCheck.describe(before + keys, secure: secure))" +
                        (reading == .changed ? ": it changed what was typed" : " after typing it \(tries + 1) time(s)")
                )
            }
            tries += 1
            let target = try resolveElement(selectorParams)
            if focusMovedOn(from: target) {
                // The field moved the focus on by itself after the first key
                // was checked (its app was slow to): the burst went astray
                // across the fields. Type it again following the focus,
                // emptying each field first.
                NSLog("[typeText] the focus moved on during the burst: typing it again following the focus")
                do {
                    try refocusForTyping(target, settleTime: 0.25)
                } catch let error as AgentError {
                    throw AgentError.actionFailed("typeText could not refocus the field to type into it again (\(error.type))")
                }
                try typeFollowingFocus(before + keys, from: target, before: "", typedBefore: "", clearing: true,
                                       delayMs: delayMs, lastSentAt: nil)
                return
            }
            NSLog("[typeText] the field shows \(TypingCheck.describe(shown, secure: secure)) after typing: typing it again a key at a time (try \(tries))")
            try retypeKeyByKey(before + keys, secure: secure, delayMs: delayMs, selectorParams: selectorParams)
            (reading, shown) = try waitForTyped(keys, before: before, secure: secure, selectorParams: selectorParams,
                                                within: TypingCheck.keyWait + TypingCheck.stillWait)
        }
    }

    /// Read the field until it shows the text, or holds the same value for
    /// `TypingCheck.stillWait`, or `window` ends: the last reading, and the
    /// value it was taken from.
    private func waitForTyped(
        _ keys: String, before: String, secure: Bool, selectorParams: [String: Any], within window: TimeInterval
    ) throws -> (TypingCheck.Reading, String) {
        let deadline = Date(timeIntervalSinceNow: window)
        var last: String?
        var since = Date()
        while true {
            let shown = try resolveElement(selectorParams).text ?? ""
            let reading = TypingCheck.read(shown, before: before, typed: keys, secure: secure)
            if reading == .complete { return (reading, shown) }
            if shown != last {
                last = shown
                since = Date()
            } else if Date().timeIntervalSince(since) >= TypingCheck.stillWait {
                return (reading, shown)
            }
            if Date() >= deadline { return (reading, shown) }
            Thread.sleep(forTimeInterval: 0.02)
        }
    }

    /// Empty the field and type `value` into it a key at a time, each key
    /// sent once the one before shows. Emptied by `emptyField`, so it does
    /// not matter where the caret is (scrambled keys can leave it mid-text).
    /// Keys go at least `delayMs` apart.
    private func retypeKeyByKey(_ value: String, secure: Bool, delayMs: Int, selectorParams: [String: Any]) throws {
        let emptied = emptyField(selectorParams, secure: secure)
        guard case .empty = emptied else {
            throw AgentError.actionFailed(
                "typeText could not empty the field to type into it again: " + emptied.describe(secure: secure)
            )
        }
        try typeKeyByKey(value, secure: secure, delayMs: delayMs, selectorParams: selectorParams)
    }

    /// Type `value` into the focused, empty field a key at a time, each key
    /// sent once the one before shows (or `TypingCheck.keyWait` passed).
    /// Keys go at least `delayMs` apart. Stops, failing the action, when the
    /// command's read deadline comes close: the daemon stops waiting then.
    private func typeKeyByKey(_ value: String, secure: Bool, delayMs: Int, selectorParams: [String: Any]) throws {
        let deadline = TypingCheck.deadline(now: Date(), budget: TypingCheck.keyByKeyBudget, readDeadline: commandReadDeadline)
        func shown() throws -> String { try resolveElement(selectorParams).text ?? "" }
        func waitUntilShown(_ expected: String) throws -> String {
            let until = min(deadline, Date(timeIntervalSinceNow: TypingCheck.keyWait))
            var current = try shown()
            while TypingCheck.read(current, before: "", typed: expected, secure: secure) != .complete,
                  Date() < until {
                Thread.sleep(forTimeInterval: 0.01)
                current = try shown()
            }
            return current
        }
        var typed = ""
        var lastSentAt: Date?
        for key in value {
            if Date() >= deadline {
                throw AgentError.actionFailed(
                    "typeText ran out of time typing the text again a key at a time: the field shows " +
                        "\(TypingCheck.describe((try? shown()) ?? typed, secure: secure)) of " +
                        TypingCheck.describe(value, secure: secure)
                )
            }
            Thread.sleep(forTimeInterval: TypingCheck.waitBeforeKey(lastSentAt: lastSentAt, delayMs: delayMs, now: Date()))
            _ = EventSynthesizer.typeKeys(String(key), charactersPerSecond: TypingCheck.maxCharactersPerSecond)
            lastSentAt = Date()
            typed.append(key)
            _ = try waitUntilShown(typed)
        }
    }

    // MARK: - Dispatch

    private func dispatch(method: String, params: [String: Any]) throws -> [String: Any] {
        // `device.systemAlert()`'s and `device.notifications()`'s locators
        // search SpringBoard, not the app. A trace capture's element lookup
        // is scoped below.
        if method != "captureTraceState", let scope = SpringBoardScope.of(params) {
            return try dispatchSpringBoardScope(scope, method: method, params: params)
        }
        switch method {

        // ─── Element Finding ───

        case "findElement":
            let selector = SelectorParser.parse(params)
            let parentId = params["parentId"] as? String
            let timeout = params["timeout"] as? Int64 ?? 10000
            let element: ElementInfo

            // Use snapshot-based finding (fast) for top-level queries.
            // Fall back to wait engine for queries that need polling.
            if parentId == nil {
                element = try findTopLevelElement(selector, timeoutMs: timeout)
            } else {
                element = try elementFinder.findElement(selector, parentId: parentId)
            }
            return element.toDict()

        case "findElements":
            let selector = SelectorParser.parse(params)
            let parentId = params["parentId"] as? String
            // Use snapshot finder for speed
            if parentId == nil {
                let elements = try snapshotFinder.findElements(selector)
                return ["elements": elements.map { $0.toDict() }]
            }
            let elements = try elementFinder.findElements(selector, parentId: parentId)
            return ["elements": elements.map { $0.toDict() }]

        case "hidTouchInput":
            // Whether the daemon's HID helper can reach the touchscreen
            // (HidTouchInput): asked once a session, before its first HID
            // touch.
            return HidTouchInput.answer()

        case "scrollStepPoints":
            // An iOS scroll step's drag (PILOT-998), before the daemon makes
            // it: its points in the app's interface space, mapped into the
            // HID helper's native portrait space as a tap's point is. nil when
            // the way the screen is turned cannot be told (no drag is made).
            let raw = params["points"] as? [[NSNumber]] ?? []
            let screen = snapshotFinder.lastSnapshotFrameSize() ?? snapshotFinder.screenSize
            let turn = Self.deviceTurn(XCUIDevice.shared.orientation)
            var mapped: [[Double]] = []
            for p in raw {
                guard p.count == 2,
                      let native = HidTouch.nativePoint(
                          CGPoint(x: p[0].doubleValue, y: p[1].doubleValue), screen: screen, device: turn
                      )
                else { return ["points": NSNull()] }
                mapped.append([Double(native.x), Double(native.y)])
            }
            return ["points": mapped]

        case "scrollStepFind":
            // The find half of an iOS scroll step (PILOT-998), after the
            // daemon's HID drag: wait for the list to stop re-laying out when
            // the element is near, find, and say whether the list moved since
            // the snapshot before the drag.
            let selector = SelectorParser.parse(params["selector"] as? [String: Any] ?? [:])
            guard let r = params["region"] as? [String: Any] else {
                throw AgentError.invalidSelector("scrollStepFind needs a region")
            }
            func coord(_ key: String) -> CGFloat { CGFloat((r[key] as? NSNumber)?.doubleValue ?? 0) }
            let region = CGRect(
                x: coord("left"),
                y: coord("top"),
                width: coord("right") - coord("left"),
                height: coord("bottom") - coord("top")
            )
            let before = snapshotFinder.lastSnapshotFingerprint(in: region)
            let beforeSnapshot = snapshotFinder.lastSnapshotTaken()
            var elements = try snapshotFinder.findElements(selector)
            let matches = elements.map { e in
                (frame: CGRect(
                    x: CGFloat(e.bounds.left),
                    y: CGFloat(e.bounds.top),
                    width: CGFloat(e.bounds.right - e.bounds.left),
                    height: CGFloat(e.bounds.bottom - e.bounds.top)
                ), visible: e.isVisible)
            }
            var waited = "far, no wait"
            // Whether the list's tree can be compared with the one before the
            // drag: not while it is still moving, as a list bouncing back from
            // an overscroll at its end is (after the 0.9 s cap, or caught at
            // once on the far path below).
            var settled = true
            if ScrollStepWatch.isFar(matches, region: region) {
                // No wait: the list may be mid-motion, so it moved only if the
                // element itself moved about a step's length.
                let beforeFrames = beforeSnapshot.map { snapshotFinder.matchFrames(selector, in: $0) } ?? []
                settled = ScrollStepWatch.movedFar(before: beforeFrames, after: matches.map(\.frame), region: region)
            } else {
                let band = ScrollStepWatch.band(of: region)
                let native = HidTouch.nativeRect(
                    band,
                    screen: snapshotFinder.screenSize,
                    device: Self.deviceTurn(XCUIDevice.shared.orientation)
                ) ?? band
                var deadline = Date().addingTimeInterval(ScrollStepWatch.maxWaitSeconds)
                if let read = commandReadDeadline {
                    // Leave the find after the wait its time before the daemon gives up.
                    deadline = min(deadline, read.addingTimeInterval(-(TouchPlanClock.readDeadlineMarginSeconds + 0.5)))
                }
                let started = Date()
                let outcome = actionExecutor.waitUntilStill(region: native, deadline: deadline)
                if case .still = outcome {} else { settled = false }
                waited = "\(outcome) in \(Int(Date().timeIntervalSince(started) * 1000)) ms"
                elements = try snapshotFinder.findElements(selector)
            }
            var out: [String: Any] = ["elements": elements.map { $0.toDict() }]
            // Unknown otherwise: the SDK then judges the step by a screen read
            // (PILOT-929), so an end of the list is still found.
            if settled, let before, let after = snapshotFinder.lastSnapshotFingerprint(in: region) {
                out["moved"] = before != after
            }
            NSLog("[TapsmithScrollStep] \(waited); \(elements.count) match(es), moved=\(String(describing: out["moved"]))")
            return out

        case "evaluateSelectors":
            // PILOT-848: one snapshot, every selector matched by the walk
            // findElements uses; a failing selector fails only its entry.
            let raw = params["selectors"] as? [[String: Any]] ?? []
            let selectors = raw.map { SelectorParser.parse($0) }
            var results = [Result<[ElementInfo], Error>](repeating: .success([]), count: selectors.count)
            let appIndices = selectors.indices.filter { selectors[$0].springBoardScope == nil }
            if !appIndices.isEmpty {
                let appResults = try snapshotFinder.evaluateSelectors(appIndices.map { selectors[$0] })
                for (i, result) in zip(appIndices, appResults) { results[i] = result }
            }
            // `device.systemAlert()` and `device.notifications()` locators, in
            // their places: against their scope's own snapshot, none matching
            // when nothing of it is on screen, and each failing with the read
            // when it fails.
            for scope in SpringBoardScope.all {
                let indices = selectors.indices.filter { selectors[$0].springBoardScope == scope }
                guard !indices.isEmpty else { continue }
                let scoped: [Result<[ElementInfo], Error>]
                do {
                    scoped = try springBoardFinder(scope).evaluateSelectors(indices.map { selectors[$0] })
                } catch where scope.isNone(error) {
                    scoped = indices.map { _ in .success([]) }
                } catch {
                    scoped = indices.map { _ in .failure(error) }
                }
                for (i, result) in zip(indices, scoped) { results[i] = result }
            }
            return ["results": results.map { result -> [String: Any] in
                switch result {
                case .success(let elements): return ["elements": elements.map { $0.toDict() }]
                case .failure(let error): return ["error": error.localizedDescription]
                }
            }]

        // ─── Tap Actions ───

        case "tap":
            // Coordinates arrive as JSON numbers (NSNumber) and may be
            // fractional logical points (coordinate taps from the SDK /
            // UI-mode mirror), so `as? Int` would fail — go via NSNumber.
            let x = (params["x"] as? NSNumber)?.intValue ?? -1
            let y = (params["y"] as? NSNumber)?.intValue ?? -1
            var answer: [String: Any] = ["success": true]
            if x >= 0 && y >= 0 {
                // What is at the point is unknown: held across a frame
                // (`TapTiming.frameSpanningHold`), shorter than a known
                // control's hold.
                actionExecutor.tapCoordinates(x: x, y: y, hold: TapTiming.hold(for: nil))
                snapshotFinder.recordFocusedTextInputHint(at: CGPoint(x: CGFloat(x), y: CGFloat(y)))
                // It may have landed on a text field.
                keyboardFirstGate.arm()
            } else {
                let element = try resolveElement(params)
                try tapResolvedElement(element, timeoutMs: actionTimeoutMs(params))
                snapshotFinder.recordFocusedTextInputHint(element)
                // Before the gate is armed again, which forgets the touch.
                answer = touchAnswer()
                if Self.textInputClassNames.contains(element.className) { keyboardFirstGate.arm() }
            }
            // Force-flush pending touch events: take a snapshot() which does
            // a round-trip through the XCTest daemon. This acts as a barrier,
            // ensuring all pending XPC events (including the synthesized touch)
            // have been fully processed before we return. Without this, the
            // next command's snapshot IPC can race with touch delivery.
            touchBarrier()
            return answer

        case "doubleTap":
            let element = try resolveElement(params)
            let intervalMs = params["intervalMs"] as? Int ?? 0
            try doubleTapResolvedElement(element, intervalMs: intervalMs, timeoutMs: actionTimeoutMs(params))
            touchBarrier()
            return touchAnswer()

        case "longPress":
            // NSNumber coercion: JSON numbers aren't directly castable to Int/
            // Int64, and coordinates may be fractional logical points.
            let duration = (params["duration"] as? NSNumber)?.int64Value ?? 1000
            let x = (params["x"] as? NSNumber)?.intValue ?? -1
            let y = (params["y"] as? NSNumber)?.intValue ?? -1
            if x >= 0 && y >= 0 {
                actionExecutor.longPressCoordinates(x: x, y: y, durationMs: duration)
            } else {
                let element = try resolveElement(params)
                putKeyboardAwayIfItWouldEatTheTouch(element)
                // The press itself must still fit the daemon's read timeout.
                let coverBudget = max(0, actionTimeoutMs(params) - duration)
                switch try planSettledTouch(element, timeoutMs: coverBudget, reserveMs: duration) {
                case .point(let point, _, _):
                    actionExecutor.longPress(at: point, in: plannedTouchSpace(), durationMs: duration)
                case .hittableElement, .offScreen:
                    let xcElem = try getXCUIElement(element.elementId)
                    try actionExecutor.longPress(xcElem, durationMs: duration)
                }
                touchBarrier()
                return touchAnswer()
            }
            touchBarrier()
            return ["success": true]

        case "keyboardAfterTouch":
            // Asked by the daemon after the touch whose answer (or
            // `resolveActionPoint` answer) said `keyboardStayedUp`. A command
            // of its own, so nothing that goes wrong here (a crashed or hung
            // app) can fail or delay the answer of a touch already made.
            var answer: [String: Any] = ["success": true]
            if let warning = warningIfTouchClosedKeyboard() { answer["warning"] = warning }
            return answer

        case "resolveActionPoint":
            // Where an element-addressed touch can land without hitting a
            // cover (PILOT-223), for the daemon's HID-injected gestures, which
            // bypass the agent's own gesture code. Waits out covers like the
            // agent's gestures do; ELEMENT_COVERED when one outlasts the
            // timeout.
            // Resolve like findElement (which this replaces on the HID path):
            // dismiss a blocking system dialog, wait for a missing element.
            // Whatever the wait used comes off the cover-wait budget.
            //
            // `forTap`: the point is for a tap (the daemon's HID tap on a
            // simulator), so plan it as the `tap` command plans its touch — on
            // a SwiftUI Toggle's knob — and do the bookkeeping `tap` does
            // after touching, since the daemon touches straight after this
            // answer and tells the agent nothing more. The answer says
            // `tap: true`, so the daemon knows this agent did both.
            let started = Date()
            let budget = actionTimeoutMs(params)
            let forTap = (params["forTap"] as? Bool) == true
            // XPath resolves only through the live element finder, which the
            // agent's own gestures use (and which refuses it on iOS); the
            // snapshot finder below would ignore it and match anything.
            if params["xpath"] != nil { return ["useElement": true] }
            let element: ElementInfo
            if let elementId = params["elementId"] as? String, !elementId.isEmpty {
                element = try resolveElement(params)
            } else {
                element = try findTopLevelElement(SelectorParser.parse(params), timeoutMs: budget)
            }
            let target = forTap ? (switchKnob(of: element) ?? element) : element
            // The daemon's HID tap, double tap and long press land at this point.
            putKeyboardAwayIfItWouldEatTheTouch(target)
            let remaining = max(0, budget - Int64(Date().timeIntervalSince(started) * 1000))
            // The daemon touches the point as soon as it has it, so the target
            // must have stopped changing first (PILOT-791).
            plannedScreenSize = nil
            let plan = try planSettledTouch(target, timeoutMs: remaining)
            switch plan {
            case .point(let point, _, let hold):
                // The daemon's helper places a point in the device's native
                // portrait space, while the plan's point is in the app's
                // interface space, as the snapshot the plan was made from
                // shows it (the cached screen size misses a rotation Tapsmith
                // did not make): on a rotated screen the point is mapped by
                // the way the device is turned. When that cannot be told,
                // XCTest touches: a tap is made here, at the planned point, as
                // the `tap` command would make it (`tapped: true`), rather
                // than handed back to be planned and settled all over again;
                // other gestures go to the agent's own.
                guard let native = HidTouch.nativePoint(
                    point,
                    screen: plannedScreenSize ?? snapshotFinder.screenSize,
                    device: Self.deviceTurn(XCUIDevice.shared.orientation)
                ) else {
                    guard forTap else { return ["useElement": true] }
                    actionExecutor.tap(at: point, in: plannedTouchSpace(), hold: hold)
                    snapshotFinder.recordFocusedTextInputHint(element)
                    let answer = touchAnswer("tapped")
                    if Self.textInputClassNames.contains(element.className) { keyboardFirstGate.arm() }
                    touchBarrier()
                    return answer
                }
                // holdMs: how long the daemon's HID tap, and each tap of its
                // double tap, holds its touch: `TapTiming`'s hold for the
                // element's type, as HID presses it (`HidTouch.hold`: a
                // one-frame tap is pressed and lifted back to back). This
                // applies to the double tap as well as to the single tap: a
                // double tap's 10 ms presses lost taps beside a moving scroll
                // view on CI (PILOT-1005), so do not limit it to single taps.
                let pressHold = HidTouch.hold(forTapHold: hold)
                var answer: [String: Any] = [
                    "x": Double(native.x), "y": Double(native.y), "holdMs": Int((pressHold * 1000).rounded()),
                ]
                // The daemon asks `keyboardAfterTouch` once it has touched.
                if keyboardFirstGate.touchPending { answer["keyboardStayedUp"] = true }
                if forTap {
                    snapshotFinder.recordFocusedTextInputHint(element)
                    if Self.textInputClassNames.contains(element.className) { keyboardFirstGate.arm() }
                    answer["tap"] = true
                }
                return answer
            case .hittableElement, .offScreen:
                // No point to hand out (off screen, or hittable with no tree
                // to choose one from): the daemon should use the agent's own
                // gesture, which lets XCUITest pick — or refuses.
                return ["useElement": true]
            }

        // ─── Text Input ───

        case "typeText":
            let text = params["text"] as? String ?? ""
            if text.isEmpty {
                return ["success": true]
            }
            keyboardFirstGate.arm()
            let delayMs = params["typingDelayMs"] as? Int ?? 0
            let selectorKeys = [
                "role", "id", "contentDesc", "className", "testId",
                "hint", "textContains", "textRegex", "elementId", "focused",
                "label", "labelRegex", "xpath", "resourceId", "parent", "parentId",
                "enabled", "checked", "selected", "expanded",
            ]
            let hasSelector = selectorKeys.contains { params[$0] != nil }
            let isFocusedOnlySelector = (
                (params["focused"] as? Bool) == true
                && selectorKeys.allSatisfy { $0 == "focused" || params[$0] == nil }
            )
            if hasSelector && !(isFocusedOnlySelector && delayMs == 0) {
                var selectorParams = params
                selectorParams.removeValue(forKey: "text")
                selectorParams.removeValue(forKey: "typingDelayMs")
                if isFocusedOnlySelector {
                    waitForKeyboardAppearance(maxWait: 1.0)
                }
                let element = try resolveElement(selectorParams)
                // The field's whole value is selected (select-on-focus):
                // typing replaces it.
                var replacesSelection = false
                if !isFocusedOnlySelector {
                    // Half the budget at most for a cover, so the typing
                    // after it still fits the daemon's read timeout.
                    switch try focusTargetUnlessFocused(element, timeoutMs: actionTimeoutMs(params) / 2) {
                    case .area(let area)?:
                        try focusElementForTyping(element, settleTime: 0.5, within: area)
                    case .element?:
                        try focusElementForTyping(element, settleTime: 0.5, within: nil)
                    case nil:
                        break
                    }
                    // A field that holds text gets the typed text after it
                    // (PILOT-1653). An empty one has nowhere else for the
                    // caret to be: no read, nothing sent.
                    if !(element.text ?? "").isEmpty {
                        replacesSelection = try moveCaretToEndForTyping()
                    }
                }
                if delayMs > 0 {
                    let focused = isFocusedOnlySelector ? element : try resolveElement(selectorParams)
                    try typeTextChecked(
                        text,
                        selectorParams: selectorParams,
                        initialElement: focused,
                        delayMs: delayMs
                    )
                } else if TypingCheck.repairsInto(element.className), !replacesSelection,
                          TypingCheck.repairs(text), let first = text.first,
                          (element.text ?? "") != String(first) {
                    // Read back, and repaired. A field that holds text is
                    // read again now it has the focus (a clear-on-focus field
                    // has emptied), with the caret at its end
                    // (`moveCaretToEndForTyping`), and must end up holding
                    // that text followed by the typed text (PILOT-1653).
                    // Not one whose whole value is selected: what a key
                    // replacing it leaves can read as a key lost (a field
                    // holding just that character), and the repair would
                    // type the old value back. It is typed unchecked, as
                    // before. Nor one holding just the first key's
                    // character: if its selection went unseen, the key
                    // replacing it reads as a key lost (`resendsFirstKey`).
                    // The first key goes alone and
                    // is waited for (PILOT-1545): a React Native field
                    // re-renders as it takes its first character, and keys
                    // arriving meanwhile came out of order ("E2E Char …" as
                    // "EE Char …2"). The rest goes as one burst of key
                    // events (PILOT-1641), as a typing delay sends it.
                    let held = (element.text ?? "").isEmpty ? "" : try resolveElement(selectorParams).text ?? ""
                    do {
                        // A field that cannot be read now is judged by the
                        // read-back after the rest, as it was before. A key
                        // that replaced the field's selected text (a
                        // select-on-focus field) leaves nothing before the
                        // typed text.
                        let (field, before) = try typeLenientFirstKey(String(first), before: held,
                                                                      selectorParams: selectorParams)
                        let expected = before + text
                        let rest = String(text.dropFirst())
                        if rest.isEmpty {
                            try repairDroppedKeys(expected, selectorParams: selectorParams)
                        } else if field != nil, let current = try? resolveElement(selectorParams),
                                  !current.className.isEmpty, focusMovedOn(from: current) {
                            // A field that moves the focus on by itself (one
                            // box per digit): keys sent while the focus moves
                            // are lost, whatever their pace, so the rest goes
                            // a key at a time following the focus, and the
                            // fields are read back together, as a typing
                            // delay types them.
                            // The field is read again for the check: one that
                            // re-lays out as it takes the first key (a clear
                            // button appearing beside it) is still the
                            // focused input, at its new frame. One known
                            // only by the bounds it had cannot be told
                            // apart: the read-back after the burst catches a
                            // focus that moved.
                            NSLog("[typeText] the focus moved on after the first key: typing the rest a key at a time")
                            try typeFollowingFocus(rest, from: current, before: before, typedBefore: String(first),
                                                   delayMs: 0, lastSentAt: nil)
                        } else {
                            try sendNoDelayBurst(rest, text: expected, selectorParams: selectorParams)
                            try repairDroppedKeys(expected, selectorParams: selectorParams, afterBurst: true)
                        }
                    } catch let error as AgentError where TypingCheck.readsAsStale(error.message) {
                        // The field's text, quoted, must not read as a
                        // stale element: the SDK would type it all again.
                        throw AgentError.actionFailed(TypingCheck.notStale(error.message))
                    }
                } else {
                    // Typed unchecked, still not once the command is about to
                    // run out of time (the caret work can take that long).
                    guard TypingCheck.hasTimeLeft(now: Date(), readDeadline: commandReadDeadline) else {
                        throw Self.firstKeyOutOfTime
                    }
                    if !actionExecutor.typeViaEventSynthesizer(text, delayMs: delayMs) {
                        throw AgentError.actionFailed("typeText failed to synthesize input")
                    }
                }
            } else {
                if !actionExecutor.typeTextWithoutFocus(text, delayMs: delayMs) {
                    throw AgentError.actionFailed("typeText failed to synthesize input")
                }
            }
            return ["success": true]

        case "clearText":
            // The backspace loop re-resolves via `resolveElement(params)`
            // each iteration to get a fresh snapshot-based text value.
            // Reading `XCUIElement.value` directly was tried (cold-10 #1)
            // and reverted (32b0fa7): the cached XCUIElement query uses
            // `descendants(matching: .any).firstMatch` without a type
            // filter, so it can resolve to a non-input sibling (e.g. an
            // "Email" header) instead of the textfield — making the loop
            // think the field is already empty. The snapshot path's
            // role/type filter avoids this.
            let element = try resolveElement(params)
            // The field may have focus already (no focusing tap below).
            keyboardFirstGate.arm()
            // Refuse to "clear" non-text elements. The backspace loop below
            // assumes `element.text` reflects the editable value; on a
            // wrapper / button / static text it would compare against the
            // accessibility label, decide there's no progress, and exit
            // having typed up to one batch of backspaces — silently
            // mis-targeting whichever field happens to be focused.
            let textFieldClassNames: Set<String> = [
                "XCUIElementTypeTextField",
                "XCUIElementTypeSecureTextField",
                "XCUIElementTypeTextView",
                "XCUIElementTypeSearchField",
            ]
            guard textFieldClassNames.contains(element.className) else {
                throw AgentError.actionFailed(
                    "clearText only works on text input elements (got className=\(element.className))"
                )
            }
            // No-op fast path: if the snapshot already shows the field
            // empty AND the live `XCUIElement.value` agrees (placeholder-
            // mis-classification disambiguation, mirroring the iter-1
            // guard in the backspace loop below), skip everything —
            // tap-to-focus, Cmd+A, the resolve round-trips, all of it.
            // Test setup commonly calls `clear()` defensively on every
            // field; a no-op clear used to cost ~150ms per call (one tap,
            // 0.1s wait, Cmd+A, 0.05s wait, backspace, 0.05s wait,
            // resolveElement). For a setup that pre-clears a half-dozen
            // fields that adds up to roughly a second per test.
            if (element.text ?? "").isEmpty {
                let xc = try? getXCUIElement(element.elementId)
                if let xc = xc {
                    let live = (xc.value as? String) ?? ""
                    if live.isEmpty || live == (element.hint ?? "") {
                        return ["success": true]
                    }
                }
                // If getXCUIElement failed, don't trust a potentially
                // stale snapshot — fall through and attempt the clear.
            }
            // Half the budget at most for a cover (see typeText). Every refocus
            // below is planned afresh (refocusForTyping): this first tap can
            // move the field and bring up a keyboard over its old spot.
            let target = try focusTargetUnlessFocused(element, timeoutMs: actionTimeoutMs(params) / 2)
            if target == nil {
                // Already first responder behind a cover: clear it as is.
            } else if case .area(let area)? = target {
                actionExecutor.tap(at: CGPoint(x: area.midX, y: area.midY), in: plannedTouchSpace(), hold: tapHold(on: element))
                Thread.sleep(forTimeInterval: 0.1)
            } else if let xcElem = try? getXCUIElement(element.elementId), xcElem.isHittable {
                xcElem.tap()
                // Match the snapshot path's 0.1s wait so the upcoming
                // Cmd+A / backspace keypress doesn't race the field
                // becoming first-responder.
                Thread.sleep(forTimeInterval: 0.1)
            } else {
                // Neither path could focus the field. Sending backspaces with
                // nothing focused either silently no-ops or mis-targets
                // whichever element happens to be focused — both worse than
                // failing loudly.
                throw AgentError.actionFailed(
                    "clearText could not focus element \(element.elementId): " +
                        "snapshot bounds were off-screen and the XCUIElement is not hittable"
                )
            }

            // Empty it as typing's repairs do (PILOT-1545): select all and
            // delete, both as key events (PILOT-1012: as `_XCT_sendString`
            // the delete left a React Native field's text); then, while
            // anything is left, the caret to the end and a delete per
            // character left (the focusing tap above can put the caret
            // mid-text, which left a long two-word value half cleared), a
            // round at a time while each round leaves fewer characters. A
            // value counts as empty only once it holds empty, so a field
            // that puts a stale value back is emptied again.
            // A field that had the focus already (no tap) is emptied as it was
            // found. After a focusing tap, emptyField checks the field took
            // the focus before its select-all: one that missed would send it
            // to whichever input still has the focus, and empty that one.
            let secure = element.className == "XCUIElementTypeSecureTextField"
            let emptied = emptyField(params, secure: secure, focusedShowing: target == nil ? element.text ?? "" : nil)
            guard case .empty = emptied else {
                throw AgentError.actionFailed(
                    "clearText could not empty element \(element.elementId): " + emptied.describe(secure: secure)
                )
            }
            // As it is now: the first focusing tap can have moved it.
            refocusUnlessFocused((try? resolveElement(params)) ?? element)
            return ["success": true]

        // ─── Interactive Mirror Live-Drag (buffered touch path) ───

        case "touchDown":
            let x = (params["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (params["y"] as? NSNumber)?.doubleValue ?? 0
            touchPathLock.lock()
            touchPath = [(CGPoint(x: x, y: y), 0.0)]
            touchPathLock.unlock()
            return ["success": true]

        case "touchMove":
            let x = (params["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (params["y"] as? NSNumber)?.doubleValue ?? 0
            let tMs = (params["t"] as? NSNumber)?.doubleValue ?? 0
            touchPathLock.lock()
            if !touchPath.isEmpty {
                touchPath.append((CGPoint(x: x, y: y), tMs / 1000.0))
            }
            touchPathLock.unlock()
            return ["success": true]

        case "touchUp":
            let x = (params["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (params["y"] as? NSNumber)?.doubleValue ?? 0
            let tMs = (params["t"] as? NSNumber)?.doubleValue ?? 0
            // Copy + clear the path under the lock, then synthesize OUTSIDE the
            // lock (event synthesis is slow and must not block other threads).
            touchPathLock.lock()
            var pathToReplay: [(CGPoint, TimeInterval)] = []
            if !touchPath.isEmpty {
                touchPath.append((CGPoint(x: x, y: y), tMs / 1000.0))
                pathToReplay = touchPath
                touchPath = []
            }
            touchPathLock.unlock()
            if !pathToReplay.isEmpty {
                _ = EventSynthesizer.swipePath(pathToReplay)
            }
            // Settle like the existing swipe path.
            Thread.sleep(forTimeInterval: 0.2)
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
            return ["success": true]

        case "touchCancel":
            touchPathLock.lock()
            touchPath = []
            touchPathLock.unlock()
            return ["success": true]

        // ─── Swipe / Scroll ───

        case "swipe":
            if let fromX = (params["fromX"] as? NSNumber)?.doubleValue,
               let fromY = (params["fromY"] as? NSNumber)?.doubleValue,
               let toX = (params["toX"] as? NSNumber)?.doubleValue,
               let toY = (params["toY"] as? NSNumber)?.doubleValue {
                try actionExecutor.drag(
                    from: CGPoint(x: CGFloat(fromX), y: CGFloat(fromY)),
                    to: CGPoint(x: CGFloat(toX), y: CGFloat(toY))
                )
                // Match the settle used by the direction-based swipe below.
                Thread.sleep(forTimeInterval: 0.2)
                RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
                return ["success": true]
            }
            let direction = params["direction"] as? String ?? "up"
            let speed = params["speed"] as? Int ?? 5000
            let distance = params["distance"] as? Double ?? 0.5
            // A swipe made while an alert's dismissal still animates is
            // dropped, as a tap is (PILOT-1129): device.swipe() straight
            // after an alert's OK did nothing on iOS 27 and reported success
            // (PILOT-1258). Wait for the app's UIKit animations first, as BACK
            // does. A coordinate drag (above) waits for nothing, as tapXY().
            waitForAnimationsIdle(reserveMs: 0)
            if let elementId = params["elementId"] as? String {
                let xcElem = try getXCUIElement(elementId)
                try actionExecutor.swipe(xcElem, direction: direction, speed: speed, distance: distance, in: currentTouchSpace())
            } else if let startElement = params["startElement"] as? [String: Any] {
                let startSel = SelectorParser.parse(startElement)
                let startEl = try waitEngine.waitForElement(
                    startSel,
                    timeoutMs: 10000,
                    elementFinder: elementFinder,
                    snapshotFinder: snapshotFinder
                )
                let xcElem = try getXCUIElement(startEl.elementId)
                try actionExecutor.swipe(xcElem, direction: direction, speed: speed, distance: distance, in: currentTouchSpace())
            } else if let region = params["region"] as? [String: Any] {
                // The scroll container scrollIntoView() picked (PILOT-934).
                func coord(_ key: String) -> CGFloat { CGFloat((region[key] as? NSNumber)?.doubleValue ?? 0) }
                let rect = CGRect(
                    x: coord("left"),
                    y: coord("top"),
                    width: coord("right") - coord("left"),
                    height: coord("bottom") - coord("top")
                )
                try actionExecutor.swipeRegion(rect, direction: direction, speed: speed, distance: distance, in: currentTouchSpace())
            } else {
                // Sync screen size: other reads of it would otherwise query
                // the app's window, which can trigger a quiescence wait.
                actionExecutor.cachedScreenSize = snapshotFinder.screenSize
                // Swiped over the screen as the last snapshot saw it.
                try actionExecutor.swipeScreen(direction: direction, speed: speed, distance: distance, in: currentTouchSpace())
            }
            // Swipe generates scroll momentum that continues for 500ms+.
            // Use a longer settle than the standard touchBarrier so the
            // next command's snapshot doesn't capture mid-momentum positions.
            Thread.sleep(forTimeInterval: 0.2)
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
            return ["success": true]

        case "scroll":
            // A scroll is a swipe: wait out a dismissal first, as swipe does
            // (PILOT-1258). scroll() through a handle's element id swiped
            // straight after an alert's OK and was dropped on iOS 27.
            waitForAnimationsIdle(reserveMs: 0)
            let direction = params["direction"] as? String ?? "down"
            let targetSelector: ElementSelector?
            if let scrollTo = params["scrollTo"] as? [String: Any] {
                targetSelector = SelectorParser.parse(scrollTo)
            } else {
                targetSelector = nil
            }
            if let container = params["container"] as? [String: Any] {
                let containerSel = SelectorParser.parse(container)
                let containerEl = try waitEngine.waitForElement(
                    containerSel,
                    timeoutMs: 10000,
                    elementFinder: elementFinder,
                    snapshotFinder: snapshotFinder
                )
                let xcElem = try getXCUIElement(containerEl.elementId)
                try actionExecutor.scroll(xcElem, direction: direction, targetSelector: targetSelector, in: currentTouchSpace())
            } else if let elementId = params["elementId"] as? String {
                let xcElem = try getXCUIElement(elementId)
                try actionExecutor.scroll(xcElem, direction: direction, targetSelector: targetSelector, in: currentTouchSpace())
            } else {
                try actionExecutor.scrollScreen(direction: direction, targetSelector: targetSelector, in: currentTouchSpace())
            }
            return ["success": true]

        // ─── Key Press ───

        case "pressKey":
            let key = params["key"] as? String ?? ""
            try actionExecutor.pressKey(
                key,
                waitForAnimations: { waitForAnimationsIdle(reserveMs: 0) },
                readScreen: { try snapshotFinder.settledSnapshot() },
                deadline: snapshotFinder.commandDeadline
            )
            return ["success": true]

        // ─── Drag and Drop ───

        case "dragAndDrop":
            guard let sourceParams = params["source"] as? [String: Any],
                  let targetParams = params["target"] as? [String: Any]
            else {
                throw AgentError.invalidRequest("dragAndDrop requires 'source' and 'target' params")
            }
            let timeout = params["timeout"] as? Int64 ?? 10000
            // Each end may be a cached elementId (positional/filtered handle) or
            // a selector to resolve.
            let sourceEl = try resolveDragEnd(sourceParams, timeoutMs: timeout)
            let targetEl = try resolveDragEnd(targetParams, timeoutMs: timeout)
            // Use snapshot bounds to avoid XCUIElement .frame IPC which can
            // trigger quiescence waits and hang/crash the XCTest session.
            let sourceFrame = snapshotFinder.getBounds(sourceEl.elementId)
                ?? CGRect(x: CGFloat(sourceEl.bounds.left), y: CGFloat(sourceEl.bounds.top),
                          width: CGFloat(sourceEl.bounds.width), height: CGFloat(sourceEl.bounds.height))
            let targetFrame = snapshotFinder.getBounds(targetEl.elementId)
                ?? CGRect(x: CGFloat(targetEl.bounds.left), y: CGFloat(targetEl.bounds.top),
                          width: CGFloat(targetEl.bounds.width), height: CGFloat(targetEl.bounds.height))
            // The frames are in the app's interface space, as the last
            // snapshot saw it; on a turned screen the drag is mapped into the
            // native portrait space the agent's touch takes (PILOT-1253).
            try actionExecutor.drag(
                from: sourceFrame,
                to: targetFrame,
                screen: snapshotFinder.lastSnapshotFrameSize() ?? snapshotFinder.screenSize,
                device: Self.deviceTurn(XCUIDevice.shared.orientation)
            )
            return ["success": true]

        // ─── Select Option ───

        case "selectOption":
            let optionText = params["option"] as? String
            let index = (params["index"] as? Int).flatMap { $0 >= 0 ? $0 : nil }
            guard optionText != nil || index != nil else {
                throw AgentError.invalidSelector("selectOption requires either 'option' (string) or 'index' (int)")
            }
            let element = try resolveElement(params)
            // What already carries the option's text (the trigger, the screen
            // behind, on screen or below the fold) is not the option. Read
            // just before the opening touch: putting the keyboard away or
            // settling can move it first.
            var shownBefore: [CGRect] = []
            // Opened with the same planned, held tap as tap(). A trigger off
            // screen is scrolled in by the opening tap, which moves what was
            // read before it by as much as it moved the trigger.
            let scrolled = try tapResolvedElement(element, timeoutMs: actionTimeoutMs(params), scrollsIntoView: true) {
                if let optionText { shownBefore = self.actionExecutor.textFrames(optionText) }
            }
            shownBefore = shownBefore.map { $0.offsetBy(dx: scrolled.dx, dy: scrolled.dy) }
            if let optionText {
                try actionExecutor.selectOption(optionText, shownBefore: shownBefore)
            } else if let index {
                try actionExecutor.selectOptionByIndex(index)
            }
            touchBarrier()
            return ["success": true]

        // ─── Pinch Zoom ───

        case "pinchZoom":
            // A real two-finger pinch over the element's uncovered part, or an
            // error — never a reported pinch that did not happen (PILOT-825).
            guard let scale = (params["scale"] as? NSNumber)?.doubleValue else {
                throw AgentError.invalidRequest("pinchZoom requires a numeric 'scale'")
            }
            let element = try resolveElement(params)
            putKeyboardAwayIfItWouldEatTheTouch(element)
            let gestureMs = Int64((ActionExecutor.pinchMoveDuration + ActionExecutor.pinchHoldDuration) * 1000)
            let coverBudget = max(0, actionTimeoutMs(params) - gestureMs)
            let plan = try planPinch(element, scale: scale, timeoutMs: coverBudget, reserveMs: gestureMs)
            try actionExecutor.pinch(plan, in: plannedTouchSpace())
            keyboardFirstGate.forgetTouch()
            touchBarrier()
            return ["success": true]

        // ─── Focus / Blur ───

        case "focus":
            let element = try resolveElement(params)
            let target = try focusTargetUnlessFocused(element, timeoutMs: actionTimeoutMs(params))
            if target == nil {
                // Verified focused behind a cover: nothing to do.
            } else if case .area(let area)? = target {
                actionExecutor.tap(at: CGPoint(x: area.midX, y: area.midY), in: plannedTouchSpace(), hold: tapHold(on: element))
            } else {
                let xcElem = try getXCUIElement(element.elementId)
                try actionExecutor.focus(xcElem)
            }
            snapshotFinder.recordFocusedTextInputHint(element)
            keyboardFirstGate.arm()
            return ["success": true]

        case "blur":
            let element = try resolveElement(params)
            let xcElem = try getXCUIElement(element.elementId)
            // Sync screen size: other reads of it would otherwise query the
            // app's window, which can trigger a quiescence wait.
            actionExecutor.cachedScreenSize = snapshotFinder.screenSize
            // Tapped beside it inside the screen as the last snapshot saw it.
            try actionExecutor.blur(xcElem, in: currentTouchSpace())
            snapshotFinder.clearFocusedTextInputHint()
            return ["success": true]

        case "highlight":
            let element = try resolveElement(params)
            let duration = params["duration"] as? Int64 ?? 1000
            if let xcElem = try? getXCUIElement(element.elementId) {
                try actionExecutor.highlight(xcElem, durationMs: duration)
            } else if snapshotFinder.getBounds(element.elementId) == nil {
                // Neither a live element nor the bounds it was found at:
                // surface the stale error, so the SDK re-resolves.
                _ = try getXCUIElement(element.elementId)
            }
            // Found with no live element by design (a row's accessory
            // indicator, PILOT-895, or a getByLabel match): it has the
            // bounds it was found at, which is all a highlight checks.
            return ["success": true]

        // ─── Screenshots ───

        case "screenshot":
            // Upright, with the turn the UI-mode mirror maps its touches by:
            // coordinate touches land in the native portrait space (PILOT-1235).
            let (pngData, turn) = Self.uprightPNG(XCUIScreen.main.screenshot())
            var result: [String: Any] = ["data": pngData.base64EncodedString(), "format": "png"]
            if let turn { result["orientation"] = turn }
            return result

        case "elementScreenshot":
            let element = try resolveElement(params)
            let pngData: Data
            if let xcElem = try? getXCUIElement(element.elementId) {
                pngData = Self.uprightPNG(xcElem.screenshot()).png
            } else if let frame = snapshotFinder.getBounds(element.elementId) {
                // Found with no live element by design (a row's accessory
                // indicator, PILOT-895, or a getByLabel match): the screen
                // at the bounds it was found at.
                guard let cropped = Self.screenshotPNG(of: frame) else {
                    throw AgentError.actionFailed("Element is not on screen, so it has nothing to screenshot (it may be off-screen)")
                }
                pngData = cropped
            } else {
                // Neither: surface the stale error, so the SDK re-resolves.
                _ = try getXCUIElement(element.elementId)
                throw AgentError.elementNotFound("Element '\(element.elementId)' not found. It may have gone stale.")
            }
            return ["data": pngData.base64EncodedString(), "format": "png"]

        // ─── UI Hierarchy ───

        case "openNotifications":
            try openNotificationCenter()
            return ["success": true]

        case "closeNotifications":
            try closeNotificationCenter()
            return ["success": true]

        case "getUiHierarchy":
            // Not the app's when it is not in front (see `appIsInFront`).
            if !appIsInFront() { return ["hierarchy": springBoardHierarchy()] }
            let xml = try hierarchyDumper.dump()
            return ["hierarchy": xml]

        case "captureTraceState":
            var result: [String: Any] = ["success": true]
            let wantScreenshot = params["screenshot"] as? Bool ?? false
            let wantHierarchy = params["hierarchy"] as? Bool ?? false
            // A device.systemAlert() or device.notifications() locator's
            // element is in SpringBoard, looked up on its own below; the
            // app's snapshot is only for the hierarchy then.
            let springBoardScope = SpringBoardScope.of(params)
            let scopedSelector = springBoardScope != nil ? SelectorParser.parse(params) : nil
            let hasSelector = scopedSelector == nil && SelectorParser.hasSelector(params)
            // An app that is not in front (sent to the background, to read a
            // notification on the home screen) is not read: a snapshot of a
            // suspended app waits out the accessibility timeout, past the
            // daemon's deadline, and holds up the commands after it
            // (PILOT-1632, seen on iOS 18.5 and 26.4).
            let appInFront = (wantHierarchy || hasSelector) ? appIsInFront() : true

            // Take one shared snapshot for hierarchy + element lookup.
            var snapshot: XCUIElementSnapshot?
            var snapshotError: Error?
            if appInFront && (wantHierarchy || hasSelector) {
                do {
                    snapshot = try snapshotFinder.takeSnapshot()
                } catch {
                    snapshotError = error
                }
            }

            if hasSelector, let error = snapshotError, snapshot == nil {
                throw error
            }

            if wantScreenshot {
                result["screenshotData"] = Self.uprightPNG(XCUIScreen.main.screenshot()).png.base64EncodedString()
            }
            // One snapshot of the scope for the lookup and the dump (the
            // capture has a few seconds in all), taken before either so the
            // element found and the tree stored beside it are the same screen.
            let scopedSnapshot: XCUIElementSnapshot? = springBoardScope.flatMap { try? springBoardFinder($0).takeSnapshot() }
            if wantHierarchy {
                if !appInFront {
                    // With the scope Notification Center's, that snapshot is
                    // the notification tree; otherwise take one.
                    result["hierarchyXml"] = springBoardScope == .notifications
                        ? springBoardHierarchy(from: scopedSnapshot)
                        : springBoardHierarchy()
                } else if let snapshot = snapshot {
                    result["hierarchyXml"] = hierarchyDumper.dump(from: snapshot)
                } else if snapshotError != nil {
                    result["hierarchyXml"] = hierarchyDumper.dumpFallback()
                } else {
                    result["hierarchyXml"] = try hierarchyDumper.dump()
                }
            }
            if hasSelector && !appInFront {
                result["elementFound"] = false
            } else if hasSelector {
                let selector = SelectorParser.parse(params)
                if let snapshot = snapshot,
                   let element = try? snapshotFinder.findElement(selector, fromSnapshot: snapshot) {
                    result["elementFound"] = true
                    result["element"] = element.toDict()
                } else {
                    result["elementFound"] = false
                }
            }
            if let springBoardScope, let scopedSelector {
                let finder = springBoardFinder(springBoardScope)
                let snapshot = scopedSnapshot
                if let snapshot, let element = try? finder.findElement(scopedSelector, fromSnapshot: snapshot) {
                    result["elementFound"] = true
                    result["element"] = element.toDict()
                } else {
                    result["elementFound"] = false
                }
                // What the scoped locator searched, after the app's own
                // nodes, so a trace shows the notification or alert it acted
                // on (PILOT-1632). Marked non-app: the app's locators never
                // match it. With the app not in front, the notifications are
                // in the hierarchy already (springBoardHierarchy).
                let shown = !appInFront && springBoardScope == .notifications
                if wantHierarchy, !shown, let snapshot, let xml = result["hierarchyXml"] as? String {
                    result["hierarchyXml"] = HierarchyDumper.appendingNonAppTree(hierarchyDumper.dump(from: snapshot), to: xml)
                }
            }
            return result

        // ─── Wait ───

        case "waitForIdle":
            let timeout = params["timeout"] as? Int64 ?? 5000
            waitForScreenIdle(timeoutMs: timeout)
            return ["success": true]

        case "waitForElement":
            let selector = SelectorParser.parse(params)
            let timeout = params["timeout"] as? Int64 ?? 10000
            let element = try waitEngine.waitForElement(
                selector,
                timeoutMs: timeout,
                elementFinder: elementFinder,
                snapshotFinder: snapshotFinder
            )
            return element.toDict()

        // ─── Clipboard ───

        case "setClipboard":
            let text = params["text"] as? String ?? ""
            lastClipboardText = text
            UIPasteboard.general.string = text
            return ["success": true]

        case "getClipboard":
            let text = UIPasteboard.general.string ?? lastClipboardText
            return ["text": text]

        // ─── App Lifecycle ───

        case "launchApp":
            // Reactivate the app via XCUIApplication.activate().
            // If the app was terminated, this launches a fresh process.
            // If running in background, this brings it to foreground.
            let targetApp = rebindApp(bundleId: targetBundleId(fallback: params))
            // Before activate(): the prompt stays on top of the app it launches.
            cancelLeftoverOpenInPrompt()
            targetApp.activate()
            // Wait for the state instead of a fixed 0.5 s (PILOT-976).
            // activate() normally returns with the app already in front, so
            // this costs nothing; the bound only matters for an app that does
            // not get there, which the daemon's session probe then judges.
            var inForeground = false
            let waitStarted = Date()
            _ = ObjCExceptionCatcher.catchException {
                inForeground = targetApp.wait(for: .runningForeground, timeout: 5)
            }
            NSLog(
                "[TapsmithAgent] launchApp: foreground=\(inForeground) after \(Int(Date().timeIntervalSince(waitStarted) * 1000)) ms"
            )
            // Dismiss "Save Password?" dialog from iOS Passwords framework.
            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            let notNow = springboard.buttons["Not Now"]
            if notNow.exists {
                notNow.tap()
                Thread.sleep(forTimeInterval: 0.1)
            }
            return ["success": true]

        case "terminateApp":
            let bundleId = params["bundleId"] as? String ?? params["package"] as? String
            let targetApp = bundleId.map { XCUIApplication(bundleIdentifier: $0) } ?? app
            // Verify the app actually died instead of trusting terminate()'s
            // return: under CoreSimulator pressure it can silently no-op, and
            // callers act on the result — the daemon's deep-link cold path
            // runs `simctl openurl` next, which against a still-running app
            // foregrounds it WITHOUT delivering a navigation event to the
            // app. Retry once, then report failure so the caller can escalate.
            for attempt in 0..<2 {
                _ = ObjCExceptionCatcher.catchException {
                    targetApp.terminate()
                }
                let deadline = Date(timeIntervalSinceNow: 2.0)
                while Date() < deadline {
                    if safeAppState(targetApp) == .notRunning {
                        return ["success": true]
                    }
                    Thread.sleep(forTimeInterval: 0.1)
                }
                if attempt == 0 {
                    NSLog("[TapsmithAgent] terminateApp: app still running after terminate(); retrying")
                }
            }
            throw AgentError.actionFailed(
                "terminateApp: \(bundleId ?? "target app") is still running after terminate()"
            )

        case "getAppState":
            let bundleId = params["bundleId"] as? String ?? params["package"] as? String ?? ""
            let targetApp = XCUIApplication(bundleIdentifier: bundleId)
            let state: String
            switch targetApp.state {
            case .notRunning: state = "stopped"
            case .runningBackground, .runningBackgroundSuspended: state = "background"
            case .runningForeground: state = "foreground"
            case .unknown: state = "stopped"
            @unknown default: state = "stopped"
            }
            return ["state": state]

        // Has the app drawn real content yet (PILOT-1058)? Read with the
        // warm deep-link path's own test (`AppReadiness.isRenderedContent`),
        // so "ready" on content means a warm delivery right after it is
        // applicable; or has its text-free screen held still (PILOT-1567). Never
        // launches the app: a snapshot of one that is not running reads as
        // "not yet". Running out of time is `ready: false`, not an error.
        case "waitForAppReady":
            let bundleId = targetBundleId(fallback: params)
            let timeoutMs = (params["timeout"] as? NSNumber)?.intValue ?? 10_000
            // A session can adopt an app that is already running, and a warm
            // reset reuses it, with no launchApp: cancel a leftover prompt
            // here too, at most once per LeftoverPromptCheck interval.
            if leftoverPromptCheck.due(now: Date()) {
                cancelLeftoverOpenInPrompt()
            }
            // A process launched outside the runner (simctl launch / openurl)
            // can stay invisible to an XCUIApplication bound while it was
            // still registering, and XCTest learns of it through XPC callbacks
            // on the main RunLoop. So wait by running the RunLoop, not
            // Thread.sleep, and read through a fresh binding each check. With
            // either alone, 1–4 of 20 such relaunches read no content for the
            // whole wait while the app was rendered (PILOT-1062 spike).
            // The daemon says whether a still, text-free screen may end the
            // wait (PILOT-1567): not for a React Native app, whose loading
            // shell is just as still. Absent (an older daemon): content only.
            let stillCounts = (params["stillScreen"] as? Bool) ?? false
            let outcome = AppReadiness.wait(
                timeoutMs: timeoutMs,
                now: { Date() },
                sleep: { RunLoop.current.run(until: Date(timeIntervalSinceNow: $0)) },
                stillCounts: stillCounts,
                check: { appReadinessCheck(XCUIApplication(bundleIdentifier: bundleId)) }
            )
            let reason = outcome.reason?.rawValue ?? "-"
            NSLog("[Tapsmith] waitForAppReady ready=\(outcome.ready) reason=\(reason) stillScreen=\(stillCounts) in \(outcome.elapsedMs)ms (\(outcome.checks) checks)")
            var answer: [String: Any] = ["ready": outcome.ready, "elapsedMs": outcome.elapsedMs, "checks": outcome.checks]
            if let reason = outcome.reason { answer["reason"] = reason.rawValue }
            return answer

        case "currentPackage":
            // On iOS, report the target app's bundle ID
            // XCUIApplication doesn't expose bundleID directly.
            // The target bundle ID is set via environment variable at launch.
            let bundleId = ProcessInfo.processInfo.environment["TAPSMITH_TARGET_BUNDLE_ID"] ?? ""
            return ["package": bundleId]

        case "openDeepLink":
            let urlString = params["url"] as? String ?? ""
            guard !urlString.isEmpty, let url = URL(string: urlString) else {
                throw AgentError.actionFailed("openDeepLink: missing or invalid URL")
            }
            let bundleId = targetBundleId(fallback: params)
            // Physical devices have no host-side `simctl openurl`, so the agent
            // delivers the URL itself. On simulators the daemon first tries the
            // same in-process delivery warm (with `requireUiChange` so a dropped
            // Linking event is reported, not masked); on its cold fallback the
            // daemon runs `simctl openurl` and this command only accepts any
            // remaining prompt and rebinds once the target app is foreground.
            let deliverInProcess = params["deliverInProcess"] as? Bool ?? true
            let requireUiChange = params["requireUiChange"] as? Bool ?? false
            // Declared app resets are acknowledged by the @tapsmith/react-native
            // marker's epoch advancing past this value, instead of the
            // hierarchy-change heuristic (which cannot tell a same-screen reset
            // from a dropped Linking event).
            let ackEpochGreaterThan = (params["ackEpochGreaterThan"] as? NSNumber)?.uint64Value
            // Plain navigation links are acknowledged by the marker's `nav`
            // counter — even a link to the screen already showing advances it,
            // where the hierarchy-change heuristic can only time out.
            let ackNavGreaterThan = (params["ackNavGreaterThan"] as? NSNumber)?.uint64Value
            let ackBootBefore = params["ackBootBefore"] as? String
            let targetApp = XCUIApplication(bundleIdentifier: bundleId)
            let stateBefore = safeAppState(targetApp)
            QuiescenceDisabler.disable(for: targetApp)
            var phases = PhaseClock()

            if deliverInProcess {
                // Nothing of Tapsmith's is pending yet, so an Open-in prompt
                // up now is a leftover: cancel it (a warm reset in a
                // long-lived session never launches the app). On the
                // readiness clock, as warm resets deliver a link every test;
                // in between, the wait loops below cancel rather than open a
                // prompt that this delivery cannot have raised.
                if leftoverPromptCheck.due(now: Date()) {
                    cancelLeftoverOpenInPrompt()
                }
                guard #available(iOS 16.4, *) else {
                    throw AgentError.actionFailed(
                        "openDeepLink requires iOS 16.4 or newer for in-process delivery"
                    )
                }

                // Warm delivery needs the pre-open hierarchy to verify against.
                // If the app isn't running with rendered content, warm delivery
                // isn't applicable — fail fast so the daemon can fall back to
                // its cold path instead of paying activate()'s launch cost here.
                var preOpenHierarchy: String?
                if requireUiChange {
                    var preSnapshot: XCUIElementSnapshot?
                    _ = ObjCExceptionCatcher.catchException {
                        preSnapshot = try? targetApp.snapshot()
                    }
                    guard let pre = preSnapshot, snapshotContainsContent(pre) else {
                        throw AgentError.actionFailed(
                            "openDeepLink: app is not running with rendered content; "
                                + "warm in-process delivery is not applicable"
                        )
                    }
                    preOpenHierarchy = HierarchyDumper(app: targetApp).dump(from: pre)
                    phases.lap("preSnapshot")
                }

                let activateError = ObjCExceptionCatcher.catchException {
                    targetApp.activate()
                    // Let an app brought back from the background settle
                    // before the URL arrives. One that was already in front
                    // (every per-test reset and in-test link) has nothing to
                    // settle: activate() returns at once for it.
                    if stateBefore != .runningForeground {
                        Thread.sleep(forTimeInterval: 0.15)
                    }
                }
                phases.lap("activate")
                // An activate() that raised used to skip the delivery too
                // (both ran in one catch); the verify below then reports the
                // miss and the daemon falls back to its cold path.
                let delivery = activateError == nil ? deliverWarmURL(url, bundleId: bundleId, app: targetApp) : "none"
                phases.lap("deliver")
                let ownPromptPossible = SystemAlert.deliveryMayRaiseOwnPrompt(delivery)

                if let epochBefore = ackEpochGreaterThan {
                    let outcome = waitForHooksEpoch(targetApp, greaterThan: epochBefore, bootBefore: ackBootBefore, timeout: 8.0, ownPromptPossible: ownPromptPossible)
                    phases.lap("verify")
                    switch outcome {
                    case .acknowledged(let epoch):
                        if displayAppearsBlack() {
                            throw AgentError.actionFailed(
                                "openDeepLink: display is not rendering after warm "
                                    + "in-process delivery of \(urlString)"
                            )
                        }
                        phases.lap("displayCheck")
                        _ = rebindApp(bundleId: bundleId)
                        phases.lap("rebind")
                        return ["success": true, "epochAfter": epoch, "phasesMs": phases.laps, "delivery": delivery]
                    case .hookError(let message):
                        throw AgentError.actionFailed("openDeepLink: in-app reset reported an error: \(message)")
                    case .timedOut:
                        throw AgentError.actionFailed(
                            "openDeepLink: in-app reset did not acknowledge (epoch > \(epochBefore)) "
                                + "after warm in-process delivery of \(urlString)"
                        )
                    }
                }

                if let navBefore = ackNavGreaterThan {
                    if waitForHooksNav(targetApp, greaterThan: navBefore, bootBefore: ackBootBefore, timeout: 8.0, ownPromptPossible: ownPromptPossible) {
                        phases.lap("verify")
                        if displayAppearsBlack() {
                            throw AgentError.actionFailed(
                                "openDeepLink: display is not rendering after warm "
                                    + "in-process delivery of \(urlString)"
                            )
                        }
                        phases.lap("displayCheck")
                        _ = rebindApp(bundleId: bundleId)
                        phases.lap("rebind")
                        return ["success": true, "phasesMs": phases.laps, "delivery": delivery]
                    }
                    throw AgentError.actionFailed(
                        "openDeepLink: navigation was not acknowledged (nav > \(navBefore)) "
                            + "after warm in-process delivery of \(urlString)"
                    )
                }

                if let before = preOpenHierarchy {
                    if waitForDeepLinkNavigation(targetApp, before: before, timeout: 5.0, ownPromptPossible: ownPromptPossible) {
                        phases.lap("verify")
                        // The hierarchy check can pass against a display that
                        // has stopped compositing (a11y stays healthy while
                        // the screen shows black); reject so the daemon's
                        // cold fallback recreates the render surface.
                        if displayAppearsBlack() {
                            throw AgentError.actionFailed(
                                "openDeepLink: display is not rendering after warm "
                                    + "in-process delivery of \(urlString)"
                            )
                        }
                        phases.lap("displayCheck")
                        _ = rebindApp(bundleId: bundleId)
                        phases.lap("rebind")
                        return ["success": true, "phasesMs": phases.laps, "delivery": delivery]
                    }
                    throw AgentError.actionFailed(
                        "openDeepLink: UI did not change after warm in-process "
                            + "delivery of \(urlString)"
                    )
                }
            }

            if waitForDeepLinkDestination(targetApp, timeout: 10.0) {
                // Mirror the warm path's pixel gate: a cold relaunch against a
                // compositor that has stopped rendering "succeeds" by every
                // a11y measure while the screen stays black, and reporting
                // success here carries the dead display into every following
                // test. Reject with a distinguishable error so the daemon can
                // escalate (simulator reboot) instead of trusting the a11y tree.
                if displayAppearsBlack() {
                    throw AgentError.actionFailed(
                        "openDeepLink: display is not rendering after cold "
                            + "delivery of \(urlString)"
                    )
                }
                // A cold-delivered declared reset still has to be acknowledged
                // by the in-app hook — rendered content alone is what the
                // hierarchy heuristic could not trust.
                if let epochBefore = ackEpochGreaterThan {
                    switch waitForHooksEpoch(targetApp, greaterThan: epochBefore, bootBefore: ackBootBefore, timeout: 8.0) {
                    case .acknowledged(let epoch):
                        _ = rebindApp(bundleId: bundleId)
                        return ["success": true, "epochAfter": epoch]
                    case .hookError(let message):
                        throw AgentError.actionFailed("openDeepLink: in-app reset reported an error: \(message)")
                    case .timedOut:
                        throw AgentError.actionFailed(
                            "openDeepLink: in-app reset did not acknowledge (epoch > \(epochBefore)) "
                                + "after cold delivery of \(urlString)"
                        )
                    }
                }
                if let navBefore = ackNavGreaterThan,
                   !waitForHooksNav(targetApp, greaterThan: navBefore, bootBefore: ackBootBefore, timeout: 8.0) {
                    throw AgentError.actionFailed(
                        "openDeepLink: navigation was not acknowledged (nav > \(navBefore)) "
                            + "after cold delivery of \(urlString)"
                    )
                }
                _ = rebindApp(bundleId: bundleId)
                return ["success": true]
            }
            throw AgentError.actionFailed(
                "openDeepLink: app did not reach foreground after opening \(urlString)"
            )

        case "cancelLeftoverOpenInPrompt":
            // The daemon, before its cold path's `simctl openurl` raises a
            // prompt of Tapsmith's own: one up now is a leftover.
            return ["cancelled": cancelLeftoverOpenInPrompt()]

        case "systemAlert":
            // The SpringBoard alert covering the app, for the SDK's
            // not-found message.
            guard let alert = readSpringBoardAlert() else { return ["present": false] }
            return ["present": true, "title": alert.title, "buttons": alert.buttons]

        case "takeSystemDialogEvents":
            // The alerts the agent answered since the last call, in the
            // Android agent's event shape. With `answerLeftoverAlerts` (the
            // daemon sends it only at a test boundary), first answer any
            // alert still up: it is a leftover.
            if params["answerLeftoverAlerts"] as? Bool == true {
                answerLeftoverSystemAlerts()
                // Notification Center a test left open covers the app, and
                // the next reset's link is refused while it is up
                // (LSApplicationWorkspace error 115, PILOT-1632): close it.
                if SpringBoardNotifications.isListOpen() { try? closeNotificationCenter() }
            }
            return ["events": systemAlertEvents.take()]

        case "acceptOpenInAppDialog":
            let timeoutMs = params["timeout"] as? Int64 ?? 1000
            let dismissed = acceptOpenInAppDialogIfPresent(
                timeout: TimeInterval(timeoutMs) / 1000.0
            )
            return ["success": true, "dismissed": dismissed]

        case "dismissSystemDialogs":
            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            for label in ["Open", "Allow", "OK", "Not Now", "Allow While Using App"] {
                let btn = springboard.buttons[label]
                if btn.waitForExistence(timeout: 0.3) {
                    btn.tap()
                    Thread.sleep(forTimeInterval: 0.1)
                }
            }
            return ["success": true]

        // ─── Orientation ───

        case "setOrientation":
            let orientation = params["orientation"] as? String ?? "portrait"
            let target: UIDeviceOrientation
            switch orientation.lowercased() {
            case "landscape":
                target = .landscapeLeft
            case "portrait":
                target = .portrait
            default:
                throw AgentError.actionFailed("Unknown orientation: \(orientation). Use portrait/landscape.")
            }
            // On simulators XCUIDevice.orientation is a straightforward
            // write. On physical devices iOS re-reads the accelerometer
            // almost immediately after the set and can revert if nothing is
            // driving UI re-layout. Write → settle → re-verify → optionally
            // retry once so the subsequent `getOrientation` observes the
            // requested state. If it still doesn't stick, fall through so
            // the caller sees whatever the device settled on — rotation
            // outside of Tapsmith's control is a valid platform state.
            // The setter can raise an XCTest automation issue on a loaded
            // simulator, even after the turn went through: the read-back
            // decides (RotationSettle.turnDevice, PILOT-1072).
            let turnError = RotationSettle.turnDevice(
                to: target,
                set: { orientation in
                    ObjCExceptionCatcher.catchException {
                        XCUIDevice.shared.orientation = orientation
                    }?.localizedDescription
                },
                read: {
                    var current: UIDeviceOrientation?
                    _ = ObjCExceptionCatcher.catchException {
                        current = XCUIDevice.shared.orientation
                    }
                    return current
                }
            )
            if let turnError {
                // The device may have turned part-way: what is cached about
                // the screen is no longer known to be right.
                snapshotFinder.invalidateScreenSize()
                systemAlertFinder.invalidateScreenSize()
                notificationsFinder.invalidateScreenSize()
                actionExecutor.cachedScreenSize = nil
                throw AgentError.actionFailed("Could not turn the device to \(orientation.lowercased()): \(turnError)")
            }
            // The screen size is cached and decides what counts as on screen,
            // so re-read it only once the app's window has turned: on a
            // loaded simulator it can still be portrait here (RotationSettle).
            _ = RotationSettle.waitForWindow(
                landscape: target.isLandscape,
                deadline: Date(timeIntervalSinceNow: Self.rotationSettleTimeout),
                readSize: {
                    // A failed read (an AX timeout on a loaded simulator) counts
                    // as not turned yet: the rotation itself has happened, and
                    // the caches below must still be dropped.
                    var size = CGSize.zero
                    _ = ObjCExceptionCatcher.catchException {
                        size = app.windows.firstMatch.frame.size
                    }
                    return size
                }
            )
            snapshotFinder.invalidateScreenSize()
            systemAlertFinder.invalidateScreenSize()
            notificationsFinder.invalidateScreenSize()
            // The action executor keeps its own copy (dropdown options are
            // judged against it): drop it too, so it reads the turned screen.
            actionExecutor.cachedScreenSize = nil
            return ["success": true]

        case "getOrientation":
            let orientation: String
            switch XCUIDevice.shared.orientation {
            case .landscapeLeft, .landscapeRight: orientation = "landscape"
            default: orientation = "portrait"
            }
            return ["orientation": orientation]

        // ─── Keyboard ───

        case "isKeyboardShown":
            // Shown means on screen: the same test hideKeyboard uses to decide
            // there is nothing to dismiss (PILOT-792). A keyboard element alone
            // is not enough. With a hardware keyboard attached, iOS keeps the
            // software keyboard in the tree but parks it below the screen.
            // An element with no on-screen area may also still be sliding in
            // (a call straight after a focusing tap on a slow runner), so it
            // gets the moment hideKeyboard gives it before the answer is no,
            // cut short once it is plainly parked.
            // Snapshots rather than app.keyboards.count, which waits for
            // quiescence on Xcode 26. An unreadable tree reads as not shown.
            let presence = waitWhileKeyboardSlidesIn(
                until: Date(timeIntervalSinceNow: Self.keyboardAppearGrace), stopWhenParked: true
            )
            return ["shown": presence == .onScreen]

        case "hideKeyboard":
            // Check if keyboard is actually shown before attempting dismissal.
            // A tree that cannot be read is no evidence either way: refuse
            // rather than report a keyboard gone that may still be up —
            // unless the app is not in front (a defensive call after another
            // app came to the front), which has no keyboard of its own up.
            // `app.state` is only consulted once the tree has failed: it is
            // unreliable for an externally launched app until XCUITest
            // attaches (see `dismissOpenURLDialogAndWaitForContent`).
            guard let kbSnapshot = try? snapshotFinder.takeSnapshot() else {
                let appState = safeAppState(app)
                if appState == .notRunning || appState == .runningBackground
                    || appState == .runningBackgroundSuspended {
                    snapshotFinder.clearFocusedTextInputHint()
                    return ["success": true]
                }
                throw AgentError.actionFailed("hideKeyboard could not read the screen to check for the keyboard")
            }
            guard hasKeyboardInSnapshot(kbSnapshot.dictionaryRepresentation) else {
                snapshotFinder.clearFocusedTextInputHint()
                return ["success": true]
            }

            // Let the keyboard finish appearing before planning around it. A
            // keyboard element with no on-screen area yet may still be sliding
            // in (hideKeyboard right after a focusing tap on a slow runner):
            // wait for it rather than call it "nothing to dismiss". The full
            // grace, with no early stop for a keyboard that looks parked: a
            // keyboard that has not started moving looks the same, and calling
            // it gone would report success with a keyboard about to come up.
            _ = waitWhileKeyboardSlidesIn(until: Date(timeIntervalSinceNow: Self.keyboardAppearGrace), stopWhenParked: false)
            // On screen, but possibly still sliding up: plan around where it
            // comes to rest. Usually it has long since (PILOT-1012: this was
            // a fixed 0.3 s).
            waitForKeyboardToHoldStill(within: Self.keyboardRestWait)
            do {
                try dismissKeyboard()
            } catch {
                if touchedScreen { snapshotFinder.clearFocusedTextInputHint() }
                throw error
            }
            settleAfterKeyboardDismissed()
            return ["success": true]


        // ─── Color Scheme ───

        case "setColorScheme":
            // Color scheme changes are typically handled by the daemon via xcrun simctl ui
            // The agent cannot directly change the system appearance
            let scheme = params["scheme"] as? String ?? "light"
            NSLog("[TapsmithCommand] setColorScheme '\(scheme)' — handled by daemon via simctl")
            return ["success": true]

        case "getColorScheme":
            let style = UITraitCollection.current.userInterfaceStyle
            let scheme: String
            switch style {
            case .dark: scheme = "dark"
            default: scheme = "light"
            }
            return ["scheme": scheme]

        // ─── Permissions ───

        case "grantPermission", "revokePermission":
            // Permissions are handled by the daemon via xcrun simctl privacy
            NSLog("[TapsmithCommand] \(method) — handled by daemon via simctl")
            return ["success": true]

        // ─── Ping ───

        case "ping":
            return ["pong": true]

        default:
            throw AgentError.actionFailed("Unknown method: \(method)")
        }
    }

    // MARK: - JSON Response Builders

    private func successResponse(id: String?, result: [String: Any]) -> String {
        let response: [String: Any] = [
            "id": id as Any? ?? NSNull(),
            "result": result,
        ]
        return jsonString(response) ?? "{\"id\":null,\"error\":{\"type\":\"INTERNAL_ERROR\",\"message\":\"Failed to serialize response\"}}"
    }

    private func errorResponse(id: String?, type: String, message: String) -> String {
        let response: [String: Any] = [
            "id": id as Any? ?? NSNull(),
            "error": [
                "type": type,
                "message": message,
            ],
        ]
        return jsonString(response) ?? "{\"id\":null,\"error\":{\"type\":\"INTERNAL_ERROR\",\"message\":\"Failed to serialize error response\"}}"
    }

    /// Settle time after synthesized gesture actions.
    ///
    /// Touch events travel: XCTest runner → testmanagerd (XPC) → IOKit →
    /// Simulator → App process → UIKit → React Native gesture handler.
    /// The `_XCT_synthesizeEvent` completion callback only confirms step 1.
    /// The remaining propagation takes ~50-100ms through IOKit and the
    /// simulator. Without this settle, the daemon's next command (typically
    /// `findElement` from assertion polling) can snapshot the app state
    /// before the gesture handler has fired, causing spurious failures.
    ///
    /// 60ms is sufficient on Apple Silicon / Xcode 26 for single and
    /// multi-touch events. The RunLoop pump additionally processes any
    /// pending XPC or GCD callbacks.
    private func touchBarrier() {
        Thread.sleep(forTimeInterval: 0.06)
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
    }

    private func jsonString(_ dict: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []) else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    /// After the keyboard left: off screen first, out of the tree a moment
    /// later — give it that moment, so a following command that waits for a
    /// keyboard element to appear (type()) does not find the leaving one
    /// (best effort: it is already off the screen). Then let the app's own
    /// animated relayout settle.
    private func settleAfterKeyboardDismissed(by deadline: Date? = nil) {
        var treeDeadline = Date(timeIntervalSinceNow: 1.0)
        if let deadline { treeDeadline = min(treeDeadline, deadline) }
        while keyboardPresence() == .offScreen, Date() < treeDeadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        Thread.sleep(forTimeInterval: 0.35)
        snapshotFinder.clearFocusedTextInputHint()
        keyboardFirstGate.disarm()
    }

    private static let textInputClassNames: Set<String> = Set(
        OcclusionAnalyzer.textInputTypes.map { RoleMapping.typeName(for: $0) }
    )

    /// Put the keyboard away before a touch on `element` that would only
    /// close it (PILOT-622; see `OcclusionAnalyzer.keyboardFirst`). Best
    /// effort: when the keyboard cannot be put away, or there is no time to
    /// try, the touch goes ahead as it would have.
    private func putKeyboardAwayIfItWouldEatTheTouch(_ element: ElementInfo) {
        if keyboardFirstGate.touchPending {
            // The step already ran for a touch that was not made after all
            // (the element was covered, or the daemon's touch failed) and is
            // likely being made again now. Not for an element the keyboard
            // makes no difference to.
            let stillUp = (try? snapshotFinder.takeSnapshot()).map {
                OcclusionAnalyzer(snapshot: $0, screenSize: snapshotFinder.screenSize, device: ActionExecutor.currentDeviceTurn())
                    .keyboardFirst(cachedTarget(element)) == .putKeyboardAway
            }
            if stillUp != true { keyboardFirstGate.forgetTouch() }
        }
        guard keyboardFirstGate.isArmed,
              let stepDeadline = KeyboardFirstGate.stepDeadline(now: Date(), readDeadline: commandReadDeadline)
        else { return }
        guard let snapshot = try? snapshotFinder.takeSnapshot() else { return }
        let analyzer = OcclusionAnalyzer(snapshot: snapshot, screenSize: snapshotFinder.screenSize, device: ActionExecutor.currentDeviceTurn())
        switch analyzer.keyboardFirst(cachedTarget(element)) {
        case .noKeyboard:
            keyboardFirstGate.sawNoKeyboard()
            return
        case .touchAsIs:
            return
        case .putKeyboardAway:
            break
        }
        NSLog("[TapsmithCommand] \(element.elementId): the keyboard is up and the element is in a scroll view; putting the keyboard away first")
        do {
            try dismissKeyboard(strategies: KeyboardDismissPlanner.keyboardFirstStrategies, deadline: stepDeadline)
            settleAfterKeyboardDismissed(by: stepDeadline)
        } catch {
            if touchedScreen { snapshotFinder.clearFocusedTextInputHint() }
            // Not again for every tap on this screen: each try costs seconds.
            // The next command that focuses a field arms it again.
            keyboardFirstGate.couldNotPutAway()
            NSLog("[TapsmithCommand] could not put the keyboard away first (\(error)); touching anyway")
        }
    }

    /// After a touch made with the keyboard up because the keyboard-first step
    /// could not put it away: a warning when the keyboard is gone now. It may
    /// have been the app's own doing (an `onPress` that closes the keyboard),
    /// so the touch is never failed or made again (PILOT-1495). nil, at no
    /// cost, after any other touch.
    private func warningIfTouchClosedKeyboard() -> String? {
        guard let watch = keyboardFirstGate.takeWatch(now: Date(), readDeadline: commandReadDeadline),
              waitForKeyboardDismissed(timeout: watch) else { return nil }
        NSLog("[TapsmithCommand] the keyboard closed with the touch, which may have done nothing else")
        return KeyboardFirstGate.touchWarning
    }

    /// The answer for a touch the agent made: whether the daemon is to ask
    /// `keyboardAfterTouch` about it.
    private func touchAnswer(_ key: String = "success") -> [String: Any] {
        keyboardFirstGate.touchPending ? [key: true, "keyboardStayedUp": true] : [key: true]
    }

    /// `element` as the analyzer looks for it — no live read. Its frame is
    /// the one it was just resolved with; the cached exact frame only stands
    /// in for it when the two differ by rounding (the resolved bounds are
    /// whole points), so a target that moved since it was first found is
    /// still located.
    private func cachedTarget(_ element: ElementInfo) -> OcclusionAnalyzer.Target {
        let b = element.bounds
        let resolved = CGRect(x: b.left, y: b.top, width: b.width, height: b.height)
        var frame = resolved
        if let cached = snapshotFinder.getBounds(element.elementId),
           OcclusionAnalyzer.framesMatch(cached, resolved) {
            frame = cached
        }
        let identity = snapshotFinder.getIdentity(element.elementId)
        return .init(
            frame: frame,
            elementType: identity?.elementType,
            label: identity?.label,
            identifier: identity?.identifier
        )
    }

    /// Put the software keyboard away the ways a user would, trying each in
    /// turn until it is gone (PILOT-363; see `KeyboardDismissPlanner` for
    /// what each one may touch), or throw naming what was tried. Every
    /// strategy is planned on a fresh snapshot, so a keyboard that finished
    /// leaving during the previous one's wait ends it without another touch.
    /// With a `deadline`, strategies are tried only until then and their
    /// waits end there (a touch is waiting on it).
    private func dismissKeyboard(
        strategies: [KeyboardDismissPlanner.Strategy] = KeyboardDismissPlanner.Strategy.allCases,
        deadline: Date? = nil
    ) throws {
        // Whether a strategy touched the app (it may have moved focus: the
        // return key's submit handler focusing the next field). The caller
        // clears the focused-field hint then, even when this throws.
        touchedScreen = false
        var attempts: [(KeyboardDismissPlanner.Strategy, KeyboardDismissPlanner.Outcome)] = []
        // Read once, on the first strategy that may touch the app.
        var statusBar: CGRect??
        for strategy in strategies {
            if let deadline, Date() >= deadline { break }
            guard let snapshot = try? snapshotFinder.takeSnapshot() else {
                throw AgentError.actionFailed("hideKeyboard could not read the screen to dismiss the keyboard")
            }
            guard hasKeyboardInSnapshot(snapshot.dictionaryRepresentation) else { return }
            let screen = screenSize(of: snapshot)
            if statusBar == nil { statusBar = .some(systemStatusBarRegion(screen: screen, purpose: "hideKeyboard")) }
            let planner = KeyboardDismissPlanner(
                snapshot: snapshot, screenSize: screen, device: ActionExecutor.currentDeviceTurn(), statusBar: statusBar ?? nil
            )
            // A keyboard element with nothing on screen (zero-sized, off
            // screen, after the appearance wait above) covers nothing: there is
            // nothing to put away, and no reason to touch the app or submit the
            // field. The dismissal checks below use the same notion.
            guard planner.keyboardRegion != nil else {
                NSLog("[TapsmithCommand] hideKeyboard: keyboard element has no on-screen area (a hardware keyboard parks it off screen); nothing to dismiss")
                return
            }
            let outcome = runDismissStrategy(strategy, planner: planner, deadline: deadline)
            if outcome == .keyboardStayed { touchedScreen = true }
            if outcome == .keyboardStayed,
               waitForKeyboardDismissed(timeout: Self.clipped(dismissWait(for: strategy), to: deadline)) {
                NSLog("[TapsmithCommand] hideKeyboard: dismissed by \(strategy.summary)")
                return
            }
            attempts.append((strategy, outcome))
        }
        // The last wait can end just before the keyboard leaves.
        if keyboardGoneNow() == true { return }
        throw AgentError.actionFailed(KeyboardDismissPlanner.failureMessage(attempts))
    }

    /// Where the system status bar is on the app's screen (`screen`), read
    /// from SpringBoard, which draws it: a strip along the top on an iPhone, a
    /// column at the right edge on the iPhone Duo simulator (PILOT-1262).
    /// A touch there goes to the bar, not the app: hideKeyboard keeps its
    /// touches off it (it opens Control Center), and an element under it is
    /// covered by it. nil when SpringBoard cannot be read (`purpose` names the
    /// caller in the log).
    private func systemStatusBarRegion(screen: CGSize, purpose: String) -> CGRect? {
        let started = Date()
        guard let snapshot = try? XCUIApplication(bundleIdentifier: "com.apple.springboard").snapshot() else {
            NSLog("[TapsmithCommand] \(purpose): could not read SpringBoard for the status bar")
            return nil
        }
        let region = KeyboardDismissPlanner.statusBarRegion(
            springboard: OcclusionAnalyzer(snapshot: snapshot, screenSize: screen, device: ActionExecutor.currentDeviceTurn())
        )
        NSLog("[TapsmithCommand] \(purpose): status bar at \(region.map { NSCoder.string(for: $0) } ?? "nowhere known") (\(Int(Date().timeIntervalSince(started) * 1000)) ms)")
        return region
    }

    /// `wait`, cut short so it ends by `deadline` (never negative).
    private static func clipped(_ wait: TimeInterval, to deadline: Date?) -> TimeInterval {
        guard let deadline else { return wait }
        return max(0, min(wait, deadline.timeIntervalSinceNow))
    }

    /// How long hideKeyboard gives an on-screen keyboard to come to rest.
    private static let keyboardRestWait: TimeInterval = 0.3

    /// Wait, at most `within`, until two reads of the keyboard's frames a
    /// moment apart agree.
    private func waitForKeyboardToHoldStill(within wait: TimeInterval) {
        let deadline = Date(timeIntervalSinceNow: wait)
        var frames = keyboardReading()?.frames
        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
            let again = keyboardReading()?.frames
            if let again, again == frames, !again.isEmpty { return }
            frames = again
        }
    }

    /// How long a keyboard element with no on-screen area gets to slide in
    /// before isKeyboardShown and hideKeyboard treat it as not on screen.
    private static let keyboardAppearGrace: TimeInterval = 1.5
    /// How long setOrientation waits for the app's window to turn. An app
    /// that does not rotate waits it out, so it is kept short.
    private static let rotationSettleTimeout: TimeInterval = 2

    /// Set by `dismissKeyboard`: whether any strategy touched the screen.
    private var touchedScreen = false

    /// How long to wait for the keyboard to leave after a strategy ran.
    private func dismissWait(for strategy: KeyboardDismissPlanner.Strategy) -> TimeInterval {
        // The drag strategy waits after each of its drags itself.
        strategy == .scrollSwipe ? 0 : 1.5
    }

    /// How long to wait for the keyboard to leave after one dismiss drag.
    private static let dragWait: TimeInterval = 2.0

    /// Run one dismiss strategy. `.keyboardStayed` means it touched the screen
    /// (the caller waits to see whether the keyboard left); `.notPossible`
    /// means nothing was touched.
    private func runDismissStrategy(
        _ strategy: KeyboardDismissPlanner.Strategy,
        planner: KeyboardDismissPlanner,
        deadline: Date? = nil
    ) -> KeyboardDismissPlanner.Outcome {
        let screen = snapshotFinder.screenSize
        // The planner's points are in the app's interface space, as its
        // snapshot saw it (the keyboard's own frames too: `KeyboardSpace`
        // turns them there); the touch presses them where this maps them, so
        // a drag still goes up the screen as it is turned.
        let space = ActionExecutor.touchSpace(screen: planner.screen.size)
        switch strategy {
        case .scrollSwipe:
            let focusedFrame = snapshotFinder.liveFocusedTextInput()?.frame
            guard let start = planner.scrollSwipeStart(focusedFrame: focusedFrame) else {
                return .notPossible("the field is not in a scroll view with room clear of its controls above the keyboard")
            }
            let dy = CGFloat(screen.height) * KeyboardDismissPlanner.swipeFraction
            let dx = CGFloat(screen.width) * KeyboardDismissPlanner.swipeFraction
            guard EventSynthesizer.swipe(
                from: space.point(start), to: space.point(CGPoint(x: start.x, y: start.y - dy)), duration: 0.05
            ) else { return .notPossible("the drag could not be synthesized") }
            // Gone already: the caller's wait after this return sees that at once.
            if waitForKeyboardDismissed(timeout: Self.clipped(Self.dragWait, to: deadline)) { return .keyboardStayed }
            if let deadline, Date() >= deadline { return .keyboardStayed }
            // A horizontal scroll view drags sideways — planned again, since the
            // first drag may have scrolled a control under the old point.
            guard let snapshot = try? snapshotFinder.takeSnapshot(),
                  hasKeyboardInSnapshot(snapshot.dictionaryRepresentation),
                  let again = KeyboardDismissPlanner(
                      snapshot: snapshot, screenSize: screenSize(of: snapshot), device: ActionExecutor.currentDeviceTurn(),
                      statusBar: planner.statusBar
                  ).scrollSwipeStart(focusedFrame: snapshotFinder.liveFocusedTextInput()?.frame)
            else { return .keyboardStayed }
            let againSpace = ActionExecutor.touchSpace(screen: screenSize(of: snapshot))
            _ = EventSynthesizer.swipe(
                from: againSpace.point(again), to: againSpace.point(CGPoint(x: again.x - dx, y: again.y)), duration: 0.05
            )
            _ = waitForKeyboardDismissed(timeout: Self.clipped(Self.dragWait, to: deadline))
            return .keyboardStayed
        case .dismissKey:
            guard let key = planner.dismissKey() else { return .notPossible("this keyboard has none") }
            guard EventSynthesizer.tap(at: space.point(key), hold: TapTiming.hold(for: .key)) else { return .notPossible("the tap could not be synthesized") }
            return .keyboardStayed
        case .blankTap:
            guard let field = snapshotFinder.liveFocusedTextInput() else {
                return .notPossible("no focused text field to tap beside")
            }
            guard let point = planner.blankPoint(focusedFrame: field.frame) else {
                return .notPossible("no blank spot beside the field above the keyboard")
            }
            // A blank spot: nothing known is there.
            guard EventSynthesizer.tap(at: space.point(point), hold: TapTiming.hold(for: nil)) else { return .notPossible("the tap could not be synthesized") }
            return .keyboardStayed
        case .returnKey:
            switch planner.returnKey(focusedInput: snapshotFinder.liveFocusedTextInput()?.elementType) {
            case .notPossible(let why):
                return .notPossible(why)
            case .press:
                // Typed rather than tapped: a key tap aimed at a keyboard that
                // starts leaving would land on the app behind it.
                guard actionExecutor.typeTextWithoutFocus("\n") else {
                    return .notPossible("the key press could not be synthesized")
                }
                return .keyboardStayed
            }
        }
    }

    /// Poll the snapshot tree until the keyboard disappears or the deadline
    /// passes. Returns true once the keyboard is gone.
    /// Always checks at least once, so a zero timeout is a single check.
    private func waitForKeyboardDismissed(timeout: TimeInterval) -> Bool {
        let deadline = Date(timeIntervalSinceNow: timeout)
        while true {
            if keyboardGoneNow() == true { return true }
            if Date() >= deadline { return false }
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    /// Whether one snapshot shows no keyboard on screen (none in the tree, or
    /// one left with no on-screen area — the same test the dismiss loop
    /// starts each strategy with): nil when the tree could not be read or
    /// came back empty (mid-transition, a slow runner), which is no evidence
    /// the keyboard left.
    private func keyboardGoneNow() -> Bool? {
        keyboardPresence().map { $0 != .onScreen }
    }

    private enum KeyboardPresence { case absent, offScreen, onScreen }

    /// What one snapshot shows of the keyboard: none in the tree, an element
    /// with no on-screen area, or a keyboard on screen. nil when the tree
    /// could not be read or came back empty.
    private func keyboardPresence() -> KeyboardPresence? {
        keyboardReading()?.presence
    }

    /// `keyboardPresence()` plus the keyboard elements' frames.
    private func keyboardReading() -> (presence: KeyboardPresence, frames: [CGRect])? {
        guard let snapshot = try? app.snapshot(),
              !snapshot.dictionaryRepresentation.isEmpty else { return nil }
        guard hasKeyboardInSnapshot(snapshot.dictionaryRepresentation) else { return (.absent, []) }
        let planner = KeyboardDismissPlanner(
            snapshot: snapshot, screenSize: screenSize(of: snapshot), device: ActionExecutor.currentDeviceTurn()
        )
        return (planner.keyboardRegion == nil ? .offScreen : .onScreen, planner.keyboardFrames)
    }

    /// `XCUIDevice.orientation` as `HidTouch` takes it.
    private static func deviceTurn(_ orientation: UIDeviceOrientation) -> HidTouch.DeviceTurn {
        ActionExecutor.deviceTurn(orientation)
    }

    /// How the agent's synthesized touch places the point of a touch planned
    /// by `planTouch` (`TouchSpace`): by the app's window as the plan's
    /// snapshot saw it (the cached screen size misses a rotation Tapsmith did
    /// not make), and the way the device is turned now.
    private func plannedTouchSpace() -> TouchSpace {
        ActionExecutor.touchSpace(screen: plannedScreenSize ?? snapshotFinder.lastSnapshotFrameSize() ?? snapshotFinder.screenSize)
    }

    /// `plannedTouchSpace` for a gesture planned on the last snapshot or on
    /// live frames (`XCUIElement.frame`), which follow the app's window now.
    private func currentTouchSpace() -> TouchSpace {
        ActionExecutor.touchSpace(screen: snapshotFinder.lastSnapshotFrameSize() ?? snapshotFinder.screenSize)
    }

    /// The screen as `snapshot` saw it: the application element's frame,
    /// which follows any rotation — the cached `screenSize` is refreshed only
    /// by setOrientation and a rebind, so after a rotation Tapsmith did not
    /// make it can put an on-screen keyboard off its screen. The cached size
    /// when the frame is empty.
    private func screenSize(of snapshot: XCUIElementSnapshot) -> CGSize {
        let size = snapshot.frame.size
        return size.width > 0 && size.height > 0 ? size : snapshotFinder.screenSize
    }

    /// While the keyboard element is in the tree with no on-screen area, give
    /// it until `deadline` to slide in. With `stopWhenParked`, stop early once
    /// it looks parked there (a hardware keyboard attached), which
    /// `ParkedKeyboardWatch` tells from a frame that stops changing — only for
    /// a read-only answer, since a keyboard that has not started moving looks
    /// the same. Returns the last presence read (nil: the tree could not be
    /// read).
    private func waitWhileKeyboardSlidesIn(until deadline: Date, stopWhenParked: Bool) -> KeyboardPresence? {
        var watch = ParkedKeyboardWatch()
        var reading = keyboardReading()
        while let current = reading, current.presence == .offScreen, Date() < deadline,
              !(stopWhenParked && watch.isParked(after: current.frames)) {
            Thread.sleep(forTimeInterval: 0.15)
            reading = keyboardReading()
        }
        return reading?.presence
    }

    /// Check if a keyboard is visible in the snapshot tree by looking for
    /// the Keyboard element type (elementType 56 = XCUIElement.ElementType.keyboard).
    private func hasKeyboardInSnapshot(_ dict: [XCUIElement.AttributeName: Any]) -> Bool {
        if let typeRaw = dict[XCUIElement.AttributeName(rawValue: "elementType")] as? UInt,
           typeRaw == XCUIElement.ElementType.keyboard.rawValue {
            return true
        }
        if let children = dict[XCUIElement.AttributeName(rawValue: "children")] as? [[XCUIElement.AttributeName: Any]] {
            for child in children {
                if hasKeyboardInSnapshot(child) { return true }
            }
        }
        return false
    }
}

/// An `XCUIElementSnapshot` as `AppReadiness.inspect` reads it.
private struct ReadinessSnapshot: AppReadiness.Node {
    let snapshot: XCUIElementSnapshot

    var isContentType: Bool { CommandHandler.isReadinessContentType(snapshot.elementType) }
    var isApplication: Bool { snapshot.elementType == .application }
    var isWindow: Bool { snapshot.elementType == .window }
    var typeCode: UInt { snapshot.elementType.rawValue }
    var label: String { snapshot.label }
    var identifier: String { snapshot.identifier }
    var frame: CGRect { snapshot.frame }
    var childNodes: [AppReadiness.Node] { snapshot.children.map { ReadinessSnapshot(snapshot: $0) } }
}

// MARK: - Notifications (device.notifications(), PILOT-1632)

/// SpringBoard's notification UI: a banner's window, and Notification
/// Center (the cover sheet, which is also the lock screen). Both show each
/// notification as a `NotificationShortLookView` (measured on iOS 18.5).
enum SpringBoardNotifications {
    /// The cover sheet's window: Notification Center, or the lock screen.
    static let listWindowId = "SBCoverSheetWindow"
    /// The view each notification is drawn in, in a banner and in the list.
    static let notificationViewId = "NotificationShortLookView"
    /// How long Notification Center may take to open or close after a swipe.
    static let settleTimeout: TimeInterval = 3
    /// How long a notification swiped open in Notification Center may take to close the list.
    static let openTimeout: TimeInterval = 2
    /// How long Notification Center's slide takes to come to rest once its window is up.
    static let slideSettle: TimeInterval = 0.6

    private static var springboard: XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    /// What `device.notifications()` searches: Notification Center when it
    /// is open, else the window of the banner on screen. When neither is up
    /// the element does not exist, which the finder reads as "nothing on
    /// screen" (SpringBoardScope.notifications.noneMessage).
    static func root(in springboard: XCUIApplication) -> XCUIElement {
        let list = springboard.windows.matching(identifier: listWindowId).firstMatch
        var open = false
        _ = ObjCExceptionCatcher.catchException { open = list.exists }
        if open { return list }
        return springboard.windows.containing(.any, identifier: notificationViewId).firstMatch
    }

    /// How long a banner stays up at most, by itself.
    static let bannerLife: TimeInterval = 7

    /// Wait up to `timeout` while a banner is on screen (and Notification
    /// Center is not open).
    static func waitForBannerGone(timeout: TimeInterval) {
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            var up = false
            _ = ObjCExceptionCatcher.catchException {
                up = springboard.windows.containing(.any, identifier: notificationViewId).firstMatch.exists
            }
            guard up, !isListOpen() else { return }
            Thread.sleep(forTimeInterval: 0.2)
        }
    }

    /// Whether Notification Center (or the lock screen) is showing.
    static func isListOpen() -> Bool {
        var open = false
        _ = ObjCExceptionCatcher.catchException {
            open = springboard.windows.matching(identifier: listWindowId).firstMatch.exists
        }
        return open
    }

    /// Wait up to `timeout` for Notification Center to be `open` or not.
    static func waitForList(open: Bool, timeout: TimeInterval) -> Bool {
        let deadline = Date(timeIntervalSinceNow: timeout)
        repeat {
            if isListOpen() == open { return true }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < deadline
        return isListOpen() == open
    }
}
