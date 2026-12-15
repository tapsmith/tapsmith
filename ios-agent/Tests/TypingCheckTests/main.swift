// Unit tests for TypingCheck (PILOT-1012): how a paced typeText reads back
// what it typed, and when it types it again.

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

// The burst's rate follows the typing delay, capped at 100 keys a second.
do {
    expect("typingDelay 10 types 100 keys a second", TypingCheck.charactersPerSecond(delayMs: 10) == 100)
    expect("typingDelay 50 types 20 keys a second", TypingCheck.charactersPerSecond(delayMs: 50) == 20)
    expect("a delay under 10 ms still types at 100 a second", TypingCheck.charactersPerSecond(delayMs: 1) == 100)
    expect("no delay types at the cap", TypingCheck.charactersPerSecond(delayMs: 0) == 100)
    expect("a delay over a second still types a key a second", TypingCheck.charactersPerSecond(delayMs: 5000) == 1)
    expect("20 keys at 100 a second take 0.2 s",
           abs(TypingCheck.burstDuration(count: 20, charactersPerSecond: 100) - 0.2) < 0.0001)
    expect("a delay up to a second goes as one burst", TypingCheck.burstsAtOnce(delayMs: 1000))
    expect("a delay over a second sends key by key (a burst's rate is whole keys a second)",
           !TypingCheck.burstsAtOnce(delayMs: 2000))
    expect("5 keys with a 2 s delay take 10 s", abs(TypingCheck.typingDuration(count: 5, delayMs: 2000) - 10) < 0.0001)
    expect("20 keys with a 10 ms delay take 0.2 s", abs(TypingCheck.typingDuration(count: 20, delayMs: 10) - 0.2) < 0.0001)
}

// Typing a key at a time keeps the delay between keys.
do {
    let sent = Date(timeIntervalSinceReferenceDate: 100)
    expect("no wait before the first key", TypingCheck.waitBeforeKey(lastSentAt: nil, delayMs: 2000, now: sent) == 0)
    expect("a 2 s delay waits out what is left of it",
           abs(TypingCheck.waitBeforeKey(lastSentAt: sent, delayMs: 2000, now: sent.addingTimeInterval(0.5)) - 1.5) < 0.0001)
    expect("no wait once the delay has passed",
           TypingCheck.waitBeforeKey(lastSentAt: sent, delayMs: 2000, now: sent.addingTimeInterval(3)) == 0)
    expect("no delay, no wait", TypingCheck.waitBeforeKey(lastSentAt: sent, delayMs: 0, now: sent) == 0)
}

// An empty input reports its placeholder as its value; it reads as empty.
do {
    expect("a value equal to the placeholder reads as empty", TypingCheck.shownValue("–", placeholder: "–") == "")
    expect("a typed value reads as itself", TypingCheck.shownValue("1", placeholder: "–") == "1")
    expect("no placeholder, no change", TypingCheck.shownValue("1", placeholder: nil) == "1")
    expect("an empty placeholder is not a match", TypingCheck.shownValue("", placeholder: "") == "")
}

// Retyping across fields empties each field once.
do {
    let a = CGRect(x: 10, y: 10, width: 40, height: 40)
    let b = CGRect(x: 60, y: 10, width: 40, height: 40)
    let aRounded = CGRect(x: 10.4, y: 9.7, width: 40, height: 40)
    expect("a field met before is known again (rounding)", TypingCheck.contains([a], aRounded))
    expect("another field is not", !TypingCheck.contains([a], b))
}

// Return ends typing in a single-line field; a multi-line one types it.
do {
    let single = TypingCheck.plan("foo\nbar", multiline: false)
    expect("single-line: keys up to the newline", single.keys == "foo")
    expect("single-line: Return pressed after them", single.submit)
    let multi = TypingCheck.plan("foo\nbar", multiline: true)
    expect("multi-line: the newline is a key like any other", multi.keys == "foo\nbar" && !multi.submit)
    let onlyReturn = TypingCheck.plan("\n", multiline: false)
    expect("a lone newline is just Return", onlyReturn.keys.isEmpty && onlyReturn.submit)
    let plain = TypingCheck.plan("hello", multiline: false)
    expect("no newline: every key, no Return", plain.keys == "hello" && !plain.submit)
}

