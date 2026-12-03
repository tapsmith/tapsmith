// Unit tests for AppReadiness (PILOT-1058, PILOT-1567): the poll loop behind
// the agent's `waitForAppReady` command, driven with a fake clock, and the
// snapshot walk that feeds it.

import CoreGraphics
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

/// A fake clock: `sleep` advances it, and each check costs `checkCost` seconds.
final class FakeClock {
    var now = Date(timeIntervalSince1970: 1_000_000)
    var sleeps: [TimeInterval] = []
    func sleep(_ s: TimeInterval) {
        sleeps.append(s)
        now = now.addingTimeInterval(s)
    }
}

/// A check that found content, and one that found nothing the app drew (no
/// view below its window yet), so never still.
let content = AppReadiness.Check(content: true, screen: nil)
let blank = AppReadiness.Check(content: false, screen: nil)

// Ready on the first check: one check, no sleep.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep, stillCounts: true) { content }
    expect("ready at once: ready", outcome.ready)
    expect("ready at once: one check", outcome.checks == 1)
    expect("ready at once: no sleep", clock.sleeps.isEmpty)
    expect("ready at once: reason content", outcome.reason == .content)
}

// The empty shell for a while, then content: keeps polling until it appears.
do {
    let clock = FakeClock()
    var calls = 0
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep, stillCounts: true) {
        calls += 1
        return calls >= 4 ? content : blank
    }
    expect("content on the 4th check: ready", outcome.ready)
    expect("content on the 4th check: four checks", outcome.checks == 4)
    expect("polls at the poll interval",
           clock.sleeps.allSatisfy { abs($0 - AppReadiness.pollInterval) < 1e-9 })
    expect("elapsed counts the sleeps", outcome.elapsedMs == Int((3 * AppReadiness.pollInterval * 1000).rounded()))
}

// Never ready: an answer at the bound, not an error, and never sleeps past it.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 250, now: { clock.now }, sleep: clock.sleep, stillCounts: true) { blank }
    expect("never ready: not ready", !outcome.ready)
    expect("never ready: elapsed reaches the bound", outcome.elapsedMs >= 250)
    let slept = clock.sleeps.reduce(0, +)
    expect("never ready: never sleeps past the bound", slept <= 0.25 + 1e-9)
    expect("never ready: checks again after the last sleep", outcome.checks == clock.sleeps.count + 1)
}

// A zero budget still checks once.
do {
    let clock = FakeClock()
    var calls = 0
    let outcome = AppReadiness.wait(timeoutMs: 0, now: { clock.now }, sleep: clock.sleep, stillCounts: true) {
        calls += 1
        return blank
    }
    expect("zero budget: one check", calls == 1 && outcome.checks == 1)
    expect("zero budget: no sleep", clock.sleeps.isEmpty)
    expect("zero budget: not ready", !outcome.ready)
}

// A slow check that overruns the budget ends the wait without another sleep.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 500, now: { clock.now }, sleep: clock.sleep, stillCounts: true) {
        clock.now = clock.now.addingTimeInterval(0.6)
        return blank
    }
    expect("slow check: one check", outcome.checks == 1)
    expect("slow check: no sleep after the budget is spent", clock.sleeps.isEmpty)
}

// What counts as rendered content, one element at a time.
do {
    let counts = AppReadiness.isRenderedContent
    expect("text/control types count", counts(true, false, "", ""))
    // RN Pressables and testID'd Views come through as labelled or
    // identified XCUIElementTypeOther: a screen of only those is rendered.
    expect("labelled container counts", counts(false, false, "Open settings", ""))
    expect("identified container counts", counts(false, false, "", "home-screen"))
    // The bare shell: windows and containers with neither.
    expect("blank container does not count", !counts(false, false, "", ""))
    expect("whitespace label does not count", !counts(false, false, "  ", ""))
    // The application node carries the app's name from launch on.
    expect("application node does not count", !counts(false, true, "Example", ""))
}

// ─── Still screen (PILOT-1567) ───

/// A hand-built snapshot node.
struct N: AppReadiness.Node {
    var isContentType = false
    var isApplication = false
    var isWindow = false
    var typeCode: UInt = 1
    var label = ""
    var identifier = ""
    var frame = CGRect(x: 0, y: 0, width: 440, height: 956)
    var children: [N] = []
    var childNodes: [AppReadiness.Node] { children }
}

/// The app as XCTest shows it: application > window > the given views.
func app(_ views: [N]) -> N {
    N(isApplication: true, typeCode: 2, label: "Example",
      children: [N(isWindow: true, typeCode: 4, children: views)])
}

/// An unlabelled view (`Other`), as a custom-drawn canvas or a plain view reads.
func other(_ frame: CGRect = CGRect(x: 0, y: 0, width: 440, height: 956), _ children: [N] = []) -> N {
    N(typeCode: 3, frame: frame, children: children)
}

