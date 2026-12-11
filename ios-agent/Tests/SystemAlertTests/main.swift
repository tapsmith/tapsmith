// Unit tests for SystemAlert: which SpringBoard alert is a leftover
// "Open in “App”?" prompt, how an alert is described in error messages, and
// the bounded queue of alerts the agent answered for the daemon to collect.

import Foundation

var failures = 0

func expect(_ name: String, _ ok: Bool) {
    if ok {
        print("ok   \(name)")
    } else {
        failures += 1
        print("FAIL \(name)")
    }
}

let openIn = SystemAlert(title: "Open in “priya-app”?", buttons: ["Cancel", "Open"])

expect("an Open-in prompt with Cancel and Open is recognised", openIn.isOpenInPrompt)
expect(
    "with straight quotes too",
    SystemAlert(title: "Open in \"My App\"?", buttons: ["Cancel", "Open"]).isOpenInPrompt
)
expect(
    "not without a Cancel button (nothing safe to press)",
    !SystemAlert(title: "Open in “priya-app”?", buttons: ["Open"]).isOpenInPrompt
)
expect(
    "not without an Open button (some other alert)",
    !SystemAlert(title: "Open in “priya-app”?", buttons: ["Cancel", "OK"]).isOpenInPrompt
)
expect(
    "not a permission prompt",
    !SystemAlert(
        title: "“Example” Would Like to Send You Notifications",
        buttons: ["Don’t Allow", "Allow"]
    ).isOpenInPrompt
)
expect(
    "not an alert whose title only mentions opening",
    !SystemAlert(title: "Could not open in Safari", buttons: ["Cancel", "Open"]).isOpenInPrompt
)

expect(
    "an alert is described by its title and buttons",
    openIn.description == "\"Open in “priya-app”?\" (buttons: Cancel, Open)"
)
expect(
    "an untitled alert says so",
    SystemAlert(title: "", buttons: ["OK"]).description == "an untitled alert (buttons: OK)"
)
expect(
    "an alert without buttons says so",
    SystemAlert(title: "Updating", buttons: []).description == "\"Updating\" (no buttons)"
)
expect(
    "the covering sentence names the alert, why locators miss, and the call that answers it",
    openIn.coveringSentence == "A system alert is covering the app: \"Open in “priya-app”?\" " +
        "(buttons: Cancel, Open). Locators only see the app under test, so nothing behind the alert " +
        "can be found, tapped or typed into until it is closed: answer it with " +
        "device.systemAlert().getByRole(\"button\", { name: \"Cancel\", exact: true }).tap(), " +
        "or close it on the device."
)

let notifications = SystemAlert(
    title: "“Example” Would Like to Send You Notifications",
    buttons: ["Don’t Allow", "Allow"]
)
expect("the suggested call names a button that is not a denial",
       notifications.answerCall == "device.systemAlert().getByRole(\"button\", { name: \"Allow\", exact: true }).tap()")
expect("the first button that is not a denial, in the alert's order",
       SystemAlert(title: "loc", buttons: ["Allow Once", "Allow While Using App", "Don’t Allow"]).answerCall
           .contains("name: \"Allow Once\""))
expect("a denial-only alert suggests its only button",
       SystemAlert(title: "x", buttons: ["Don't Allow"]).answerCall.contains("name: \"Don't Allow\""))
expect("a label with quotes is escaped as a JavaScript string",
       SystemAlert(title: "x", buttons: ["Say \"hi\""]).answerCall.contains("name: \"Say \\\"hi\\\"\""))
expect("an alert without buttons suggests the shape of the call",
       SystemAlert(title: "x", buttons: []).answerCall
           == "device.systemAlert().getByRole(\"button\", { name: \"…\", exact: true }).tap()")

// The locators of `device.systemAlert()` (PILOT-1379).
expect("a selector scoped to the system alert is recognised",
       SystemAlertScope.isScoped(["scope": "systemAlert", "text": "Allow"]))
expect("so is an element id the alert's finder handed out",
       SystemAlertScope.isScoped(["elementId": SystemAlertScope.idPrefix + "abc"]))