// Reading the field back.
do {
    typealias R = TypingCheck.Reading
    func read(_ shown: String, before: String = "", _ typed: String, secure: Bool = false) -> R {
        TypingCheck.read(shown, before: before, typed: typed, secure: secure)
    }
    expect("exact text is complete", read("test@example.com", "test@example.com") == .complete)
    expect("appended after what was there is complete", read("seed text", before: "seed ", "text") == .complete)
    expect("nothing typed yet is short", read("", "test") == .short)
    expect("an in-string drop is short (\"tet\")", read("tet", "test") == .short)
    expect("keys out of order are scrambled (\"sakerne\")", read("sakerne", "sneaker") == .scrambled)
    expect("out of order and short is short (\"saker\")", read("saker", "sneaker") == .short)
    expect("a character the keys did not type is a change (capitals)", read("Hello", "hello") == .changed)
    expect("a format inserted by the field is a change", read("(555) 1", "5551") == .changed)
    expect("a repeated key is a change, not complete", read("aab", "ab") == .changed)
    expect("losing what the field held is a change", read("text", before: "seed ", "text") == .changed)
    expect("repeated characters are counted", read("lol", "llo") == .scrambled)
    expect("emoji count as one character", read("a😀", "a😀") == .complete && read("a", "a😀") == .short)

    expect("secure: same length is complete", read("•••••", "abcde", secure: true) == .complete)
    expect("secure: fewer is short", read("•••", "abcde", secure: true) == .short)
    expect("secure: more is a change", read("••••••", "abcde", secure: true) == .changed)
    expect("secure: counted after what it held", read("•••••", before: "••", "abc", secure: true) == .complete)
    expect("secure: fewer than it held is a change (iOS emptied it on the first key)",
           read("•", before: "••", "x", secure: true) == .changed)
    expect("secure: an emptied field refilled to the expected count is still caught early",
           read("••", before: "••", "x", secure: true) == .short)
}

// What is repaired by typing again.
do {
    expect("short is typed again", TypingCheck.retypes(.short, before: "", secure: false))
    expect("scrambled is typed again", TypingCheck.retypes(.scrambled, before: "x", secure: false))
    expect("a change is not", !TypingCheck.retypes(.changed, before: "", secure: false))
    expect("complete is not", !TypingCheck.retypes(.complete, before: "", secure: false))
    expect("the first key is sent again into a plain field", TypingCheck.resendsFirstKey(before: "ab", key: "c", secure: false))
    expect("and into an empty secure field", TypingCheck.resendsFirstKey(before: "", key: "c", secure: true))
    expect("not into a secure field that held text (iOS may have emptied it: one bullet can be the new key)",
           !TypingCheck.resendsFirstKey(before: "•", key: "c", secure: true))
    expect("not into a field holding just that key: a replaced selection reads the same as a lost key",
           !TypingCheck.resendsFirstKey(before: "1", key: "1", secure: false))
    expect("into a field holding another single character",
           TypingCheck.resendsFirstKey(before: "1", key: "2", secure: false))
    expect("an empty secure field is typed again", TypingCheck.retypes(.short, before: "", secure: true))
    expect("a secure field with content is not (it cannot be read back)",
           !TypingCheck.retypes(.short, before: "••", secure: true))
}

// Typing across fields that move the focus on: each field once, in the
// order typing reached it, and their values read together.
do {
    let box1 = CGRect(x: 16, y: 300, width: 48, height: 44)
    let box2 = box1.offsetBy(dx: 56, dy: 0)
    let box3 = box2.offsetBy(dx: 56, dy: 0)
    let rounded = CGRect(x: 16, y: 300.4, width: 48.6, height: 44)
    expect("each field once, first visit first",
           TypingCheck.inVisitOrder([box1, box2, box2, box3, box2]) == [box1, box2, box3])
    expect("whole-point bounds match the tree's frame",
           TypingCheck.inVisitOrder([rounded, box1, box2]) == [rounded, box2])
    // A key sent to a box the app was about to leave is lost: "3" never
    // lands, and the boxes together read short.
    expect("a key lost between boxes reads short",
           TypingCheck.read(["1", "2", "4"].joined(), before: "", typed: "1234", secure: false) == .short)
    expect("every box holding its digit reads complete",
           TypingCheck.read(["1", "2", "3", "4"].joined(), before: "", typed: "1234", secure: false) == .complete)
}

// After a key is in the field, no error may read as a stale element (the
// SDK would type the whole text again), but it still says what happened.
do {
    let changed = "typeText: after the first key the field shows \"Stale bread. X\", not \"Stale bread. x\""
    let kept = TypingCheck.notStale(changed)
    expect("field text with Stale in it no longer reads as stale", !TypingCheck.readsAsStale(kept))
    expect("and reads the same once the zero-width space is gone",
           kept.replacingOccurrences(of: "\u{200B}", with: "") == changed)
    let lookup = "Element 'abc' not found. It may have gone stale."
    let lost = TypingCheck.notStale(lookup)
    expect("a lost field is said so, without reading as stale",
           !TypingCheck.readsAsStale(lost) && lost.hasPrefix("typeText lost the field after typing into it: "))
    expect("STALEMATE in any case", !TypingCheck.readsAsStale(TypingCheck.notStale("typeText: STALEMATE, StAlE")))
    expect("a message without it is unchanged", TypingCheck.notStale("typeText: short") == "typeText: short")
    expect("readsAsStale matches the SDK's case-insensitive check", TypingCheck.readsAsStale("x STALE y"))
}

