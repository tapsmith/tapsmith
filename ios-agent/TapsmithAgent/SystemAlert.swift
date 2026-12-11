import Foundation

/// A SpringBoard alert on screen: its title and its buttons' labels, read
/// from one snapshot (CommandHandler.readSpringBoardAlert).
///
/// Locators only see the app under test, so an alert SpringBoard draws over
/// it (an "Open in “App”?" prompt a dev tool left behind, a permission
/// prompt) hides every element underneath without appearing in the app's
/// hierarchy. The agent names it in the errors such an alert causes, cancels
/// a leftover "Open in" prompt before it launches the app, and answers any
/// alert still up at a test boundary (`leftoverAnswer`).
struct SystemAlert: Equatable {
    let title: String
    let buttons: [String]

    /// SpringBoard's confirmation for a custom URL scheme, "Open in “App”?",
    /// with its Cancel and Open buttons. `xcrun simctl openurl` (which
    /// `npx expo run:ios` ends with) raises it, and it stays up across app
    /// relaunches until someone answers it. English only, like the
    /// daemon's own deep-link handling of the same prompt.
    var isOpenInPrompt: Bool {
        title.hasPrefix("Open in ") && buttons.contains("Cancel") && buttons.contains("Open")
    }

    /// The button that answers this alert when it is a leftover: one still up
    /// when a test has ended, or when an app reset begins, so nothing the
    /// next test does can have raised it. An "Open in" prompt is cancelled
    /// (see `cancelLeftoverOpenInPrompt`); anything else is answered per
    /// SystemDialogPolicy: the first allow-style label it has, in the
    /// policy's order, else the first dismissive one. Labels match whole, so
    /// a denial ("Don’t Allow") is never pressed: iOS asks for a permission
    /// once per bundle id, and a denial stays until the app is reinstalled.
    /// Nil when no button is safe to press; the alert then stays up and is
    /// named in the errors it causes.
    var leftoverAnswer: String? {
        if isOpenInPrompt { return "Cancel" }
        for label in SystemDialogPolicy.allowButtonLabels + SystemDialogPolicy.dismissButtonLabels
        where buttons.contains(label) {
            return label
        }
        return nil
    }

    /// `"Title" (buttons: A, B)`, for error messages and logs.
    var description: String {
        let name = title.isEmpty ? "an untitled alert" : "\"\(title)\""
        let list = buttons.isEmpty ? "no buttons" : "buttons: \(buttons.joined(separator: ", "))"
        return "\(name) (\(list))"
    }

    /// Leftover "Open in" prompts one check cancels at most. Each unanswered
    /// `simctl openurl` (say `npx expo run:ios` run twice) queues another,
    /// shown as soon as the one before it closes; the bound keeps a prompt
    /// that will not close from holding the check.
    static let maxLeftoverPromptsPerCheck = 3

    /// Whether a warm deep-link delivery, by how it went (`deliverWarmURL`'s
    /// answer), can have raised an "Open in" prompt of Tapsmith's own.
    /// testmanagerd's open-URL request ("daemon") hands the URL to the app
    /// without one, so a prompt seen after it was left by something else
    /// and is cancelled, not opened. `XCUIApplication.open` ("xctest") can
    /// raise one, and so may anything that might have fallen back to it.
    static func deliveryMayRaiseOwnPrompt(_ delivery: String) -> Bool {
        delivery != "daemon"
    }

    /// The sentence an error appends when this alert is up.
    var coveringSentence: String {
        "A system alert is covering the app: \(description). " +
            "Locators only see the app under test, so nothing behind the alert can be found, " +
            "tapped or typed into until it is closed: answer it with \(answerCall), " +
            "or close it on the device."
    }

    /// The SDK call that presses one of this alert's buttons by name
    /// (`device.systemAlert()`, PILOT-1379): its first button that is not a
    /// denial, as an example — the reader picks the answer. Kept in step with
    /// the SDK's own (`systemAlertHint`, locator-miss-hint.ts).
    var answerCall: String {
        let button = buttons.first { !Self.isDenial($0) } ?? buttons.first ?? "…"
        return "device.systemAlert().getByRole(\"button\", { name: \(Self.jsString(button)), exact: true }).tap()"
    }

    /// "Don’t Allow" and its spellings: never suggested while another button is there.
    private static func isDenial(_ label: String) -> Bool {
        let lower = label.lowercased()
        return lower.hasPrefix("don’t") || lower.hasPrefix("don't")
    }

    /// `text` as a double-quoted JavaScript string literal.
    private static func jsString(_ text: String) -> String {
        "\"" + text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
    }
}