expect("so is a gesture whose nested selector is the alert's",
       SystemAlertScope.isScoped(["selector": ["scope": "systemAlert", "text": "Allow"], "direction": "up"])
           && SystemAlertScope.isScoped(["container": ["scope": "systemAlert", "role": "list"]])
           && SystemAlertScope.isScoped(["source": ["elementId": SystemAlertScope.idPrefix + "abc"], "target": ["text": "x"]]))
expect("a gesture's nested app selectors are not",
       !SystemAlertScope.isScoped(["selector": ["text": "Allow"], "region": ["left": 0]])
           && !SystemAlertScope.isScoped(["source": ["text": "a"], "target": ["text": "b"]]))
expect("the app's selectors and ids are not",
       !SystemAlertScope.isScoped(["text": "Allow"]) && !SystemAlertScope.isScoped(["elementId": "abc"])
           && !SystemAlertScope.isScoped(["scope": "", "text": "Allow"]))
expect("no alert up reads as no match",
       SystemAlertScope.isNoAlert(AgentError.elementNotFound(SystemAlertScope.noAlertMessage)))
expect("a failed read of an alert that is up, or a bad selector, is an error, not \"no alert\"",
       !SystemAlertScope.isNoAlert(AgentError.internalError("Reading the system alert failed after retries: timeout"))
           && !SystemAlertScope.isNoAlert(AgentError.invalidSelector("bad pattern"))
           && !SystemAlertScope.isNoAlert(AgentError.elementNotFound("No element matched")))
expect("the refusal names the SDK call and what does work",
       SystemAlertScope.refusal(method: "typeText").hasPrefix("type() does not work")
           && SystemAlertScope.refusal(method: "typeText").contains("tap()"))
expect("the refusal names screenshot() for an element screenshot",
       SystemAlertScope.refusal(method: "elementScreenshot").hasPrefix("screenshot() does not work"))
expect("a command with no SDK name keeps its own",
       SystemAlertScope.refusal(method: "touchDown").hasPrefix("touchDown does not work"))

// The locators of `device.notifications()` (PILOT-1632): a scope of their own.
let notificationsScope = SpringBoardScope.notifications
expect("a selector scoped to the notifications is theirs, not the alert's",
       SpringBoardScope.of(["scope": "notifications", "text": "Ada"]) == notificationsScope
           && !SystemAlertScope.isScoped(["scope": "notifications", "text": "Ada"]))
expect("so is an element id their finder handed out, and a gesture's nested selector",
       SpringBoardScope.of(["elementId": notificationsScope.idPrefix + "abc"]) == notificationsScope
           && SpringBoardScope.of(["selector": ["scope": "notifications", "text": "Ada"]]) == notificationsScope)
expect("the alert's selectors stay the alert's, and the app's are neither",
       SpringBoardScope.of(["scope": "systemAlert", "text": "Allow"]) == .systemAlert
           && SpringBoardScope.of(["text": "Ada"]) == nil
           && SpringBoardScope.of(["elementId": "abc"]) == nil)
expect("the two scopes' ids never overlap",
       !notificationsScope.idPrefix.hasPrefix(SpringBoardScope.systemAlert.idPrefix)
           && !SpringBoardScope.systemAlert.idPrefix.hasPrefix(notificationsScope.idPrefix))
expect("nothing on screen reads as no match for the notifications only",
       notificationsScope.isNone(AgentError.elementNotFound(notificationsScope.noneMessage))
           && !SystemAlertScope.isNoAlert(AgentError.elementNotFound(notificationsScope.noneMessage))
           && !notificationsScope.isNone(AgentError.elementNotFound(SystemAlertScope.noAlertMessage)))
expect("the notifications' refusal names them",
       notificationsScope.refusal(method: "longPress").hasPrefix("longPress() does not work on a notification's elements (device.notifications())"))
expect("a selector's scope name finds its scope",
       SpringBoardScope.named("notifications") == notificationsScope && SpringBoardScope.named(nil) == nil
           && SpringBoardScope.named("app") == nil)