// Errors describe a secure field's content by its length only.
do {
    expect("plain text is quoted", TypingCheck.describe("abc", secure: false) == "\"abc\"")
    expect("secure text is a count", TypingCheck.describe("•••", secure: true) == "3 character(s)")
}

// A first key that replaced the field's text (it was selected) is taken as
// typing into an empty field (PILOT-1281).
do {
    expect("a first key shown alone replaced a selection",
           TypingCheck.replacedSelection("n", before: "old", key: "n", secure: false))
    expect("a first key after the text is not a replaced selection",
           !TypingCheck.replacedSelection("oldn", before: "old", key: "n", secure: false))
    expect("an empty field has no selection to replace",
           !TypingCheck.replacedSelection("n", before: "", key: "n", secure: false))
    expect("a field showing something else did not replace a selection",
           !TypingCheck.replacedSelection("x", before: "old", key: "n", secure: false))
    expect("a secure field emptied as it took the key is not a replaced selection",
           !TypingCheck.replacedSelection("•", before: "•••", key: "n", secure: true))
}

// With no delay, typing is read back once and repaired when keys were lost
// or came out of order (PILOT-1281, PILOT-1545).
do {
    expect("plain text is read back", TypingCheck.repairs("test@example.com"))
    expect("text with a newline is not", !TypingCheck.repairs("user\npass"))
    expect("text with a tab is not", !TypingCheck.repairs("a\tb"))
    expect("a text field is read back", TypingCheck.repairsInto("XCUIElementTypeTextField"))
    expect("a text view is read back", TypingCheck.repairsInto("XCUIElementTypeTextView"))
    expect("a search field is read back", TypingCheck.repairsInto("XCUIElementTypeSearchField"))
    expect("a secure field is not", !TypingCheck.repairsInto("XCUIElementTypeSecureTextField"))
    expect("a wrapper around a field is not", !TypingCheck.repairsInto("XCUIElementTypeOther"))
    expect("an element known only by its bounds is not", !TypingCheck.repairsInto(""))
    let lost = TypingCheck.read("tst@example.com", before: "", typed: "test@example.com", secure: false)
    expect("a lost key is repaired", TypingCheck.repairs(lost, shown: "tst@example.com", before: "", typed: "test@example.com"))
    let scrambled = TypingCheck.read("sakerne", before: "", typed: "sneaker", secure: false)
    expect("keys out of order are repaired: they are typed again a key at a time",
           TypingCheck.repairs(scrambled, shown: "sakerne", before: "", typed: "sneaker"))
    // PILOT-1545: DreamSpinner's name field moved the second key to the end.
    let movedKey = TypingCheck.read("EE Char 17960401111122", before: "", typed: "E2E Char 1796040111112", secure: false)
    expect("a key moved to the end reads as scrambled", movedKey == .scrambled)
    expect("and is repaired",
           TypingCheck.repairs(movedKey, shown: "EE Char 17960401111122", before: "", typed: "E2E Char 1796040111112"))
    let lostAndMoved = TypingCheck.read("E Char 1796040146994E", before: "", typed: "E2E Char 1796040146994", secure: false)
    expect("a key lost and one moved to the end is repaired",
           TypingCheck.repairs(lostAndMoved, shown: "E Char 1796040146994E", before: "", typed: "E2E Char 1796040146994"))
    let manyLost = TypingCheck.read("tstxampl.com", before: "", typed: "test@example.com", secure: false)
    expect("more than three lost keys are repaired, fewer than half",
           TypingCheck.repairs(manyLost, shown: "tstxampl.com", before: "", typed: "test@example.com"))
    let halfLost = TypingCheck.read("ac", before: "", typed: "abcd", secure: false)
    expect("half the keys lost is not repaired: the rest went elsewhere",
           !TypingCheck.repairs(halfLost, shown: "ac", before: "", typed: "abcd"))
    let lastLost = TypingCheck.read("hell", before: "", typed: "hello", secure: false)
    expect("a field showing the start of the text stopped taking keys (maxLength): not repaired",
           !TypingCheck.repairs(lastLost, shown: "hell", before: "", typed: "hello"))
    let limited = TypingCheck.read("1234", before: "", typed: "12345678", secure: false)
    expect("a field that keeps only some of the text is left as it is",
           !TypingCheck.repairs(limited, shown: "1234", before: "", typed: "12345678"))
    let formatted = TypingCheck.read("123-456", before: "", typed: "123456", secure: false)
    expect("a field that formats the text is left as it is",
           !TypingCheck.repairs(formatted, shown: "123-456", before: "", typed: "123456"))
    let replaced = TypingCheck.read("new", before: "old", typed: "new", secure: false)
    expect("a field whose selected text was replaced is left as it is",
           !TypingCheck.repairs(replaced, shown: "new", before: "old", typed: "new"))
    let threeLost = TypingCheck.read("tst@xampl.com", before: "", typed: "test@example.com", secure: false)
    expect("up to three lost keys are repaired",
           TypingCheck.repairs(threeLost, shown: "tst@xampl.com", before: "", typed: "test@example.com"))
    let replacedPrefix = TypingCheck.read("10", before: "1", typed: "10", secure: false)
    expect("a field that held text is not repaired: it may have replaced that text as it took the focus",
           !TypingCheck.repairs(replacedPrefix, shown: "10", before: "1", typed: "10"))
    let appendedLost = TypingCheck.read("abd", before: "ab", typed: "cd", secure: false)
    expect("nor when typing after its text lost a key", !TypingCheck.repairs(appendedLost, shown: "abd", before: "ab", typed: "cd"))
    let oneBox = TypingCheck.read("1", before: "", typed: "1234", secure: false)
    expect("one box of a code field is not repaired: the rest went to the next boxes",
           !TypingCheck.repairs(oneBox, shown: "1", before: "", typed: "1234"))
    let nothing = TypingCheck.read("", before: "", typed: "abc", secure: false)
    expect("a field that shows nothing is not repaired", !TypingCheck.repairs(nothing, shown: "", before: "", typed: "abc"))
    let filtered = TypingCheck.read("123", before: "", typed: "12a3", secure: false)
    expect("one key short of four is repaired", TypingCheck.repairs(filtered, shown: "123", before: "", typed: "12a3"))
    let scrambledAppend = TypingCheck.read("abdc", before: "ab", typed: "cd", secure: false)
    expect("keys out of order after text the field held are not repaired",
           !TypingCheck.repairs(scrambledAppend, shown: "abdc", before: "ab", typed: "cd"))
    let complete = TypingCheck.read("abc", before: "", typed: "abc", secure: false)
    expect("a complete field is left as it is", !TypingCheck.repairs(complete, shown: "abc", before: "", typed: "abc"))
}

