import CoreGraphics
import Foundation

/// How a paced `typeText` (a typing delay above zero) checks what it typed
/// (PILOT-1012). It no longer waits for the field to show each character in
/// turn: it types the first key alone and waits for the field to take it
/// (a field just focused can drop keys while the keyboard reacts to the
/// first), sends the rest as one burst of key events, then reads the field
/// once the burst is in. A field that shows the keys short or out of order
/// once it holds still (a React Native controlled input falling behind) is
/// emptied and typed again a key at a time; one that shows something the
/// keys cannot have produced fails the action.
enum TypingCheck {
    /// The fastest burst: 100 keys a second lost no key in Speedrun's
    /// measurements (up to 300 did not either); the losses it saw came from
    /// `_XCT_sendString`, which this path does not use.
    static let maxCharactersPerSecond = 100

    /// The burst's rate for a typing delay: one key every `delayMs`, never
    /// faster than `maxCharactersPerSecond`.
    static func charactersPerSecond(delayMs: Int) -> Int {
        guard delayMs > 0 else { return maxCharactersPerSecond }
        return min(maxCharactersPerSecond, max(1, 1000 / delayMs))
    }

    /// What of `text` goes into the field as keys, and whether Return is
    /// pressed after them. A single-line field treats Return as submit (and
    /// usually gives up focus), so nothing after the first newline reaches
    /// it: the keys stop there and Return follows. A multi-line field types
    /// newlines like any other character.
    static func plan(_ text: String, multiline: Bool) -> (keys: String, submit: Bool) {
        guard !multiline, let newline = text.firstIndex(of: "\n") else { return (text, false) }
        return (String(text[..<newline]), true)
    }

    enum Reading: Equatable {
        /// The field shows exactly what was meant.
        case complete
        /// Some keys are not in yet (still arriving, or lost): what the field
        /// shows after what it held before is made only of typed characters,
        /// and fewer of them.
        case short
        /// Every typed character is there, in another order.
        case scrambled
        /// The field shows something the keys cannot have produced: it
        /// rewrote the text (a format, autocorrect), lost what it held
        /// before, or (a secure field) holds more characters than typed.
        case changed
    }

    /// Compare what the field shows with what it held before plus the keys
    /// typed. A secure field reads back only as bullets, so only lengths
    /// can be compared; one holding fewer than before lost what it held.
    static func read(_ shown: String, before: String, typed: String, secure: Bool) -> Reading {
        if secure {
            // Fewer characters than it held: it lost them (iOS empties a
            // secure field that takes a key after gaining focus), and keys
            // sent again could make the count right with the wrong text.
            if shown.count < before.count { return .changed }
            let expected = before.count + typed.count
            if shown.count == expected { return .complete }
            return shown.count < expected ? .short : .changed
        }
        if shown == before + typed { return .complete }
        guard shown.hasPrefix(before) else { return .changed }
        let added = shown.dropFirst(before.count)
        var left: [Character: Int] = [:]
        for character in typed { left[character, default: 0] += 1 }
        for character in added {
            guard let count = left[character], count > 0 else { return .changed }
            left[character] = count - 1
        }
        return added.count == typed.count ? .scrambled : .short
    }

    /// Whether a field showing `reading`, holding still, is worth emptying and
    /// typing again a key at a time. Only when what it should end up holding
    /// is known: a secure field's earlier content cannot be read back.
    static func retypes(_ reading: Reading, before: String, secure: Bool) -> Bool {
        switch reading {
        case .short, .scrambled: return !secure || before.isEmpty
        case .complete, .changed: return false
        }
    }

    /// Whether a first key that has not shown is sent again. Not into a
    /// secure field that held text: iOS empties one typed into after it
    /// takes focus, so its count cannot tell a lost key from a key that
    /// replaced the content (one bullet before, one after), and a resend
    /// could make the count right with the wrong text.
    /// Nor into a field that held just that key's character: a key that
    /// replaced the field's selected text leaves it showing what it held, the
    /// same as a key that was lost, and a resend would double it.
    static func resendsFirstKey(before: String, key: String, secure: Bool) -> Bool {
        (!secure || before.isEmpty) && before != key
    }

