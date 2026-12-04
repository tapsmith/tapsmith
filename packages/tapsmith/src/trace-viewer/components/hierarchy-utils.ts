import { decodeXmlEntities } from '../../xml-entities.js';
import { ANDROID_ROLE_CLASSES, iosIsChoice } from '../../roles.js';
import { webViewRolesFor } from '../../webview-dom-js.js';
import { isHooksMarkerCarrier } from './non-app-nodes.js';

// ─── Types ───

export interface HierarchyNode {
  tagName: string
  attributes: Map<string, string>
  children: HierarchyNode[]
  depth: number
}

export interface Bounds {
  left: number
  top: number
  right: number
  bottom: number
}

// ─── XML Parser ───

/**
 * Parse a hierarchy dump into a node tree. Attribute values are returned
 * XML-entity-decoded — `Support &amp; legal` reads back as
 * `Support & legal` — so every consumer (MCP snapshot and test-locator, the
 * trace-viewer and UI-mode hierarchy tree and locator playground) sees the
 * text the app shows and the runtime matches against.
 */
export function parseHierarchyXml(xml: string): HierarchyNode[] {
  const roots: HierarchyNode[] = [];
  const stack: HierarchyNode[] = [];

  // A tag name may end in `(<n>)`: the iOS agent names an element type it
  // has no name for by its raw value, e.g. `XCUIElementType(2)`. A WebView
  // node is named after its tag, which for a custom element has a hyphen
  // (`webview.ion-button`).
  const tagRe = /<(\/?)([a-zA-Z_][\w.-]*(?:\(\d+\))?)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(xml)) !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2];
    const attrsStr = match[3];
    const isSelfClosing = match[4] === '/';

    if (isClosing) {
      if (stack.length > 0) stack.pop();
      continue;
    }

    const attributes = new Map<string, string>();
    const attrRe = /([\w:.-]+)="([^"]*)"/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrsStr)) !== null) {
      attributes.set(attrMatch[1], decodeXmlEntities(attrMatch[2]));
    }

    const node: HierarchyNode = {
      tagName,
      attributes,
      children: [],
      depth: stack.length,
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }

    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return roots;
}

// ─── Bounds Parser ───

export function parseBounds(boundsStr: string): Bounds | null {
  const match = boundsStr.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  if (!match) return null;
  return {
    left: parseInt(match[1], 10),
    top: parseInt(match[2], 10),
    right: parseInt(match[3], 10),
    bottom: parseInt(match[4], 10),
  };
}

// ─── Role Mapping ───

export const ANDROID_CLASS_TO_ROLE: Record<string, string> = {
  'android.widget.Button': 'button',
  'android.widget.ImageButton': 'button',
  // Also React Native's accessibilityRole="togglebutton" (PILOT-664).
  'android.widget.ToggleButton': 'button',
  'com.google.android.material.button.MaterialButton': 'button',
  'androidx.appcompat.widget.AppCompatButton': 'button',
  'android.widget.EditText': 'textfield',
  'android.widget.AutoCompleteTextView': 'textfield',
  'com.google.android.material.textfield.TextInputEditText': 'textfield',
  'androidx.appcompat.widget.AppCompatEditText': 'textfield',
  'android.widget.CheckBox': 'checkbox',
  'androidx.appcompat.widget.AppCompatCheckBox': 'checkbox',
  'com.google.android.material.checkbox.MaterialCheckBox': 'checkbox',
  'android.widget.Switch': 'switch',
  'androidx.appcompat.widget.SwitchCompat': 'switch',
  'com.google.android.material.switchmaterial.SwitchMaterial': 'switch',
  'android.widget.ImageView': 'image',
  'androidx.appcompat.widget.AppCompatImageView': 'image',
  'android.widget.TextView': 'text',
  'androidx.appcompat.widget.AppCompatTextView': 'text',
  'com.google.android.material.textview.MaterialTextView': 'text',
  'android.widget.SearchView': 'searchfield',
  'androidx.appcompat.widget.SearchView': 'searchfield',
  'android.widget.RadioButton': 'radiobutton',
  'androidx.appcompat.widget.AppCompatRadioButton': 'radiobutton',
  'android.widget.Spinner': 'spinner',
  'androidx.appcompat.widget.AppCompatSpinner': 'spinner',
  'android.widget.ProgressBar': 'progressbar',
  'android.widget.SeekBar': 'seekbar',
  'com.google.android.material.slider.Slider': 'seekbar',
  'android.widget.RadioGroup': 'radiogroup',
  'android.widget.NumberPicker': 'spinbutton',
  'android.widget.Chronometer': 'timer',
};