// After typing it again (PILOT-1545): done, left as the field makes it, again,
// or failed.
do {
    expect("the text is in: done",
           TypingCheck.afterRetype("12a3", typed: "12a3", firstShown: "123", tries: 1) == .done)
    expect("the field ended where the first typing did: it filters a key, left as it is",
           TypingCheck.afterRetype("123", typed: "12a3", firstShown: "123", tries: 1) == .leave)
    expect("something else after the first retype: again",
           TypingCheck.afterRetype("E2EChar", typed: "E2E Char", firstShown: "EE Char2", tries: 1) == .again)
    expect("something else after the last retype: fail",
           TypingCheck.afterRetype("E2EChar", typed: "E2E Char", firstShown: "EE Char2", tries: TypingCheck.retypeTries) == .fail)
    expect("keys out of order the same way again are not left: a filter does not reorder keys",
           TypingCheck.afterRetype("EE Char2", typed: "E2E Char", firstShown: "EE Char2", tries: 1) == .again)
    expect("and fail on the last try",
           TypingCheck.afterRetype("EE Char2", typed: "E2E Char", firstShown: "EE Char2",
                                   tries: TypingCheck.retypeTries) == .fail)
    expect("done wins on the last try",
           TypingCheck.afterRetype("abc", typed: "abc", firstShown: "acb", tries: TypingCheck.retypeTries) == .done)
}