/// A place in SpringBoard locators can search instead of the app: the
/// frontmost alert (`device.systemAlert()`, PILOT-1379), or the
/// notifications (`device.notifications()`, PILOT-1632). Selectors with its
/// `name` as their scope search it, through a finder of its own
/// (CommandHandler.springBoardFinder) whose element ids carry `idPrefix`, so
/// a later command on one of its ids goes back to it.
struct SpringBoardScope: Equatable {
    /// The selector's `scope` value.
    let name: String
    /// What every id its finder hands out starts with.
    let idPrefix: String
    /// The not-found message when what it searches is not on screen (no
    /// alert is up; no banner, and Notification Center is closed), which a
    /// search reads as no match.
    let noneMessage: String
    /// Its elements, as refusals name them.
    let elements: String
    /// What it searches, as a failed read names it.
    let what: String

    static let systemAlert = SpringBoardScope(
        name: "systemAlert",
        idPrefix: "system-alert:",
        noneMessage: "No system alert is up (device.systemAlert() found no alert over the app)",
        elements: "a system alert's elements (device.systemAlert())",
        what: "the system alert"
    )

    static let notifications = SpringBoardScope(
        name: "notifications",
        idPrefix: "notifications:",
        noneMessage: "No notification is on screen (device.notifications() found no notification banner, "
            + "and Notification Center is not open)",
        elements: "a notification's elements (device.notifications())",
        what: "the notifications"
    )

    static let all = [systemAlert, notifications]

    /// The scope a command's params address, if any.
    static func of(_ params: [String: Any]) -> SpringBoardScope? {
        all.first { $0.isScoped(params) }
    }

    /// The scope of a selector's `scope` value.
    static func named(_ name: String?) -> SpringBoardScope? {
        all.first { $0.name == name }
    }

    /// Whether a command's params address this scope: a selector with its
    /// name, one of its finder's ids, or a nested selector with either.
    func isScoped(_ params: [String: Any]) -> Bool {
        if (params["scope"] as? String) == name { return true }
        if let id = params["elementId"] as? String, id.hasPrefix(idPrefix) { return true }
        // A selector nested in a gesture's params (a scroll step's element,
        // a scroll's container, a drag's ends): only the app's finders read
        // those, so the command is the scope's, and refused.
        return Self.nestedSelectorKeys.contains { key in
            (params[key] as? [String: Any]).map(isScoped) ?? false
        }
    }

    /// The params of the agent's gestures that carry a selector of their own.
    private static let nestedSelectorKeys = ["selector", "container", "scrollTo", "startElement", "source", "target"]

    /// Whether `error` is this scope's "nothing on screen", which a search
    /// reads as no match; any other error (a failed read, an invalid
    /// selector) is the search's error.
    func isNone(_ error: Error) -> Bool {
        if case AgentError.elementNotFound(let message) = error { return message == noneMessage }
        return false
    }

    /// The error for a command that does not work on this scope's elements.
    func refusal(method: String) -> String {
        "\(SystemAlertScope.sdkNames[method] ?? method) does not work on \(elements): " +
            "they can be found, read and asserted on, and tapped with tap()."
    }
}

/// The locators of `device.systemAlert()` (PILOT-1379): selectors with scope
/// `systemAlert` search SpringBoard's frontmost alert (SpringBoardScope.systemAlert).
enum SystemAlertScope {
    static let scope = SpringBoardScope.systemAlert
    /// The selector's `scope` value.
    static var name: String { scope.name }
    /// What every id the alert's finder hands out starts with.
    static var idPrefix: String { scope.idPrefix }
    /// The not-found message when no system alert is up to search.
    static var noAlertMessage: String { scope.noneMessage }

    static func isScoped(_ params: [String: Any]) -> Bool { scope.isScoped(params) }
    static func isNoAlert(_ error: Error) -> Bool { scope.isNone(error) }
    static func refusal(method: String) -> String { scope.refusal(method: method) }

    /// The SDK call an agent command comes from, as the user wrote it.
    static let sdkNames: [String: String] = [
        "typeText": "type()", "clearText": "clear()", "elementScreenshot": "screenshot()",
        "doubleTap": "doubleTap()", "longPress": "longPress()", "scroll": "scroll()",
        "scrollStepFind": "scrollIntoView()", "scrollStepPoints": "scrollIntoView()",
        "dragAndDrop": "dragTo()", "swipe": "swipe()", "pinchZoom": "pinchIn()/pinchOut()",
        "focus": "focus()", "blur": "blur()", "selectOption": "selectOption()",
        "highlight": "highlight()",
    ]
}

/// The alerts the agent answered on its own, oldest first, until the daemon
/// takes them (`takeSystemDialogEvents`). Each is the daemon's
/// SystemDialogEvent shape, as the Android agent reports its own. Bounded,
/// so a daemon that never asks (an older one) cannot grow it without limit.
struct SystemAlertEvents {
    let capacity: Int
    private var events: [[String: Any]] = []

