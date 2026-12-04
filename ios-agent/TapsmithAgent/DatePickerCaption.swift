import XCTest

/// A SwiftUI DatePicker's caption and shown date, for getByLabel, getByText
/// and the picker's value (PILOT-1590).
///
/// A compact `DatePicker("Due", selection:)` is published as a date picker
/// (`.datePicker`) with no label, its caption "Due" a static text just
/// before it, and the date drawn on the date picker's only child: a button
/// labelled "Date Picker" (or "Date and Time Picker") whose value is the
/// date ("15 Jan 2027"; "09:30, 15 Jan 2027" for a date and time, with a
/// button for each part inside it). With `.labelsHidden()` the caption is
/// the date picker's own label and no static text shows it (measured on
/// iOS 18.5 and 27.2 simulators, in a Form row and in a VStack). The
/// popover's calendar is another date picker, with no such button.
///
/// So a date picker with no label of its own is marked with its caption
/// (`RowName.labelKey`, which LabelMatch matches and the hierarchy dump
/// writes as `tapsmith-label`), as Playwright's getByLabel finds an input by
/// its `<label>`. The button that is a date picker's child is marked
/// (`inDatePickerKey`): its value is the text on screen (TextContent). And
/// the date picker's own text, which toHaveValue reads, is that button's
/// value (`shownValue`).
enum DatePickerCaption {
    /// Set on a node whose parent is a date picker.
    static let inDatePickerKey = "tapsmith.inDatePicker"

    /// Whether `node` was marked as a date picker's child.
    static func isInDatePicker(_ node: [String: Any]) -> Bool {
        node[inDatePickerKey] as? Bool ?? false
    }

    /// The caption a date picker with no label or title of its own takes
    /// from the sibling just before it: a static text's label, or nil.
    static func caption(label: String, title: String, previousSibling: [String: Any]?) -> String? {
        guard TextMatch.normalize(label).isEmpty, TextMatch.normalize(title).isEmpty,
              let previous = previousSibling, elementType(of: previous) == .staticText
        else { return nil }
        let text = TextMatch.normalize(previous["label"] as? String ?? "")
        return text.isEmpty ? nil : text
    }

    /// The date a date picker shows: the value of its first child button
    /// that has one, or nil (a calendar or wheels, which show no one value).
    static func shownValue(of picker: [String: Any]) -> String? {
        for child in picker["children"] as? [[String: Any]] ?? [] where elementType(of: child) == .button {
            if let value = child["value"] as? String, !value.isEmpty { return value }
        }
        return nil
    }

    /// Mark every date picker in `dict` (a string-keyed snapshot dictionary)
    /// with its caption, and its children as a date picker's. A tree with no
    /// date picker is left as it is, uncopied.
    static func mark(in dict: inout [String: Any]) {
        _ = markChildren(&dict)
    }

    private static func markChildren(_ dict: inout [String: Any]) -> Bool {
        guard var children = dict["children"] as? [[String: Any]] else { return false }
        let isPicker = elementType(of: dict) == .datePicker
        var changed = false
        for i in children.indices {
            if isPicker {
                children[i][inDatePickerKey] = true
                changed = true
            }
            if elementType(of: children[i]) == .datePicker,
               let caption = caption(
                   label: children[i]["label"] as? String ?? "",
                   title: children[i]["title"] as? String ?? "",
                   previousSibling: i > 0 ? children[i - 1] : nil
               ) {
                children[i][RowName.labelKey] = caption
                changed = true
            }
            if markChildren(&children[i]) { changed = true }
        }
        if changed { dict["children"] = children }
        return changed
    }

    private static func elementType(of dict: [String: Any]) -> XCUIElement.ElementType {
        let raw: UInt?
        switch dict["elementType"] {
        case let v as UInt: raw = v
        case let v as Int: raw = v >= 0 ? UInt(v) : nil
        case let v as NSNumber: raw = UInt(v.uint64Value)
        default: raw = nil
        }
        return raw.flatMap { XCUIElement.ElementType(rawValue: $0) } ?? .other
    }
}