do {
    var queue = SystemAlertEvents(capacity: 3)
    expect("an empty queue takes nothing", queue.take().isEmpty)
    queue.record(title: "Open in “a”?", button: "Cancel", timestampMs: 1)
    queue.record(title: "Open in “b”?", button: "Cancel", timestampMs: 2)
    let taken = queue.take()
    expect("records come back oldest first", taken.map { $0["title"] as? String } == ["Open in “a”?", "Open in “b”?"])
    expect("as the daemon's event shape", taken.first?["owner"] as? String == "com.apple.springboard"
        && taken.first?["kind"] as? String == "open-in-prompt"
        && taken.first?["button"] as? String == "Cancel"
        && taken.first?["ownedByTarget"] as? Bool == false
        && taken.first?["timestampMs"] as? Int64 == 1)
    expect("taking empties the queue", queue.take().isEmpty)
    for i in 0..<5 { queue.record(title: "t\(i)", button: "Cancel", timestampMs: Int64(i)) }
    expect("the queue keeps only the newest `capacity` records",
           queue.take().map { $0["title"] as? String } == ["t2", "t3", "t4"])
}

do {
    var check = LeftoverPromptCheck(interval: 15)
    let t0 = Date(timeIntervalSince1970: 1_000)
    expect("the first readiness check of a process looks", check.due(now: t0))
    expect("one soon after does not (warm resets wait for readiness every test)",
           !check.due(now: t0.addingTimeInterval(5)))
    expect("one after the interval looks again (a long-lived session's next run)",
           check.due(now: t0.addingTimeInterval(16)))
    expect("and restarts the interval", !check.due(now: t0.addingTimeInterval(20)))
    check.checked(at: t0.addingTimeInterval(40))
    expect("a launch's own check restarts it too", !check.due(now: t0.addingTimeInterval(50)))
    expect("until the interval has passed since it", check.due(now: t0.addingTimeInterval(56)))
}

expect("a delivery through testmanagerd raises no prompt of Tapsmith's own",
       !SystemAlert.deliveryMayRaiseOwnPrompt("daemon"))
expect("XCUIApplication.open can (the physical-device and fallback path)",
       SystemAlert.deliveryMayRaiseOwnPrompt("xctest"))
expect("an unanswered testmanagerd request may have fallen back: assume it can",
       SystemAlert.deliveryMayRaiseOwnPrompt("daemon-timeout"))
expect("so may anything unknown", SystemAlert.deliveryMayRaiseOwnPrompt("none"))

// What a leftover alert is answered with at a test boundary
// (answerLeftoverSystemAlerts): SystemDialogPolicy, never a denial.
expect("a leftover Open-in prompt is cancelled, not opened",
       openIn.leftoverAnswer == "Cancel")
expect("a notification prompt is allowed",
       SystemAlert(title: "“Example” Would Like to Send You Notifications",
                   buttons: ["Don’t Allow", "Allow"]).leftoverAnswer == "Allow")
expect("a location prompt is allowed while using the app, in the policy's order",
       SystemAlert(title: "Allow “Example” to use your location?",
                   buttons: ["Allow Once", "Allow While Using App", "Don’t Allow"]).leftoverAnswer
           == "Allow While Using App")
expect("an alert with an OK button is acknowledged",
       SystemAlert(title: "Cannot Connect", buttons: ["OK"]).leftoverAnswer == "OK")
expect("an alert with no allow-style button is dismissed",
       SystemAlert(title: "Save Password?", buttons: ["Not Now", "Save Password"]).leftoverAnswer == "Not Now")
expect("an alert whose only button is a denial is left up",
       SystemAlert(title: "“Example” Would Like to Access the Camera",
                   buttons: ["Don’t Allow"]).leftoverAnswer == nil)
expect("so is one with buttons the policy does not know",
       SystemAlert(title: "Software Update", buttons: ["Later", "Install Now"]).leftoverAnswer == nil)
expect("and one with no buttons",
       SystemAlert(title: "Updating", buttons: []).leftoverAnswer == nil)
expect("labels match whole, so a denial that contains an allow label is never pressed",
       SystemAlert(title: "x", buttons: ["Don't Allow", "Don’t Allow", "Allow Full Access?"]).leftoverAnswer == nil)