// Emptying a field holds out for a value that holds still, and an empty one
// for longer: a lagging React Native input can put a stale value back
// (PILOT-1545).
do {
    let t0 = Date(timeIntervalSinceReferenceDate: 0)
    var watch = TypingCheck.StillWatch()
    expect("a first read is not settled", !watch.settled("abc", at: t0))
    expect("the same value before the hold is not settled", !watch.settled("abc", at: t0.addingTimeInterval(0.1)))
    expect("the same value for the hold is settled", watch.settled("abc", at: t0.addingTimeInterval(0.16)))
    var echo = TypingCheck.StillWatch()
    expect("empty at first is not settled", !echo.settled("", at: t0))
    expect("empty for the non-empty hold is not yet settled", !echo.settled("", at: t0.addingTimeInterval(0.16)))
    expect("(the empty hold is longer)", TypingCheck.emptyHoldWait > 0.16)
    expect("a stale value put back after reading empty is not settled",
           !echo.settled("E", at: t0.addingTimeInterval(0.2)))
    expect("emptied again, it must hold empty afresh", !echo.settled("", at: t0.addingTimeInterval(0.3)))
    expect("still not settled just short of the empty hold",
           !echo.settled("", at: t0.addingTimeInterval(0.3 + TypingCheck.emptyHoldWait - 0.01)))
    expect("empty for the empty hold is settled", echo.settled("", at: t0.addingTimeInterval(0.3 + TypingCheck.emptyHoldWait)))
    expect("the empty hold is longer than the other", TypingCheck.emptyHoldWait > TypingCheck.emptyStillWait)
    var lagging = TypingCheck.StillWatch(unchanged: "abc")
    expect("the value from before the deletes is not settled at once", !lagging.settled("abc", at: t0))
    expect("nor after the usual hold: the field may not have taken the deletes yet",
           !lagging.settled("abc", at: t0.addingTimeInterval(0.2)))
    expect("it is after the longer hold", lagging.settled("abc", at: t0.addingTimeInterval(0.51)))
    var taken = TypingCheck.StillWatch(unchanged: "abc")
    expect("a changed value is not settled at once", !taken.settled("ab", at: t0))
    expect("a changed value settles after the usual hold", taken.settled("ab", at: t0.addingTimeInterval(0.16)))
    var emptiedFromEmpty = TypingCheck.StillWatch(unchanged: "")
    expect("an empty field that was empty holds for the longer of the two",
           !emptiedFromEmpty.settled("", at: t0) && !emptiedFromEmpty.settled("", at: t0.addingTimeInterval(0.3))
               && emptiedFromEmpty.settled("", at: t0.addingTimeInterval(0.5)))
}

do {
    var emptying = TypingCheck.Emptying()
    expect("a round that leaves nothing is done", emptying.after(left: 0) == .done)
    var shrinking = TypingCheck.Emptying()
    expect("a round that leaves text goes again", shrinking.after(left: 11) == .again)
    expect("fewer left: again", shrinking.after(left: 3) == .again)
    expect("then empty: done", shrinking.after(left: 0) == .done)
    var stuck = TypingCheck.Emptying()
    _ = stuck.after(left: 5)
    expect("one round without progress still goes again", stuck.after(left: 5) == .again)
    expect("two rounds without progress give up", stuck.after(left: 6) == .stuck)
    var echoing = TypingCheck.Emptying()
    _ = echoing.after(left: 4)
    _ = echoing.after(left: 2)
    expect("a stale value coming back counts as no progress", echoing.after(left: 4) == .again)
    expect("progress resets the count", echoing.after(left: 1) == .again)
    expect("a round with no progress after progress goes again", echoing.after(left: 1) == .again)
    var endless = TypingCheck.Emptying()
    var last: TypingCheck.Emptying.Step = .again
    for left in stride(from: 1000, to: 0, by: -1) {
        last = endless.after(left: left)
        if last != .again { break }
    }
    expect("progress every round still stops at the round cap",
           last == .stuck && endless.rounds == TypingCheck.emptyMaxRounds)
}

// Work in the typing paths stops before the daemon stops waiting (PILOT-1308).
do {
    let now = Date(timeIntervalSinceReferenceDate: 100)
    expect("no read deadline: the budget",
           TypingCheck.deadline(now: now, budget: 8, readDeadline: nil) == now.addingTimeInterval(8))
    expect("a far read deadline: the budget",
           TypingCheck.deadline(now: now, budget: 8, readDeadline: now.addingTimeInterval(30)) == now.addingTimeInterval(8))
    expect("a near read deadline: the margin before it",
           TypingCheck.deadline(now: now, budget: 8, readDeadline: now.addingTimeInterval(4)) == now.addingTimeInterval(3))
    expect("a read deadline already past: before now",
           TypingCheck.deadline(now: now, budget: 8, readDeadline: now) < now)
    expect("no read deadline: time left", TypingCheck.hasTimeLeft(now: now, readDeadline: nil))
    expect("more than the margin to go: time left",
           TypingCheck.hasTimeLeft(now: now, readDeadline: now.addingTimeInterval(1.5)))
    expect("within the margin: no time left",
           !TypingCheck.hasTimeLeft(now: now, readDeadline: now.addingTimeInterval(0.5)))
}