// The role the iOS agent reports for an element type when the dump carries
// no `tapsmith-role` (an older dump). A multi-line text view is a textfield,
// as Android's multi-line EditText is (PILOT-697).
export const IOS_TYPE_TO_ROLE: Record<string, string> = {
  'XCUIElementTypeAlert': 'alert',
  'XCUIElementTypeButton': 'button',
  'XCUIElementTypeTextField': 'textfield',
  'XCUIElementTypeSecureTextField': 'textfield',
  'XCUIElementTypeTextView': 'textfield',
  'XCUIElementTypeSwitch': 'switch',
  'XCUIElementTypeToggle': 'switch',
  'XCUIElementTypeCheckBox': 'checkbox',
  'XCUIElementTypeImage': 'image',
  'XCUIElementTypeStaticText': 'text',
  'XCUIElementTypeSearchField': 'searchfield',
  'XCUIElementTypeSlider': 'seekbar',
  'XCUIElementTypeProgressIndicator': 'progressbar',
  'XCUIElementTypeActivityIndicator': 'progressbar',
  'XCUIElementTypePicker': 'spinner',
  'XCUIElementTypeRadioButton': 'radiobutton',
  'XCUIElementTypeStepper': 'spinbutton',
  'XCUIElementTypeMenu': 'menu',
  'XCUIElementTypeMenuBar': 'menubar',
  'XCUIElementTypeMenuItem': 'menuitem',
  'XCUIElementTypeRadioGroup': 'radiogroup',
};

export const WEBVIEW_TAG_TO_ROLE: Record<string, string> = {
  button: 'button',
  a: 'link',
  input: 'textfield',
  textarea: 'textfield',
  select: 'combobox',
  h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
  img: 'image',
  ul: 'list', ol: 'list',
  li: 'listitem',
  progress: 'progressbar',
  dialog: 'dialog',
};

/**
 * The attribute the Android agent marks a Jetpack Compose role carrier with:
 * the fake leaf Compose appends to a control to carry its role, which the
 * control itself reports (`tapsmith-role`) and no getByRole matches
 * (agent ComposeRoles.kt).
 */
export const COMPOSE_ROLE_CARRIER_ATTRIBUTE = 'tapsmith-role-carrier';

/** Whether a node is a Compose role carrier ({@link COMPOSE_ROLE_CARRIER_ATTRIBUTE}). */
export function isComposeRoleCarrier(node: HierarchyNode): boolean {
  return node.attributes.get(COMPOSE_ROLE_CARRIER_ATTRIBUTE) === 'true';
}

export function getNodeRole(node: HierarchyNode): string {
  // A Compose role carrier lends its role to its parent and has none itself.
  if (isComposeRoleCarrier(node)) return '';
  // Agent-injected role (trait-based: heading, alert, link, combobox, etc.)
  const agentRole = node.attributes.get('tapsmith-role');
  if (agentRole) return agentRole;

  // WebView nodes
  if (node.attributes.get('webview') === 'true') {
    const explicitRole = node.attributes.get('webview-role');
    if (explicitRole) return explicitRole;
    const tag = node.attributes.get('webview-tag') ?? '';
    return WEBVIEW_TAG_TO_ROLE[tag] ?? '';
  }

  const className = node.attributes.get('class');
  if (className) return ANDROID_CLASS_TO_ROLE[className] ?? '';
  const iosType = node.attributes.get('type') ?? node.tagName;
  return IOS_TYPE_TO_ROLE[iosType] ?? '';
}

