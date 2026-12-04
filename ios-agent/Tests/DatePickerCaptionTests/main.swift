// Unit tests for DatePickerCaption: a SwiftUI DatePicker is labelled by its
// caption for getByLabel, and the date its button shows is text and the
// picker's value (PILOT-1590). Run on the host Mac without a simulator:
// `ios-agent/Tests/run-unit-tests.sh`. The trees are the native fixture
// app's Pickers screen, recorded on iOS 18.5 and 27.2 simulators
// (Tests/Fixtures/iphone-16-pro-*/pickers*.xml) and shaped by hand below.

import XCTest

var failures = 0

func check<T: Equatable>(_ name: String, _ got: T, _ want: T) {
    if got == want {
        print("ok   \(name)")
    } else {
        failures += 1
        print("FAIL \(name): got \(got), want \(want)")
    }
}

func node(
    _ type: XCUIElement.ElementType, label: String = "", value: String? = nil, _ children: [[String: Any]] = []
) -> [String: Any] {
    var dict: [String: Any] = ["elementType": type.rawValue, "label": label]
    if let value { dict["value"] = value }
    if !children.isEmpty { dict["children"] = children }
    return dict
}

func children(_ dict: [String: Any]) -> [[String: Any]] {
    dict["children"] as? [[String: Any]] ?? []
}

/// Every node of `type` in `tree`, depth first.
func all(_ tree: [String: Any], _ type: XCUIElement.ElementType) -> [[String: Any]] {
    var found: [[String: Any]] = []
    func walk(_ n: [String: Any]) {
        if (n["elementType"] as? UInt) == type.rawValue { found.append(n) }
        children(n).forEach(walk)
    }
    walk(tree)
    return found
}

func marked(_ tree: [String: Any]) -> [String: Any] {
    var dict = tree
    DatePickerCaption.mark(in: &dict)
    return dict
}

/// A compact date picker: the button that shows its date, inside it.
func compact(label: String = "", buttonLabel: String = "Date Picker", value: String) -> [String: Any] {
    node(.datePicker, label: label, [node(.button, label: buttonLabel, value: value)])
}

// ─── Its caption ───

check("a picker is captioned by the static text just before it",
      DatePickerCaption.caption(label: "", title: "", previousSibling: node(.staticText, label: "Due")), "Due")
check("a caption is whitespace-normalized",
      DatePickerCaption.caption(label: "", title: "", previousSibling: node(.staticText, label: "  Due\n date ")),
      "Due date")
check("a picker with a label of its own takes no caption",
      DatePickerCaption.caption(label: "Due", title: "", previousSibling: node(.staticText, label: "Start")), nil)
check("nor with a title",
      DatePickerCaption.caption(label: "", title: "Due", previousSibling: node(.staticText, label: "Start")), nil)
check("a first child has no caption",
      DatePickerCaption.caption(label: "", title: "", previousSibling: nil), nil)
check("a button before it is no caption",
      DatePickerCaption.caption(label: "", title: "", previousSibling: node(.button, label: "Save")), nil)
check("nor another picker",
      DatePickerCaption.caption(label: "", title: "", previousSibling: compact(value: "2 Mar 2027")), nil)
check("nor an empty static text",
      DatePickerCaption.caption(label: "", title: "", previousSibling: node(.staticText, label: " ")), nil)

// ─── The date it shows ───

check("a compact picker shows its button's value", DatePickerCaption.shownValue(of: compact(value: "15 Jan 2027")),
      "15 Jan 2027")
check("a date and time picker shows both",
      DatePickerCaption.shownValue(of: node(.datePicker, [
          node(.button, label: "Date and Time Picker", value: "09:30, 15 Jan 2027", [
              node(.button, label: "15 Jan 2027"), node(.button, label: "09:30"),
          ]),
      ])), "09:30, 15 Jan 2027")
check("a calendar shows no one value",
      DatePickerCaption.shownValue(of: node(.datePicker, [
          node(.other, [node(.button, label: "Month", value: "January 2027")]),
      ])), nil)
check("a button with no value shows nothing",
      DatePickerCaption.shownValue(of: node(.datePicker, [node(.button, label: "Date Picker")])), nil)

// ─── A container's text ───

check("a row's text reads its picker's date",
      DescendantText.collect(node(.cell, [node(.staticText, label: "Due"), compact(value: "15 Jan 2027")])),
      "Due 15 Jan 2027")
