import { describe, it, expect } from 'vitest';
import {
  actingDevice,
  deviceNamesFor,
  frameIndexForDevice,
  hierarchyForDeviceFrame,
  isMultiDevice,
  nextFrameIndexForDevice,
  appResetsOf,
  resolveGroupHierarchy,
  screenshotForFrame,
  terminalFrameIndex,
  type DeviceGroupView,
} from '../trace-viewer/components/device-frames.js';
import type { ActionTraceEvent, AssertionTraceEvent, GroupTraceEvent } from '../trace/types.js';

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
  resets: [],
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
      ({ devices: group.devices, actionEvents, resets: [{ start: 0, end: 4 }], actionCount, screenshots: shotsAt(...frames), hierarchies: treesAt(...frames), ...more });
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
      const trace = view([check, action(1, 'bob'), ...again, action(4, 'alice'), action(5, 'bob')], 6, [0, 1, 4, 5, 6, 7], { resets: [{ start: 2, end: 4 }] });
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
      const trace = view([assertion(0, 'alice'), post, action(2, 'alice')], 3, [0, 2, 3, 4], { resets: [] });
      expect(nextFrameIndexForDevice(trace, 'alice', 0)).toBe(1);
      // A test's own restartApp() captures, and is an ordinary step.
      const own = view([{ ...action(0, 'alice'), action: 'restartApp' }, action(1, 'alice')], 2, [0, 1, 2, 3], { resets: [] });
      expect(frameIndexForDevice(own, 'alice', 0, 'before')).toBe(0);
    });

    // The capture timed out, so the row looks like one of the runner's.
    it.each(['restartApp', 'restoreAppState'])("does not show the app after a test's own %s as what was there before it", (name) => {
      const own = reset(5, 'alice', name);
      const trace = view([...restore, action(4, 'alice'), own, action(6, 'alice'), action(7, 'bob')], 8, [4, 6, 7, 8, 9]);
      expect(screenshotForFrame(trace.screenshots, frameIndexForDevice(trace, 'alice', 5, 'before'))).toBeUndefined();
      expect(frameIndexForDevice(trace, 'alice', 5, 'after')).toBe(6);
      // The runner's own rows in the same trace still open on the relaunched app.
      expect(frameIndexForDevice(trace, 'alice', 0, 'before')).toBe(4);
    });

    it('has no tree for a reset step whose device has no frame, or whose frame lost it', () => {
      const none = view([...restore, action(4, 'alice')], 5, [4]);
      expect(resolveGroupHierarchy(none, restore[3], 'after')).toBeUndefined();
      const lost = view([...restore, action(4, 'alice'), action(5, 'bob')], 6, [4, 5], { hierarchies: treesAt(4) });
      expect(resolveGroupHierarchy(lost, restore[3], 'after')).toBeUndefined();
    });

    // Setup under a root reset, then a nested scope's own: rows 0-3, a step by
    // alice, rows 5-8, then a step each.
    it('never looks past the next reset, whose app is not the one this reset left', () => {
      const groupEvent = (type: 'group-start' | 'group-end', name: string, actionIndex: number): GroupTraceEvent =>
        ({ type, name, actionIndex, timestamp: actionIndex * 100 });
      const resets = appResetsOf([
        groupEvent('group-start', 'App reset', 0), ...restore, groupEvent('group-end', 'App reset', 4),
        groupEvent('group-start', 'beforeAll Hooks', 4), action(4, 'alice'), groupEvent('group-end', 'beforeAll Hooks', 5),
        groupEvent('group-start', 'App reset', 5),
      ]);
      // The second has not ended, as in a live trace.
      expect(resets).toEqual([{ start: 0, end: 4 }, { start: 5, end: Infinity }]);
      const nested = [reset(5, 'alice', 'restoreAppState'), reset(6, 'bob', 'restoreAppState'), reset(7, 'alice'), reset(8, 'bob')];
      const frame = (trace: DeviceGroupView, device: string, index: number, variant: 'before' | 'after') =>
        screenshotForFrame(trace.screenshots, frameIndexForDevice(trace, device, index, variant));
      const trace = view([...restore, action(4, 'alice'), ...nested, action(9, 'alice'), action(10, 'bob')], 11, [4, 9, 10, 11, 12], { resets });
      expect(frame(trace, 'alice', 0, 'after')).toBe('blob:4');
      expect(frame(trace, 'bob', 3, 'after')).toBeUndefined();
      expect(frame(trace, 'bob', 4, 'before')).toBeUndefined();
      expect(resolveGroupHierarchy(trace, restore[3], 'after')).toBeUndefined();
      expect(frame(trace, 'bob', 6, 'after')).toBe('blob:10');
      // Nor on to the terminal frame, or a running step, of a device idle since.
      const idle = view([...restore, action(4, 'alice'), ...nested], 9, [4, 9, 10], { resets });
      expect(frame(idle, 'bob', 3, 'after')).toBeUndefined();
      expect(frame(idle, 'bob', 8, 'after')).toBe('blob:10');
      const live = { ...idle, running: { actionIndex: 9, deviceId: 'bob' } };
      expect(frame(live, 'bob', 3, 'after')).toBeUndefined();
      expect(frame(live, 'bob', 8, 'after')).toBe('blob:9');
      // Two resets with no step between them.
      const adjacent = view([reset(0, 'alice', 'resetApp'), reset(1, 'alice', 'restoreAppState'), reset(2, 'alice'), action(3, 'alice')], 4, [3, 4], { resets: [{ start: 0, end: 1 }, { start: 1, end: 3 }] });
      expect(frame(adjacent, 'alice', 0, 'after')).toBeUndefined();
      expect(frame(adjacent, 'alice', 1, 'after')).toBe('blob:3');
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

    // Both devices' first steps run at once: bob's capture (5) came in before
    // alice's (4), and sits where her terminal screenshot would.
    it("never takes another device's running capture for a terminal screenshot", () => {
      const live = view(restore, 5, [4, 5], { running: { actionIndex: 4, deviceId: 'alice' } });
      expect(terminalFrameIndex(live, 'alice')).toBe(5);
      expect(frameIndexForDevice(live, 'alice', 4, 'before')).toBe(4);
      // Her step waits for its element, with nothing captured yet.
      const waiting = view(restore, 5, [5], { running: { actionIndex: 4, deviceId: 'alice' } });
      expect(screenshotForFrame(waiting.screenshots, frameIndexForDevice(waiting, 'alice', 4, 'before'))).toBeUndefined();
      // With three devices, bob's is where carol's capture (6) sits.
      const three = view(restore, 5, [4, 5, 6], {
        devices: [...group.devices, { name: 'carol', serial: 'C', isEmulator: true, platform: 'android' }],
        running: { actionIndex: 4, deviceId: 'alice' },
      });
      expect(screenshotForFrame(three.screenshots, frameIndexForDevice(three, 'bob', 4, 'before'))).toBeUndefined();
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