// ─── getByLabel Fields ───

/**
 * The element types the iOS agent's getByLabel finds (its
 * `LabelMatch.inputTypes`, ios-agent LabelMatchTests): by element type, not by
 * reported role — a text field keeps its type whatever trait role it reports,
 * and a search field is not one of them.
 */
export const IOS_LABEL_FIELD_TYPES: ReadonlySet<string> = new Set([
  'XCUIElementTypeTextField',
  'XCUIElementTypeSecureTextField',
  'XCUIElementTypeTextView',
  'XCUIElementTypeSwitch',
  'XCUIElementTypeToggle',
  'XCUIElementTypeSlider',
  'XCUIElementTypeStepper',
  'XCUIElementTypePicker',
  'XCUIElementTypeDatePicker',
  'XCUIElementTypeCheckBox',
  'XCUIElementTypeRadioButton',
]);

/**
 * The name getByLabel finds an iOS date picker by (PILOT-1590): its own label
 * with `.labelsHidden()`, else the caption the agent found before it
 * (`tapsmith-label`). Empty for any other node, and for a date picker with
 * neither, which no label reaches.
 */
export function datePickerName(node: HierarchyNode): string {
  if ((node.attributes.get('type') ?? node.tagName) !== 'XCUIElementTypeDatePicker') return '';
  return node.attributes.get('label') || node.attributes.get('tapsmith-label') || '';
}

/** The date an iOS compact date picker shows: its first child button's value, as the agent reads it. */
export function datePickerShownValue(node: HierarchyNode): string {
  for (const child of node.children) {
    if ((child.attributes.get('type') ?? child.tagName) !== 'XCUIElementTypeButton') continue;
    const value = child.attributes.get('value');
    if (value) return value;
  }
  return '';
}

/**
 * The classes the Android agent's getByLabel walks (its `labelInputClassPattern`):
 * the classes of these roles in its role map, which roles.test.ts pins to
 * ANDROID_ROLE_CLASSES (the roles themselves are pinned by
 * label-conformance.test.ts). A view that only reports one of the roles (an RN
 * `accessibilityRole="checkbox"` ViewGroup) is not walked.
 */
export const ANDROID_LABEL_FIELD_ROLES: readonly string[] = ['textfield', 'checkbox', 'switch', 'radiobutton', 'seekbar', 'spinner'];
const ANDROID_LABEL_FIELD_CLASSES: ReadonlySet<string> = new Set(
  ANDROID_LABEL_FIELD_ROLES.flatMap((role) => ANDROID_ROLE_CLASSES[role] ?? []),
);

/**
 * Whether the runtime's getByLabel can find this node: a native input of a
 * type or class the agent looks at, or on iOS a React Native checkbox or
 * radio button, a generic view described as one (iosIsChoice).
 */
export function isLabelField(node: HierarchyNode): boolean {
  if (node.attributes.get('webview') === 'true') return false;
  const className = node.attributes.get('class');
  if (className !== undefined) return ANDROID_LABEL_FIELD_CLASSES.has(className);
  const type = node.attributes.get('type') ?? node.tagName;
  return IOS_LABEL_FIELD_TYPES.has(type) || iosIsChoice(type, node.attributes.get('value'));
}

/**
 * The label of an iOS text view that holds one text twice, without the
 * repeat ("Notes" for "Notes Notes"), else ''. React Native appends an empty
 * multi-line input's placeholder to its label, so one whose placeholder
 * repeats its accessibilityLabel reads "Notes Notes" until it holds text —
 * the agent's `LabelMatch.unrepeated`. Whitespace-normalized.
 */