    /// With no typing delay, what the field still holds before the typed text
    /// once its first key showed something the keys cannot have produced
    /// (typing goes on, the read-back judges it). Nothing when the field shows
    /// no more than that key typed into an empty field (the app emptied it as
    /// it took the focus, after it was read); otherwise what it held: a field
    /// that formats what is typed, or a key that went in among the held text
    /// (a caret not at the end), which the read-back then finds out of order
    /// against what it held followed by the typed text.
    static func heldAfterFirstKey(_ shown: String, before: String, key: String, secure: Bool) -> String {
        if shown.hasPrefix(before) { return before }
        switch read(shown, before: "", typed: key, secure: secure) {
        case .complete, .short: return ""
        case .scrambled, .changed: return before
        }
    }

    /// Whether the first key replaced what the field held, rather than going
    /// after it: the field shows that key alone. Its text was selected as it
    /// took the focus (a React Native field with `selectTextOnFocus`, or text
    /// the test selected), and typing replaces a selection, as it does for a
    /// user. Typing then goes on as into an empty field. Not for a secure
    /// field: iOS empties one typed into after it takes focus, which is
    /// reported, not taken as a selection.
    static func replacedSelection(_ shown: String, before: String, key: String, secure: Bool) -> Bool {
        !secure && !before.isEmpty && shown == key
    }

    // ─── Typing with no delay (PILOT-1281, PILOT-1545) ───
    //
    // With no typing delay the first key goes alone and is waited for (a
    // React Native field re-renders as it takes its first character, and
    // keys arriving meanwhile come out of order), the rest goes as one burst,
    // and the field is read back once: when keys were lost or came out of
    // order, the field is emptied and the text typed again a key at a time,
    // each waited for, and read back again. Anything else the field shows is
    // left as it is: a field can format, filter or limit what is typed, and
    // the read-back cannot tell that from lost keys.

    /// After a burst of key events with no typing delay, how long the field
    /// may keep changing before the read-back fails the action: until the
    /// command's read deadline (the action's own timeout), since a slow app
    /// catches up on a long text for as long as the text is long; without
    /// one, `keyByKeyBudget`.
    static func settleDeadline(now: Date, readDeadline: Date?) -> Date {
        guard let readDeadline else { return now.addingTimeInterval(keyByKeyBudget) }
        return readDeadline.addingTimeInterval(-readDeadlineMargin)
    }

    /// The most keys one burst of key events carries with no typing delay
    /// (PILOT-1641): 2 s of keys at `maxCharactersPerSecond`. The agent waits
    /// up to 10 s for testmanagerd to confirm a record played, and a record
    /// not confirmed by then fails the action (it is never sent again: it may
    /// have played), so a longer text goes as several bursts, each confirmed
    /// well inside that, even on a loaded machine.
    static let maxBurstKeys = 200

    /// `keys` as the bursts typing with no delay sends, in order, at most
    /// `maxBurstKeys` each (whole characters: an emoji is never split).
    static func bursts(_ keys: String) -> [String] {
        var bursts: [String] = []
        var rest = Substring(keys)
        while !rest.isEmpty {
            bursts.append(String(rest.prefix(maxBurstKeys)))
            rest = rest.dropFirst(maxBurstKeys)
        }
        return bursts
    }

    /// Whether typing `text` with no delay is read back: not text with a
    /// control character (a tab, a backspace, a return), which the read-back
    /// cannot model, and which can submit the field or move the focus.
    static func repairs(_ text: String) -> Bool {
        !text.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }

    /// The element classes whose value is the text typed into them. A secure
    /// field reads back only as bullets, so it is not among them.
    static let repairedClassNames: Set<String> = [
        "XCUIElementTypeTextField",
        "XCUIElementTypeTextView",
        "XCUIElementTypeSearchField",
    ]

