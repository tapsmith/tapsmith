/**
 * Multi-device trace helpers.
 *
 * A trace recorded by a `use.devices` test holds one interleaved action list
 * for several devices. Screenshots and hierarchies are still keyed by the
 * shared action index, so "which frame shows device X at step N" is a lookup
 * over the events tagged with X's `deviceId`. Everything the viewer needs for
 * that lives here, shared by the standalone viewer and UI mode's live view.
 */

import type { ActionTraceEvent, AnyTraceEvent, AssertionTraceEvent, TerminalCapture, TraceDeviceInfo } from '../../trace/types.js';
import type { ResolvedHierarchy } from '../../ui-mode/hooks/use-trace-data.js';

/** A captured frame (screenshot, tree or both) and the device it shows. */
export interface DeviceFrame {
  actionIndex: number
  /** Absent for a capture recorded without one, which counts as the primary's. */
  deviceId?: string
}

/** The first step index past which a device's earlier frames say nothing of its app. */
export interface FrameBoundary {
  actionIndex: number
  deviceId: string
}

/** The group a multi-device trace was recorded on, as the viewer sees it. */
export interface DeviceGroupView {
  /** `metadata.devices`, primary first, each with `name`, `platform`, `devicePixelRatio`. */
  devices: TraceDeviceInfo[]
  /** Every frame the trace holds, by action index (see `archiveFrames`; UI mode records them as they arrive). */
  frames: DeviceFrame[]
  /** Where each device's app was reset, or left by other tests (see `frameBoundaries`). */
  boundaries: FrameBoundary[]
  hierarchies: Map<string, string>
  /** Which pane is armed for picking / bound to the Locator tab; defaults to the selected event's device. */
  activeDevice?: string
  onActiveDeviceChange?: (deviceName: string) => void
}

export type FrameVariant = 'before' | 'after';

/** Zero-padded archive index, as screenshot and hierarchy paths spell it. */
export function padIndex(actionIndex: number): string {
  return String(actionIndex).padStart(3, '0');
}

/** Position of a device in the group (0 = primary), or -1 when unknown. */
export function deviceOrdinal(group: Pick<DeviceGroupView, 'devices'>, deviceName: string): number {
  return group.devices.findIndex((d) => d.name === deviceName);
}

/**
 * The device an event ran on. Events recorded without a `deviceId` (a
 * host-side row, an older trace) belong to the primary.
 */
export function actingDevice(
  group: Pick<DeviceGroupView, 'devices'>,
  event: { deviceId?: string } | undefined,
): string {
  const name = event?.deviceId;
  if (name && group.devices.some((d) => d.name === name)) return name;
  return group.devices[0]?.name ?? '';
}

/**
 * OKLCH hues that tell one device's tags from another's, by group position.
 * The primary keeps the accent hue; the rest are spaced so neighbours never
 * share a family. Every tag for a device — its filmstrip lane, its pill in the
 * actions list, its screenshot pane, the console and hierarchy filters — uses
 * the same hue, so the eye matches them without reading the name.
 */
const DEVICE_HUES = [57, 250, 150, 320, 200, 95];

/** The hue every tag for `deviceName` is tinted with; stable across runs. */
export function deviceHue(group: Pick<DeviceGroupView, 'devices'>, deviceName: string): number {
  return deviceHueAt(deviceOrdinal(group, deviceName));
}

/** The hue for a group position, for callers that hold device names in group order (see `deviceNamesFor`). */
export function deviceHueAt(ordinal: number): number {
  return DEVICE_HUES[Math.max(0, ordinal) % DEVICE_HUES.length];
}

/** Inline style for a device tag: `--device-h` feeds the tag's oklch colours in the stylesheet. */
export function deviceTagStyle(group: Pick<DeviceGroupView, 'devices'>, deviceName: string): Record<string, string> {
  return { '--device-h': String(deviceHue(group, deviceName)) };
}

/**
 * The shortest filmstrip that keeps every lane's thumbnails legible: the
 * stylesheet's fixed budget (summary line 18px + time axis 14px + 10px kept
 * for the horizontal scrollbar) plus, per lane, a 48px thumbnail and 4px of
 * padding. Mirrors the `.film-lanes` calc in both stylesheets.
 */
export function laneStripMinHeight(laneCount: number): number {
  return 42 + laneCount * 52;
}

/** Whether a trace was recorded on more than one device. */
export function isMultiDevice(metadata: { devices?: TraceDeviceInfo[] } | undefined): boolean {
  return !!metadata?.devices && metadata.devices.length > 1;
}

/**
 * The frames a packaged trace holds: one per step that captured, then one
 * terminal frame per device, taken after the last step. An archive from before
 * `terminalCaptures` has those from `actionCount` on, in group order. The archive
 * is asked whether a step captured, not the event's flags, which value
 * assertions leave off.
 */
export function archiveFrames(trace: {
  devices: TraceDeviceInfo[]
  events: ReadonlyArray<{ actionIndex: number; deviceId?: string }>
  actionCount: number
  terminalCaptures?: TerminalCapture[]
  screenshots: Map<string, string>
  hierarchies: Map<string, string>
}): DeviceFrame[] {
  const terminal = trace.terminalCaptures ?? trace.devices.map((d, i) => ({ actionIndex: trace.actionCount + i, deviceId: d.name }));
  return [...trace.events, ...terminal]
    .filter(({ actionIndex }) => screenshotForFrame(trace.screenshots, actionIndex) !== undefined
      || hierarchyForDeviceFrame(trace, actionIndex) !== undefined)
    .map(({ actionIndex, deviceId }) => ({ actionIndex, deviceId }))
    .sort((a, b) => a.actionIndex - b.actionIndex);
}