// With no delay, the keys after the first go as bursts short enough to be
// confirmed well inside the agent's 10 s wait for a record (PILOT-1641).
do {
    expect("a burst lasts at most 2 s at the burst rate",
           TimeInterval(TypingCheck.maxBurstKeys) / TimeInterval(TypingCheck.maxCharactersPerSecond) <= 2)
    expect("no keys, no burst", TypingCheck.bursts("").isEmpty)
    // After a burst, a slow field is read until the action's own time runs
    // out, not for a fixed time a long text into a slow field outlasts.
    let settleNow = Date(timeIntervalSinceReferenceDate: 1000)
    let readBy = settleNow.addingTimeInterval(34)
    expect("a field catching up on a burst is read until the read deadline",
           TypingCheck.settleDeadline(now: settleNow, readDeadline: readBy)
               == readBy.addingTimeInterval(-TypingCheck.readDeadlineMargin))
    expect("... however long the text was: no fixed budget under it",
           TypingCheck.settleDeadline(now: settleNow, readDeadline: settleNow.addingTimeInterval(100))
               == settleNow.addingTimeInterval(100 - TypingCheck.readDeadlineMargin))
    expect("... even past the key-at-a-time budget: the read deadline alone bounds it",
           TypingCheck.settleDeadline(now: settleNow, readDeadline: settleNow.addingTimeInterval(300))
               == settleNow.addingTimeInterval(300 - TypingCheck.readDeadlineMargin))
    expect("with no read deadline, the key-at-a-time budget",
           TypingCheck.settleDeadline(now: settleNow, readDeadline: nil)
               == settleNow.addingTimeInterval(TypingCheck.keyByKeyBudget))
    expect("49 keys go as one burst", TypingCheck.bursts(String(repeating: "a", count: 49)) == [String(repeating: "a", count: 49)])
    let long = String((0..<450).map { Character(UnicodeScalar(97 + $0 % 26)!) })
    let bursts = TypingCheck.bursts(long)
    expect("450 keys go as three bursts, in order", bursts.count == 3 && bursts.joined() == long)
    expect("each burst holds at most the cap", bursts.allSatisfy { $0.count <= TypingCheck.maxBurstKeys })
    let emoji = String(repeating: "😀", count: TypingCheck.maxBurstKeys + 1)
    let split = TypingCheck.bursts(emoji)
    expect("an emoji is never split across bursts", split.count == 2 && split[1] == "😀" && split.joined() == emoji)
}

// Typing following the focus (one box per digit): a key whose send was
// confirmed and changed nothing is sent again (a field just focused can drop
// keys). One whose send reported failure may still play late (its
// confirmation timed out), so it is never sent again: sending it twice could
// put a duplicate digit in the next box. It gets the first key's longer
// wait to show, then the command fails (PILOT-1641).
do {
    expect("a confirmed key that changed nothing is sent again", TypingCheck.resendsFollowingKey(sent: true))
    expect("a key whose send failed is never sent again", !TypingCheck.resendsFollowingKey(sent: false))
    expect("a confirmed key waits the key wait", TypingCheck.followingKeyWait(sent: true) == TypingCheck.keyWait)
    expect("a key whose send failed waits longer for a late record",
           TypingCheck.followingKeyWait(sent: false) == TypingCheck.firstKeyWait
               && TypingCheck.firstKeyWait > TypingCheck.keyWait)
}

