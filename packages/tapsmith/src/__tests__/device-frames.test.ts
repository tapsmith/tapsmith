import { describe, it, expect } from 'vitest';
import {
  actingDevice,
  deviceNamesFor,
  frameIndexForDevice,
  hierarchyForDeviceFrame,
  isMultiDevice,
  nextFrameIndexForDevice,
  resolveGroupHierarchy,
  screenshotForFrame,
  terminalFrameIndex,
  type DeviceGroupView,
} from '../trace-viewer/components/device-frames.js';
import type { ActionTraceEvent, AssertionTraceEvent } from '../trace/types.js';

// A two-user trace: alice taps (0), bob taps (1), alice asserts (2), bob
// asserts (3). Terminal screenshots land at actionCount (4) for alice and 5
// for bob, in group order.

function action(actionIndex: number, deviceId?: string): ActionTraceEvent {
  return {
    type: 'action', actionIndex, timestamp: actionIndex * 100, category: 'tap', action: 'tap',
    duration: 1, success: true, hasScreenshotBefore: true, hasScreenshotAfter: false,
    hasHierarchyBefore: true, hasHierarchyAfter: false, ...(deviceId ? { deviceId } : {}),
  };
}
function assertion(actionIndex: number, deviceId?: string): AssertionTraceEvent {
  return {
    type: 'assertion', actionIndex, timestamp: actionIndex * 100, assertion: 'toBeVisible', passed: true,
    soft: false, negated: false, duration: 1, attempts: 1, ...(deviceId ? { deviceId } : {}),
  };
}

/** Screenshot map holding a before-frame for each of `indices`. */
function shotsAt(...indices: number[]): Map<string, string> {
  return new Map(indices.map((i) => [`screenshots/action-${String(i).padStart(3, '0')}-before.png`, `blob:${i}`]));
}
/** Hierarchy map holding a before-tree `<tree-N/>` for each of `indices`. */
function treesAt(...indices: number[]): Map<string, string> {
  return new Map(indices.map((i) => [`hierarchy/action-${String(i).padStart(3, '0')}-before.xml`, `<tree-${i}/>`]));
}

const group: DeviceGroupView = {
  devices: [
    { name: 'alice', serial: 'A', isEmulator: true, platform: 'android' },
    { name: 'bob', serial: 'B', isEmulator: true, platform: 'android', devicePixelRatio: 2 },
  ],
  actionEvents: [action(0, 'alice'), action(1, 'bob'), assertion(2, 'alice'), assertion(3, 'bob')],
  actionCount: 4,
  screenshots: shotsAt(0, 1, 2, 3, 4, 5),
  hierarchies: new Map([
    ['hierarchy/action-001-before.xml', '<bob-1/>'],
    ['hierarchy/action-005-after.xml', '<bob-terminal/>'],
  ]),
};