    /// Whether typing into an element of `className` is read back: only into
    /// a text input itself. A wrapper around one reads back its descendants'
    /// text, labels and placeholder included.
    static func repairsInto(_ className: String) -> Bool {
        repairedClassNames.contains(className)
    }

    /// Whether the field, read back as `reading` showing `shown`, lost keys
    /// or took them out of order, and is worth emptying and typing again.
    /// Out of order: every typed character is there. Lost: every character
    /// it shows was typed, fewer than half are missing (a field holding a
    /// small part of the text, one box of a code field that moves the focus
    /// on, did not lose keys: the rest went elsewhere), and what it shows is
    /// not the start of the text: a field that stops taking keys part way
    /// (maxLength) shows a start of it, and typing again would end the same.
    /// Only a field that was empty before typing (`before`): one that held
    /// text may have replaced it as it took the focus (a select- or
    /// clear-on-focus field), and typing that starts with the old text then
    /// reads as keys lost.
    static func repairs(_ reading: Reading, shown: String, before: String, typed: String) -> Bool {
        guard before.isEmpty else { return false }
        switch reading {
        case .scrambled:
            return true
        case .short:
            let missing = typed.count - shown.count
            return missing * 2 < typed.count && !typed.hasPrefix(shown)
        case .complete, .changed:
            return false
        }
    }

    /// What a repair does once the text was typed again and the field reads
    /// `shown`.
    enum AfterRetype: Equatable {
        /// The field holds the text.
        case done
        /// The field ended where the first typing left it, short of the text:
        /// that is what the field makes of these keys (it filters one out),
        /// not keys lost on the way, so it is left as it is, as unchecked
        /// typing left it. Never for keys out of order: a filter drops
        /// characters, it does not reorder them.
        case leave
        /// Something else: type it again.
        case again
        /// Typed `retypeTries` times without the text: the action fails.
        case fail
    }

    /// After the `tries`-th retype, with the field showing `shown` where the
    /// first typing left `firstShown`.
    static func afterRetype(_ shown: String, typed: String, firstShown: String, tries: Int) -> AfterRetype {
        if shown == typed { return .done }
        if shown == firstShown, read(firstShown, before: "", typed: typed, secure: false) == .short { return .leave }
        return tries < retypeTries ? .again : .fail
    }

    // ─── Emptying a field (PILOT-1545) ───
    //
    // Typing's repairs and clearText empty a field the same way, a round at a
    // time: select all and delete; once the field holds still, if anything is
    // left, move the caret to the end and delete what is left from both sides
    // of it (a focusing tap can leave the caret mid-text, and a field can
    // refuse select-all); then again while each round leaves fewer characters.
    // A React Native controlled input that falls behind can show a value late
    // or put a stale one back after it read empty, so a field counts as empty
    // only once it has read empty for `emptyHoldWait`.

    /// How long a field that still holds text must read the same before the
    /// next round: the deletes sent have been taken by then.
    static let emptyStillWait: TimeInterval = 0.15
    /// How long a field must read empty to count as emptied: an app that
    /// puts a stale value back does it within this.
    static let emptyHoldWait: TimeInterval = 0.2
    /// The longest one round waits for the field to hold still.
    static let emptyRoundWait: TimeInterval = 1.5
    /// Rounds in a row that leave no fewer characters before emptying gives up.
    static let emptyStallRounds = 2
    /// The most rounds emptying takes.
    static let emptyMaxRounds = 16
    /// The longest emptying takes, within the command's read deadline.
    static let emptyBudget: TimeInterval = 15

    /// How long a field that still shows what it showed before a round's
    /// deletes must read the same before the round counts as taking none: a
    /// field that falls behind shows them late.
    static let emptyUnchangedWait: TimeInterval = 0.5