export function iosUnrepeatedLabel(label: string): string {
  const normalized = label.replace(/\s+/g, ' ').trim();
  if (normalized.length % 2 === 0) return '';
  const half = (normalized.length - 1) / 2;
  const head = normalized.slice(0, half);
  return head !== '' && normalized[half] === ' ' && normalized.slice(half + 1) === head ? head : '';
}

/**
 * The `aria-label` attribute of a WebView node. A dump that predates the
 * attribute falls back to content-desc.
 */
export function webViewAriaLabel(node: HierarchyNode): string {
  return node.attributes.get('webview-aria-label') ?? node.attributes.get('content-desc') ?? '';
}

/**
 * A WebView node's ARIA role, as webview.getByRole computes it (the dump's
 * `webview-aria-role`). A dump that predates the attribute falls back to the
 * role attribute or the tag's role, in ARIA's spelling. Empty for none.
 */
export function webViewAriaRole(node: HierarchyNode): string {
  const computed = node.attributes.get('webview-aria-role');
  if (computed !== undefined) return computed;
  const legacy = node.attributes.get('webview-role') || legacyWebViewTagRole(node) || '';
  return legacy === 'textfield' ? 'textbox' : legacy === 'image' ? 'img' : legacy;
}

/**
 * The role a WebView node's tag (and an input's type) gives it, in
 * Tapsmith's spelling, for a dump that predates `webview-aria-role`: what
 * the Playground both suggests and matches for such a dump.
 */
export function legacyWebViewTagRole(node: HierarchyNode): string | null {
  const tag = node.attributes.get('webview-tag') ?? '';
  if (tag === 'input') {
    const inputType = node.attributes.get('webview-type') ?? '';
    if (inputType === 'checkbox') return 'checkbox';
    if (inputType === 'radio') return 'radio';
    if (inputType === 'range') return 'slider';
    if (inputType === 'button' || inputType === 'submit' || inputType === 'reset') return 'button';
    return 'textfield';
  }
  return WEBVIEW_TAG_TO_ROLE[tag] ?? null;
}

/** Whether webview.getByRole(role) can find this WebView node. */
export function webViewHasRole(node: HierarchyNode, role: string): boolean {
  const own = webViewAriaRole(node);
  return own !== '' && (webViewRolesFor(role) ?? []).includes(own);
}

/**
 * A WebView node's accessible name, which a webview.getByRole name matches:
 * the dump's computed name (content-desc), or for a dump that predates
 * `webview-aria-role`, the name it can piece together.
 */
export function webViewAccessibleName(node: HierarchyNode, includeHidden = false): string {
  // With includeHidden the name takes in hidden content, which the dump
  // writes separately when it differs.
  const withHidden = includeHidden ? node.attributes.get('webview-name-with-hidden') : undefined;
  if (withHidden !== undefined) return withHidden;
  const name = node.attributes.get('content-desc') ?? '';
  if (node.attributes.has('webview-aria-role')) return name;
  return name || node.attributes.get('text') || node.attributes.get('hint') || '';
}

/**
 * The label texts webview.getByLabel matches a WebView node by
 * (`webview-labels`: aria-labelledby, aria-label, `<label>`), raw: a RegExp
 * tests them as they are, a string match normalises whitespace. A dump that
 * predates the attribute has only the aria-label.
 */
export function webViewLabels(node: HierarchyNode): string[] {
  const raw = node.attributes.get('webview-labels');
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((l): l is string => typeof l === 'string');
    } catch {
      // A malformed attribute reads as no labels.
    }
    return [];
  }
  const ariaLabel = webViewAriaLabel(node);
  return ariaLabel ? [ariaLabel] : [];
}

/**
 * A WebView getBy* string match, as the page runs it: a case-insensitive
 * substring by default, the whole string case-sensitively with `exact`,
 * whitespace normalised on both sides.
 */
export function webViewTextMatches(text: string, query: string, exact: boolean): boolean {
  // Playwright's normalisation: zero-width spaces and soft hyphens out before the trim.
  const norm = (s: string) => s.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
  const v = norm(text);
  const q = norm(query);
  return exact ? v === q : v.toLowerCase().includes(q.toLowerCase());
}