do {
    var queue = SystemAlertEvents(capacity: 3)
    queue.record(title: "“Example” Would Like to Send You Notifications", button: "Allow",
                 kind: SystemAlertEvents.leftoverAlertKind, timestampMs: 7)
    let taken = queue.take()
    expect("a leftover alert is recorded with its own kind",
           taken.first?["kind"] as? String == "leftover-alert" && taken.first?["button"] as? String == "Allow")
}

expect("one check cancels a few stacked leftover prompts, not an unbounded number",
       SystemAlert.maxLeftoverPromptsPerCheck == 3)

// Answering an alert by tap (PILOT-1635): SpringBoard drops a touch while the
// alert is still animating in, so the agent taps once its picture holds
// still, then checks that the alert answered, failing the tap if it did not.
do {
    let location = SystemAlert(title: "Allow “Tapsmith Bench” to use your location?",
                               buttons: ["Precise: On", "Allow Once", "Allow While Using App", "Don’t Allow"])
    expect("an alert that closed answered the tap", SystemAlertTap.answered(before: location, now: .none))
    expect("so did one that changed (a toggle such as Precise flips its own label)",
           SystemAlertTap.answered(
               before: location,
               now: .up(SystemAlert(title: location.title,
                                    buttons: ["Precise: Off", "Allow Once", "Allow While Using App", "Don’t Allow"]))))
    expect("and one replaced by the next alert",
           SystemAlertTap.answered(before: location,
                                   now: .up(SystemAlert(title: "“Tapsmith Bench” Would Like to Send You Notifications",
                                                        buttons: ["Don’t Allow", "Allow"]))))
    expect("the same alert, unchanged, did not take it", !SystemAlertTap.answered(before: location, now: .up(location)))
    expect("a read that failed is not a closed alert, so a dropped tap is never taken for an answered one",
           !SystemAlertTap.answered(before: location, now: .unreadable))
    expect("only a read alert is an alert", SystemAlertRead.up(location).alert == location
           && SystemAlertRead.none.alert == nil && SystemAlertRead.unreadable.alert == nil)
    expect("an unreadable alert after a tap says the tap could not be checked",
           SystemAlertTap.unreadableMessage(tapped: true) ==
               "Tapped the system alert, but could not read it afterwards to check that it took the tap: " +
               "SpringBoard did not answer the accessibility query, which happens on a heavily loaded machine.")
    expect("and before one, that it could not be tapped",
           SystemAlertTap.unreadableMessage(tapped: false).hasPrefix("Could not read the system alert to tap it: "))

    var steady = SystemAlertTap.SteadyAnswer(before: location)
    let flipped = SystemAlert(title: location.title,
                              buttons: ["Precise: Off", "Allow Once", "Allow While Using App", "Don’t Allow"])
    expect("one read that shows an answer is not enough", !steady.shows(after: .up(flipped)))
    expect("a second alike read confirms it", steady.shows(after: .up(flipped)))
    var blip = SystemAlertTap.SteadyAnswer(before: location)
    expect("a read that lost part of the alert, then the alert as it was, is no answer",
           !blip.shows(after: .up(SystemAlert(title: location.title, buttons: ["Allow Once"])))
               && !blip.shows(after: .up(location)) && !blip.shows(after: .up(location)))
    var closed = SystemAlertTap.SteadyAnswer(before: location)
    expect("an alert missing from one read only is no answer",
           !closed.shows(after: .none) && !closed.shows(after: .up(location)))
    expect("an alert gone from two reads in a row closed", !closed.shows(after: .none) && closed.shows(after: .none))
    var gone = SystemAlertTap.SteadyAnswer(before: location)
    expect("failed reads never confirm an answer",
           !gone.shows(after: .unreadable) && !gone.shows(after: .unreadable))
    var next = SystemAlertTap.SteadyAnswer(before: location)
    let camera = SystemAlert(title: "“Tapsmith Bench” Would Like to Access the Camera", buttons: ["Don’t Allow", "Allow"])
    expect("the next queued alert, once it is read twice, is an answer",
           !next.shows(after: .none) && !next.shows(after: .up(camera)) && next.shows(after: .up(camera)))

    var still = SystemAlertTap.StillImage()
    let a = Data([1, 2, 3]), b = Data([1, 2, 4])
    let t0 = Date(timeIntervalSince1970: 500)
    func at(_ ms: Double) -> Date { t0.addingTimeInterval(ms / 1000) }
    expect("one picture says nothing about motion", !still.holds(after: a, at: at(0)))
    expect("a picture unlike the last is still moving", !still.holds(after: b, at: at(100)))
    expect("two alike in a row are not enough: a render stall can freeze one frame of the animation",
           !still.holds(after: b, at: at(200)))
    expect("alike pictures spanning the hold time hold still",
           still.holds(after: b, at: at(100 + SystemAlertTap.stillSpan * 1000)))
    expect("and a change after that is motion again", !still.holds(after: a, at: at(500)))
    expect("which starts the span over", !still.holds(after: a, at: at(600)))
    var unread = SystemAlertTap.StillImage()
    expect("a picture that could not be taken never holds still",
           !unread.holds(after: nil, at: at(0)) && !unread.holds(after: nil, at: at(1000)))
    var gap = SystemAlertTap.StillImage()
    _ = gap.holds(after: a, at: at(0))
    _ = gap.holds(after: nil, at: at(100))
    expect("and breaks a run of alike ones", !gap.holds(after: a, at: at(400)))

    let start = Date(timeIntervalSince1970: 1000)
    expect("the budget is the action's timeout",
           SystemAlertTap.deadline(start: start, timeoutMs: 8000, readDeadline: nil) == start.addingTimeInterval(8))
    expect("or a default when the daemon sent none",
           SystemAlertTap.deadline(start: start, timeoutMs: 0, readDeadline: nil)
               == start.addingTimeInterval(SystemAlertTap.defaultBudget))
    expect("never past the daemon's read deadline, less a read's worst case and a margin to answer in",
           SystemAlertTap.deadline(start: start, timeoutMs: 30000, readDeadline: start.addingTimeInterval(10))
               == start.addingTimeInterval(10 - SystemAlertTap.readCost - SystemAlertTap.replyMargin))
    expect("a read of the alert can take the whole accessibility timeout",
           SystemAlertTap.readCost >= 2.0)

    let end = start.addingTimeInterval(5)
    expect("a tap's answer is waited for to the end of the budget: a slow SpringBoard is not a failure",
           SystemAlertTap.answerWaitEnd(tappedAt: start, deadline: start.addingTimeInterval(30), readDeadline: nil)
               == start.addingTimeInterval(30))
    expect("and for the answer window in full even near the end of the budget, so no tap goes unchecked",
           SystemAlertTap.answerWaitEnd(tappedAt: end, deadline: end, readDeadline: nil)
               == end.addingTimeInterval(SystemAlertTap.answerWindow))
    expect("but no read starts too late to finish before the daemon's read deadline",
           SystemAlertTap.answerWaitEnd(tappedAt: start, deadline: start.addingTimeInterval(30),
                                        readDeadline: start.addingTimeInterval(10))
               == start.addingTimeInterval(10 - SystemAlertTap.readCost - SystemAlertTap.replyMargin))

    expect("a tap a still alert did not answer points at what was tapped",
           SystemAlertTap.notTakenMessage(location, seconds: 5.2, heldStill: true) ==
               "Tapped the system alert, but it did not respond within 5.2 s: \(location.description) " +
               "is still up, unchanged. The alert's buttons answer it; a tap on its text does nothing. " +
               "On a heavily loaded machine SpringBoard can also take longer: a longer timeout on the tap gives it more time.")
    expect("a tap on an alert whose picture still moved points at the animation",
           SystemAlertTap.notTakenMessage(location, seconds: 2, heldStill: false) ==
               "Tapped the system alert, but it did not respond within 2.0 s: \(location.description) " +
               "is still up, unchanged. Its picture was still changing when it was tapped, and SpringBoard ignores " +
               "touches on an alert that is still animating in, which takes longer on a heavily loaded machine.")
}

if failures > 0 {
    print("\(failures) failure(s)")
    exit(1)
}
print("SystemAlert: all passed")