/**
 * Where the frames on either side do not show the same run of the app.
 *
 * - Where the runner reset a device's app: the start of an "App reset" group
 *   that holds a reset step of that device. The group alone does not say so. It
 *   also opens for a reset that an earlier one had satisfied, and under
 *   `appReset: 'none'` with a log line in it.
 * - For every device, the end of replayed setup that other tests ran after.
 */
export function frameBoundaries(group: Pick<DeviceGroupView, 'devices'>, events: readonly AnyTraceEvent[]): FrameBoundary[] {
  const boundaries: FrameBoundary[] = [];
  let start: number | undefined;
  for (const event of events) {
    if (event.type === 'group-start') start = event.name === 'App reset' ? event.actionIndex : undefined;
    else if (event.type === 'group-end') {
      start = undefined;
      if (event.otherTestsFollow) for (const d of group.devices) boundaries.push({ actionIndex: event.actionIndex, deviceId: actingDevice(group, { deviceId: d.name }) });
    }
    else if (start !== undefined && event.type === 'action' && (event.action === 'resetApp' || event.action === 'restoreAppState')) {
      boundaries.push({ actionIndex: start, deviceId: actingDevice(group, event) });
    }
  }
  return boundaries;
}

/**
 * The indices of the frames one device has, in order, between the boundaries
 * around a step. A reset's own steps belong to the app it relaunched.
 */
function framesAround(group: DeviceGroupView, deviceName: string, selectedIndex: number): number[] {
  const starts = group.boundaries.filter((b) => b.deviceId === deviceName).map((b) => b.actionIndex);
  const from = Math.max(-Infinity, ...starts.filter((start) => start <= selectedIndex));
  const to = Math.min(Infinity, ...starts.filter((start) => start > selectedIndex));
  return group.frames
    .filter((f) => actingDevice(group, f) === deviceName && f.actionIndex >= from && f.actionIndex < to)
    .map((f) => f.actionIndex);
}

/** The first frame `deviceName` has past the selected event, up to its next boundary: its state right after it. */
export function nextFrameIndexForDevice(group: DeviceGroupView, deviceName: string, selectedIndex: number): number | undefined {
  return framesAround(group, deviceName, selectedIndex).find((index) => index > selectedIndex);
}

/**
 * The frame a device's pane shows for the selected event, the same rule for
 * the acting device as for the others:
 *
 * - `before`: its latest frame at or before the event, which for a step that
 *   captured is its own; else its next one.
 * - `after`: its next frame past the event; else its latest one (a run still
 *   going, where nothing has followed yet).
 *
 * Neither looks across a boundary of the device (see `frameBoundaries`). So a
 * pane is only ever empty when it has no frame between those around the event.
 */
export function frameIndexForDevice(
  group: DeviceGroupView,
  deviceName: string,
  selectedIndex: number,
  variant: FrameVariant,
): number | undefined {
  const latest = framesAround(group, deviceName, selectedIndex).filter((index) => index <= selectedIndex).at(-1);
  const next = nextFrameIndexForDevice(group, deviceName, selectedIndex);
  return variant === 'after' ? next ?? latest : latest ?? next;
}

/**
 * The screenshot URL for a frame index, preferring the before-capture (the
 * runner records only those; `after` files exist in legacy traces).
 */
export function screenshotForFrame(screenshots: Map<string, string>, frameIndex: number | undefined): string | undefined {
  if (frameIndex === undefined) return undefined;
  const pad = padIndex(frameIndex);
  return screenshots.get(`screenshots/action-${pad}-before.png`)
    ?? screenshots.get(`screenshots/action-${pad}-after.png`);
}

/**
 * The view hierarchy captured with a device's frame — the tree a pick on that
 * pane must hit-test, since it depicts the same moment as the displayed
 * screenshot.
 */
export function hierarchyForDeviceFrame(
  group: Pick<DeviceGroupView, 'hierarchies'>,
  frameIndex: number | undefined,
): string | undefined {
  if (frameIndex === undefined) return undefined;
  const pad = padIndex(frameIndex);
  return group.hierarchies.get(`hierarchy/action-${pad}-before.xml`)
    ?? group.hierarchies.get(`hierarchy/action-${pad}-after.xml`);
}

/**
 * The hierarchy the locator playground hit-tests in a multi-device trace: the
 * tree captured with the frame the selected pane displays, whichever device
 * acted. The next step's tree may be the other device's.
 */
export function resolveGroupHierarchy(
  group: DeviceGroupView,
  event: ActionTraceEvent | AssertionTraceEvent,
  variant: FrameVariant,
): ResolvedHierarchy | undefined {
  const device = group.activeDevice ?? actingDevice(group, event);
  const frameIndex = frameIndexForDevice(group, device, event.actionIndex, variant);
  const xml = hierarchyForDeviceFrame(group, frameIndex);
  if (frameIndex === undefined || !xml) return undefined;
  // An earlier step's screen is what another device's pane is there to show;
  // on the acting device it predates the step, which the panel says.
  const borrowed = frameIndex < event.actionIndex && device === actingDevice(group, event);
  return borrowed ? { xml, borrowedFromStep: frameIndex } : { xml };
}

/** Device names present in a trace's network entries, in group order first. */
export function deviceNamesFor(
  metadata: { devices?: TraceDeviceInfo[] } | undefined,
  entries: ReadonlyArray<{ deviceId?: string }>,
): string[] {
  const names: string[] = [];
  for (const d of metadata?.devices ?? []) if (d.name && !names.includes(d.name)) names.push(d.name);
  for (const e of entries) if (e.deviceId && !names.includes(e.deviceId)) names.push(e.deviceId);
  return names;
}
