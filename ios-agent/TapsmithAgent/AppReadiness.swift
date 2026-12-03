import CoreGraphics
import Foundation

/// "Has the app drawn real content yet?" — the poll loop behind the
/// `waitForAppReady` command (PILOT-1058; the Android agent's equivalent is
/// PILOT-976).
///
/// Right after a launch, a React Native app's accessibility tree is a bare
/// shell (application, window, a few empty containers) for as long as its JS
/// bundle takes to render. A warm deep link or a hooks-marker read sent into
/// that gap misfires: the warm path finds "no rendered content" and falls back
/// to a cold relaunch, and the marker is not there to read. The daemon and
/// the SDK wait on this before handing a freshly launched app back.
///
/// A first screen with no such element at all (a custom-drawn canvas, a
/// Metal or game view, an empty screen) never gives that answer, so `wait`
/// also ends on a screen that has stopped changing (PILOT-1567, as the
/// Android agent does since PILOT-1564): once `stillMinMs` have passed, the
/// app's nodes holding the same types, frames and child counts for
/// `stillForMs`. The screen counts only once the app has put up a view (a
/// node below its window with an area); an app with no window yet is not
/// still, it is not there. Unlike Android, an empty screen counts: XCTest
/// shows a plain view and a custom-drawn one alike (`Other`, unlabelled), so
/// the two cannot be told apart. A screen whose nodes keep moving (SpriteKit
/// exposes its sprites) keeps the wait on content. A React Native app never
/// ends on a still screen (the caller says which apps are): while its bundle
/// loads it shows the same bare, still shell, with nothing yet to take a deep
/// link or show the hooks marker.
///
/// The caller supplies the check (a snapshot of the app read for
/// user-meaningful elements) and the clock, so the loop is plain Foundation
/// for the host-side unit tests.
enum AppReadiness {
    /// Pause between checks. A not-yet-rendered app's snapshot is small.
    static let pollInterval: TimeInterval = 0.1

    /// How long a wait runs before a still screen can end it.
    static let stillMinMs = 1_000

    /// How long the app's nodes must stay the same for the screen to count as still.
    static let stillForMs = 500

    /// One element of the app's snapshot, as `inspect` reads it. The agent
    /// adapts `XCUIElementSnapshot`; the unit tests build trees by hand.
    protocol Node {
        /// A text, input or control type (see `isRenderedContent`).
        var isContentType: Bool { get }
        var isApplication: Bool { get }
        var isWindow: Bool { get }
        /// The XCTest element type's raw value, for the fingerprint.
        var typeCode: UInt { get }
        var label: String { get }
        var identifier: String { get }
        var frame: CGRect { get }
        var childNodes: [Node] { get }
    }

    /// What one check saw: whether the app shows content, and a fingerprint
    /// of its nodes that `wait` compares between checks to see a still
    /// screen; `nil` while the app has no view below its window yet.
    struct Check: Equatable {
        let content: Bool
        let screen: Int?
    }

    /// Walk the app's snapshot from `root`: stop at the first content node
    /// (`isRenderedContent`), and fingerprint the nodes on the way (type,
    /// frame and child count, in walk order).
    static func inspect(_ root: Node) -> Check {
        var hasher = Hasher()
        var drawn = false
        var stack: [Node] = [root]
        while let node = stack.popLast() {
            if isRenderedContent(node.isContentType, node.isApplication, node.label, node.identifier) {
                return Check(content: true, screen: nil)
            }
            let children = node.childNodes
            let frame = node.frame
            hasher.combine(node.typeCode)
            hasher.combine(frame.origin.x)
            hasher.combine(frame.origin.y)
            hasher.combine(frame.size.width)
            hasher.combine(frame.size.height)
            hasher.combine(children.count)
            if children.isEmpty, !node.isApplication, !node.isWindow,
               frame.width > 0, frame.height > 0 {
                drawn = true
            }
            stack.append(contentsOf: children.reversed())
        }
        return Check(content: false, screen: drawn ? hasher.finalize() : nil)
    }

    /// Whether one element of the app's tree shows the app has drawn real
    /// content: a text, input or control type (`isContentType`, decided by the
    /// caller from the XCTest element type), or any element other than the
    /// application node with a non-blank label or identifier. The second
    /// clause covers screens built only from labelled containers — React
    /// Native Pressables and testID'd Views come through as
    /// `XCUIElementTypeOther` — which would otherwise never read as ready.
    /// The bare shell after a launch (window and containers with neither)
    /// still does not count, nor does the application node, which carries the
    /// app's name from launch on. The SDK's dump-based fallback (for an
    /// agent without `waitForAppReady`) shares the label/identifier clause
    /// but not the type shortcut, so an unlabelled text, control or image
    /// counts only here.
    static func isRenderedContent(
        _ isContentType: Bool,
        _ isApplication: Bool,
        _ label: String,
        _ identifier: String
    ) -> Bool {
        if isContentType { return true }
        if isApplication { return false }
        return !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Why `wait` ended ready: the app showed content, or its screen held still.
    enum Reason: String {
        case content
        case still
    }

    /// What `wait` found: whether the app became ready, why, after how long
    /// and how many checks.
    struct Outcome {
        let ready: Bool
        let elapsedMs: Int
        let checks: Int
        var reason: Reason?
    }

    /// Run `check` until it finds content, or the screen it fingerprints has
    /// held still for `stillForMs` with at least `stillMinMs` gone, or
    /// `timeoutMs` has passed; it checks at least once and never sleeps past
    /// the bound. With `stillCounts` false (a React Native app) only content
    /// ends it. A check that could not read the app (`nil`: no snapshot, its
    /// main thread busy) counts as "not yet" and as a change. Running out of
    /// time is an answer, not an error: callers then go on.
    static func wait(
        timeoutMs: Int,
        now: () -> Date,
        sleep: (TimeInterval) -> Void,
        stillCounts: Bool,
        check: () -> Check?
    ) -> Outcome {
        let start = now()
        let budget = TimeInterval(max(timeoutMs, 0)) / 1000
        var checks = 0
        var lastScreen: Int?
        var stillSince = start
        while true {
            checks += 1
            let seen = check()
            let checkedAt = now()
            let elapsed = checkedAt.timeIntervalSince(start)
            let elapsedMs = Int((elapsed * 1000).rounded())
            if seen?.content == true {
                return Outcome(ready: true, elapsedMs: elapsedMs, checks: checks, reason: .content)
            }
            let screen = seen?.screen
            if screen == nil || screen != lastScreen { stillSince = checkedAt }
            lastScreen = screen
            let stillMs = Int((checkedAt.timeIntervalSince(stillSince) * 1000).rounded())
            if stillCounts, screen != nil, elapsedMs >= stillMinMs, stillMs >= stillForMs {
                return Outcome(ready: true, elapsedMs: elapsedMs, checks: checks, reason: .still)
            }
            // In whole milliseconds: a remainder too small to move the clock
            // must not keep the loop sleeping for nothing.
            if elapsedMs >= max(timeoutMs, 0) { return Outcome(ready: false, elapsedMs: elapsedMs, checks: checks) }
            sleep(min(pollInterval, budget - elapsed))
        }
    }
}
