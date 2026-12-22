import { describe, it, expect } from 'vitest';
import {
  actingDevice,
  frameBoundaries,
  archiveFrames,
  deviceNamesFor,
  frameIndexForDevice,
  hierarchyForDeviceFrame,
  isMultiDevice,
  nextFrameIndexForDevice,
  resolveGroupHierarchy,
  screenshotForFrame,
  type DeviceGroupView,
} from '../trace-viewer/components/device-frames.js';
import type { ActionTraceEvent, AnyTraceEvent, AssertionTraceEvent } from '../trace/types.js';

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

const devices: DeviceGroupView['devices'] = [
  { name: 'alice', serial: 'A', isEmulator: true, platform: 'android' },
  { name: 'bob', serial: 'B', isEmulator: true, platform: 'android', devicePixelRatio: 2 },
];

/** The group view of a packaged trace. */
function archive(trace: Pick<Parameters<typeof archiveFrames>[0], 'events' | 'actionCount' | 'terminalCaptures' | 'screenshots'> & { hierarchies?: Map<string, string> }): DeviceGroupView {
  const hierarchies = trace.hierarchies ?? new Map<string, string>();
  return { devices, hierarchies, frames: archiveFrames({ devices, ...trace, hierarchies }), boundaries: [] };
}

const group = archive({
  events: [action(0, 'alice'), action(1, 'bob'), assertion(2, 'alice'), assertion(3, 'bob')],
  actionCount: 4,
  screenshots: shotsAt(0, 1, 2, 3, 4, 5),
  hierarchies: new Map([
    ['hierarchy/action-001-before.xml', '<bob-1/>'],
    ['hierarchy/action-005-after.xml', '<bob-terminal/>'],
  ]),
});