// type() appends at the end of what a field holds (PILOT-1653): where the
// caret is decides whether it is moved there first. A focusing tap puts it
// where the tap lands, mid-text in a long value. A field whose whole value is
// selected (select-on-focus) keeps the selection: typing replaces it, as for
// a user. Ranges count UTF-16 units, as UIKit's do.
do {
    func range(_ location: Int, _ length: Int) -> NSRange { NSRange(location: location, length: length) }
    let long = "someone.with.a.long.address+tag@example-domain.co.uk"
    expect("an empty field needs no move", TypingCheck.caretPlace(shown: "", selection: range(0, 0)) == .empty)
    expect("a caret after the text is at the end", TypingCheck.caretPlace(shown: long, selection: range(52, 0)) == .atEnd)
    expect("a caret mid-text is elsewhere", TypingCheck.caretPlace(shown: long, selection: range(40, 0)) == .elsewhere)
    expect("a caret at the start is elsewhere", TypingCheck.caretPlace(shown: long, selection: range(0, 0)) == .elsewhere)
    expect("the whole value selected is kept (typing replaces it)",
           TypingCheck.caretPlace(shown: "old", selection: range(0, 3)) == .wholeSelected)
    expect("part of the value selected is elsewhere", TypingCheck.caretPlace(shown: "old", selection: range(1, 2)) == .elsewhere)
    expect("a selection up to the end, not from the start, is elsewhere",
           TypingCheck.caretPlace(shown: "old", selection: range(0, 2)) == .elsewhere)
    expect("a range past the value is elsewhere (it cannot be confirmed at the end)",
           TypingCheck.caretPlace(shown: "old", selection: range(5, 0)) == .elsewhere)
    // "café 😀 ok": é is one UTF-16 unit, 😀 two, so the end is 10, not 9.
    expect("the end counts UTF-16 units (an emoji is two)",
           TypingCheck.caretPlace(shown: "café 😀 ok", selection: range(10, 0)) == .atEnd)
    expect("a caret before the emoji's second unit is elsewhere",
           TypingCheck.caretPlace(shown: "café 😀 ok", selection: range(9, 0)) == .elsewhere)
    expect("a multi-line value's end is after its last line",
           TypingCheck.caretPlace(shown: "one\ntwo", selection: range(7, 0)) == .atEnd)

    expect("a range reads from AX's string form", TypingCheck.selectedRange(from: "{40, 0}") == range(40, 0))
    expect("a selection reads from AX's string form", TypingCheck.selectedRange(from: "{0, 3}") == range(0, 3))
    expect("a range reads from an NSValue", TypingCheck.selectedRange(from: NSValue(range: range(7, 2))) == range(7, 2))
    expect("nothing reads as no range", TypingCheck.selectedRange(from: nil) == nil)
    expect("an empty string reads as no range", TypingCheck.selectedRange(from: "") == nil)
    expect("a string that is not a range reads as no range", TypingCheck.selectedRange(from: "Email") == nil)
    expect("a number reads as no range", TypingCheck.selectedRange(from: NSNumber(value: 3)) == nil)
    expect("NSNotFound reads as no range", TypingCheck.selectedRange(from: NSValue(range: range(NSNotFound, 0))) == nil)
}

