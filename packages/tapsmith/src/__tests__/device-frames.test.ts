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
  // those steps (PILOT-1677).
  describe('app resets', () => {
    const reset = (index: number, deviceId: string, name = 'restartApp'): ActionTraceEvent =>
      ({ ...action(index, deviceId), action: name, hasScreenshotBefore: false, hasHierarchyBefore: false });
    /** A view of `events`, with a frame at each of `frames`. */
    const view = (actionEvents: DeviceGroupView['actionEvents'], actionCount: number, frames: number[], more: Partial<DeviceGroupView> = {}): DeviceGroupView =>
      ({ devices: group.devices, actionEvents, actionCount, screenshots: shotsAt(...frames), hierarchies: treesAt(...frames), ...more });
    const restore = [reset(0, 'alice', 'restoreAppState'), reset(1, 'bob', 'restoreAppState'), reset(2, 'alice'), reset(3, 'bob')];

    it('opens a reset step, and an idle device beside another, on the relaunched app', () => {
      const trace = view([...restore, action(4, 'alice'), action(5, 'alice'), action(6, 'bob')], 7, [4, 5, 6, 7, 8]);
      expect(nextFrameIndexForDevice(trace, 'alice', 0)).toBe(4);
      expect(frameIndexForDevice(trace, 'bob', 0, 'after')).toBe(6);
      expect(frameIndexForDevice(trace, 'bob', 4, 'before')).toBe(6);
      // Alice's capture comes first, but bob's pane shows, and picks from, his own.
      expect(resolveGroupHierarchy(trace, restore[3], 'after')).toEqual({ xml: '<tree-6/>' });
      expect(resolveGroupHierarchy({ ...trace, activeDevice: 'alice' }, restore[3], 'after')).toEqual({ xml: '<tree-4/>' });
      // A device that never acts has its terminal frame.
      const idle = view([...restore, action(4, 'alice')], 5, [4, 5, 6]);
      expect(frameIndexForDevice(idle, 'bob', 4, 'before')).toBe(6);
    });

    // `expect(value).toBe(…)` records no capture flags and no device.
    it('looks past a value assertion, which captures nothing and does not say so', () => {
      const trace = view([...restore, assertion(4), action(5, 'alice')], 6, [5, 6, 7]);
      expect(nextFrameIndexForDevice(trace, 'alice', 2)).toBe(5);
    });

    it.each(['restoreAppState', 'resetApp'])('never shows the app after a %s as what an earlier step left', (name) => {
      const check = assertion(0, 'alice');
      const again = [reset(2, 'alice', name), reset(3, 'bob', name)];
      const trace = view([check, action(1, 'bob'), ...again, action(4, 'alice'), action(5, 'bob')], 6, [0, 1, 4, 5, 6, 7]);
      // The next row has no frame, so the panel stays on the step's own.
      expect(screenshotForFrame(trace.screenshots, nextFrameIndexForDevice(trace, 'alice', 0))).toBeUndefined();
      expect(frameIndexForDevice(trace, 'alice', 0, 'after')).toBe(0);
      expect(frameIndexForDevice(trace, 'bob', 1, 'after')).toBe(1);
      expect(resolveGroupHierarchy(trace, check, 'before')).toEqual({ xml: '<tree-0/>' });
      // And past the reset, bob's pane shows the relaunched app, not his old screen.
      expect(frameIndexForDevice(trace, 'bob', 4, 'before')).toBe(5);
    });

    it('leaves uncaptured steps that are no reset to the ordinary lookup', () => {
      const post: ActionTraceEvent = { ...reset(1, 'alice'), action: 'request.post' };
      const trace = view([assertion(0, 'alice'), post, action(2, 'alice')], 3, [0, 2, 3, 4]);
      expect(nextFrameIndexForDevice(trace, 'alice', 0)).toBe(1);
      // A test's own restartApp() captures, and is an ordinary step.
      const own = view([{ ...action(0, 'alice'), action: 'restartApp' }, action(1, 'alice')], 2, [0, 1, 2, 3]);
      expect(frameIndexForDevice(own, 'alice', 0, 'before')).toBe(0);
    });

    it('has no tree for a reset step whose device has no frame, or whose frame lost it', () => {
      const none = view([...restore, action(4, 'alice')], 5, [4]);
      expect(resolveGroupHierarchy(none, restore[3], 'after')).toBeUndefined();
      const lost = view([...restore, action(4, 'alice'), action(5, 'bob')], 6, [4, 5], { hierarchies: treesAt(4) });
      expect(resolveGroupHierarchy(lost, restore[3], 'after')).toBeUndefined();
    });

    it('shows the running step on a device with no other frame since its reset', () => {
      const live = view(restore, 5, [4], { running: { actionIndex: 4, deviceId: 'bob' } });
      expect(frameIndexForDevice(live, 'bob', 4, 'before')).toBe(4);
      expect(frameIndexForDevice(live, 'bob', 3, 'after')).toBe(4);
      // Never as the other device's: alice has nothing yet.
      expect(screenshotForFrame(live.screenshots, frameIndexForDevice(live, 'alice', 4, 'before'))).toBeUndefined();
      const later = view([...restore, action(4, 'bob')], 6, [4, 5], { running: { actionIndex: 5, deviceId: 'bob' } });
      expect(frameIndexForDevice(later, 'bob', 5, 'before')).toBe(4);
    });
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
