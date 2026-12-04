import type { HierarchyNode } from '../trace-viewer/components/hierarchy-utils.js';
import { datePickerName, datePickerShownValue, getNodeRole } from '../trace-viewer/components/hierarchy-utils.js';
import { isNonAppNode, isNonAppSubtree } from '../trace-viewer/components/non-app-nodes.js';
import { isInAppBrowserRoot } from '../trace-viewer/components/hierarchy-utils.js';
import { isNativeWebViewContainer } from '../trace-viewer/components/pick-node.js';
import type { GeneratedSelector } from '../trace-viewer/components/selector-generation.js';
import { escapeJsString } from '../js-string-escape.js';

interface FormattedResult {
  tree: string
  locators: string[]
  /** Whether the tree marks a WebView's content (`WEBVIEW_LINE`). */
  hasWebView: boolean
}

/**
 * The line a native WebView's content is listed under. Its nodes are the
 * page's accessibility projection, which native locators match; the page's
 * own DOM is reached with `device.webview()` locators (PILOT-1329).
 */
const WEBVIEW_LINE = 'webview (web content: device.webview() locators)';

/** Where the formatter is: inside a WebView already marked, and whether one was. */
interface WebViewState {
  inside: boolean
  marked: boolean
}

interface RefEntry {
  ref: number
  selector: string
}

function getText(node: HierarchyNode): string {
  // A date picker has no label of its own: it is listed by the name
  // getByLabel finds it by (PILOT-1590).
  return datePickerName(node) || (node.attributes.get('text') ?? node.attributes.get('label') ?? '');
}

function getHint(node: HierarchyNode): string {
  return node.attributes.get('hint') ?? node.attributes.get('placeholderValue') ?? '';
}

function isInteractive(node: HierarchyNode): boolean {
  return node.attributes.get('clickable') === 'true'
    || node.attributes.get('focusable') === 'true'
    || node.attributes.get('scrollable') === 'true';
}

function getStates(node: HierarchyNode): string[] {
  const states: string[] = [];
  if (node.attributes.get('enabled') === 'false') states.push('disabled');
  if (node.attributes.get('focused') === 'true') states.push('focused');
  if (node.attributes.get('checked') === 'true') states.push('checked');
  if (node.attributes.get('selected') === 'true') states.push('selected');
  return states;
}

/**
 * Whether the tree lists the node. What no locator matches (non-app-nodes.ts:
 * the keyboard, System UI bars, the hooks marker) is not listed: it could
 * never get a ref, and the agent, which never finds it, would report it as
 * gone from the screen.
 */
function isSemanticNode(node: HierarchyNode): boolean {
  if (isNonAppNode(node)) return false;
  const role = getNodeRole(node);
  if (role) return true;
  const text = getText(node);
  if (text) return true;
  if (isInteractive(node)) return true;
  return false;
}

function hasSemanticDescendant(node: HierarchyNode): boolean {
  if (isNonAppSubtree(node)) return false;
  if (isSemanticNode(node)) return true;
  return node.children.some(hasSemanticDescendant);
}

/** Each node's validated suggestions, best first (see agent-suggestions.ts). */
type Suggestions = Map<HierarchyNode, GeneratedSelector[]>;

function formatNode(
  node: HierarchyNode,
  depth: number,
  refs: RefEntry[],
  suggestions: Suggestions,
  webview: WebViewState,
): string[] {
  const lines: string[] = [];
  const indent = '  '.repeat(depth);

  // An in-app browser's page is not one `device.webview()` reaches
  // (PILOT-1384): its WebView is listed as native content, unmarked.
  if (!webview.inside && isInAppBrowserRoot(node)) {
    webview.inside = true;
    lines.push(...formatNode(node, depth, refs, suggestions, webview));
    webview.inside = false;
    return lines;
  }
  // A WebView (iOS nests three) is marked once, at its outermost element,
  // and its content listed under it.
  if (!webview.inside && isNativeWebViewContainer(node)) {
    lines.push(`${indent}- ${WEBVIEW_LINE}`);
    webview.inside = true;
    webview.marked = true;
    lines.push(...formatNode(node, depth + 1, refs, suggestions, webview));
    webview.inside = false;
    return lines;
  }
  const role = getNodeRole(node);
  const text = getText(node);
  const hint = getHint(node);
  const states = getStates(node);

  const isSemantic = isSemanticNode(node);

  if (isSemantic) {
    // Only suggestions the device agent resolved to exactly this node reach
    // here (PILOT-848), so a ref never strict-mode-fails or names another
    // element when a test acts on it.
    const best = suggestions.get(node)?.[0];
    let refTag = '';
    if (best) {
      const ref = refs.length + 1;
      refs.push({ ref, selector: best.code });
      refTag = `[${ref}] `;
    }

    const parts: string[] = [`${indent}- ${refTag}`];
    parts.push(role || node.tagName);
    // Values are shown the way a suggested locator spells them (PILOT-658):
    // decoded text, JS-escaped so a newline reads `\n` and the node stays on
    // one tree line. Truncate first so an escape is never cut in half.
    if (text) parts.push(` "${escapeJsString(truncate(text, 60))}"`);
    const shown = datePickerShownValue(node);
    if (shown && datePickerName(node)) parts.push(` value="${escapeJsString(truncate(shown, 40))}"`);
    if (states.length > 0) parts.push(` [${states.join(', ')}]`);
    if (hint) parts.push(` placeholder="${escapeJsString(truncate(hint, 40))}"`);

    lines.push(parts.join(''));
  }

  const childDepth = isSemantic ? depth + 1 : depth;
  for (const child of node.children) {
    if (hasSemanticDescendant(child)) {
      lines.push(...formatNode(child, childDepth, refs, suggestions, webview));
    }
  }

  return lines;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

/** The nodes the snapshot tree lists, in tree order: the ones that can get a ref. */
export function semanticNodes(roots: HierarchyNode[]): HierarchyNode[] {
  const out: HierarchyNode[] = [];
  const walk = (node: HierarchyNode) => {
    if (isNonAppSubtree(node)) return;
    if (isSemanticNode(node)) out.push(node);
    node.children.forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

export function formatHierarchy(roots: HierarchyNode[], suggestions: Suggestions): FormattedResult {
  const refs: RefEntry[] = [];
  const lines: string[] = [];
  const webview: WebViewState = { inside: false, marked: false };

  for (const root of roots) {
    if (hasSemanticDescendant(root)) {
      lines.push(...formatNode(root, 0, refs, suggestions, webview));
    }
  }

  return {
    tree: lines.join('\n'),
    locators: refs.map(r => `[${r.ref}] ${r.selector}`),
    hasWebView: webview.marked,
  };
}