// Moving the caret to the end before typing (PILOT-1653), on a fake clock:
// what is sent, and that nothing is sent once the command's read deadline is
// close (the daemon stops waiting for the answer then, and a caller that took
// the timeout as nothing typed could type the text again).
do {
    func range(_ location: Int, _ length: Int) -> NSRange { NSRange(location: location, length: length) }
    let value = "someone.with.a.long.address+tag@example-domain.co.uk" // 52 units
    func caret(_ selection: NSRange?, shown: String = value) -> TypingCheck.FocusedCaret {
        TypingCheck.FocusedCaret(frame: .zero, shown: shown, selection: selection)
    }
    final class Run {
        static let value = "someone.with.a.long.address+tag@example-domain.co.uk"
        var clock = Date(timeIntervalSinceReferenceDate: 1000)
        var sentAt: [Date] = []
        var reads = 0
        // Reads in order; the last repeats.
        var script: [TypingCheck.FocusedCaret?]
        // A ⌘↓ takes this long to send (the key press is synchronous).
        let sendCost: TimeInterval
        // Reads after this many sends show the caret at the end.
        let movesAfterSends: Int?
        init(_ script: [TypingCheck.FocusedCaret?], sendCost: TimeInterval = 0.1, movesAfterSends: Int? = nil) {
            self.script = script
            self.sendCost = sendCost
            self.movesAfterSends = movesAfterSends
        }
        func go(readDeadline: Date?) -> TypingCheck.CaretMoveOutcome {
            TypingCheck.moveCaretToEnd(
                read: {
                    self.reads += 1
                    self.clock.addTimeInterval(0.01)
                    if let n = self.movesAfterSends, self.sentAt.count >= n {
                        return TypingCheck.FocusedCaret(frame: .zero, shown: Run.value, selection: NSRange(location: 52, length: 0))
                    }
                    return self.script.count > 1 ? self.script.removeFirst() : self.script.first ?? nil
                },
                sendEnd: { self.sentAt.append(self.clock); self.clock.addTimeInterval(self.sendCost) },
                now: { self.clock },
                sleep: { self.clock.addTimeInterval($0) },
                readDeadline: readDeadline
            )
        }
    }

    let atEnd = Run([caret(range(52, 0))])
    expect("a caret at the end sends nothing", atEnd.go(readDeadline: nil) == .atEnd && atEnd.sentAt.isEmpty)

    let whole = Run([caret(range(0, 52))])
    expect("a whole selection is kept, nothing sent", whole.go(readDeadline: nil) == .wholeSelected && whole.sentAt.isEmpty)

    let none = Run([nil])
    expect("no focused input sends nothing", none.go(readDeadline: nil) == .noFocusedInput && none.sentAt.isEmpty)

    let unreported = Run([caret(nil)])
    expect("a caret never reported gets one ⌘↓ unchecked",
           unreported.go(readDeadline: nil) == .movedUnchecked && unreported.sentAt.count == 1)

    let moves = Run([caret(range(40, 0))], movesAfterSends: 1)
    expect("a mid-text caret is moved with one ⌘↓", moves.go(readDeadline: nil) == .atEnd && moves.sentAt.count == 1)

    let late = Run([caret(range(40, 0))], movesAfterSends: 3)
    expect("⌘↓ is sent again until the caret shows at the end", late.go(readDeadline: nil) == .atEnd && late.sentAt.count == 3)

    let other = Run([caret(range(40, 0)), caret(range(5, 0), shown: "other field")])
    let otherOutcome = other.go(readDeadline: nil)
    expect("a read of another value is ignored: the caret stays where this field's was",
           otherOutcome == .stuck(last: range(40, 0), length: 52))

    let stuck = Run([caret(range(40, 0))])
    expect("a caret that never moves fails after every try",
           stuck.go(readDeadline: nil) == .stuck(last: range(40, 0), length: 52)
               && stuck.sentAt.count == TypingCheck.caretMoveTries)

    // The read deadline comes during the tries: no ⌘↓ within the margin of
    // it, and the outcome says time ran out (the caller fails, typing nothing).
    let start = Date(timeIntervalSinceReferenceDate: 1000)
    let readDeadline = start.addingTimeInterval(3.2)
    let cut = Run([caret(range(40, 0))])
    let cutOutcome = cut.go(readDeadline: readDeadline)
    expect("the deadline stops the tries: time ran out", cutOutcome == .outOfTime(last: range(40, 0), length: 52))
    expect("fewer ⌘↓ than the tries go before the deadline",
           !cut.sentAt.isEmpty && cut.sentAt.count < TypingCheck.caretMoveTries)
    expect("no ⌘↓ goes within the read-deadline margin",
           cut.sentAt.allSatisfy { $0.addingTimeInterval(TypingCheck.readDeadlineMargin) < readDeadline })
    expect("the caret work ends by the margin (no wait runs past it)",
           cut.clock <= readDeadline.addingTimeInterval(-TypingCheck.readDeadlineMargin + 0.2))

    let already = Run([caret(range(40, 0))])
    let alreadyOutcome = already.go(readDeadline: start.addingTimeInterval(0.5))
    expect("a deadline already within the margin sends no ⌘↓",
           alreadyOutcome == .outOfTime(last: range(40, 0), length: 52) && already.sentAt.isEmpty)

    let unreportedLate = Run([caret(nil)])
    let unreportedLateOutcome = unreportedLate.go(readDeadline: start.addingTimeInterval(1.2))
    expect("a caret unreported until the deadline is close gets no unchecked ⌘↓",
           unreportedLateOutcome == .outOfTime(last: nil, length: 52) && unreportedLate.sentAt.isEmpty)
    expect("the caret read wait ends by the margin",
           unreportedLate.clock <= start.addingTimeInterval(1.2 - TypingCheck.readDeadlineMargin + 0.1))
}

// With no delay, a first key that shows something the keys cannot have
// produced keeps what the field held only while the field still starts with
// it: an app that emptied the field after it was read leaves nothing before
// the typed text, and the read-back must not expect the old value back
// (PILOT-1653).
do {
    expect("a formatted field keeps what it held",
           TypingCheck.heldAfterFirstKey("123-4", before: "123", key: "4", secure: false) == "123")
    expect("a field the app emptied holds nothing before the typed text",
           TypingCheck.heldAfterFirstKey("h", before: "abc", key: "h", secure: false) == "")
    expect("a field read empty holds nothing",
           TypingCheck.heldAfterFirstKey("", before: "abc", key: "h", secure: false) == "")
    expect("a key that went in among the held text keeps it, for the read-back to find out of order",
           TypingCheck.heldAfterFirstKey("hello wXorld", before: "hello world", key: "X", secure: false) == "hello world")
    expect("a key at the start of the held text keeps it",
           TypingCheck.heldAfterFirstKey("Xabc", before: "abc", key: "X", secure: false) == "abc")
    expect("a field the app replaced with other text keeps what it held (the read-back leaves a format alone)",
           TypingCheck.heldAfterFirstKey("$1,234", before: "1234", key: "5", secure: false) == "1234")
    expect("a key among the held text reads out of order against held + typed",
           TypingCheck.read("hello wXYZorld", before: "", typed: "hello worldXYZ", secure: false) == .scrambled)
    expect("an empty field stays empty", TypingCheck.heldAfterFirstKey("x", before: "", key: "x", secure: false) == "")
}

if failures > 0 {
    print("\(failures) failure(s)")
    exit(1)
}
print("all TypingCheck tests passed")