    /// Reads a field until it holds still: the same value for `hold`, or
    /// `emptyHold` for an empty one, or `unchangedHold` for `unchanged` (what
    /// it showed before the keys just sent).
    struct StillWatch {
        var unchanged: String?
        var hold: TimeInterval = TypingCheck.emptyStillWait
        var emptyHold: TimeInterval = TypingCheck.emptyHoldWait
        var unchangedHold: TimeInterval = TypingCheck.emptyUnchangedWait
        private(set) var value: String?
        private var since = Date.distantPast

        init(unchanged: String? = nil) {
            self.unchanged = unchanged
        }

        /// Take one read at `now`: whether `shown` has now read the same for
        /// as long as it must.
        mutating func settled(_ shown: String, at now: Date) -> Bool {
            if shown != value {
                value = shown
                since = now
            }
            let needed = shown == unchanged ? unchangedHold : shown.isEmpty ? emptyHold : hold
            return now.timeIntervalSince(since) >= needed
        }
    }

    /// Whether emptying goes on after a round.
    struct Emptying {
        enum Step: Equatable {
            /// The field is empty.
            case done
            /// Fewer characters than any round before, or not yet
            /// `emptyStallRounds` rounds without: another round.
            case again
            /// No progress for `emptyStallRounds` rounds, or `emptyMaxRounds`
            /// rounds taken: give up.
            case stuck
        }

        private(set) var rounds = 0
        private var fewest = Int.max
        private var stalled = 0

        /// After a round that left `left` characters.
        mutating func after(left: Int) -> Step {
            rounds += 1
            if left == 0 { return .done }
            if left < fewest {
                fewest = left
                stalled = 0
            } else {
                stalled += 1
            }
            return stalled >= TypingCheck.emptyStallRounds || rounds >= TypingCheck.emptyMaxRounds ? .stuck : .again
        }
    }

    /// Room left before the daemon's read deadline for the answer to reach it.
    static let readDeadlineMargin: TimeInterval = 1

    /// When work started at `now` with `budget` must stop: at the budget, or
    /// `readDeadlineMargin` before the command's read deadline when that is
    /// sooner (the daemon stops waiting for the answer then).
    static func deadline(now: Date, budget: TimeInterval, readDeadline: Date?) -> Date {
        let cap = now.addingTimeInterval(budget)
        guard let readDeadline else { return cap }
        return min(cap, readDeadline.addingTimeInterval(-readDeadlineMargin))
    }

    /// Whether there is time for more work before the command's read
    /// deadline (none: always).
    static func hasTimeLeft(now: Date, readDeadline: Date?) -> Bool {
        guard let readDeadline else { return true }
        return now.addingTimeInterval(readDeadlineMargin) < readDeadline
    }

    /// Typing a key at a time: the longest it takes, within the command's
    /// read deadline (a cap for a daemon that sends none).
    static let keyByKeyBudget: TimeInterval = 120

    /// The text input with keyboard focus, as typing into a field that
    /// moves the focus on by itself (one box per digit) watches it: a key
    /// has landed once this changes.
    struct FocusedInput: Equatable {
        var frame: CGRect
        var value: String
    }

    /// What an input shows: iOS reports an empty input's placeholder as
    /// its value, which reads as empty (as `ElementInfo.text` does).
    static func shownValue(_ value: String, placeholder: String?) -> String {
        if let placeholder, !placeholder.isEmpty, value == placeholder { return "" }
        return value
    }

    /// The inputs typing went through, each once, in the order it first
    /// reached them (`frames` as read, repeats included). Frames read from
    /// the tree and from an element's whole-point bounds differ by rounding.
    static func inVisitOrder(_ frames: [CGRect]) -> [CGRect] {
        var order: [CGRect] = []
        for frame in frames where !contains(order, frame) {
            order.append(frame)
        }
        return order
    }

