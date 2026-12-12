import Foundation

/// Deadline bookkeeping for one occlusion-aware touch plan (PILOT-223):
/// how long to keep re-checking a covered element, when a slow check has run
/// too late to act on, and how long an unhittable element that keeps moving
/// gets to settle. Kept free of XCUITest so the host unit tests can drive it
/// with a fake clock (`ios-agent/Tests/run-unit-tests.sh`).
struct TouchPlanClock {
    /// Re-check interval while something covers the element.
    static let pollSeconds: TimeInterval = 0.25
    /// Room left before the daemon's read deadline for the touch itself and
    /// the answer to reach the daemon.
    static let readDeadlineMarginSeconds: TimeInterval = 1
    /// Fallback when the daemon did not say how long it waits (an older
    /// daemon): past the budget by more than this, assume its usual timeout +
    /// 5 s read deadline is close.
    static let lateSeconds: TimeInterval = 4
    /// How long an unhittable element that cannot be matched in the tree
    /// (moving between the two reads) is re-read before the coordinate
    /// fallback — independent of the budget, so a zero budget still settles
    /// and a long one does not stall.
    static let unlocatedSettleSeconds: TimeInterval = 1
    /// A pass slower than this, and than twice the usual pass
    /// (`UsualPass`), read a screen that may have changed while it ran: a
    /// cover that came up meanwhile (an overlay sliding in as a screen opens,
    /// PILOT-1639) is not in it, so a clear verdict from it is checked again,
    /// at most `maxSlowPassRechecks` times per plan. Relative to the app's
    /// usual pass because an iOS pass reads the whole tree afresh: on a large
    /// screen every pass is slow, and checking each one again would only
    /// double the cost of every touch.
    static let slowPassSeconds: TimeInterval = 0.15
    static let maxSlowPassRechecks = 2

    let deadline: Date
    let timeoutMs: Int64
    /// When the daemon gives up on this command: its `readTimeoutMs`, counted
    /// from when the command arrived. nil from an older daemon.
    let readDeadline: Date?
    /// Time the caller still needs after acting starts (a long press's hold).
    let reserveSeconds: TimeInterval
    private var firstUnlocated: Date?
    private var slowPassRechecks = 0

    init(start: Date, timeoutMs: Int64, readDeadline: Date? = nil, reserveSeconds: TimeInterval = 0) {
        self.timeoutMs = timeoutMs
        self.deadline = start.addingTimeInterval(Double(max(0, timeoutMs)) / 1000)
        self.readDeadline = readDeadline
        self.reserveSeconds = reserveSeconds
    }

    /// How long to sleep before the next check of a covered element, or nil
    /// when the deadline has passed and the plan should give up.
    func sleepBeforeNextPass(at now: Date) -> TimeInterval? {
        let remaining = deadline.timeIntervalSince(now)
        guard remaining > 0 else { return nil }
        return min(Self.pollSeconds, remaining)
    }

    /// Whether a check that ended at `now` finished too late to act on: the
    /// touch (plus any reserved hold) could not answer before the daemon gives
    /// up, and would land in the middle of whatever the test does next.
    func isTooLateToAct(at now: Date) -> Bool {
        if let readDeadline {
            return now.addingTimeInterval(reserveSeconds + Self.readDeadlineMarginSeconds) > readDeadline
        }
        // Older daemon: a zero budget is a single check on its default deadline.
        return timeoutMs > 0 && now.timeIntervalSince(deadline) > Self.lateSeconds
    }

    /// Called on each clear verdict: whether the pass that began at
    /// `passStart` and ended at `now` was slow enough to check again first,
    /// against the session's `usualPass` (nil before any was recorded).
    mutating func shouldCheckClearAgain(passStart: Date, at now: Date, usualPass: TimeInterval?) -> Bool {
        let slowerThan = max(Self.slowPassSeconds, 2 * (usualPass ?? 0))
        guard now.timeIntervalSince(passStart) > slowerThan,
              slowPassRechecks < Self.maxSlowPassRechecks else { return false }
        slowPassRechecks += 1
        return true
    }

    /// Called on each unlocated check: whether the element has had its settle
    /// window and should get the coordinate fallback now.
    mutating func shouldFallBackWhenUnlocated(at now: Date) -> Bool {
        let since = firstUnlocated ?? now
        firstUnlocated = since
        return now.timeIntervalSince(since) >= Self.unlocatedSettleSeconds
    }
}

/// How long a touch-plan pass usually takes in this agent session: a moving
/// average of recent passes, each counted as at most twice the average so
/// far, so one stalled pass does not make every later slow pass look usual.
/// The first counts as at most `TouchPlanClock.slowPassSeconds`: the first
/// pass of a session is often a cold, slow one.
struct UsualPass {
    private(set) var seconds: TimeInterval?

    mutating func record(_ pass: TimeInterval) {
        guard let usual = seconds else {
            seconds = min(pass, TouchPlanClock.slowPassSeconds)
            return
        }
        seconds = usual * 0.8 + min(pass, 2 * usual) * 0.2
    }
}
