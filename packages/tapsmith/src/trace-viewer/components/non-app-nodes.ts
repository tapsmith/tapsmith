import type { HierarchyNode } from './hierarchy-utils.js';
import { HOOKS_MARKER_PREFIX } from '../../hooks-marker.js';

// ─── Nodes no locator matches (PILOT-756, PILOT-830) ───
//
// Not everything in a hierarchy dump is the app's. No user locator matches:
//
// - iOS: the application element (its label is the app's name) and the
//   software keyboard: the `.keyboard` element, and the keyboard UI around it
//   the agent marks `tapsmith-non-app="true"` (the predictive bar, the emoji
//   and dictation row). An input accessory toolbar above the keyboard is the
//   app's, and matches.
// - Android: the windows the agent marks `tapsmith-non-app="true"` — the
//   input method, System UI's bars (the status and navigation bars:
//   bar-shaped System UI windows neither focused nor active), and a heads-up
//   notification (System UI's notification window while not pulled down,
//   PILOT-1632). A pulled-down notification shade matches.
// - Both: the @tapsmith/react-native hooks marker, which exists only for
//   Tapsmith to read from the dump.
//
// Nor does a part of a control, which is app content but not an element of
// its own: the knob of a SwiftUI Toggle, an unlabelled switch inside the
// row-sized switch the Toggle is (iOS, marked `tapsmith-switch-part="true"`,
// PILOT-790). The outer switch is the control, named and checked; a pick on
// the knob means it.
//
// The agents apply the same rule: ios-agent NonAppElements.swift and the
// Android agent's NonAppNodes.kt. This is the trace viewer's copy.

/** The iOS element type names, as the agent writes them and as traces recorded before it named them did. */
const IOS_APPLICATION_TYPES: ReadonlySet<string> = new Set(['XCUIElementTypeApplication', 'XCUIElementType(2)']);
const IOS_KEYBOARD_TYPES: ReadonlySet<string> = new Set(['XCUIElementTypeKeyboard', 'XCUIElementType(19)']);

/** The text attributes a hooks marker can carry: Android text / content-desc, iOS label / title / value. */
const MARKER_TEXT_ATTRIBUTES = ['text', 'content-desc', 'label', 'title', 'value'] as const;

function iosType(node: HierarchyNode): string | undefined {
  if (node.attributes.has('class')) return undefined;
  return node.attributes.get('type') ?? node.tagName;
}

/** Whether `text` is a @tapsmith/react-native hooks marker. */
export function isHooksMarkerText(text: string | undefined): boolean {
  return text !== undefined && text.startsWith(HOOKS_MARKER_PREFIX);
}

/** Whether the node is a hooks marker (either copy: older package versions also drew a visible one). */
export function isHooksMarkerNode(node: HierarchyNode): boolean {
  return MARKER_TEXT_ATTRIBUTES.some((key) => isHooksMarkerText(node.attributes.get(key)));
}

/**
 * Whether the node is a hooks marker or only wraps one: the screen-sized,
 * invisible carrier view the package draws the marker in. Never what a pick
 * on the screen means.
 */
export function isHooksMarkerCarrier(node: HierarchyNode): boolean {
  if (isHooksMarkerNode(node)) return true;
  if (node.children.length === 0) return false;
  if (MARKER_TEXT_ATTRIBUTES.some((key) => node.attributes.get(key))) return false;
  return node.children.every(isHooksMarkerCarrier);
}

/** Whether the node is part of the switch it sits in (a SwiftUI Toggle's knob), not an element of its own. */
export function isSwitchPartNode(node: HierarchyNode): boolean {
  return node.attributes.get('tapsmith-switch-part') === 'true';
}

/**
 * Whether the node is iOS 27's empty toolbar host, which the agent marks: a
 * container-sized Toolbar holding no toolbar items (nothing, or only the
 * iPhone Duo's floating back button). It is no toolbar a user can see, so no
 * locator matches it, but what it holds still does.
 */
export function isEmptyBarHostNode(node: HierarchyNode): boolean {
  return node.attributes.get('tapsmith-empty-bar-host') === 'true';
}

/** Whether no locator matches this node itself (its descendants still can). */
export function isNonAppNode(node: HierarchyNode): boolean {
  const type = iosType(node);
  return (type !== undefined && IOS_APPLICATION_TYPES.has(type)) || isHooksMarkerNode(node) || isSwitchPartNode(node)
    || isEmptyBarHostNode(node);
}

/** Whether no locator matches this node or anything inside it. */
export function isNonAppSubtree(node: HierarchyNode): boolean {
  if (node.attributes.get('tapsmith-non-app') === 'true') return true;
  const type = iosType(node);
  return type !== undefined && IOS_KEYBOARD_TYPES.has(type);
}