    init(capacity: Int = 20) {
        self.capacity = capacity
    }

    /// The kind of a leftover "Open in" prompt cancelled before a launch.
    static let openInPromptKind = "open-in-prompt"
    /// The kind of an alert answered at a test boundary
    /// (`SystemAlert.leftoverAnswer`).
    static let leftoverAlertKind = "leftover-alert"

    /// Record an alert the agent answered with `button`.
    mutating func record(title: String, button: String, kind: String = openInPromptKind, timestampMs: Int64) {
        events.append([
            "title": title,
            "owner": "com.apple.springboard",
            "ownedByTarget": false,
            "kind": kind,
            "button": button,
            "timestampMs": timestampMs,
        ])
        if events.count > capacity {
            events.removeFirst(events.count - capacity)
        }
    }

    /// Every record so far, oldest first; empties the queue.
    mutating func take() -> [[String: Any]] {
        defer { events.removeAll() }
        return events
    }
}

/// When a readiness check (`waitForAppReady`) looks for a leftover "Open in"
/// prompt. Not on every call: warm resets wait for readiness every test, and
/// the SpringBoard query costs tens of milliseconds. Not once per agent
/// process either: a session can adopt an app that is already running long
/// after the agent started. So at most once per `interval`, which any other
/// check (a launch, a link delivery: `checked(at:)`) also restarts. Warm
/// link deliveries check on the same clock; in between, their wait loops
/// cancel any prompt the delivery cannot have raised
/// (`deliveryMayRaiseOwnPrompt`), so a leftover is not opened. A prompt a
/// readiness check skips stays up and is named in errors.
struct LeftoverPromptCheck {
    let interval: TimeInterval
    private var last: Date?

    init(interval: TimeInterval = 15) {
        self.interval = interval
    }

    /// Whether to look now; when it says yes, the interval restarts.
    mutating func due(now: Date) -> Bool {
        if let last, now.timeIntervalSince(last) < interval { return false }
        last = now
        return true
    }

    /// A check made elsewhere (a launch) at `now`.
    mutating func checked(at now: Date) {
        last = now
    }
}

/// One read of SpringBoard's frontmost alert: none up, the read failed, or
/// the alert as read. A failed read is not "none": a check that took it for
/// a closed alert would report a dropped tap as taken.
enum SystemAlertRead: Equatable {
    case none
    case unreadable
    case up(SystemAlert)

    /// The alert, when one was read.
    var alert: SystemAlert? {
        if case .up(let alert) = self { return alert }
        return nil
    }
}

/// Answering a system alert by tap (`device.systemAlert()…tap()`, PILOT-1635).
///
/// SpringBoard drops every touch on an alert that is still animating in (or
/// out), and nothing XCTest reports shows it: the alert and its buttons have
/// their final frames, and are hittable, from the first moment they are in
/// the tree. Only the alert's picture moves (it fades and scales in, about
/// 0.3 s, longer on a loaded host). So, as Playwright waits for an element to
/// be stable before it clicks, the agent taps once the alert's pictures have
/// stayed alike for `stillSpan` (`StillImage`), or once `settleCap` has passed (long
/// after any presentation), then checks that the alert answered
/// (`answered`), until the action's budget ends. A tap the alert does not
/// answer is an error, never a success. It is not made again: SpringBoard
/// may only be slow to show it took it, and a second press would undo a
/// toggle's first (the location alert's "Precise: On").
enum SystemAlertTap {
    /// How long the agent waits for the alert to hold still before tapping
    /// anyway: something drawn under its translucent backdrop (a spinner, the
    /// location alert's map) can keep its picture changing, and by then the
    /// alert has long finished appearing.
    static let settleCap: TimeInterval = 1.5
    /// Between two pictures of the alert, on top of the ~70 ms one takes.
    static let settleInterval: TimeInterval = 0.03
    /// How long a tap's answer is waited for at least, even past the budget:
    /// an alert takes a tap at once, and leaves the tree when its dismissal
    /// ends, a few hundred ms later.
    static let answerWindow: TimeInterval = 2.0
    /// Between two reads of the alert while waiting for its answer.
    static let answerPoll: TimeInterval = 0.1
    /// How long a failed read of the alert is retried before it decides.
    static let rereadWindow: TimeInterval = 1.0
    /// The budget when the daemon sent no timeout.
    static let defaultBudget: TimeInterval = 5
    /// Left before the daemon's read deadline, to send the answer in.
    static let replyMargin: TimeInterval = 0.5
    /// How long one read of the alert (an accessibility query, or a picture
    /// of it) can take: XCTest's accessibility timeout (`AccessibilityTimeout`,
    /// 2 s) plus slack, as `SnapshotRetry` counts a try.
    static let readCost: TimeInterval = 2.5