// What one check sees.
do {
    let canvas = app([other(.init(x: 0, y: 0, width: 440, height: 956), [other()])])
    let a = AppReadiness.inspect(canvas)
    expect("canvas: no content", !a.content)
    expect("canvas: a screen", a.screen != nil)
    expect("same tree, same screen", AppReadiness.inspect(canvas).screen == a.screen)

    let moved = app([other(.init(x: 0, y: 0, width: 440, height: 956), [other(.init(x: 10, y: 0, width: 440, height: 956))])])
    expect("a moved node changes the screen", AppReadiness.inspect(moved).screen != a.screen)

    let added = app([other(.init(x: 0, y: 0, width: 440, height: 956), [other(), other()])])
    expect("an added node changes the screen", AppReadiness.inspect(added).screen != a.screen)

    let text = app([other(.init(x: 0, y: 0, width: 440, height: 956), [N(isContentType: true, typeCode: 48)])])
    expect("a text node is content", AppReadiness.inspect(text) == content)

    let labelled = app([other(.init(x: 0, y: 0, width: 440, height: 956), [N(typeCode: 3, label: "Play")])])
    expect("a labelled view is content", AppReadiness.inspect(labelled).content)

    // Launching: the application node alone, or a window with nothing in it.
    expect("application only: no screen", AppReadiness.inspect(N(isApplication: true, typeCode: 2, label: "Example")) == blank)
    expect("empty window: no screen", AppReadiness.inspect(app([])) == blank)
    // A view with no area has drawn nothing.
    expect("zero-area view: no screen", AppReadiness.inspect(app([other(.zero)])) == blank)
    expect("zero-area views only: no screen", AppReadiness.inspect(app([other(.zero, [other(.zero)])])) == blank)
    // A view with an area counts even when its only children have none.
    expect("view over zero-area children: a screen", AppReadiness.inspect(app([other(.init(x: 0, y: 0, width: 440, height: 956), [other(.zero)])])).screen != nil)
    // An empty screen is a plain view, which XCTest shows as a canvas is shown.
    expect("empty screen: a screen", AppReadiness.inspect(app([other()])).screen != nil)
}

/// A check that answers `screens[i]` on its i-th call (the last one after).
func sequence(_ screens: [AppReadiness.Check?]) -> () -> AppReadiness.Check? {
    var i = 0
    return {
        defer { i += 1 }
        return screens[min(i, screens.count - 1)]
    }
}

let still = AppReadiness.Check(content: false, screen: 42)

// A still screen ends the wait once the minimum has passed.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence([still]))
    expect("still: ready", outcome.ready)
    expect("still: reason still", outcome.reason == .still)
    expect("still: not before the minimum", outcome.elapsedMs >= AppReadiness.stillMinMs)
    expect("still: soon after the minimum", outcome.elapsedMs <= AppReadiness.stillMinMs + 100)
}

// Stillness counts from the last change, not from the start.
do {
    let clock = FakeClock()
    // Changing for the first 12 checks (1.1 s), then still.
    let screens: [AppReadiness.Check?] = (0..<12).map { AppReadiness.Check(content: false, screen: $0) } + [still]
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence(screens))
    expect("settles late: ready on still", outcome.ready && outcome.reason == .still)
    expect("settles late: 500 ms after the last change",
           outcome.elapsedMs >= 1_200 + AppReadiness.stillForMs - 1 && outcome.elapsedMs <= 1_200 + AppReadiness.stillForMs + 100)
}

// A screen that keeps changing (moving sprites) waits for content or the bound.
do {
    let clock = FakeClock()
    var n = 0
    let outcome = AppReadiness.wait(timeoutMs: 3_000, now: { clock.now }, sleep: clock.sleep, stillCounts: true) {
        n += 1
        return AppReadiness.Check(content: false, screen: n)
    }
    expect("moving: not ready", !outcome.ready && outcome.reason == nil)
    expect("moving: runs to the bound", outcome.elapsedMs >= 3_000)
}

// A check that cannot read the app breaks the stillness.
do {
    let clock = FakeClock()
    // Still from the start, but unreadable on the 10th check (0.9 s): without
    // it the wait would end at the minimum (1 s); stillness restarts at 1 s.
    let screens: [AppReadiness.Check?] = Array(repeating: still, count: 9) + [nil, still]
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence(screens))
    expect("unreadable check: still after it", outcome.ready && outcome.reason == .still)
    expect("unreadable check: counts as a change",
           outcome.elapsedMs >= 1_000 + AppReadiness.stillForMs - 1)
}

// Nothing drawn yet (no view below the window) is never still.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 2_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence([blank]))
    expect("nothing drawn: not ready", !outcome.ready)
}

// Content before the minimum ends the wait at once.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 10_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence([still, still, still, content]))
    expect("content early: ready on content", outcome.ready && outcome.reason == .content)
    expect("content early: before the minimum", outcome.elapsedMs < AppReadiness.stillMinMs)
}

// A React Native app (stillCounts false) ends only on content.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 3_000, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: false, check: sequence([still]))
    expect("react native: a still screen does not end it", !outcome.ready)
    expect("react native: runs to the bound", outcome.elapsedMs >= 3_000)
    let clock2 = FakeClock()
    let late = AppReadiness.wait(timeoutMs: 10_000, now: { clock2.now }, sleep: clock2.sleep,
                                 stillCounts: false, check: sequence(Array(repeating: still, count: 20) + [content]))
    expect("react native: content still ends it", late.ready && late.reason == .content)
}

// A budget below the minimum ends not ready, still screen or not.
do {
    let clock = FakeClock()
    let outcome = AppReadiness.wait(timeoutMs: 800, now: { clock.now }, sleep: clock.sleep,
                                    stillCounts: true, check: sequence([still]))
    expect("short budget: not ready", !outcome.ready)
}

if failures > 0 {
    print("\(failures) AppReadiness test(s) failed")
    exit(1)
}
print("AppReadiness: all tests passed")