    private static func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) <= 1.5 && abs(a.minY - b.minY) <= 1.5
            && abs(a.width - b.width) <= 1.5 && abs(a.height - b.height) <= 1.5
    }

    /// Typing a key at a time while the focus moves: how long the focused
    /// input must hold still before a key is sent, and how long a key may
    /// take to show (a changed value, or the focus moving on).
    static let focusStillWait: TimeInterval = 0.4
    /// Typing a key at a time while the focus moves: how long the app gets to
    /// move the focus on after a key changed the input it went to (a React
    /// Native field moves it from its JavaScript change handler, which a busy
    /// app runs late). Spent in full only where the focus stays: the last
    /// field, or a field that takes several keys.
    static let focusHandOffWait: TimeInterval = 1.0
    /// Times a key that changed nothing is sent again.
    static let keyTries = 3

    /// Typing following the focus: whether a key that changed nothing
    /// within its wait is sent again. Only one whose send was confirmed (a
    /// field just focused can drop keys): a send reported failed may still
    /// play late (its confirmation timed out), and sending it again could
    /// type it twice, into the next box. Then the command fails, as a first
    /// key that could not be synthesized does (PILOT-1641).
    static func resendsFollowingKey(sent: Bool) -> Bool { sent }

    /// Typing following the focus: how long a key may take to show. A send
    /// reported failed gets the first key's wait, for a record that plays
    /// late, since it is not sent again.
    static func followingKeyWait(sent: Bool) -> TimeInterval { sent ? keyWait : firstKeyWait }

    /// Times the text is typed again before the action fails.
    static let retypeTries = 2
    /// How long the first key may take to show in the field before it is
    /// sent again (a field just focused can drop it).
    static let firstKeyWait: TimeInterval = 1.0
    /// Times the first key is sent before the action fails.
    static let firstKeyTries = 3
    /// After the burst: how long the field may take to show the text, on
    /// top of the time the burst itself takes to type.
    static let burstWait: TimeInterval = 2.0
    /// How long a short or scrambled reading must hold still before it is
    /// repaired: a slow app can still be catching up on the keys.
    static let stillWait: TimeInterval = 0.5
    /// Retyping a key at a time: how long each key may take to show.
    static let keyWait: TimeInterval = 0.4

    /// How long the burst of `count` keys takes to type at `rate`.
    static func burstDuration(count: Int, charactersPerSecond rate: Int) -> TimeInterval {
        TimeInterval(count) / TimeInterval(max(rate, 1))
    }

    /// Whether the keys after the first go as one burst. A burst's rate is
    /// whole keys a second, so a delay over a second would come out shorter
    /// than asked for: those keys are sent one at a time, the delay apart.
    static func burstsAtOnce(delayMs: Int) -> Bool { delayMs <= 1000 }

    /// How long `count` keys take to send with `delayMs` between them.
    static func typingDuration(count: Int, delayMs: Int) -> TimeInterval {
        burstsAtOnce(delayMs: delayMs)
            ? burstDuration(count: count, charactersPerSecond: charactersPerSecond(delayMs: delayMs))
            : TimeInterval(count) * TimeInterval(delayMs) / 1000
    }

    /// Typing a key at a time: how long to wait before the next key so keys
    /// stay at least `delayMs` apart (`lastSentAt` nil: none sent yet).
    static func waitBeforeKey(lastSentAt: Date?, delayMs: Int, now: Date) -> TimeInterval {
        guard let lastSentAt, delayMs > 0 else { return 0 }
        return max(0, TimeInterval(delayMs) / 1000 - now.timeIntervalSince(lastSentAt))
    }

    /// Whether `frame` is one of `frames` (the same input, read again).
    static func contains(_ frames: [CGRect], _ frame: CGRect) -> Bool {
        frames.contains { sameFrame($0, frame) }
    }

    /// Whether the SDK would take an action error with this message for a
    /// stale element: it looks for "stale" anywhere in it, then finds the
    /// element again and repeats the whole action.
    static func readsAsStale(_ message: String) -> Bool {
        message.range(of: "stale", options: .caseInsensitive) != nil
    }

    /// `message`, reading the same but no longer taken for a stale element:
    /// once a key may be in the field, repeating the action would type the
    /// text twice. "stale" can come from the field's own text quoted in the
    /// message, or from a lookup that lost the field (then said so first).
    /// Each "stale" gets a zero-width space after its "s".
    static func notStale(_ message: String) -> String {
        let marked = message.hasPrefix("typeText")
            ? message
            : "typeText lost the field after typing into it: \(message)"
        guard let pattern = try? NSRegularExpression(pattern: "(s)(tale)", options: .caseInsensitive) else {
            return marked
        }
        let range = NSRange(marked.startIndex..., in: marked)
        return pattern.stringByReplacingMatches(in: marked, range: range, withTemplate: "$1\u{200B}$2")
    }

    // ─── The caret (PILOT-1653) ───
    //
    // type() appends to what a field holds. A focusing tap puts the caret
    // where it lands, which in a value wider than the field (or a multi-line
    // one) is mid-text, so before typing into a field that holds text the
    // agent reads where the caret is (the focused input's selected text
    // range) and, unless it is at the end, moves it there with ⌘↓ and reads
    // it again. A field whose whole value is selected (select-on-focus) keeps
    // the selection: typing replaces it, as for a user.

    /// Where the caret is in a field showing `shown`, from its selected text
    /// range (UTF-16 units, as UIKit counts them).
    enum CaretPlace: Equatable {
        /// The field holds nothing: the caret can only be at the end.
        case empty
        /// No selection, after the last character.
        case atEnd
        /// The whole value is selected: typing replaces it.
        case wholeSelected
        /// Anywhere else, a partial selection included: moved to the end
        /// before typing.
        case elsewhere
    }

    static func caretPlace(shown: String, selection: NSRange) -> CaretPlace {
        let length = (shown as NSString).length
        if length == 0 { return .empty }
        if selection.location == length && selection.length == 0 { return .atEnd }
        if selection.location == 0 && selection.length == length { return .wholeSelected }
        return .elsewhere
    }

    /// The selected text range as XCTest's accessibility client returns it:
    /// a string such as "{40, 0}" (or an NSValue holding a range). Nil for
    /// anything else, never a guess.
    static func selectedRange(from value: Any?) -> NSRange? {
        if let value = value as? NSValue, !(value is NSNumber) {
            let range = value.rangeValue
            return range.location == NSNotFound ? nil : range
        }
        guard let text = value as? String,
              let regex = try? NSRegularExpression(pattern: #"^\{\s*(\d+)\s*,\s*(\d+)\s*\}$"#),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let locationRange = Range(match.range(at: 1), in: text),
              let lengthRange = Range(match.range(at: 2), in: text),
              let location = Int(text[locationRange]), let length = Int(text[lengthRange])
        else { return nil }
        return NSRange(location: location, length: length)
    }

    /// The text input with keyboard focus, as moving its caret reads it: where
    /// it is, what it shows, and its selected text range (nil when it does not
    /// report one).
    struct FocusedCaret: Equatable {
        var frame: CGRect
        var shown: String
        var selection: NSRange?
    }

    /// How long the focused input's caret is read for before it is taken as
    /// one the input does not report.
    static let caretReadWait: TimeInterval = 0.5
    /// How long the caret may take to show at the end after ⌘↓.
    static let caretMoveWait: TimeInterval = 1.0
    /// Times ⌘↓ is sent before typing fails. Sending it again is safe: a
    /// caret already at the end stays there. A WebView input that has just
    /// taken the focus can let the first one go (1 in 4 on iOS 26.4), and once
    /// in a while the second too.
    static let caretMoveTries = 4

    /// How moving the caret to the end for typing ended (`moveCaretToEnd`).
    enum CaretMoveOutcome: Equatable {
        /// No text input reports the keyboard focus (a focus taken on the
        /// keyboard's evidence alone): nothing was sent, as ⌘↓ to whatever
        /// has it could scroll a view to its end.
        case noFocusedInput
        /// The focused input reports no caret: ⌘↓ was sent unchecked.
        case movedUnchecked
        /// The caret is at the end (or the field holds nothing).
        case atEnd
        /// The field's whole value is selected: left for typing to replace.
        case wholeSelected
        /// After `caretMoveTries` ⌘↓, the caret still shows at `last` in a
        /// value of `length` UTF-16 units.
        case stuck(last: NSRange, length: Int)
        /// The command's read deadline came close before the caret showed at
        /// the end: the daemon is about to stop waiting for the answer, so
        /// no further key goes (and no typing follows). `last` is where the
        /// caret was last read, nil when it was not.
        case outOfTime(last: NSRange?, length: Int)
    }

    /// Put the caret after the last character of the focused input before
    /// typing into it (PILOT-1653): read the caret (`read`, again for up to
    /// `caretReadWait` while the input reports no selection), and unless it
    /// is at the end, or the whole value is selected, send ⌘↓ (`sendEnd`)
    /// and read it again until it shows at the end, up to `caretMoveTries`
    /// times for `caretMoveWait` each. A read showing another value is not
    /// the field being typed into (the focus moved on) and is ignored.
    ///
    /// Every wait ends by the command's read deadline (less
    /// `readDeadlineMargin`), and no ⌘↓ is sent once it is that close: work
    /// past it would go on after the daemon stopped waiting for the answer,
    /// and the first key with it (`outOfTime`, which the caller fails).
    static func moveCaretToEnd(
        read: () -> FocusedCaret?,
        sendEnd: () -> Void,
        now: () -> Date,
        sleep: (TimeInterval) -> Void,
        readDeadline: Date?,
        log: (String) -> Void = { _ in }
    ) -> CaretMoveOutcome {
        var caret = read()
        let readBy = deadline(now: now(), budget: caretReadWait, readDeadline: readDeadline)
        while caret?.selection == nil, now() < readBy {
            sleep(0.05)
            caret = read()
        }
        guard let start = caret else { return .noFocusedInput }
        let length = (start.shown as NSString).length
        guard let selection = start.selection else {
            guard hasTimeLeft(now: now(), readDeadline: readDeadline) else { return .outOfTime(last: nil, length: length) }
            log("the focused input reports no caret: moving it to the end unchecked")
            sendEnd()
            return .movedUnchecked
        }
        switch caretPlace(shown: start.shown, selection: selection) {
        case .empty, .atEnd:
            return .atEnd
        case .wholeSelected:
            return .wholeSelected
        case .elsewhere:
            break
        }
        var last = selection
        for attempt in 1...caretMoveTries {
            guard hasTimeLeft(now: now(), readDeadline: readDeadline) else { return .outOfTime(last: last, length: length) }
            log("the caret is at \(last.location) of \(length) character(s)" +
                "\(last.length > 0 ? " with \(last.length) selected" : ""): moving it to the end (try \(attempt))")
            sendEnd()
            let waitBy = deadline(now: now(), budget: caretMoveWait, readDeadline: readDeadline)
            repeat {
                // The same input, read again: one showing another value is
                // not the field being typed into (the focus moved on). Not
                // told by its frame: the field can scroll as the keyboard
                // comes up, or as its caret goes to the end.
                if let again = read(), let range = again.selection, again.shown == start.shown {
                    last = range
                    switch caretPlace(shown: again.shown, selection: range) {
                    case .empty, .atEnd:
                        return .atEnd
                    case .wholeSelected:
                        return .wholeSelected
                    case .elsewhere:
                        break
                    }
                }
                sleep(0.05)
            } while now() < waitBy
        }
        guard hasTimeLeft(now: now(), readDeadline: readDeadline) else { return .outOfTime(last: last, length: length) }
        return .stuck(last: last, length: length)
    }

    /// How the field's content is described in an error: a secure field's
    /// only by its length.
    static func describe(_ value: String, secure: Bool) -> String {
        secure ? "\(value.count) character(s)" : "\"\(value)\""
    }
}