    /// The latest a read of the alert may start and still be answered before
    /// the daemon stops waiting: past its read deadline the daemon (on a
    /// physical device) restarts the agent and sends the tap again.
    static func lastReadStart(readDeadline: Date) -> Date {
        readDeadline.addingTimeInterval(-(readCost + replyMargin))
    }

    /// Whether a tap reached the alert: it closed, or it changed (a toggle
    /// such as the location alert's "Precise: On" flips its own label, and
    /// the next queued alert replaces it). A read that failed says neither.
    static func answered(before: SystemAlert, now: SystemAlertRead) -> Bool {
        switch now {
        case .none: return true
        case .unreadable: return false
        case .up(let alert): return alert != before
        }
    }

    /// Whether the reads after a tap show an answer: two reads in a row
    /// alike, and both answered (`answered`). One read is not enough: an
    /// accessibility read on a loaded host can come back missing part of the
    /// alert, or without it, and that alone must not pass for an answer.
    struct SteadyAnswer {
        let before: SystemAlert
        private var last: SystemAlertRead?

        init(before: SystemAlert) {
            self.before = before
        }

        mutating func shows(after now: SystemAlertRead) -> Bool {
            defer { last = now }
            return SystemAlertTap.answered(before: before, now: now) && now == last
        }
    }

    /// The error when SpringBoard's alert could not be read to check a tap:
    /// `tapped` says whether a tap was made.
    static func unreadableMessage(tapped: Bool) -> String {
        (tapped
            ? "Tapped the system alert, but could not read it afterwards to check that it took the tap"
            : "Could not read the system alert to tap it") +
            ": SpringBoard did not answer the accessibility query, which happens on a heavily loaded machine."
    }

    /// The end of the action's budget: its timeout from the start, or
    /// `defaultBudget`, never past the last read the daemon's read deadline
    /// leaves time for (`lastReadStart`).
    static func deadline(start: Date, timeoutMs: Int64, readDeadline: Date?) -> Date {
        let budget = timeoutMs > 0 ? Double(timeoutMs) / 1000 : defaultBudget
        let end = start.addingTimeInterval(budget)
        guard let readDeadline else { return end }
        return min(end, lastReadStart(readDeadline: readDeadline))
    }

    /// Until when a tap made at `tappedAt` is given to answer: the rest of
    /// the budget (`deadline`), so a SpringBoard slow to close the alert is
    /// not a failure, and at least `answerWindow` even past it, so no tap is
    /// ever reported unchecked. Never past the last read the daemon's read
    /// deadline leaves time for (`lastReadStart`).
    static func answerWaitEnd(tappedAt: Date, deadline: Date, readDeadline: Date?) -> Date {
        let end = max(tappedAt.addingTimeInterval(answerWindow), deadline)
        guard let readDeadline else { return end }
        return min(end, lastReadStart(readDeadline: readDeadline))
    }

    /// The error when the alert did not answer the tap: made on an alert
    /// seen to hold still (`heldStill`), or on one whose picture still moved.
    static func notTakenMessage(_ alert: SystemAlert, seconds: TimeInterval, heldStill: Bool) -> String {
        let head = "Tapped the system alert, but it did not respond within \(String(format: "%.1f", seconds)) s: " +
            "\(alert.description) is still up, unchanged. "
        if heldStill {
            return head + "The alert's buttons answer it; a tap on its text does nothing. " +
                "On a heavily loaded machine SpringBoard can also take longer: a longer timeout on the tap gives it more time."
        }
        return head + "Its picture was still changing when it was tapped, and SpringBoard ignores touches on an alert " +
            "that is still animating in, which takes longer on a heavily loaded machine."
    }

    /// How long the alert's pictures must stay alike to count as still:
    /// longer than a render stall on a loaded host, which can freeze one
    /// frame of the presentation across two pictures (~100 ms apart).
    static let stillSpan: TimeInterval = 0.25

    /// Whether the alert's picture holds still: the pictures alike for
    /// `stillSpan`, from the first of them. A picture that could not be taken
    /// (nil) never counts, and breaks a run of alike ones.
    struct StillImage {
        private var last: Data?
        private var since: Date?

        mutating func holds(after image: Data?, at time: Date) -> Bool {
            guard let image else {
                last = nil
                return false
            }
            guard image == last, let since else {
                last = image
                since = time
                return false
            }
            return time.timeIntervalSince(since) >= SystemAlertTap.stillSpan
        }
    }
}