check("a labelsHidden picker's caption is not its row's text",
      DescendantText.collect(node(.cell, [compact(label: "Due", value: "15 Jan 2027")])), "15 Jan 2027")

// ─── Marking a tree ───

// A Form row: the caption and the picker side by side.
let row = marked(node(.cell, [node(.other, [node(.staticText, label: "Due"), compact(value: "15 Jan 2027")])]))
check("a row's picker is labelled by its caption",
      all(row, .datePicker).map { RowName.label(of: $0) }, ["Due"])
check("its button is a date picker's",
      all(row, .button).map { DatePickerCaption.isInDatePicker($0) }, [true])
check("its caption is not", all(row, .staticText).map { DatePickerCaption.isInDatePicker($0) }, [false])

// Two pickers side by side in one VStack: each its own.
let stack = marked(node(.other, [
    node(.staticText, label: "Start"), compact(value: "2 Mar 2027"), compact(label: "Hidden caption", value: "2 Mar 2027"),
]))
check("each picker in a stack is labelled by its own caption",
      all(stack, .datePicker).map { RowName.label(of: $0) }, ["Start", ""])

// A date and time picker: only the outer button is the picker's child.
let dateAndTime = marked(node(.other, [
    node(.staticText, label: "Reminder"),
    node(.datePicker, [node(.button, label: "Date and Time Picker", value: "09:30, 15 Jan 2027", [
        node(.button, label: "15 Jan 2027"), node(.button, label: "09:30"),
    ])]),
]))
check("a date and time picker's part buttons are not its children",
      all(dateAndTime, .button).map { DatePickerCaption.isInDatePicker($0) }, [true, false, false])

// No date picker: nothing marked, the tree as it was.
let plain = node(.other, [node(.staticText, label: "Due"), node(.button, label: "Save", value: "1")])
check("a tree with no date picker is unchanged",
      NSDictionary(dictionary: marked(plain)).isEqual(to: plain), true)

// ─── Recorded dumps ───

let fixturesDir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "Tests/Fixtures"
for device in ["iphone-16-pro-18.5", "iphone-16-pro-27.2"] {
    let screen = marked(HierarchyFixture.load("\(fixturesDir)/\(device)/pickers.xml"))
    let pickers = all(screen, .datePicker)
    check("\(device): the pickers' captions", pickers.map { RowName.label(of: $0) }, ["Due", "Reminder", "Start", ""])
    check("\(device): the pickers' own labels", pickers.map { $0["label"] as? String ?? "" },
          ["", "", "", "Hidden caption"])
    check("\(device): the dates they show", pickers.map { DatePickerCaption.shownValue(of: $0) },
          ["15 Jan 2027", "09:30, 15 Jan 2027", "2 Mar 2027", "2 Mar 2027"])
    check("\(device): the buttons showing them are the pickers'",
          all(screen, .button).filter { DatePickerCaption.isInDatePicker($0) }.map { $0["value"] as? String ?? "" },
          ["15 Jan 2027", "09:30, 15 Jan 2027", "2 Mar 2027", "2 Mar 2027"])

    // A row's text, which filter({ hasText }) and toHaveText read, holds
    // the date its picker shows, not the picker's hidden caption.
    let cells = all(screen, .cell).map { DescendantText.collect($0) }
    check("\(device): a row's text holds its picker's date",
          cells.contains("Due 15 Jan 2027"), true)
    check("\(device): a date and time picker's row holds both",
          cells.contains("Reminder 09:30, 15 Jan 2027"), true)
    check("\(device): a row of two pickers holds both dates, not the hidden caption",
          cells.contains { $0.hasPrefix("Start 2 Mar 2027") && $0.hasSuffix("2 Mar 2027") && !$0.contains("Hidden") },
          true)

    let popover = marked(HierarchyFixture.load("\(fixturesDir)/\(device)/pickers-popover.xml"))
    let calendar = all(popover, .datePicker).first ?? [:]
    check("\(device): the popover's calendar has no caption", RowName.label(of: calendar), "")
    check("\(device): nor one date it shows", DatePickerCaption.shownValue(of: calendar), nil)
    check("\(device): its buttons are not a compact picker's",
          all(calendar, .button).contains { DatePickerCaption.isInDatePicker($0) }, false)
}

if failures > 0 {
    print("\(failures) failure(s)")
    exit(1)
}
print("all DatePickerCaption tests passed")