describe('device-frames', () => {
  it('recognises a multi-device trace and attributes untagged events to the primary', () => {
    expect(isMultiDevice({ devices: group.devices })).toBe(true);
    expect(isMultiDevice({ devices: [group.devices[0]] })).toBe(false);
    expect(isMultiDevice(undefined)).toBe(false);
    expect(actingDevice(group, action(9))).toBe('alice');
    expect(actingDevice(group, action(9, 'bob'))).toBe('bob');
    expect(actingDevice(group, action(9, 'carol'))).toBe('alice');
  });

  it('places terminal screenshots after the action count, in group order', () => {
    expect(terminalFrameIndex(group, 'alice')).toBe(4);
    expect(terminalFrameIndex(group, 'bob')).toBe(5);
  });

  it('shows the acting device its own before-frame and its next capture as after', () => {
    expect(frameIndexForDevice(group, 'alice', 0, 'before')).toBe(0);
    expect(frameIndexForDevice(group, 'alice', 0, 'after')).toBe(2);
    expect(nextFrameIndexForDevice(group, 'alice', 2)).toBe(4);
    expect(frameIndexForDevice(group, 'bob', 3, 'after')).toBe(5);
  });

  it("shows the other device its latest capture at or before the step, and its next past it", () => {
    // Bob at alice's tap (0): nothing before → his next capture (1).
    expect(frameIndexForDevice(group, 'bob', 0, 'before')).toBe(1);
    expect(frameIndexForDevice(group, 'bob', 0, 'after')).toBe(1);
    // Bob at alice's assertion (2): his latest capture is 1; his state after is 3.
    expect(frameIndexForDevice(group, 'bob', 2, 'before')).toBe(1);
    expect(frameIndexForDevice(group, 'bob', 2, 'after')).toBe(3);
    // Alice at bob's assertion (3): latest 2; nothing follows → terminal 4.
    expect(frameIndexForDevice(group, 'alice', 3, 'before')).toBe(2);
    expect(frameIndexForDevice(group, 'alice', 3, 'after')).toBe(4);
  });

  // The runner resets every device of the group at once and captures none of
  // those steps (PILOT-1677), so a device that acts late has only uncaptured
  // rows before its first real frame.
  it('passes over steps that captured nothing when looking for a frame', () => {
    const uncaptured = (index: number, deviceId: string): ActionTraceEvent =>
      ({ ...action(index, deviceId), hasScreenshotBefore: false, hasHierarchyBefore: false });
    const restored: DeviceGroupView = {
      ...group,
      actionEvents: [
        uncaptured(0, 'alice'), uncaptured(1, 'bob'), uncaptured(2, 'alice'), uncaptured(3, 'bob'),
        action(4, 'alice'), action(5, 'alice'), action(6, 'bob'), uncaptured(7, 'bob'), action(8, 'alice'),
      ],
      actionCount: 9,
      screenshots: shotsAt(4, 5, 6, 8, 9, 10),
      hierarchies: new Map(),
    };
    // Bob beside alice's first steps: no capture yet, so his next one.
    expect(frameIndexForDevice(restored, 'bob', 4, 'before')).toBe(6);
    // The restore's own steps lead to each device's first real frame.
    expect(nextFrameIndexForDevice(restored, 'alice', 0)).toBe(4);
    expect(frameIndexForDevice(restored, 'bob', 0, 'after')).toBe(6);
    // An uncaptured step after a captured one does not hide it.
    expect(frameIndexForDevice(restored, 'bob', 8, 'before')).toBe(6);
    // Nothing captured past it: the terminal frame.
    expect(nextFrameIndexForDevice(restored, 'bob', 6)).toBe(10);
  });

  it('shows the running step for a device with no other frame, and only then', () => {
    const uncaptured = (index: number, deviceId: string): ActionTraceEvent =>
      ({ ...action(index, deviceId), hasScreenshotBefore: false, hasHierarchyBefore: false });
    const live: DeviceGroupView = {
      ...group,
      actionEvents: [uncaptured(0, 'alice'), uncaptured(1, 'bob')],
      running: { actionIndex: 2, deviceId: 'bob' },
      actionCount: 3,
      screenshots: shotsAt(2),
      hierarchies: new Map(),
    };
    expect(frameIndexForDevice(live, 'bob', 2, 'before')).toBe(2);
    expect(frameIndexForDevice(live, 'bob', 1, 'after')).toBe(2);
    // Never as the other device's: alice has nothing yet.
    expect(frameIndexForDevice(live, 'alice', 2, 'before')).toBe(terminalFrameIndex(live, 'alice'));
    const later = { ...live, actionEvents: [...live.actionEvents, action(2, 'bob')], running: { actionIndex: 3, deviceId: 'bob' }, actionCount: 4 };
    expect(frameIndexForDevice(later, 'bob', 3, 'before')).toBe(2);
  });

  it('gives a pane the tree of the frame it displays, and leaves captured and running steps to their own', () => {
    const reset: ActionTraceEvent = { ...action(1, 'bob'), hasScreenshotBefore: false, hasHierarchyBefore: false };
    const tap = action(3, 'bob');
    const view: DeviceGroupView = {
      ...group,
      actionEvents: [reset, action(2, 'alice'), tap],
      screenshots: shotsAt(2, 3),
      hierarchies: new Map([['hierarchy/action-002-before.xml', '<alice-2/>'], ['hierarchy/action-003-before.xml', '<bob-3/>']]),
    };
    // Alice's capture comes first, but bob's pane shows his own next frame.
    expect(resolveGroupHierarchy(view, reset, 'after')).toEqual({ xml: '<bob-3/>' });
    expect(resolveGroupHierarchy({ ...view, activeDevice: 'alice' }, tap, 'before')).toEqual({ xml: '<alice-2/>' });
    expect(resolveGroupHierarchy(view, tap, 'before')).toEqual({ xml: '<bob-3/>' });
    // Still running, before any capture: borrowed, as in a single-device trace.
    expect(resolveGroupHierarchy(view, action(4, 'bob'), 'before')).toEqual({ xml: '<bob-3/>', borrowedFromStep: 3 });
    // The displayed frame lost its tree: nothing to pick from, not alice's.
    const lost: DeviceGroupView = { ...view, hierarchies: new Map([['hierarchy/action-002-before.xml', '<alice-2/>']]) };
    expect(resolveGroupHierarchy(lost, reset, 'after')).toBeUndefined();
  });

  // `expect(value).toBe(…)` records no capture flags and no device.
  it('passes over a value assertion, which captures nothing and does not say so', () => {
    const uncaptured = (index: number, deviceId: string): ActionTraceEvent =>
      ({ ...action(index, deviceId), hasScreenshotBefore: false, hasHierarchyBefore: false });
    const seeded: DeviceGroupView = {
      ...group,
      actionEvents: [uncaptured(0, 'alice'), uncaptured(1, 'bob'), assertion(2), action(3, 'alice'), action(4, 'bob')],
      actionCount: 5,
      screenshots: shotsAt(3, 4, 5, 6),
      hierarchies: treesAt(3, 4),
    };
    expect(nextFrameIndexForDevice(seeded, 'alice', 0)).toBe(3);
    expect(resolveGroupHierarchy(seeded, seeded.actionEvents[0], 'after')).toEqual({ xml: '<tree-3/>' });
    const live: DeviceGroupView = {
      ...seeded, actionEvents: seeded.actionEvents.slice(0, 3), running: { actionIndex: 3, deviceId: 'alice' }, screenshots: shotsAt(3), hierarchies: treesAt(3),
    };
    expect(frameIndexForDevice(live, 'alice', 0, 'after')).toBe(3);
  });

  it("takes a finished step's after tree from the frame its pane shows, past uncaptured and other-device steps", () => {
    const post: ActionTraceEvent = { ...action(1), action: 'request.post', hasScreenshotBefore: false, hasHierarchyBefore: false };
    const check = assertion(0, 'alice');
    const direct: DeviceGroupView = { ...group, actionEvents: [check, post, action(2, 'alice')], actionCount: 3, screenshots: shotsAt(0, 2, 3, 4), hierarchies: treesAt(0, 2, 3, 4) };
    expect(resolveGroupHierarchy(direct, check, 'after')).toEqual({ xml: '<tree-2/>' });
    expect(resolveGroupHierarchy(direct, check, 'before')).toEqual({ xml: '<tree-0/>' });
    // Bob acts in between: alice's pane still shows, and picks from, her own.
    const interleaved = { ...direct, actionEvents: [check, action(1, 'bob'), action(2, 'alice')], screenshots: shotsAt(0, 1, 2, 3, 4), hierarchies: treesAt(0, 1, 2, 3, 4) };
    expect(resolveGroupHierarchy(interleaved, check, 'after')).toEqual({ xml: '<tree-2/>' });
    // Only uncaptured rows follow: her terminal frame.
    const last = { ...direct, actionEvents: [check, post], actionCount: 2, screenshots: shotsAt(0, 2, 3), hierarchies: treesAt(0, 2, 3) };
    expect(resolveGroupHierarchy(last, check, 'after')).toEqual({ xml: '<tree-2/>' });
  });

  it('resolves screenshots and hierarchies for a frame, preferring before-captures', () => {
    const shots = new Map([
      ['screenshots/action-001-before.png', 'blob:one'],
      ['screenshots/action-005-after.png', 'blob:five'],
    ]);
    expect(screenshotForFrame(shots, 1)).toBe('blob:one');
    expect(screenshotForFrame(shots, 5)).toBe('blob:five');
    expect(screenshotForFrame(shots, 2)).toBeUndefined();
    expect(hierarchyForDeviceFrame(group, 1)).toBe('<bob-1/>');
    expect(hierarchyForDeviceFrame(group, 5)).toBe('<bob-terminal/>');
    expect(hierarchyForDeviceFrame(group, 0)).toBeUndefined();
  });

  it('lists device names in group order, adding any the network entries introduce', () => {
    expect(deviceNamesFor({ devices: group.devices }, [{ deviceId: 'bob' }, { deviceId: 'carol' }, {}])).toEqual(['alice', 'bob', 'carol']);
    expect(deviceNamesFor(undefined, [{}])).toEqual([]);
  });
});