describe('device-frames', () => {
  it('recognises a multi-device trace and attributes untagged events to the primary', () => {
    expect(isMultiDevice({ devices: group.devices })).toBe(true);
    expect(isMultiDevice({ devices: [group.devices[0]] })).toBe(false);
    expect(isMultiDevice(undefined)).toBe(false);
    expect(actingDevice(group, action(9))).toBe('alice');
    expect(actingDevice(group, action(9, 'bob'))).toBe('bob');
    expect(actingDevice(group, action(9, 'carol'))).toBe('alice');
  });

  it('lists terminal frames after the action count, in group order', () => {
    expect(group.frames.slice(4)).toEqual([{ actionIndex: 4, deviceId: 'alice' }, { actionIndex: 5, deviceId: 'bob' }]);
  });

  // `afterAll` steps go past the terminal frames, and an abandoned step can
  // push those past the action count. The archive says where they are.
  it('takes terminal frames from where the archive lists them', () => {
    const hook = archive({
      events: [action(0, 'alice'), action(1, 'bob'), action(5, 'alice')], actionCount: 6,
      terminalCaptures: [{ actionIndex: 3, deviceId: 'alice' }, { actionIndex: 4, deviceId: 'bob' }],
      screenshots: shotsAt(0, 1, 2, 3, 4, 5),
    });
    expect(frameIndexForDevice(hook, 'alice', 0, 'after')).toBe(3);
    expect(frameIndexForDevice(hook, 'bob', 1, 'after')).toBe(4);
    expect(frameIndexForDevice(hook, 'bob', 5, 'before')).toBe(4);
    expect(hook.frames.map((f) => f.actionIndex)).toEqual([0, 1, 3, 4, 5]);
    // A trace that lists none has none: the frame past the count is an abandoned step's.
    const none = archive({ events: [action(0, 'alice')], actionCount: 1, terminalCaptures: [], screenshots: shotsAt(0, 1) });
    expect(nextFrameIndexForDevice(none, 'alice', 0)).toBeUndefined();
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

  it('passes over steps that captured nothing when looking for a frame', () => {
    const uncaptured = (index: number, deviceId: string): ActionTraceEvent =>
      ({ ...action(index, deviceId), hasScreenshotBefore: false, hasHierarchyBefore: false });
    const restored = archive({
      events: [
        uncaptured(0, 'alice'), uncaptured(1, 'bob'), uncaptured(2, 'alice'), uncaptured(3, 'bob'),
        action(4, 'alice'), action(5, 'alice'), action(6, 'bob'), uncaptured(7, 'bob'), action(8, 'alice'),
      ],
      actionCount: 9,
      screenshots: shotsAt(4, 5, 6, 8, 9, 10),
    });
    // Bob beside alice's first steps: no capture yet, so his next one.
    expect(frameIndexForDevice(restored, 'bob', 4, 'before')).toBe(6);
    // Uncaptured steps lead to each device's first real frame.
    expect(nextFrameIndexForDevice(restored, 'alice', 0)).toBe(4);
    expect(frameIndexForDevice(restored, 'bob', 0, 'after')).toBe(6);
    // An uncaptured step after a captured one does not hide it.
    expect(frameIndexForDevice(restored, 'bob', 8, 'before')).toBe(6);
    // Nothing captured past it: the terminal frame.
    expect(nextFrameIndexForDevice(restored, 'bob', 6)).toBe(10);
  });

  // The runner resets every device of the group at once and captures none of
  // those steps (PILOT-1677). A frame from one side of a reset is not how the
  // app looked on the other.
  describe('app resets', () => {
    /** Uncaptured rows of an app reset, in the group the runner records them in. */
    const reset = (start: number, ...rows: Partial<ActionTraceEvent>[]): AnyTraceEvent[] => [
      { type: 'group-start', name: 'App reset', actionIndex: start, timestamp: 0 },
      ...rows.map((row, i) => ({ ...action(start + i), action: 'resetApp', hasScreenshotBefore: false, hasHierarchyBefore: false, ...row })),
      { type: 'group-end', name: 'App reset', actionIndex: start + rows.length, timestamp: 0 },
    ];
    const both = [{ deviceId: 'alice' }, { deviceId: 'bob' }];
    const view = (events: AnyTraceEvent[], actionCount: number, frames: number[]): DeviceGroupView => {
      const rows = events.filter((e) => e.type === 'action' || e.type === 'assertion');
      const hierarchies = new Map(frames.map((i) => [`hierarchy/action-${String(i).padStart(3, '0')}-before.xml`, `<tree-${i}/>`]));
      return { ...archive({ events: rows, actionCount, screenshots: shotsAt(...frames), hierarchies }), boundaries: frameBoundaries({ devices }, events) };
    };

    it('opens a reset step, and an idle device beside another, on the relaunched app', () => {
      const trace = view([...reset(0, ...both, ...both), action(4, 'alice'), action(5, 'alice'), action(6, 'bob')], 7, [4, 5, 6, 7, 8]);
      expect(nextFrameIndexForDevice(trace, 'alice', 0)).toBe(4);
      expect(frameIndexForDevice(trace, 'bob', 0, 'after')).toBe(6);
      expect(frameIndexForDevice(trace, 'bob', 4, 'before')).toBe(6);
      expect(resolveGroupHierarchy(trace, action(3, 'bob'), 'after')).toEqual({ xml: '<tree-6/>' });
      expect(resolveGroupHierarchy({ ...trace, activeDevice: 'alice' }, action(3, 'bob'), 'after')).toEqual({ xml: '<tree-4/>' });
    });

    it('never shows the app from the other side of a reset', () => {
      const trace = view([
        ...reset(0, ...both), action(2, 'alice'), assertion(3), ...reset(4, ...both), action(6, 'alice'), action(7, 'bob'),
      ], 8, [2, 6, 7, 8, 9]);
      // What alice's last steps before the reset left is her own frame, not the relaunched app.
      expect(nextFrameIndexForDevice(trace, 'alice', 2)).toBeUndefined();
      expect(frameIndexForDevice(trace, 'alice', 2, 'after')).toBe(2);
      expect(frameIndexForDevice(trace, 'alice', 3, 'before')).toBe(2);
      // Bob has no frame from between the two resets.
      expect(frameIndexForDevice(trace, 'bob', 1, 'after')).toBeUndefined();
      expect(frameIndexForDevice(trace, 'bob', 2, 'before')).toBeUndefined();
      expect(resolveGroupHierarchy({ ...trace, activeDevice: 'bob' }, action(2, 'alice'), 'before')).toBeUndefined();
      // Past the second, the relaunched app, not an older screen.
      expect(frameIndexForDevice(trace, 'alice', 4, 'before')).toBe(6);
      expect(frameIndexForDevice(trace, 'bob', 6, 'before')).toBe(7);
      expect(frameIndexForDevice(trace, 'bob', 7, 'after')).toBe(9);
    });

    // Its capture failed, so the row looks like one of the runner's.
    it.each(['restartApp', 'restoreAppState'])("does not show the app after a test's own %s as what was there before it", (name) => {
      const own: ActionTraceEvent = { ...action(5, 'alice'), action: name, hasScreenshotBefore: false, hasHierarchyBefore: false };
      const trace = view([...reset(0, ...both, ...both), action(4, 'alice'), own, action(6, 'alice'), action(7, 'bob')], 8, [4, 6, 7, 8, 9]);
      expect(frameIndexForDevice(trace, 'alice', 5, 'before')).toBe(4);
      expect(frameIndexForDevice(trace, 'alice', 5, 'after')).toBe(6);
    });

    // The setup of a file, replayed into the trace of its second test.
    it('never takes a frame of a test for the state its replayed setup left', () => {
      const replayed = reset(0, ...both, ...both);
      replayed[replayed.length - 1] = { ...replayed[replayed.length - 1], otherTestsFollow: true } as AnyTraceEvent;
      const trace = view([...replayed, action(4, 'alice'), action(5, 'bob')], 6, [4, 5, 6, 7]);
      for (const device of ['alice', 'bob']) {
        for (const index of [0, 1, 2, 3]) expect(frameIndexForDevice(trace, device, index, 'after')).toBeUndefined();
      }
      expect(resolveGroupHierarchy(trace, action(3, 'bob'), 'after')).toBeUndefined();
      expect(frameIndexForDevice(trace, 'bob', 4, 'before')).toBe(5);
    });

    // A group also opens under `appReset: 'none'`, when a log line or an
    // answered system dialog lands in it.
    it('counts only the devices with a reset step in the group', () => {
      const log: AnyTraceEvent = { type: 'console', actionIndex: 2, timestamp: 0, level: 'info', message: 'app log', source: 'device' };
      const events: AnyTraceEvent[] = [
        { type: 'group-start', name: 'App reset', actionIndex: 2, timestamp: 0 },
        log, { ...action(2, 'alice'), action: 'systemDialog', hasScreenshotBefore: false },
        { type: 'group-end', name: 'App reset', actionIndex: 3, timestamp: 0 },
        // A test's own reset is no boundary: it captures.
        { ...action(3, 'bob'), action: 'resetApp' },
      ];
      expect(frameBoundaries({ devices }, events)).toEqual([]);
      expect(frameBoundaries({ devices }, reset(4, { action: 'restoreAppState', deviceId: 'bob' }, { action: 'restartApp', deviceId: 'bob' })))
        .toEqual([{ actionIndex: 4, deviceId: 'bob' }]);
    });

    // `test.use({ appResetScope: 'test' })` below a file-scoped reset: the
    // file's reset satisfies the test's, which may still open its start route.
    it('looks past a reset that an earlier one satisfied, per device', () => {
      const satisfied = (deviceId: string): Partial<ActionTraceEvent> => ({ action: 'appReset', origin: 'prepared', deviceId });
      const route: Partial<ActionTraceEvent> = { action: 'openDeepLink', deviceId: 'alice' };
      const trace = view([...reset(0, ...both), ...reset(2, satisfied('alice'), route, satisfied('bob')), action(5, 'alice'), action(6, 'bob')], 7, [5, 6, 7, 8]);
      expect(nextFrameIndexForDevice(trace, 'alice', 0)).toBe(5);
      expect(nextFrameIndexForDevice(trace, 'bob', 1)).toBe(6);
      const mixed = view([...reset(0, ...both), ...reset(2, satisfied('alice'), { deviceId: 'bob' }), action(4, 'alice'), action(5, 'bob')], 6, [4, 5, 6, 7]);
      expect(nextFrameIndexForDevice(mixed, 'alice', 0)).toBe(4);
      expect(nextFrameIndexForDevice(mixed, 'bob', 1)).toBeUndefined();
    });
  });

  // A value assertion (`expect(value).toBe(…)`) records no capture flags at
  // all, so only the archive says that it has no frame.
  it('passes over a value assertion, which captures nothing and does not say so', () => {
    const chat = archive({
      events: [action(0, 'alice'), assertion(1), action(2, 'bob'), assertion(3), action(4, 'alice')],
      actionCount: 5,
      screenshots: shotsAt(0, 2, 4, 5, 6),
    });
    expect(frameIndexForDevice(chat, 'alice', 2, 'before')).toBe(0);
    expect(nextFrameIndexForDevice(chat, 'alice', 2)).toBe(4);
  });

  // UI mode: an action's row starts before its element is found, and its
  // capture comes only then. Nothing follows it, not even a terminal frame.
  it('keeps every device on its latest frame while a running step has none, and says the tree is older', () => {
    const waiting: DeviceGroupView = {
      devices,
      boundaries: [],
      frames: [{ actionIndex: 0, deviceId: 'alice' }, { actionIndex: 1, deviceId: 'bob' }],
      hierarchies: new Map([['hierarchy/action-000-before.xml', '<alice-0/>'], ['hierarchy/action-001-before.xml', '<bob-1/>']]),
    };
    for (const variant of ['before', 'after'] as const) {
      expect(frameIndexForDevice(waiting, 'alice', 2, variant)).toBe(0);
      expect(frameIndexForDevice(waiting, 'bob', 2, variant)).toBe(1);
      expect(resolveGroupHierarchy(waiting, action(2, 'alice'), variant)).toEqual({ xml: '<alice-0/>', borrowedFromStep: 0 });
      // Another device's pane always shows where that device was.
      expect(resolveGroupHierarchy({ ...waiting, activeDevice: 'bob' }, action(2, 'alice'), variant)).toEqual({ xml: '<bob-1/>' });
    }
  });

  // UI mode shows an afterAll hook's steps past the test's terminal frames.
  it('never takes a terminal frame older than the step for what came after it', () => {
    const hook: DeviceGroupView = {
      devices,
      boundaries: [],
      frames: [
        { actionIndex: 4, deviceId: 'alice' }, { actionIndex: 5, deviceId: 'alice' },
        { actionIndex: 6, deviceId: 'bob' }, { actionIndex: 7, deviceId: 'alice' },
      ],
      hierarchies: new Map(),
    };
    expect(frameIndexForDevice(hook, 'alice', 4, 'after')).toBe(5);
    expect(nextFrameIndexForDevice(hook, 'alice', 7)).toBeUndefined();
    expect(frameIndexForDevice(hook, 'alice', 7, 'after')).toBe(7);
    expect(frameIndexForDevice(hook, 'alice', 8, 'after')).toBe(7);
  });

  it('has no frame for a device that captured nothing', () => {
    const none: DeviceGroupView = { devices, boundaries: [], frames: [{ actionIndex: 0, deviceId: 'alice' }], hierarchies: new Map() };
    expect(frameIndexForDevice(none, 'bob', 0, 'before')).toBeUndefined();
    expect(resolveGroupHierarchy({ ...none, activeDevice: 'bob' }, action(0, 'alice'), 'before')).toBeUndefined();
  });

  it("goes by a device's trees when its screenshots are missing, whatever the others have", () => {
    const events = [action(0, 'bob'), assertion(1, 'bob'), action(2, 'alice'), action(3, 'bob')];
    const hierarchies = new Map([
      ['hierarchy/action-000-before.xml', '<bob-0/>'],
      ['hierarchy/action-002-before.xml', '<alice-2/>'],
      ['hierarchy/action-003-before.xml', '<bob-3/>'],
      ['hierarchy/action-005-before.xml', '<bob-terminal/>'],
    ]);
    for (const screenshots of [new Map<string, string>(), shotsAt(2, 4)]) {
      const trees = archive({ events, actionCount: 4, screenshots, hierarchies });
      expect(resolveGroupHierarchy(trees, action(3, 'bob'), 'before')).toEqual({ xml: '<bob-3/>' });
      expect(resolveGroupHierarchy({ ...trees, activeDevice: 'bob' }, action(2, 'alice'), 'before')).toEqual({ xml: '<bob-0/>' });
    }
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