// ─── Geometry ───

export function getNodeBounds(node: HierarchyNode): Bounds | null {
  const boundsStr = node.attributes.get('bounds');
  if (!boundsStr) return null;
  return parseBounds(boundsStr);
}

// ─── Hit Testing ───

function boundsContains(bounds: Bounds, x: number, y: number): boolean {
  return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
}

function boundsArea(bounds: Bounds): number {
  return (bounds.right - bounds.left) * (bounds.bottom - bounds.top);
}

export function hitTest(roots: HierarchyNode[], x: number, y: number): HierarchyNode | null {
  let best: HierarchyNode | null = null;
  let bestArea = Infinity;
  let bestIsWebView = false;

  function walk(node: HierarchyNode) {
    const bounds = getNodeBounds(node);
    // The hooks marker and its carrier are screen-sized and invisible: never
    // what a pick means.
    if (bounds && boundsContains(bounds, x, y) && !isHooksMarkerCarrier(node)) {
      const area = boundsArea(bounds);
      const isWv = node.attributes.get('webview') === 'true';
      // Prefer WebView DOM nodes over native nodes at similar coordinates —
      // UIAutomator2/XCUITest also expose web content as native elements,
      // but the WebView DOM nodes produce better selectors (CSS-based).
      const shouldReplace = isWv && !bestIsWebView
        ? area <= bestArea * 1.5   // WebView node wins unless much larger
        : !isWv && bestIsWebView
          ? false                   // Never replace a WebView node with native
          : area <= bestArea;        // Same category: smallest wins (equal picks deeper node)
      if (shouldReplace) {
        best = node;
        bestArea = area;
        bestIsWebView = isWv;
      }
    }
    for (const child of node.children) {
      walk(child);
    }
  }

  for (const root of roots) {
    walk(root);
  }
  return best;
}

/** The node reached by `path` (child indices from the roots), if it exists. */
export function nodeAtPath(roots: HierarchyNode[], path: number[]): HierarchyNode | undefined {
  let nodes = roots;
  let node: HierarchyNode | undefined;
  for (const index of path) {
    node = nodes[index];
    if (!node) return undefined;
    nodes = node.children;
  }
  return node;
}

/** Child indices from the roots to `target`, or undefined if it is not in the tree. */
export function pathToNode(roots: HierarchyNode[], target: HierarchyNode): number[] | undefined {
  const walk = (nodes: HierarchyNode[], prefix: number[]): number[] | undefined => {
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i] === target) return [...prefix, i];
      const found = walk(nodes[i].children, [...prefix, i]);
      if (found) return found;
    }
    return undefined;
  };
  return walk(roots, []);
}

/**
 * The root of an iOS in-app browser (SFSafariViewController), which the
 * agent names by SafariViewService's identifier. Its page is
 * SafariViewService's, not the app's: `device.webview()` cannot attach to
 * it, so its content is matched with native locators only.
 */
export function isInAppBrowserRoot(node: HierarchyNode): boolean {
  return (node.attributes.get('identifier') ?? '').startsWith('BrowserView?');
}

/**
 * Whether a hierarchy dump shows a WebView of the app's own on screen: one
 * `device.webview()` can connect to. An in-app browser's page does not count
 * (`isInAppBrowserRoot`). The common answer is decided from the text alone;
 * the dump is parsed only when it holds both a WebView and an in-app browser.
 */
export function hierarchyShowsAppWebView(xml: string): boolean {
  if (!xml.includes('XCUIElementTypeWebView')) return xml.includes('android.webkit.WebView');
  if (!xml.includes('identifier="BrowserView?')) return true;
  const outsideBrowser = (node: HierarchyNode): boolean =>
    !isInAppBrowserRoot(node) && (node.tagName === 'XCUIElementTypeWebView' || node.children.some(outsideBrowser));
  return parseHierarchyXml(xml).some(outsideBrowser);
}
