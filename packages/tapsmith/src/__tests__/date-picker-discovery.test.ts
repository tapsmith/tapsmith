import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HierarchyNode } from '../trace-viewer/components/hierarchy-utils.js';
import { getNodeBounds, parseHierarchyXml } from '../trace-viewer/components/hierarchy-utils.js';
import { handleHoverFromScreenshot, handlePickFromScreenshot } from '../trace-viewer/components/selector-pick.js';
import { formatHierarchy, semanticNodes } from '../mcp/hierarchy-formatter.js';

// The tools that suggest a locator reach an iOS SwiftUI compact date picker by
// the caption getByLabel finds it by (PILOT-1590), not as one of several
// "Date Picker" buttons by position. The dumps are the native fixture app's
// Pickers screen, which the agent's host tests replay too.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PICKER = 'XCUIElementTypeDatePicker';

function all(roots: HierarchyNode[], pred: (n: HierarchyNode) => boolean): HierarchyNode[] {
  const out: HierarchyNode[] = [];
  const walk = (n: HierarchyNode) => { if (pred(n)) out.push(n); n.children.forEach(walk); };
  roots.forEach(walk);
  return out;
}

describe.each(['iphone-16-pro-18.5', 'iphone-16-pro-27.2'])('date picker discovery on %s', (device) => {
  const roots = parseHierarchyXml(readFileSync(path.join(repoRoot, `ios-agent/Tests/Fixtures/${device}/pickers.xml`), 'utf8'));
  const pickers = all(roots, (n) => n.attributes.get('type') === PICKER);
  const centre = (n: HierarchyNode) => {
    const b = getNodeBounds(n)!;
    return [(b.left + b.right) / 2, (b.top + b.bottom) / 2] as const;
  };

  it('a pick on a compact picker picks the picker, suggested by its caption', () => {
    const byCaption = (caption: string) => pickers.find((n) =>
      (n.attributes.get('label') || n.attributes.get('tapsmith-label')) === caption)!;
    for (const caption of ['Due', 'Start', 'Hidden caption']) {
      const [x, y] = centre(byCaption(caption));
      const picked = handlePickFromScreenshot(roots, x, y);
      expect(picked?.node).toBe(byCaption(caption));
      expect(picked?.selector).toBe(`device.getByLabel("${caption}")`);
      // The hover shows what a click picks.
      expect(handleHoverFromScreenshot(roots, x, y)).toEqual(getNodeBounds(byCaption(caption)));
    }
  });

  it("a pick on a date and time picker's part keeps the part", () => {
    const part = all(roots, (n) => n.attributes.get('type') === 'XCUIElementTypeButton' && n.attributes.get('label') === '09:30')[0]!;
    const [x, y] = centre(part);
    expect(handlePickFromScreenshot(roots, x, y)?.selector).toBe('device.getByRole("button", { name: "09:30" })');
  });

  it('the MCP snapshot lists each picker by its caption and the date it shows', () => {
    const listed = semanticNodes(roots).filter((n) => n.attributes.get('type') === PICKER);
    expect(listed).toHaveLength(4);
    const tree = formatHierarchy(roots, new Map()).tree;
    expect(tree).toContain(`${PICKER} "Due" value="15 Jan 2027"`);
    expect(tree).toContain(`${PICKER} "Reminder" value="09:30, 15 Jan 2027"`);
    expect(tree).toContain(`${PICKER} "Start" value="2 Mar 2027"`);
    expect(tree).toContain(`${PICKER} "Hidden caption" value="2 Mar 2027"`);
  });
});
