import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ElementHandle, StrictModeViolationError, isStrictModeViolation, buildStrictModeViolationError } from '../element-handle.js';
import { TraceCollector, type TraceCapture } from '../trace/trace-collector.js';
import type { AnyTraceEvent, ActionTraceEvent } from '../trace/types.js';
import { isAbortError, TestAbortedError } from '../abort.js';
import { classifyFailure } from '../telemetry.js';
import { type Selector, _text, _textContains, _role, _className, _id, _testId, _contentDesc, _xpath, formatSelector, selectorToProto } from '../selectors.js';
import type {
  TapsmithGrpcClient,
  FindElementsResponse,
  ActionResponse,
  ElementInfo,
  ScreenshotResponse,
  UiHierarchyResponse,
  ScrollStepResponse,
} from '../grpc-client.js';

// ─── Mock helpers ───

function makeElementInfo(overrides: Partial<ElementInfo> = {}): ElementInfo {
  return {
    elementId: 'el-1',
    className: 'android.widget.TextView',
    text: 'Hello',
    contentDescription: '',
    resourceId: '',
    enabled: true,
    visible: true,
    clickable: true,
    focusable: false,
    scrollable: false,
    hint: '',
    checked: false,
    selected: false,
    focused: false,
    role: '',
    viewportRatio: 1.0,
    ...overrides,
  };
}

function successResponse(): ActionResponse {
  return {
    requestId: '1',
    success: true,
    errorType: '',
    errorMessage: '',
    screenshot: Buffer.alloc(0),
  };
}

function failureResponse(msg = 'Action failed'): ActionResponse {
  return {
    requestId: '1',
    success: false,
    errorType: 'ERROR',
    errorMessage: msg,
    screenshot: Buffer.alloc(0),
  };
}

function makeFindElementsResponse(elements: ElementInfo[]): FindElementsResponse {
  return { requestId: '1', elements, errorMessage: '' };
}

function screenshotResponse(): ScreenshotResponse {
  return {
    requestId: '1',
    success: true,
    data: Buffer.from('PNG_DATA'),
    errorMessage: '',
  };
}

function makeMockClient(overrides: Partial<TapsmithGrpcClient> = {}): TapsmithGrpcClient {
  return {
    findElement: vi.fn(async () => ({
      requestId: '1',
      found: true,
      element: makeElementInfo(),
      errorMessage: '',
    })),
    findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo()])),
    tap: vi.fn(async () => successResponse()),
    tapXY: vi.fn(async () => successResponse()),
    longPress: vi.fn(async () => successResponse()),
    longPressXY: vi.fn(async () => successResponse()),
    typeText: vi.fn(async () => successResponse()),
    clearAndType: vi.fn(async () => successResponse()),
    clearText: vi.fn(async () => successResponse()),
    scroll: vi.fn(async () => successResponse()),
    doubleTap: vi.fn(async () => successResponse()),
    dragAndDrop: vi.fn(async () => successResponse()),
    selectOption: vi.fn(async () => successResponse()),
    pinchZoom: vi.fn(async () => successResponse()),
    focus: vi.fn(async () => successResponse()),
    blur: vi.fn(async () => successResponse()),
    highlight: vi.fn(async () => successResponse()),
    takeElementScreenshot: vi.fn(async () => screenshotResponse()),
    takeScreenshot: vi.fn(async () => screenshotResponse()),
    waitForIdle: vi.fn(async () => successResponse()),
    // A screen that changes after every swipe, so scrollIntoView() never
    // sees the end of the content unless a test says so (PILOT-929).
    getUiHierarchy: vi.fn(hierarchySequence()),
    // A device that cannot make scroll steps, so scrollIntoView() swipes
    // unless a test gives it one (PILOT-998).
    scrollStep: vi.fn(async () => unsupportedStep()),
    ...overrides,
  } as unknown as TapsmithGrpcClient;
}

function unsupportedStep(): ScrollStepResponse {
  return { requestId: '1', elements: [], errorMessage: '', moved: 'MOVED_UNSPECIFIED', swiped: false, unsupported: true };
}

/**
 * The reads scrollIntoView() takes of its element after each swipe while the
 * list may still be moving (PILOT-935), before the next probe: one every
 * 100 ms of its 500 ms settle but the last.
 */
const WATCH_READS = 4;
/** One state of the element across a swipe's watch reads and the probe after them. */
const afterSwipe = <T,>(el: T): T[] => Array<T>(WATCH_READS + 1).fill(el);

/** getUiHierarchy answers: each call a new dump, or `script` in order, repeating its last entry. */
function hierarchySequence(script?: string[]) {
  let i = 0;
  return async (): Promise<UiHierarchyResponse> => {
    const xml = script ? script[Math.min(i, script.length - 1)] : `<hierarchy n="${i}"/>`;
    i++;
    return { requestId: '1', hierarchyXml: xml, errorMessage: '' };
  };
}

// ─── Constructor ───

describe('ElementHandle constructor', () => {
  it('stores client, selector, and timeout', () => {
    const client = makeMockClient();
    const sel = _text('Test');
    const handle = new ElementHandle(client, sel, 5000);
    expect(handle._client).toBe(client);
    expect(handle._selector).toBe(sel);
    expect(handle._timeoutMs).toBe(5000);
  });
});

// ─── getBy* scoping ───

describe('getBy* scoping', () => {
  it('creates a child handle scoped to its parent handle', () => {
    const client = makeMockClient();
    const parent = new ElementHandle(client, _role('list'), 5000);

    const child = parent.getByText('Item 1', { exact: true });
    expect(child._selector.kind.type).toBe('text');
    expect(child._selector.parent).toBeUndefined();
    expect((child as unknown as { _options: { scopeParent?: ElementHandle } })._options.scopeParent).toBe(parent);
  });

  it('substring getByText (default) builds a textContains child', () => {
    const client = makeMockClient();
    const parent = new ElementHandle(client, _role('list'), 5000);
    const child = parent.getByText('partial');
    expect(selectorToProto(child._selector)).toEqual({ textContains: 'partial' });
  });

  it('scopes a plain parent\'s child to the parent, not the whole screen (PILOT-850)', async () => {
    // Agents never read a nested `parent` selector, so the parent must be
    // resolved by the SDK, as a modified parent is.
    const list = makeElementInfo({ elementId: 'list', role: 'list', bounds: { left: 0, top: 0, right: 400, bottom: 500 } });
    const inside = makeElementInfo({ elementId: 'in', text: 'Row', bounds: { left: 0, top: 100, right: 400, bottom: 150 } });
    const outside = makeElementInfo({ elementId: 'out', text: 'Row', bounds: { left: 0, top: 700, right: 400, bottom: 750 } });
    const findElements = vi.fn(async (selector: Selector) =>
      makeFindElementsResponse(selector.kind.type === 'role' ? [list] : [inside, outside]));
    const child = new ElementHandle(makeMockClient({ findElements }), _role('list'), 5000).getByText('Row');
    expect(await child.count()).toBe(1);
    expect((await child.find()).elementId).toBe('in');
    // The agent is never asked for a selector it would scope wrongly.
    for (const [sel] of findElements.mock.calls) expect((sel as Selector).parent).toBeUndefined();
  });

  describe('what is in a chained getter\'s scope (PILOT-850)', () => {
    const list = makeElementInfo({ elementId: 'L', role: 'list', className: 'android.widget.ScrollView', text: '', bounds: { left: 0, top: 100, right: 400, bottom: 500 } });
    const scoped = (children: ElementInfo[]) => {
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'role' ? [list] : children));
      return new ElementHandle(makeMockClient({ findElements }), _role('list'), 5000);
    };

    it('keeps a row half-scrolled past the parent\'s edge when its centre is inside (iOS frames are not clipped)', async () => {
      const half = makeElementInfo({ elementId: 'h', text: 'Row 1', bounds: { left: 0, top: 80, right: 400, bottom: 160 } });
      const out = makeElementInfo({ elementId: 'o', text: 'Row 9', bounds: { left: 0, top: 480, right: 400, bottom: 600 } });
      const ids = (await scoped([half, out]).getByText('Row')._resolveAll()).map((e) => e.elementId);
      expect(ids).toEqual(['h']);
    });

    it('prefers what is inside over the parent itself, read again', async () => {
      const again = { ...list, elementId: 'L-reread' };
      const inner = makeElementInfo({ elementId: 'i', role: 'list', className: 'android.widget.ListView', bounds: { left: 10, top: 110, right: 390, bottom: 490 } });
      const ids = (await scoped([again, inner]).getByTestId('list')._resolveAll()).map((e) => e.elementId);
      expect(ids).toEqual(['i']);
    });

    it('keeps a same-size wrapped child that differs from the parent only by test id', async () => {
      // RN: <View testID="screen"><View testID="content" /></View>, both
      // ViewGroups filling the same rect with no text of their own.
      const rect = { left: 0, top: 0, right: 400, bottom: 800 };
      const screen = makeElementInfo({ elementId: 's', className: 'android.view.ViewGroup', resourceId: 'screen', text: '', bounds: rect });
      const content = makeElementInfo({ elementId: 'c', className: 'android.view.ViewGroup', resourceId: 'content', text: '', bounds: rect });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'testId' && selector.kind.value === 'screen' ? [screen] : [content]));
      const child = new ElementHandle(makeMockClient({ findElements }), _testId('screen'), 5000).getByTestId('content');
      expect((await child._resolveAll()).map((e) => e.elementId)).toEqual(['c']);
    });

    it('keeps a same-size wrapped child that the child\'s selector matches together with the parent', async () => {
      // Both ViewGroups match locator({ className }); the parent comes first.
      // Same rect and text read as one target to the duplicate collapse, so
      // scoping must tell them apart before it runs.
      const rect = { left: 0, top: 0, right: 400, bottom: 800 };
      const screen = makeElementInfo({ elementId: 's', className: 'android.view.ViewGroup', resourceId: 'screen', text: '', bounds: rect });
      const content = makeElementInfo({ elementId: 'c', className: 'android.view.ViewGroup', resourceId: 'content', text: '', bounds: rect });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'testId' ? [screen] : [screen, content]));
      const child = new ElementHandle(makeMockClient({ findElements }), _testId('screen'), 5000)
        .locator({ className: 'android.view.ViewGroup' });
      expect((await child._resolveAll()).map((e) => e.elementId)).toEqual(['c']);
    });

    it('never matches a larger element enclosing the parent, such as a backdrop behind a dialog', async () => {
      const dialog = makeElementInfo({ elementId: 'D', resourceId: 'dialog', bounds: { left: 50, top: 300, right: 350, bottom: 500 } });
      const backdrop = makeElementInfo({ elementId: 'B', role: 'button', bounds: { left: 0, top: 0, right: 400, bottom: 800 } });
      const ok = makeElementInfo({ elementId: 'K', role: 'button', text: 'OK', bounds: { left: 100, top: 420, right: 300, bottom: 480 } });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'testId' ? [dialog] : [backdrop, ok]));
      const child = new ElementHandle(makeMockClient({ findElements }), _testId('dialog'), 5000).getByRole('button');
      expect((await child._resolveAll()).map((e) => e.elementId)).toEqual(['K']);
    });

    it('matches the parent itself only when nothing inside it does (an iOS accessible container hides its children)', async () => {
      const card = makeElementInfo({ elementId: 'C', resourceId: 'card', role: 'button', text: 'Title, Subtitle', bounds: { left: 0, top: 100, right: 400, bottom: 200 } });
      const again = { ...card, elementId: 'C2' };
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'testId' ? [card] : [again]));
      const child = new ElementHandle(makeMockClient({ findElements }), _testId('card'), 5000, { platform: 'ios' } as never).getByText('Title');
      expect((await child._resolveAll()).map((e) => e.elementId)).toEqual(['C2']);
    });

    it('never matches the parent itself on Android, which exposes a container\'s children', async () => {
      const row = makeElementInfo({ elementId: 'R', role: 'checkbox', bounds: { left: 0, top: 100, right: 400, bottom: 200 } });
      const findElements = vi.fn(async () => makeFindElementsResponse([{ ...row, elementId: 'R2' }]));
      const parent = new ElementHandle(makeMockClient({ findElements }), _role('checkbox'), 5000, { platform: 'android' } as never);
      expect(await parent.getByRole('checkbox').count()).toBe(0);
    });

    it('decides the parent fallback per parent: one row\'s own match does not hide another row\'s', async () => {
      // Row A has a "Buy" label inside it; row B is an accessible container
      // whose only "Buy" match is itself.
      const rowA = makeElementInfo({ elementId: 'A', resourceId: 'row', bounds: { left: 0, top: 0, right: 400, bottom: 100 } });
      const rowB = makeElementInfo({ elementId: 'B', resourceId: 'row', text: 'Buy now', bounds: { left: 0, top: 100, right: 400, bottom: 200 } });
      const buyA = makeElementInfo({ elementId: 'a', text: 'Buy', bounds: { left: 10, top: 10, right: 100, bottom: 90 } });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'testId' ? [rowA, rowB] : [buyA, { ...rowB, elementId: 'B2' }]));
      const child = new ElementHandle(makeMockClient({ findElements }), _testId('row'), 5000, { platform: 'ios' } as never).getByText('Buy');
      expect((await child._resolveAll()).map((e) => e.elementId)).toEqual(['a', 'B2']);
    });

    it('never matches an element with no area', async () => {
      const clipped = makeElementInfo({ elementId: 'z', text: 'Row 50', bounds: { left: 0, top: 0, right: 0, bottom: 0 } });
      const origin = makeElementInfo({ elementId: 'O', role: 'list', bounds: { left: 0, top: 0, right: 400, bottom: 500 } });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(selector.kind.type === 'role' ? [origin] : [clipped]));
      const child = new ElementHandle(makeMockClient({ findElements }), _role('list'), 5000).getByText('Row 50');
      expect(await child.count()).toBe(0);
    });

    it('reads the parent and the child at the same time', async () => {
      let pending = 0;
      let overlapped = false;
      const findElements = vi.fn(async (selector: Selector) => {
        pending++;
        if (pending > 1) overlapped = true;
        await new Promise((r) => setTimeout(r, 5));
        pending--;
        return makeFindElementsResponse(selector.kind.type === 'role' ? [list] : []);
      });
      await new ElementHandle(makeMockClient({ findElements }), _role('list'), 5000).getByText('Row').count();
      expect(overlapped).toBe(true);
    });

    it('carries typingDelay and doubleTapInterval to the scoped child', () => {
      const parent = new ElementHandle(makeMockClient(), _role('list'), 5000, { typingDelay: 50, doubleTapInterval: 120 } as never);
      const opts = (parent.getByPlaceholder('Email') as unknown as { _options: { typingDelay?: number; doubleTapInterval?: number } })._options;
      expect(opts.typingDelay).toBe(50);
      expect(opts.doubleTapInterval).toBe(120);
    });

    it('describes a child of a positional parent with its position', async () => {
      const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
      const rows = new ElementHandle(client, _role('listitem'), 300);
      await expect(withFakeClock(5000, () => rows.nth(2).getByText('Price', { exact: true }).find()))
        .rejects.toThrow('getByRole("listitem").nth(2).getByText("Price", { exact: true })');
      await expect(withFakeClock(5000, () => rows.first().getByText('Price', { exact: true }).find()))
        .rejects.toThrow('getByRole("listitem").first().getByText("Price", { exact: true })');
    });

    it('describes a child of an and/or parent with the combination bracketed', async () => {
      const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
      const a = new ElementHandle(client, _text('a'), 300);
      const b = new ElementHandle(client, _text('b'), 300);
      await expect(withFakeClock(5000, () => a.or(b).getByText('Row', { exact: true }).find()))
        .rejects.toThrow('(getByText("a", { exact: true }) OR getByText("b", { exact: true })).getByText("Row", { exact: true })');
    });
  });

  // A native iOS alert's contents are the agent's `inAlert` elements: the
  // app's views behind a React Native Alert.alert stay in the tree, and their
  // centres lie under the alert, so bounds alone put them inside it
  // (PILOT-862).
  describe('scope across a native iOS alert\'s edge (PILOT-862)', () => {
    const alert = makeElementInfo({ elementId: 'A', role: 'alert', className: 'XCUIElementTypeAlert', text: 'Confirm', inAlert: true, bounds: { left: 50, top: 300, right: 350, bottom: 500 } });
    const cancel = makeElementInfo({ elementId: 'c', role: 'button', text: 'Cancel', inAlert: true, bounds: { left: 50, top: 450, right: 200, bottom: 500 } });
    const ok = makeElementInfo({ elementId: 'o', role: 'button', text: 'OK', inAlert: true, bounds: { left: 200, top: 450, right: 350, bottom: 500 } });
    // An app button behind the alert, its centre under it.
    const behind = makeElementInfo({ elementId: 'b', role: 'button', text: 'Show toast', bounds: { left: 60, top: 380, right: 340, bottom: 420 } });
    const screen = makeElementInfo({ elementId: 'S', className: 'XCUIElementTypeOther', resourceId: 'screen', text: '', bounds: { left: 0, top: 0, right: 400, bottom: 800 } });
    const client = () => makeMockClient({
      findElements: vi.fn(async (selector: Selector) => {
        if (selector.kind.type === 'role' && selector.kind.value.role === 'alert') return makeFindElementsResponse([alert]);
        if (selector.kind.type === 'testId') return makeFindElementsResponse([screen]);
        return makeFindElementsResponse([behind, cancel, ok]);
      }),
    });
    const ids = (els: ElementInfo[]) => els.map((e) => e.elementId);

    it('finds only the alert\'s own buttons, not the app\'s behind it', async () => {
      const buttons = new ElementHandle(client(), _role('alert'), 5000, { platform: 'ios' }).getByRole('button');
      expect(ids(await buttons._resolveAll())).toEqual(['c', 'o']);
    });

    it('keeps an app container\'s scope out of the alert in front of it', async () => {
      const buttons = new ElementHandle(client(), _testId('screen'), 5000, { platform: 'ios' }).getByRole('button');
      expect(ids(await buttons._resolveAll())).toEqual(['b']);
    });

    it('scopes by bounds within the alert', async () => {
      const okArea = makeElementInfo({ elementId: 'Z', className: 'XCUIElementTypeOther', resourceId: 'ok-area', inAlert: true, bounds: { left: 200, top: 440, right: 350, bottom: 500 } });
      const c = makeMockClient({
        findElements: vi.fn(async (selector: Selector) =>
          makeFindElementsResponse(selector.kind.type === 'testId' ? [okArea] : [behind, cancel, ok])),
      });
      const buttons = new ElementHandle(c, _testId('ok-area'), 5000, { platform: 'ios' }).getByRole('button');
      expect(ids(await buttons._resolveAll())).toEqual(['o']);
    });

    it('applies the same edge to filter({ has }) and filter({ hasNot })', async () => {
      const c = client();
      const appButton = new ElementHandle(c, _text('Show toast'), 5000);
      const alertButton = new ElementHandle(c, _text('OK'), 5000);
      const alerts = new ElementHandle(c, _role('alert'), 5000, { platform: 'ios' });
      const findElements = c.findElements as ReturnType<typeof vi.fn>;
      findElements.mockImplementation(async (selector: Selector) => {
        if (selector.kind.type === 'role') return makeFindElementsResponse([alert]);
        if (selector.kind.type === 'testId') return makeFindElementsResponse([screen]);
        return makeFindElementsResponse(selector.kind.value === 'OK' ? [ok] : [behind]);
      });
      expect(await alerts.filter({ has: appButton }).count()).toBe(0);
      expect(await alerts.filter({ has: alertButton }).count()).toBe(1);
      expect(await alerts.filter({ hasNot: appButton }).count()).toBe(1);
      const screens = new ElementHandle(c, _testId('screen'), 5000, { platform: 'ios' });
      expect(await screens.filter({ has: alertButton }).count()).toBe(0);
      expect(await screens.filter({ has: appButton }).count()).toBe(1);
    });

    it('leaves elements without the flag (Android, an older agent) to bounds alone', async () => {
      const { inAlert: _a, ...plainAlert } = alert;
      const plain = [behind, cancel, ok].map(({ inAlert: _i, ...e }) => e as ElementInfo);
      const c = makeMockClient({
        findElements: vi.fn(async (selector: Selector) =>
          makeFindElementsResponse(selector.kind.type === 'role' && selector.kind.value.role === 'alert' ? [plainAlert as ElementInfo] : plain)),
      });
      const buttons = new ElementHandle(c, _role('alert'), 5000, { platform: 'ios' }).getByRole('button');
      expect(ids(await buttons._resolveAll())).toEqual(['b', 'c', 'o']);
    });
  });

  it('preserves client and timeout in child handle', () => {
    const client = makeMockClient();
    const parent = new ElementHandle(client, _role('list'), 7000);
    const child = parent.getByText('inner', { exact: true });
    expect(child._client).toBe(client);
    expect(child._timeoutMs).toBe(7000);
  });

  it('rejects an unknown role on a scoped getByRole (PILOT-556)', () => {
    const parent = new ElementHandle(makeMockClient(), _role('list'), 5000);
    expect(() => parent.getByRole('row')).toThrow(/^Unknown role "row"\. Supported: /);
  });

  it('supports multi-level scoping', () => {
    const client = makeMockClient();
    const root = new ElementHandle(client, _role('scrollview'), 5000);
    const mid = root.getByRole('list');
    const leaf = mid.getByText('Label', { exact: true });

    type Scoped = { _options: { scopeParent?: ElementHandle } };
    expect((leaf as unknown as Scoped)._options.scopeParent).toBe(mid);
    expect((mid as unknown as Scoped)._options.scopeParent).toBe(root);
    expect(leaf._selector.parent).toBeUndefined();
  });

  it('getByDescription, getByPlaceholder, getByTestId, locator scope correctly', () => {
    const client = makeMockClient();
    const parent = new ElementHandle(client, _role('list'), 5000);

    expect(parent.getByDescription('Close')._selector.kind).toEqual({
      type: 'contentDesc',
      value: 'Close',
    });
    expect(parent.getByPlaceholder('Search')._selector.kind).toEqual({
      type: 'hint',
      value: 'Search',
    });
    expect(parent.getByTestId('btn')._selector.kind).toEqual({
      type: 'testId',
      value: 'btn',
    });
    expect(parent.locator({ id: 'foo' })._selector.kind).toEqual({
      type: 'id',
      value: 'foo',
    });
    expect((parent.locator({ id: 'foo' }) as unknown as { _options: { scopeParent?: ElementHandle } })._options.scopeParent).toBe(parent);
  });

  describe('scoping off a modified handle (geometric containment)', () => {
    // Two stacked dialogs; one button geometrically inside each.
    const dialogs: ElementInfo[] = [
      makeElementInfo({ elementId: 'd1', text: 'Dialog A', bounds: { left: 0, top: 0, right: 200, bottom: 100 } }),
      makeElementInfo({ elementId: 'd2', text: 'Dialog B', bounds: { left: 0, top: 100, right: 200, bottom: 200 } }),
    ];
    const buttons: ElementInfo[] = [
      makeElementInfo({ elementId: 'b1', text: 'Submit', role: 'button', bounds: { left: 10, top: 10, right: 90, bottom: 40 } }),
      makeElementInfo({ elementId: 'b2', text: 'Submit', role: 'button', bounds: { left: 10, top: 110, right: 90, bottom: 140 } }),
    ];
    // Leaf text element, geometrically inside b1 (for the re-scoping test).
    const labels: ElementInfo[] = [
      makeElementInfo({ elementId: 't1', text: 'OK', bounds: { left: 20, top: 15, right: 80, bottom: 35 } }),
    ];

    function scopedClient(): TapsmithGrpcClient {
      const findElements = vi.fn(async (selector: Selector) => {
        const desc = formatSelector(selector);
        if (desc.includes('getByRole')) return makeFindElementsResponse(buttons);
        if (desc.includes('getByText')) return makeFindElementsResponse(labels);
        return makeFindElementsResponse(dialogs);
      });
      return makeMockClient({ findElements });
    }

    it('scopes a getBy* child to the .first() parent by containment', async () => {
      const device = scopedClient();
      const button = new ElementHandle(device, _testId('dialog'), 5000)
        .first()
        .getByRole('button', { name: 'Submit' });
      const el = await button.find();
      expect(el.elementId).toBe('b1');
    });

    it('scopes to the .last() parent', async () => {
      const device = scopedClient();
      const button = new ElementHandle(device, _testId('dialog'), 5000)
        .last()
        .getByRole('button', { name: 'Submit' });
      const el = await button.find();
      expect(el.elementId).toBe('b2');
    });

    it('unions children across all parents matched by a filter', async () => {
      const device = scopedClient();
      // Both dialogs contain "Dialog", so the scope spans both → both buttons.
      const count = await new ElementHandle(device, _testId('dialog'), 5000)
        .filter({ hasText: 'Dialog' })
        .getByRole('button')
        .count();
      expect(count).toBe(2);
    });

    it('a child of an all() row resolves the row LIVE by index, like nth(i): a layout shift after all() does not lose it (review follow-up)', async () => {
      // A snackbar pushes the whole list down 50px after all(); rows[0]
      // re-resolves index 0 live and finds its (shifted) button.
      let shifted = false;
      const shift = (el: ElementInfo, dy: number) =>
        makeElementInfo({ ...el, bounds: { ...el.bounds!, top: el.bounds!.top + dy, bottom: el.bounds!.bottom + dy } });
      const findElements = vi.fn(async (selector: Selector) => {
        const desc = formatSelector(selector);
        const src = desc.includes('getByRole') ? buttons : dialogs;
        return makeFindElementsResponse(shifted ? src.map((e) => shift(e, 50)) : src);
      });
      const client = makeMockClient({ findElements });
      const rows = await new ElementHandle(client, _testId('dialog'), 600).all();
      shifted = true;
      const el = await withFakeClock(5000, () => rows[0].getByRole('button', { name: 'Submit' }).find());
      expect(el.elementId).toBe('b1');
    });

    it('a child of an all() row with no identifying attributes resolves by live index too (review follow-up)', async () => {
      const anonymous = dialogs.map((d, i) => makeElementInfo({ ...d, elementId: `a${i}`, text: '' }));
      const findElements = vi.fn(async (selector: Selector) => {
        const desc = formatSelector(selector);
        if (desc.includes('getByRole')) return makeFindElementsResponse(buttons);
        return makeFindElementsResponse(anonymous);
      });
      const client = makeMockClient({ findElements });
      const rows = await new ElementHandle(client, _testId('dialog'), 600).all();
      expect((await rows[1].getByRole('button', { name: 'Submit' }).find()).elementId).toBe('b2');
    });

    it('a user stop while resolving an all() scope parent propagates instead of becoming an empty scope (review follow-up)', async () => {
      const abort = Object.assign(new Error('Aborted'), { name: 'AbortError' });
      let listReads = 0;
      const findElements = vi.fn(async (selector: Selector) => {
        const desc = formatSelector(selector);
        if (desc.includes('getByRole')) return makeFindElementsResponse(buttons);
        if (++listReads > 1) throw abort;
        return makeFindElementsResponse(dialogs);
      });
      const client = makeMockClient({ findElements });
      const rows = await new ElementHandle(client, _testId('dialog'), 600).all();
      await expect(withFakeClock(5000, () => rows[0].getByRole('button').find())).rejects.toBe(abort);
    });

    it('honors the parent scope on the assertion path (not a global query)', async () => {
      const device = scopedClient();
      // Scoped to the first dialog → only b1 is in scope. Assertions resolve
      // through _resolveForAssertion, which must apply the scope rather than
      // querying buttons globally (which would yield b1 + b2).
      const scoped = new ElementHandle(device, _testId('dialog'), 5000)
        .first()
        .getByRole('button');
      const els = await scoped._resolveForAssertion(5000, false);
      expect(els.map((e) => e.elementId)).toEqual(['b1']);
    });

    it('supports re-scoping off an already-scoped handle', async () => {
      const device = scopedClient();
      // dialog.first() → scoped buttons; .first() of those → scope again.
      const handle = new ElementHandle(device, _testId('dialog'), 5000)
        .first()
        .getByRole('button')
        .first()
        .getByText('OK');
      const el = await handle.find();
      expect(el.elementId).toBe('t1');
    });

    it('returns 0 from count() (does not throw) when the scoped parent is absent', async () => {
      const device = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse([])),
      });
      const count = await new ElementHandle(device, _testId('dialog'), 5000)
        .first()
        .getByRole('button')
        .count();
      expect(count).toBe(0);
    });
  });
});

// ─── find() ───

describe('find()', () => {
  it('returns ElementInfo when found', async () => {
    const info = makeElementInfo({ text: 'Found it' });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([info])),
    });
    const handle = new ElementHandle(client, _text('Found it'), 5000);
    const result = await handle.find();
    expect(result.text).toBe('Found it');
  });

  it('throws when element is not found', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Missing'), 300);
    await expect(withFakeClock(5000, () => handle.find())).rejects.toThrow(/was not found/);
  });

  it('throws with selector description in the error message', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Gone'), 300);
    await expect(withFakeClock(5000, () => handle.find())).rejects.toThrow('getByText("Gone", { exact: true })');
  });

  it('polls findElements with a capped per-tick budget', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo()]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 3000);
    await handle.find();
    expect(findElements).toHaveBeenCalledWith(handle._selector, 250);
  });

  it('throws StrictModeViolationError when multiple elements match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ text: 'Sign in to continue' }),
        makeElementInfo({ text: 'Sign in' }),
      ])),
    });
    const handle = new ElementHandle(client, _textContains('Sign in'), 5000);
    await expect(handle.find()).rejects.toThrow(/^strict mode violation/);
  });
});

// ─── exists() ───

describe('exists()', () => {
  it('returns true when the element is found — one read, no confirmation', async () => {
    const client = makeMockClient();
    const handle = new ElementHandle(client, _text('Present'), 5000);
    expect(await handle.exists()).toBe(true);
    // The docs promise a present element costs one hierarchy read.
    expect(client.findElements).toHaveBeenCalledTimes(1);
    expect(client.waitForIdle).not.toHaveBeenCalled();
  });

  it('returns false at once for an absent element — one read plus a confirming re-read, not a poll to the timeout (PILOT-344)', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    // A long timeout: the old implementation handed it to the agent's waiting
    // findElement RPC, so an absent element cost the whole action timeout.
    const handle = new ElementHandle(client, _text('Absent'), 20_000);
    const start = Date.now();
    expect(await handle.exists()).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
    // Same shape as isVisible(): the first empty read is confirmed once after
    // a bounded idle wait (a lagging accessibility tree, PILOT-283), and the
    // second empty read is the answer.
    expect(findElements).toHaveBeenCalledTimes(2);
    expect(client.waitForIdle).toHaveBeenCalledTimes(1);
    expect(client.waitForIdle).toHaveBeenCalledWith(1500);
    // The agent-side waiting RPC is never used: it would wait for the element.
    expect(client.findElement).not.toHaveBeenCalled();
  });

  it('is exempt from strict mode: an ambiguous selector answers true instead of throwing', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () =>
        makeFindElementsResponse([makeElementInfo({ elementId: 'a' }), makeElementInfo({ elementId: 'b' })])),
    });
    const handle = new ElementHandle(client, _text('Dup'), 5000);
    expect(await handle.exists()).toBe(true);
  });

  it('answers presence, not visibility: an attached but invisible element exists', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: false })])),
    });
    const handle = new ElementHandle(client, _text('Offscreen'), 5000);
    expect(await handle.exists()).toBe(true);
  });

  it('confirms a first empty read, so a lagging accessibility tree does not read as absence', async () => {
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls === 1 ? makeFindElementsResponse([]) : makeFindElementsResponse([makeElementInfo()]));
    const client = makeMockClient({ findElements });
    expect(await new ElementHandle(client, _text('Heading'), 5000).exists()).toBe(true);
    expect(calls).toBe(2);
    expect(client.waitForIdle).toHaveBeenCalledTimes(1);
  });

  it('does not report a momentary agent fault as absence — retries and answers once it clears', async () => {
    // The daemon maps ANY agent failure to an errorMessage; an infra blip
    // must not read as "doesn't exist".
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo()]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Present'), 5000);
    expect(await withFakeClock(5000, () => handle.exists())).toBe(true);
    expect(calls).toBe(2);
  });

  it('treats a stale snapshot as an unreliable tick, not a confirmed miss', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' }
        : makeFindElementsResponse([makeElementInfo()]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await withFakeClock(5000, () => handle.exists())).toBe(true);
    expect(calls).toBe(2);
  });

  it('surfaces a persistent agent fault instead of returning false', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async (): Promise<FindElementsResponse> => ({
        requestId: '1',
        elements: [],
        errorMessage: 'UiAutomation not connected',
      })),
    });
    const handle = new ElementHandle(client, _text('X'), 600);
    await expect(withFakeClock(5000, () => handle.exists()))
      .rejects.toThrow(/findElements failed: UiAutomation not connected/);
  });

  it('re-probes a persistent fault only for the short window, not the handle timeout', async () => {
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
    }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 30_000);
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await handle.exists();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/findElements failed/);
    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(elapsed).toBeLessThan(5000);
  });

  it('propagates a transport failure at once, without the fault retry window', async () => {
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      throw new Error('14 UNAVAILABLE: No connection established');
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 30_000);
    await expect(withFakeClock(60_000, () => handle.exists())).rejects.toThrow(/UNAVAILABLE/);
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('an agent command timeout is re-probed until the handle deadline, not for the short fault window (slow agent)', async () => {
    // A CPU-starved CI emulator's hierarchy dump outruns the daemon's read
    // budget on every read for a while; the agent is alive, just slow. The
    // probe must ride it out like tap() does, not throw after 2 s.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls <= 12
        ? { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5250ms' }
        : makeFindElementsResponse([makeElementInfo()]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Slow'), 30_000);
    let elapsed = -1;
    expect(await withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await handle.exists();
      } finally {
        elapsed = Date.now() - start;
      }
    })).toBe(true);
    expect(calls).toBe(13);
    // 12 retry gaps of the action backoff (0, 20, 100, 100, then 500 ms) —
    // well past the 2s fault window.
    expect(elapsed).toBe(4220);
  });

  it('a persistent agent command timeout surfaces unchanged at the handle deadline, so session recovery still matches', async () => {
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5250ms',
    }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Slow'), 5000);
    let elapsed = -1;
    await expect(withFakeClock(20_000, async () => {
      const start = Date.now();
      try {
        return await handle.exists();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/findElements failed: Agent command timed out/);
    expect(elapsed).toBeGreaterThanOrEqual(4500);
    expect(elapsed).toBeLessThanOrEqual(5000);
  });

  it('an agent command timeout during the miss confirmation keeps re-probing rather than throwing or guessing', async () => {
    // Read 1 is empty, the confirming re-reads time out for a while, then a
    // read completes empty: the answer is false, not a thrown timeout after
    // the 2 s confirmation window.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      if (calls === 1 || calls > 12) return makeFindElementsResponse([]);
      return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5250ms' };
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('Absent'), 30_000).exists())).toBe(false);
    expect(calls).toBe(13);
    // isVisible() shares the ladder.
    calls = 0;
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('Absent'), 30_000).isVisible())).toBe(false);
    expect(calls).toBe(13);
  });

  describe('on a modified handle', () => {
    it('returns false for an absent element on .first()', async () => {
      const findElements = vi.fn(async () => makeFindElementsResponse([]));
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _text('Absent'), 20_000).first();
      const start = Date.now();
      expect(await handle.exists()).toBe(false);
      expect(Date.now() - start).toBeLessThan(1000);
      expect(findElements).toHaveBeenCalledTimes(2); // one read + the confirming read
    });

    it('returns false when nth() is out of range', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: 'only' })])),
      });
      expect(await new ElementHandle(client, _text('X'), 20_000).nth(3).exists()).toBe(false);
    });

    it('returns false when a filter excludes every candidate', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () =>
          makeFindElementsResponse([makeElementInfo({ elementId: 'a', text: 'Other' })])),
      });
      const handle = new ElementHandle(client, _text('X'), 20_000).filter({ hasText: 'Wanted' });
      expect(await handle.exists()).toBe(false);
    });

    it('returns true when a filter keeps several candidates (no strict throw)', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () =>
          makeFindElementsResponse([
            makeElementInfo({ elementId: 'a', text: 'Wanted 1' }),
            makeElementInfo({ elementId: 'b', text: 'Wanted 2' }),
          ])),
      });
      const handle = new ElementHandle(client, _text('X'), 5000).filter({ hasText: 'Wanted' });
      expect(await handle.exists()).toBe(true);
    });

    it('propagates a user abort instead of answering false', async () => {
      // The old path did `try { resolve } catch { return false }`, swallowing
      // the stop signal (PILOT-222) as "doesn't exist".
      const findElements = vi.fn(async (): Promise<FindElementsResponse> => { throw new TestAbortedError(); });
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _text('X'), 5000).first();
      const err = await handle.exists().catch((e: unknown) => e);
      expect(isAbortError(err)).toBe(true);
    });

    it('propagates a persistent agent fault instead of answering false', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async (): Promise<FindElementsResponse> => ({
          requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
        })),
      });
      const handle = new ElementHandle(client, _text('X'), 600).first();
      await expect(withFakeClock(5000, () => handle.exists()))
        .rejects.toThrow(/findElements failed: UiAutomation not connected/);
    });

    it('retries a transient fault within the bounded window and answers once it clears', async () => {
      let calls = 0;
      const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
        calls++;
        return calls < 2
          ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
          : makeFindElementsResponse([makeElementInfo({ text: 'Wanted' })]);
      });
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _text('X'), 5000).filter({ hasText: 'Wanted' });
      expect(await withFakeClock(5000, () => handle.exists())).toBe(true);
      expect(calls).toBe(2);
    });

    it('a handle from all() is a live nth(i) locator: exists() re-queries by index and reports the row gone once the list shrank (PILOT-346)', async () => {
      let live = [makeElementInfo({ elementId: 'a' }), makeElementInfo({ elementId: 'b' })];
      const findElements = vi.fn(async () => makeFindElementsResponse(live));
      const client = makeMockClient({ findElements });
      const rows = await new ElementHandle(client, _role('listitem'), 5000).all();
      expect(await rows[1].exists()).toBe(true);
      expect(findElements).toHaveBeenCalledTimes(2); // all() + the live read
      live = live.slice(0, 1);
      expect(await withFakeClock(5000, () => rows[1].exists())).toBe(false);
    });

    it('answers false, not a throw, for a scoped child whose parent is absent', async () => {
      // _scopeToParent promises an empty scope (not the parent's "not found")
      // so count()/exists() on a scoped handle report 0/false like Playwright.
      const buttons = [makeElementInfo({ elementId: 'b1', role: 'button', bounds: { left: 10, top: 10, right: 90, bottom: 40 } })];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('getByRole') ? buttons : []));
      const client = makeMockClient({ findElements });
      const child = new ElementHandle(client, _testId('dialog'), 20_000).first().getByRole('button');
      expect(await child.exists()).toBe(false);
    });

    it('answers true for a scoped child geometrically inside its parent', async () => {
      const dialogs = [makeElementInfo({ elementId: 'd1', bounds: { left: 0, top: 0, right: 200, bottom: 100 } })];
      const buttons = [makeElementInfo({ elementId: 'b1', role: 'button', bounds: { left: 10, top: 10, right: 90, bottom: 40 } })];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('getByRole') ? buttons : dialogs));
      const client = makeMockClient({ findElements });
      const child = new ElementHandle(client, _testId('dialog'), 5000).first().getByRole('button');
      expect(await child.exists()).toBe(true);
    });

    it('and(): true when the operands intersect, false when they do not', async () => {
      const shared = makeElementInfo({ elementId: 'a', text: 'A' });
      let roleMatches: ElementInfo[] = [shared];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('getByRole') ? roleMatches : [shared]));
      const client = makeMockClient({ findElements });
      const both = new ElementHandle(client, _text('A'), 20_000).and(new ElementHandle(client, _role('button'), 20_000));
      expect(await both.exists()).toBe(true);
      roleMatches = [];
      expect(await both.exists()).toBe(false);
    });

    it('or(): true when either operand matches', async () => {
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(
          formatSelector(selector).includes('getByRole') ? [makeElementInfo({ elementId: 'b' })] : []));
      const client = makeMockClient({ findElements });
      const either = new ElementHandle(client, _text('A'), 5000).or(new ElementHandle(client, _role('button'), 5000));
      expect(await either.exists()).toBe(true);
    });
  });

  it('timeout 0 is the single-shot opt-out: one read with a 0 deadline, no confirmation', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    expect(await new ElementHandle(client, _text('Absent'), 0).exists()).toBe(false);
    expect(findElements).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledWith(expect.anything(), 0);
    expect(client.waitForIdle).not.toHaveBeenCalled();
  });

  it('a stale snapshot whose platform text mentions "not found" is still an unreliable tick, not a miss (review follow-up)', async () => {
    // The Android agent interpolates the raw StaleObjectException message into
    // its stale response; the not-found guard must not read that as absence.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): element not found in tree' }
        : makeFindElementsResponse([makeElementInfo()]);
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(5000, () => new ElementHandle(client, _text('X'), 5000).exists())).toBe(true);
    expect(calls).toBe(2);
  });

  it('throws a descriptive error pointing at the waiting presence forms when the hierarchy never settles (review follow-up)', async () => {
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null',
    }));
    const client = makeMockClient({ findElements });
    const err = await withFakeClock(10_000, () => new ElementHandle(client, _text('Spinner'), 5000).exists()).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Could not read the state of .*Spinner/);
    expect(err.message).toMatch(/toExist\(\)/);
    expect(err.message).toMatch(/waitFor\(\{ state: 'attached' \}\)/);
    expect(err.message).not.toMatch(/toBeVisible/);
  });
});

// ─── Action methods ───

describe('tap()', () => {
  it('waits for enabled then delegates to client.tap with remaining timeout', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ tap });
    const sel = _text('Button');
    const handle = new ElementHandle(client, sel, 4000);
    await handle.tap();
    // findElements is called once by _waitForEnabled to check enabled state
    // (and that the match is unique — strict mode, PILOT-226)
    expect(client.findElements).toHaveBeenCalled();
    expect(tap).toHaveBeenCalledWith(sel, expect.any(Number));
    // Remaining timeout should be close to 4000 (minus the findElement round-trip)
    const remaining = (tap.mock.calls[0] as unknown as [unknown, number])[1];
    expect(remaining).toBeLessThanOrEqual(4000);
    expect(remaining).toBeGreaterThan(3000);
  });

  describe('on Android, by the id its auto-wait resolved', () => {
    const android = { platform: 'android' } as never;

    it('taps the element the auto-wait resolved, by id, without the agent finding it again', async () => {
      const tap = vi.fn(async () => successResponse());
      const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: 'resolved-7' })]));
      const client = makeMockClient({ findElements, tap });
      await new ElementHandle(client, _text('Button'), 4000, android).tap();
      expect(findElements).toHaveBeenCalledTimes(1);
      expect(tap).toHaveBeenCalledTimes(1);
      expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'resolved-7');
    });

    it('keeps strict mode in the SDK: two matches throw before anything is tapped', async () => {
      const tap = vi.fn(async () => successResponse());
      const findElements = vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'a', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
        makeElementInfo({ elementId: 'b', bounds: { left: 0, top: 20, right: 10, bottom: 30 } }),
      ]));
      const client = makeMockClient({ findElements, tap });
      await expect(new ElementHandle(client, _text('Button'), 500, android).tap()).rejects.toBeInstanceOf(StrictModeViolationError);
      expect(tap).not.toHaveBeenCalled();
    });

    it('re-resolves a stale id by selector, so the agent finds the element afresh', async () => {
      const tap = vi.fn()
        .mockResolvedValueOnce(failureResponse("Element 'resolved-7' not found. It may have gone stale."))
        .mockResolvedValue(successResponse());
      const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: 'resolved-7' })]));
      const sel = _text('Button');
      const client = makeMockClient({ findElements, tap });
      await new ElementHandle(client, sel, 4000, android).tap();
      expect(tap.mock.calls.map((c) => [c[0], c[2]])).toEqual([[undefined, 'resolved-7'], [sel, undefined]]);
    });

    it('a retry after a not-hittable refusal taps the id its fresh auto-wait resolved', async () => {
      const tap = vi.fn()
        .mockResolvedValueOnce(failureResponse('Element is not hittable'))
        .mockResolvedValue(successResponse());
      let n = 0;
      const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: `resolved-${++n}` })]));
      const client = makeMockClient({ findElements, tap });
      await withFakeClock(5000, () => new ElementHandle(client, _text('Row'), 4000, android).tap());
      expect(tap.mock.calls.map((c) => c[2])).toEqual(['resolved-1', 'resolved-2']);
    });

    it('a handle with a zero timeout resolves nothing first, so it still taps by selector', async () => {
      const tap = vi.fn(async () => successResponse());
      const sel = _text('Button');
      const client = makeMockClient({ tap });
      await new ElementHandle(client, sel, 0, android).tap();
      expect(tap).toHaveBeenCalledWith(sel, 0);
    });

    it('taps by selector when the resolved element carries no id', async () => {
      const tap = vi.fn(async () => successResponse());
      const sel = _text('Button');
      const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: '' })]));
      const client = makeMockClient({ findElements, tap });
      await new ElementHandle(client, sel, 4000, android).tap();
      expect(tap).toHaveBeenCalledWith(sel, expect.any(Number));
    });

    it('leaves iOS taps, and the other tap-family actions, addressed by selector', async () => {
      const sel = _text('Button');
      const ios = makeMockClient();
      await new ElementHandle(ios, sel, 4000, { platform: 'ios' } as never).tap();
      expect(ios.tap).toHaveBeenCalledWith(sel, expect.any(Number));
      const client = makeMockClient();
      await new ElementHandle(client, sel, 4000, android).longPress();
      expect(client.longPress).toHaveBeenCalledWith(sel, undefined, expect.any(Number));
    });
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      tap: vi.fn(async () => failureResponse('Tap target not found')),
    });
    const handle = new ElementHandle(client, _text('Missing'), 5000);
    await expect(handle.tap()).rejects.toThrow('Tap target not found');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      tap: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.tap()).rejects.toThrow('Tap failed');
  });

  it('waits for a disabled element to become enabled before tapping', async () => {
    let callCount = 0;
    const findElements = vi.fn(async () => {
      callCount++;
      return makeFindElementsResponse([makeElementInfo({ enabled: callCount >= 3 })]);
    });
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Submit'), 5000);
    await handle.tap();
    expect(callCount).toBeGreaterThanOrEqual(3);
    expect(tap).toHaveBeenCalled();
  });

  it('throws "disabled" when element is found but stays disabled', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ enabled: false })]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Submit'), 500);
    await expect(handle.tap()).rejects.toThrow(/is disabled/);
  });

  it('marks its auto-wait deadline errors as locator failures for telemetry (PILOT-1633)', async () => {
    const disabled = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ enabled: false })])) });
    const disabledErr = await new ElementHandle(disabled, _text('Submit'), 300).tap().catch((e: unknown) => e);
    expect(classifyFailure(disabledErr)).toBe('locator');
    const missing = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    const missingErr = await withFakeClock(5000, () => new ElementHandle(missing, _text('Save'), 2000).tap()).catch((e: unknown) => e);
    expect((missingErr as Error).message).toMatch(/was not found after waiting/);
    expect(classifyFailure(missingErr)).toBe('locator');
    const neverVisible = await withFakeClock(5000, () => new ElementHandle(missing, _text('Welcome'), 2000).waitFor({ state: 'visible', timeout: 1000 })).catch((e: unknown) => e);
    expect((neverVisible as Error).message).toMatch(/did not reach state "visible"/);
    expect(classifyFailure(neverVisible)).toBe('locator');
  });

  it('reports "not found", not "disabled", when the element was disabled for a tick and then vanished (review follow-up)', async () => {
    // A Save button renders disabled once, then the step unmounts it. The
    // deadline message must describe the last thing seen, not the first.
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls === 1 ? makeFindElementsResponse([makeElementInfo({ enabled: false })]) : makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const err = await withFakeClock(5000, () => new ElementHandle(client, _text('Save'), 2000).tap()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 2000ms\. It may be off-screen in a scrollable list/);
    expect(err.message).not.toMatch(/disabled/);
  });

  it('still reports "disabled" when the element is absent for a tick and then present but disabled (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls === 1 ? makeFindElementsResponse([]) : makeFindElementsResponse([makeElementInfo({ enabled: false })]));
    const client = makeMockClient({ findElements });
    await expect(withFakeClock(5000, () => new ElementHandle(client, _text('Save'), 2000).tap()))
      .rejects.toThrow(/is disabled after waiting 2000ms/);
  });

  it('throws "not found" when element never appears', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Ghost'), 500);
    await expect(handle.tap()).rejects.toThrow(/was not found/);
  });

  it('throws StrictModeViolationError listing all matches when the selector is ambiguous', async () => {
    const elements = [
      makeElementInfo({ text: 'Sign in to continue to DreamSpinner', role: 'text', bounds: { left: 44, top: 210, right: 436, bottom: 260 } }),
      makeElementInfo({ text: 'Sign in', role: 'button', bounds: { left: 44, top: 640, right: 436, bottom: 712 } }),
    ];
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(elements)),
      tap,
    });
    const handle = new ElementHandle(client, _textContains('Sign in'), 5000);
    const err = await handle.tap().then(
      () => { throw new Error('expected tap to reject'); },
      (e: unknown) => e,
    );
    expect(isStrictModeViolation(err)).toBe(true);
    expect(err).toBeInstanceOf(StrictModeViolationError);
    expect((err as StrictModeViolationError).elements).toHaveLength(2);
    expect((err as Error).message).toBe(
      'strict mode violation: getByText("Sign in") resolved to 2 elements:\n' +
      '    1) text "Sign in to continue to DreamSpinner" [44,210][436,260] aka device.getByText("Sign in to continue to DreamSpinner", { exact: true })\n' +
      '    2) button "Sign in" [44,640][436,712] aka device.getByRole("button", { name: "Sign in", exact: true })\n' +
      'Hint: use { exact: true }, getByRole(role, { name, exact: true }), getByTestId(), or .first()/.nth()/.last() to target a single element.',
    );
    // Strict violations must throw immediately — no polling out the timeout
    expect(client.findElements).toHaveBeenCalledTimes(1);
    expect(tap).not.toHaveBeenCalled();
  });

  it("never suggests a role name from an iOS table row's joined text (PILOT-895)", () => {
    // A UIKit row's text is its child label's, but the agent names a cell by
    // its own (empty) label only: getByRole("listitem", { name }) would miss.
    const row = (text: string) => makeElementInfo({
      className: 'XCUIElementTypeCell', role: 'listitem', text, contentDescription: '',
    });
    const err = buildStrictModeViolationError('getByRole("listitem")', [row('Row 1'), row('Row 10')]);
    expect(err.message).not.toContain('getByRole("listitem", { name');
    // It is filtered by its whole text instead, so "Row 1" isn't also "Row 10".
    expect(err.message).toContain('aka device.getByRole("listitem").filter({ hasText: /^Row 1$/ })');
    expect(err.message).toContain('aka device.getByRole("listitem").filter({ hasText: /^Row 10$/ })');
  });

  it.each([
    ['metacharacters', 'Total (USD): $4.50 + tax? [a/b] {x} ^|\\*'],
    ['a line break', 'Title\nSubtitle'],
    ['a private-use icon glyph', '\uE865 Library'],
    ['a supplementary private-use glyph', '\u{F0000} Files'],
  ])("suggests an iOS row filter whose RegExp matches the row's text literally, with %s", (_why, text) => {
    const other = text + ' 2';
    const err = buildStrictModeViolationError('getByRole("listitem")', [
      makeElementInfo({ className: 'XCUIElementTypeCell', role: 'listitem', text, contentDescription: '' }),
      makeElementInfo({ className: 'XCUIElementTypeCell', role: 'listitem', text: other, contentDescription: '' }),
    ]);
    const literal = /aka device\.getByRole\("listitem"\)\.filter\(\{ hasText: (\/.*\/) \}\)/.exec(err.message)?.[1];
    expect(literal).toBeDefined();
    expect(literal).not.toMatch(/[\n\p{Co}]/u);
    const re = new Function(`return ${literal}`)() as RegExp;
    expect(re.test(text)).toBe(true);
    expect(re.test(other)).toBe(false);
  });

  it('suggests a long iOS row text as an anchored prefix', () => {
    const long = 'A very long row title that goes on well past sixty characters of text';
    const err = buildStrictModeViolationError('getByRole("listitem")', [
      makeElementInfo({ className: 'XCUIElementTypeCell', role: 'listitem', text: long, contentDescription: '' }),
      makeElementInfo({ className: 'XCUIElementTypeCell', role: 'listitem', text: 'Other', contentDescription: '' }),
    ]);
    expect(err.message).toContain(`aka device.getByRole("listitem").filter({ hasText: /^${long.slice(0, 60)}/ })`);
  });

  it('suggests a long role name as a matching prefix, not an ellipsis (PILOT-549)', () => {
    const long = 'Login Form, Text inputs, buttons, focus and blur, keyboard handling';
    const err = buildStrictModeViolationError('getByRole("button")', [
      makeElementInfo({ role: 'button', contentDescription: long }),
      makeElementInfo({ role: 'button', contentDescription: 'Other' }),
    ]);
    expect(err.message).toContain(`aka device.getByRole("button", { name: "${long.slice(0, 60)}" })`);
    expect(err.message).toContain('aka device.getByRole("button", { name: "Other", exact: true })');
  });

  it('escapes an icon glyph in a suggested name so it survives copy-paste (PILOT-659)', () => {
    // React Navigation names an icon-font tab "<glyph>, Library"; the glyph
    // is a private-use character that renders as nothing.
    const err = buildStrictModeViolationError('getByRole("tab")', [
      makeElementInfo({ role: 'tab', contentDescription: '\uE865, Library' }),
      makeElementInfo({ role: 'tab', contentDescription: '\uE8B8, Settings' }),
    ]);
    expect(err.message).toContain('aka device.getByRole("tab", { name: "\\uE865, Library", exact: true })');
    expect(err.message).not.toMatch(/\p{Co}/u);
  });

  it('suggests a long text as a matching prefix, not an exact ellipsis (PILOT-659)', () => {
    const long = 'Terms and conditions apply to every order placed through this store';
    const err = buildStrictModeViolationError('getByText("Terms")', [
      makeElementInfo({ text: long }),
      makeElementInfo({ text: 'Terms' }),
    ]);
    expect(err.message).toContain(`aka device.getByText("${long.slice(0, 60)}")`);
    expect(err.message).toContain('aka device.getByText("Terms", { exact: true })');
  });

  it("never suggests getByText for an iOS control's value or name (PILOT-794)", () => {
    // A SwiftUI Stepper reports its value as its text and has no role.
    const err = buildStrictModeViolationError('getByRole("button")', [
      makeElementInfo({ role: '', className: 'XCUIElementTypeStepper', text: '1', contentDescription: 'Quantity: 1' }),
      makeElementInfo({ role: '', className: 'XCUIElementTypeOther', text: '65%', contentDescription: 'Upload progress' }),
      makeElementInfo({ role: '', className: 'XCUIElementTypeTextField', text: 'nick', contentDescription: '' }),
      makeElementInfo({ role: '', className: 'XCUIElementTypeOther', text: '65%', contentDescription: '' }),
    ]);
    expect(err.message).toMatch(/1\) XCUIElementTypeStepper "1".* aka device\.getByLabel\("Quantity: 1"\)/);
    expect(err.message).toContain('aka device.getByText("Upload progress", { exact: true })');
    // A text field's typed value is not text either (PILOT-1417).
    expect(err.message).not.toContain('getByText("nick"');
    expect(err.message).not.toContain('getByText("1"');
    expect(err.message).not.toContain('getByText("65%"');
  });

  it("names a typed-in text field by its placeholder, not its value (PILOT-834 follow-up)", () => {
    // A field's text is what was typed into it; getByRole's name for an
    // unlabelled field is its placeholder, so the typed value matches nothing.
    const err = buildStrictModeViolationError('getByRole("textbox")', [
      makeElementInfo({ role: 'textfield', className: 'XCUIElementTypeTextField', text: 'nick', hint: 'Nickname', contentDescription: '' }),
      makeElementInfo({ role: 'textfield', className: 'android.widget.EditText', text: 'a@b.c', hint: 'Email', contentDescription: '' }),
    ]);
    expect(err.message).toContain('aka device.getByRole("textfield", { name: "Nickname", exact: true })');
    expect(err.message).toContain('aka device.getByRole("textfield", { name: "Email", exact: true })');
    expect(err.message).not.toContain('name: "nick"');
    expect(err.message).not.toContain('name: "a@b.c"');
  });

  it("never suggests getByText for an Android text field's typed value (PILOT-1404)", () => {
    // getByText doesn't match a field by what was typed into it.
    const err = buildStrictModeViolationError('getByRole("textbox")', [
      makeElementInfo({ role: '', className: 'android.widget.EditText', text: 'Apollo 11', hint: '', contentDescription: '' }),
      makeElementInfo({ role: '', className: 'android.widget.TextView', text: 'Apollo 12' }),
    ]);
    expect(err.message).not.toContain('getByText("Apollo 11"');
    expect(err.message).toContain('aka device.getByText("Apollo 12", { exact: true })');
  });

  it("never suggests getByText for an iOS text field's typed value (PILOT-1417)", () => {
    const err = buildStrictModeViolationError('getByRole("textfield")', [
      makeElementInfo({ role: 'textfield', className: 'XCUIElementTypeTextField', text: 'Apollo 11', hint: 'Search', contentDescription: '' }),
      makeElementInfo({ role: 'searchfield', className: 'XCUIElementTypeSearchField', text: 'cats', hint: '', contentDescription: '' }),
      makeElementInfo({ role: 'text', className: 'XCUIElementTypeStaticText', text: 'Apollo 12', contentDescription: 'Apollo 12' }),
    ]);
    expect(err.message).not.toContain('getByText("Apollo 11"');
    expect(err.message).not.toContain('getByText("cats"');
    expect(err.message).toContain('aka device.getByText("Apollo 12", { exact: true })');
  });

  it('suggests getByTestId only for an RN testID, never the name part of a native id (PILOT-659)', () => {
    const err = buildStrictModeViolationError('getByRole("image")', [
      makeElementInfo({ role: 'image', resourceId: 'avatar' }),
      makeElementInfo({ role: 'image', resourceId: 'com.android.systemui:id/mobile_signal', contentDescription: '5G' }),
      makeElementInfo({ role: 'image', resourceId: 'com.android.systemui:id/wifi', text: '' }),
    ]);
    expect(err.message).toContain('aka device.getByTestId("avatar")');
    expect(err.message).toContain('aka device.getByRole("image", { name: "5G", exact: true })');
    expect(err.message).toContain('aka device.locator({ id: "com.android.systemui:id/wifi" })');
    expect(err.message).not.toContain('getByTestId("mobile_signal")');
  });

  it('never suggests getByRole for a role getByRole rejects (PILOT-556)', () => {
    // Android reports an app's own role description ("carousel") as the
    // element's role, but getByRole only takes the native role names.
    const err = buildStrictModeViolationError('getByText("Open")', [
      makeElementInfo({ role: 'carousel', text: 'Open' }),
      makeElementInfo({ role: 'carousel', text: 'Open recent' }),
    ]);
    expect(err.message).not.toContain('getByRole("carousel"');
    expect(err.message).toContain('aka device.getByText("Open", { exact: true })');
  });

  it('suggests getByRole for React Native\'s description-only roles (PILOT-664)', () => {
    const err = buildStrictModeViolationError('getByText("Open")', [
      makeElementInfo({ role: 'menuitem', text: 'Open' }),
      makeElementInfo({ role: 'menuitem', text: 'Open recent' }),
    ]);
    expect(err.message).toContain('getByRole("menuitem"');
  });

  describe("checks each aka with the agent (PILOT-1366)", () => {
    const image = makeElementInfo({
      elementId: 'img', className: 'XCUIElementTypeImage', role: 'image', text: 'The Flower Girl',
      contentDescription: 'The Flower Girl', bounds: { left: 20, top: 100, right: 380, bottom: 400 },
    });
    const caption = makeElementInfo({
      elementId: 'cap', className: 'XCUIElementTypeStaticText', role: 'text', text: 'The Flower Girl',
      contentDescription: 'The Flower Girl', bounds: { left: 20, top: 410, right: 380, bottom: 440 },
    });
    /** An agent answering each locator from `answers`, by its formatted selector (none: no match). */
    const agent = (answers: Record<string, ElementInfo[]>) => vi.fn(async (selectors: Selector[]) => ({
      requestId: '1',
      errorMessage: '',
      results: selectors.map((sel) => ({ elements: answers[formatSelector(sel)] ?? [], errorMessage: '' })),
    }));
    const strictError = async (overrides: Partial<TapsmithGrpcClient>, selector: Selector, elements: ElementInfo[]) => {
      const findElements = vi.fn(async () => makeFindElementsResponse(elements));
      const handle = new ElementHandle(makeMockClient({ ...overrides, findElements }), selector, 5000);
      return (await handle.tap().then(() => { throw new Error('expected tap to reject'); }, (e: unknown) => e)) as Error;
    };

    it("lists an aka that resolves to exactly that element", async () => {
      const evaluateSelectors = agent({
        'getByRole("image", { name: "The Flower Girl", exact: true })': [image],
        'getByText("The Flower Girl", { exact: true })': [caption],
      });
      const err = await strictError({ evaluateSelectors }, _textContains('Flower'), [image, caption]);
      expect(err.message).toContain('1) image "The Flower Girl" [20,100][380,400] aka device.getByRole("image", { name: "The Flower Girl", exact: true })');
      expect(err.message).toContain('2) text "The Flower Girl" [20,410][380,440] aka device.getByText("The Flower Girl", { exact: true })');
      // One read for every element's candidates.
      expect(evaluateSelectors).toHaveBeenCalledTimes(1);
    });

    it("leaves out an aka that also matches another element, as an image's label did on iOS", async () => {
      const err = await strictError({
        evaluateSelectors: agent({
          'getByRole("image", { name: "The Flower Girl", exact: true })': [image],
          'getByText("The Flower Girl", { exact: true })': [image, caption],
        }),
      }, _textContains('Flower'), [image, caption]);
      expect(err.message).toContain('aka device.getByRole("image"');
      expect(err.message).not.toContain('getByText("The Flower Girl", { exact: true })');
      expect(err.message).toMatch(/2\) text "The Flower Girl" \[20,410\]\[380,440\]\n/);
    });

    it("falls back to the next candidate when the first is shared", async () => {
      const row = (text: string, top: number) => makeElementInfo({
        role: 'button', text, resourceId: 'row', bounds: { left: 0, top, right: 400, bottom: top + 40 },
      });
      const [first, second] = [row('Edit', 0), row('Edit later', 50)];
      const err = await strictError({
        evaluateSelectors: agent({
          'getByTestId("row")': [first, second],
          'getByRole("button", { name: "Edit", exact: true })': [first],
          'getByRole("button", { name: "Edit later", exact: true })': [second],
        }),
      }, _textContains('Edit'), [first, second]);
      expect(err.message).not.toContain('getByTestId("row")');
      expect(err.message).toContain('1) button "Edit" [0,0][400,40] aka device.getByRole("button", { name: "Edit", exact: true })');
      expect(err.message).toContain('aka device.getByRole("button", { name: "Edit later", exact: true })');
    });

    it("never lists an aka that finds a different element", async () => {
      const elsewhere = { ...caption, bounds: { left: 20, top: 600, right: 380, bottom: 630 } };
      const err = await strictError({
        evaluateSelectors: agent({ 'getByText("The Flower Girl", { exact: true })': [elsewhere] }),
      }, _textContains('Flower'), [image, caption]);
      expect(err.message).not.toContain(' aka ');
    });

    it("matches an element with no usable bounds by what it is, not where", async () => {
      // Android reports a row scrolled out of view at 0,0,0,0.
      const offScreen = { ...caption, elementId: 'a', bounds: { left: 0, top: 0, right: 0, bottom: 0 } };
      const other = makeElementInfo({ elementId: 'b', className: 'XCUIElementTypeStaticText', role: 'text', text: 'The Flower Girl, 1890' });
      const again = { ...offScreen, elementId: 'a2' };
      const err = await strictError({
        evaluateSelectors: agent({ 'getByText("The Flower Girl", { exact: true })': [again] }),
      }, _textContains('Flower'), [offScreen, other]);
      expect(err.message).toContain('1) text "The Flower Girl" [0,0][0,0] aka device.getByText("The Flower Girl", { exact: true })');
      expect(err.message).toMatch(/2\) text "The Flower Girl, 1890"\n/);
    });

    it("lists the first candidate unchecked when the agent can't answer", async () => {
      const evaluateSelectors = vi.fn(async () => { throw new Error('agent gone'); });
      const err = await strictError({ evaluateSelectors }, _textContains('Flower'), [image, caption]);
      expect(evaluateSelectors).toHaveBeenCalled();
      expect(err.message).toContain('aka device.getByRole("image", { name: "The Flower Girl", exact: true })');
      expect(err.message).toContain('aka device.getByText("The Flower Girl", { exact: true })');
    });

    it("never names the failing locator itself as an aka, even unchecked", async () => {
      // UIKit's edit-mode "Remove …" button matched the same exact text (PILOT-1374).
      const row = makeElementInfo({
        className: 'XCUIElementTypeStaticText', role: 'text', text: 'GitHub Enterprise',
        bounds: { left: 60, top: 100, right: 300, bottom: 140 },
      });
      const remove = makeElementInfo({
        className: 'XCUIElementTypeButton', role: 'button', text: 'Remove GitHub Enterprise', resourceId: 'remove',
        bounds: { left: 10, top: 100, right: 50, bottom: 140 },
      });
      const evaluateSelectors = vi.fn(async () => { throw new Error('agent gone'); });
      const err = await strictError({ evaluateSelectors }, _text('GitHub Enterprise'), [row, remove]);
      expect(err.message).not.toContain('aka device.getByText("GitHub Enterprise", { exact: true })');
      expect(err.message).toMatch(/1\) text "GitHub Enterprise" \[60,100\]\[300,140\]\n/);
    });

    it("doesn't hint { exact: true } to a locator that already has it", async () => {
      const evaluateSelectors = agent({});
      const text = await strictError({ evaluateSelectors }, _text('The Flower Girl'), [image, caption]);
      expect(text.message).toMatch(/\nHint: use getByRole\(role, \{ name, exact: true \}\), getByTestId\(\), or \.first\(\)\/\.nth\(\)\/\.last\(\) to target a single element\.$/);
      const role = await strictError({ evaluateSelectors }, _role('image', { name: 'The Flower Girl', exact: true }), [image, caption]);
      expect(role.message).toMatch(/\nHint: use getByTestId\(\) or \.first\(\)\/\.nth\(\)\/\.last\(\) to target a single element\.$/);
      // A substring role name can still be made exact.
      const loose = await strictError({ evaluateSelectors }, _role('image', { name: 'Flower' }), [image, caption]);
      expect(loose.message).toContain('Hint: use { exact: true }, getByRole(role, { name, exact: true }), getByTestId()');
    });

    it("stops with the run when the user stops it while the akas are checked", async () => {
      const stop = new AbortController();
      const evaluateSelectors = vi.fn(() => {
        stop.abort();
        return new Promise<never>(() => {});
      });
      const err = await strictError(
        { evaluateSelectors, _getAbortSignal: () => stop.signal } as Partial<TapsmithGrpcClient>,
        _textContains('Flower'), [image, caption],
      );
      expect(isAbortError(err)).toBe(true);
    });

    it("doesn't take a different kind of element in the same place for the listed one", async () => {
      const button = makeElementInfo({
        elementId: 'b1', className: 'android.widget.Button', role: 'button', text: 'Edit',
        bounds: { left: 300, top: 40, right: 380, bottom: 80 },
      });
      const label = makeElementInfo({ elementId: 'l1', className: 'android.widget.TextView', role: 'text', text: 'Edit mode' });
      const replaced = { ...button, elementId: 'b2', className: 'android.widget.TextView', role: 'text' };
      const err = await strictError({
        evaluateSelectors: agent({ 'getByText("Edit", { exact: true })': [replaced] }),
      }, _textContains('Edit'), [button, label]);
      expect(err.message).toMatch(/1\) button "Edit" \[300,40\]\[380,80\]\n/);
    });

    it("suggests an iOS image by its description, never by getByText", () => {
      const nameless = { ...image, role: '' };
      const err = buildStrictModeViolationError('getByText("Flower")', [nameless, caption]);
      expect(err.message).toContain('1) XCUIElementTypeImage "The Flower Girl" [20,100][380,400] aka device.getByDescription("The Flower Girl")');
    });
  });

  it('.first() disambiguates an ambiguous selector', async () => {
    const elements = [
      makeElementInfo({ text: 'Sign in to continue', resourceId: 'subtitle' }),
      makeElementInfo({ text: 'Sign in', resourceId: 'button' }),
    ];
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(elements)),
      tap,
    });
    const handle = new ElementHandle(client, _textContains('Sign in'), 5000);
    await handle.first().tap();
    expect(tap).toHaveBeenCalled();
  });

  it('with timeout 0 skips the enabled wait and still invokes tap', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ enabled: true })]));
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Now'), 0);
    await handle.tap();
    expect(findElements).not.toHaveBeenCalled();
    expect(tap).toHaveBeenCalledWith(expect.anything(), 0);
  });

  it('propagates non-"not found" errors from findElements instead of masking them as timeout', async () => {
    // Regression: the old catch-all swallowed gRPC failures and surfaced
    // them as "Element X was not found after waiting Nms", obscuring the
    // real cause (e.g. daemon crashed, network down). Only no-match errors
    // should keep the poll loop alive; everything else must propagate.
    const findElements = vi.fn(async () => {
      throw new Error('14 UNAVAILABLE: No connection established');
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Anything'), 5000);
    await expect(handle.tap()).rejects.toThrow(/UNAVAILABLE/);
  });

  it('floors the action budget when the element becomes enabled near the deadline', async () => {
    // Use fake timers so the test doesn't burn ~2s of real wall time. The
    // mock's setTimeout and _waitForEnabled's Date.now()/setTimeout both run
    // against the faked clock.
    vi.useFakeTimers();
    try {
      const findElements = vi.fn(async () => {
        // Burn almost the whole 2000ms budget before reporting enabled.
        await new Promise((r) => setTimeout(r, 1900));
        return makeFindElementsResponse([makeElementInfo({ enabled: true })]);
      });
      const tap = vi.fn(async () => successResponse());
      const client = makeMockClient({ findElements, tap });
      const handle = new ElementHandle(client, _text('Late'), 2000);

      const tapPromise = handle.tap();
      // Drain microtasks + advance the fake clock past the simulated 1900ms
      // findElement delay so _waitForEnabled observes the enabled element
      // with ~100ms remaining.
      await vi.advanceTimersByTimeAsync(2000);
      await tapPromise;

      // Action budget must be >= 1000ms so client.tap has time to execute,
      // even though only ~100ms of the shared deadline remains.
      const actionBudget = (tap.mock.calls[0] as unknown as [unknown, number])[1];
      expect(actionBudget).toBeGreaterThanOrEqual(1000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('longPress()', () => {
  it('waits for enabled then delegates to client.longPress', async () => {
    const longPress = vi.fn(async () => successResponse());
    const client = makeMockClient({ longPress });
    const sel = _text('Item');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.longPress(1000);
    expect(longPress).toHaveBeenCalledWith(sel, 1000, expect.any(Number));
    const remaining = (longPress.mock.calls[0] as unknown as [unknown, unknown, number])[2];
    expect(remaining).toBeLessThanOrEqual(5000);
    expect(remaining).toBeGreaterThan(4000);
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      longPress: vi.fn(async () => failureResponse('Long press failed')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.longPress()).rejects.toThrow('Long press failed');
  });
});

describe('type()', () => {
  it('delegates to client.typeText', async () => {
    const typeText = vi.fn(async () => successResponse());
    const client = makeMockClient({ typeText });
    const sel = _text('Input');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.type('hello');
    expect(typeText).toHaveBeenCalledWith(sel, 'hello', expect.any(Number), 0);
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      typeText: vi.fn(async () => failureResponse('Type failed')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.type('abc')).rejects.toThrow('Type failed');
  });
});

describe('clearAndType()', () => {
  it('delegates to client.clearAndType', async () => {
    const clearAndType = vi.fn(async () => successResponse());
    const client = makeMockClient({ clearAndType });
    const sel = _text('Field');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.clearAndType('new value');
    expect(clearAndType).toHaveBeenCalledWith(sel, 'new value', expect.any(Number), 0);
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      clearAndType: vi.fn(async () => failureResponse()),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.clearAndType('x')).rejects.toThrow('Action failed');
  });
});

describe('clear()', () => {
  it('delegates to client.clearText', async () => {
    const clearText = vi.fn(async () => successResponse());
    const client = makeMockClient({ clearText });
    const sel = _text('Field');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.clear();
    expect(clearText).toHaveBeenCalledWith(sel, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      clearText: vi.fn(async () => failureResponse('Cannot clear')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.clear()).rejects.toThrow('Cannot clear');
  });
});

describe('scroll()', () => {
  it('delegates to client.scroll', async () => {
    const scroll = vi.fn(async () => successResponse());
    const client = makeMockClient({ scroll });
    const sel = _text('List');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.scroll('down', { distance: 500 });
    // timeoutMs is the resolution-remaining budget (deadline - now), which is
    // 5000 only if <1ms elapsed during the async find — assert the type, not an
    // exact value, matching the sibling action tests above.
    expect(scroll).toHaveBeenCalledWith(sel, 'down', {
      distance: 500,
      timeoutMs: expect.any(Number),
    });
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      scroll: vi.fn(async () => failureResponse('Scroll failed')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.scroll('up')).rejects.toThrow('Scroll failed');
  });
});

// ─── Info accessors ───

describe('getText()', () => {
  it('returns text from found element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ text: 'Content here' })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    const result = await handle.getText();
    expect(result).toBe('Content here');
  });
});

// ─── Visibility probes: non-waiting (PILOT-287) ───
// isVisible/isHidden resolve the CURRENT state once and answer for an absent
// element (false / true) — they never wait for the element and never throw
// "not found". Waiting belongs to expect(...).toBeVisible() / waitFor(). The
// other state readers (isEnabled/isChecked/isEditable) keep Playwright's
// find-then-read contract and DO wait, then throw when absent.

/**
 * Run a poll loop against a faked clock so the unit suite does not sleep for
 * real: `fn` is started, the clock is advanced `advanceMs` (firing every
 * `sleep()` timer in order and flushing microtasks between them), then the
 * outcome is returned or rethrown. `Date.now()` inside `fn` is faked too, so
 * elapsed-time assertions are exact rather than wall-clock dependent. The
 * rejection is captured up front so an early failure is never left unhandled
 * while the clock is still advancing.
 */
async function withFakeClock<T>(advanceMs: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const outcome = fn().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(advanceMs);
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
  } finally {
    vi.useRealTimers();
  }
}

describe('isVisible()', () => {
  it('returns visibility from found element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: false })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await handle.isVisible()).toBe(false);
  });

  it('returns true for a visible element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: true })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await handle.isVisible()).toBe(true);
  });

  it('returns false immediately when the element is absent — no auto-wait, no throw', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    // A long timeout: the old find()-based implementation would poll for all
    // of it and then throw "was not found after waiting".
    const handle = new ElementHandle(client, _text('Absent'), 20_000);
    const start = Date.now();
    expect(await handle.isVisible()).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
    // Two reads, not a poll: the first empty read is confirmed once (after a
    // bounded idle wait, so a lagging accessibility tree can catch up), and
    // the second empty read is the answer — not a "not yet".
    expect(findElements).toHaveBeenCalledTimes(2);
    expect(client.waitForIdle).toHaveBeenCalledTimes(1);
    expect(client.waitForIdle).toHaveBeenCalledWith(1500);
  });

  it('confirms a first empty read, so a lagging accessibility tree does not read as absence (review follow-up)', async () => {
    // PILOT-283: right after navigation the tree can briefly describe the
    // previous screen with no error. `if (await btn.isHidden()) return` on one
    // such read would skip a visible button.
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls === 1 ? makeFindElementsResponse([]) : makeFindElementsResponse([makeElementInfo({ visible: true })]));
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, waitForIdle });
    expect(await new ElementHandle(client, _text('Enable notifications'), 5000).isVisible()).toBe(true);
    expect(calls).toBe(2);
    expect(waitForIdle).toHaveBeenCalledTimes(1);
  });

  it('confirms the miss at most once, and the idle wait is best effort and capped by the handle timeout (review follow-up)', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const waitForIdle = vi.fn(async () => { throw new Error('waitForIdle unsupported'); });
    const client = makeMockClient({ findElements, waitForIdle });
    expect(await new ElementHandle(client, _text('Absent'), 800).isVisible()).toBe(false);
    expect(findElements).toHaveBeenCalledTimes(2);
    expect(waitForIdle).toHaveBeenCalledWith(800);
  });

  it('a stale confirming re-read does not turn an absent answer into a stall or a throw (review follow-up)', async () => {
    // Spinner screen, element genuinely absent: read 1 is empty, the idle wait
    // never settles, and every re-read is stale. The first answer must stand
    // after a short confirmation window — not a 30s churn ending in a throw.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      if (calls === 1) return makeFindElementsResponse([]);
      return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
    });
    const waitForIdle = vi.fn(() => new Promise<ReturnType<typeof successResponse>>((resolve) => {
      setTimeout(() => resolve(successResponse()), 1500);
    }));
    const client = makeMockClient({ findElements, waitForIdle });
    const start = Date.now();
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('Dismiss'), 30_000).isVisible())).toBe(false);
    // 1.5s idle wait + a ≤2s confirmation window of 250ms re-reads.
    expect(Date.now() - start).toBeLessThan(4000);
    expect(calls).toBeLessThan(12);
    expect(waitForIdle).toHaveBeenCalledTimes(1);
  });

  it('an empty read closes an open fault window, so a blip after the miss confirmation gets its full grace (review follow-up)', async () => {
    // Fault at t=0 (window to t=2000), empty read at t=250, idle wait until
    // ~t=1850, second blip, then the confirming empty read. The second blip
    // must be retried — not thrown because the FIRST blip's window is nearly up.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      if (calls === 1 || calls === 3) return { requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' };
      return makeFindElementsResponse([]);
    });
    const waitForIdle = vi.fn(() => new Promise<ReturnType<typeof successResponse>>((resolve) => {
      setTimeout(() => resolve(successResponse()), 1600);
    }));
    const client = makeMockClient({ findElements, waitForIdle });
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('Dismiss'), 30_000).isVisible())).toBe(false);
    expect(calls).toBe(4);
  });

  it('returns false for an absent element on a modified handle (.first())', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Absent'), 20_000).first();
    expect(await handle.isVisible()).toBe(false);
    expect(findElements).toHaveBeenCalledTimes(2); // one read + the confirming read
  });

  it('returns false when nth() is out of range', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ elementId: 'only' })])),
    });
    const handle = new ElementHandle(client, _text('X'), 20_000).nth(3);
    expect(await handle.isVisible()).toBe(false);
  });

  it('returns false for an absent element on a filtered handle', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () =>
        makeFindElementsResponse([makeElementInfo({ elementId: 'a', text: 'Other', visible: true })])),
    });
    const handle = new ElementHandle(client, _text('X'), 20_000).filter({ hasText: 'Wanted' });
    expect(await handle.isVisible()).toBe(false);
  });

  it('still enforces strict mode: an ambiguous selector throws rather than reporting the first match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () =>
        makeFindElementsResponse([
          makeElementInfo({ elementId: 'a', visible: true }),
          makeElementInfo({ elementId: 'b', visible: false }),
        ])),
    });
    const handle = new ElementHandle(client, _text('Dup'), 5000);
    const err = await handle.isVisible().catch((e) => e);
    expect(err).toBeInstanceOf(StrictModeViolationError);
  });

  it('does not report a momentary agent fault as absence — retries and reads the state once it clears', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await withFakeClock(5000, () => handle.isVisible())).toBe(true);
    expect(calls).toBe(2);
  });

  it('treats a stale snapshot as an unreliable tick, not a confirmed miss', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await withFakeClock(5000, () => handle.isVisible())).toBe(true);
    expect(calls).toBe(2);
  });

  it('surfaces a persistent agent fault instead of returning false', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async (): Promise<FindElementsResponse> => ({
        requestId: '1',
        elements: [],
        errorMessage: 'UiAutomation not connected',
      })),
    });
    const handle = new ElementHandle(client, _text('X'), 600);
    await expect(withFakeClock(5000, () => handle.isVisible()))
      .rejects.toThrow(/findElements failed: UiAutomation not connected/);
  });

  it('re-probes a fast-failing agent fault only for the short window, not the handle timeout (review follow-up)', async () => {
    // A 30s handle timeout must not turn a persistently faulting agent into a
    // 30s stall — the probe promises not to wait for the element. It re-probes
    // briefly (window measured from the first failure; each mock call answers
    // instantly, so elapsed time is the sum of the retry gaps), then surfaces
    // the real error. The read's own deadline is deliberately the handle
    // timeout so a slow-but-healthy dump completes — see the next test.
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
    }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 30_000);
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await handle.isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/findElements failed/);
    // Re-reads are issued while a poll gap still fits in the 2s window
    // (fast-failing reads at 250ms steps → the last is issued at 2000ms).
    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(elapsed).toBeLessThan(5000);
  });

  it('caps the retry window at a shorter handle timeout (review follow-up)', async () => {
    // A caller who set 300ms must not wait ~2s for a fault to surface.
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
    }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 300);
    let elapsed = -1;
    await expect(withFakeClock(5000, async () => {
      const start = Date.now();
      try {
        return await handle.isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/findElements failed/);
    expect(elapsed).toBeLessThan(1000);
    // Reads at 0, 0, 20 and 120 ms (the action backoff); then less than one
    // read budget is left.
    expect(findElements.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('re-probes an agent command timeout until the handle deadline (slow agent), each read still tick-bounded, then surfaces it unchanged', async () => {
    // Every read carries one poll interval of budget (the daemon's headroom
    // bounds the dump), so a timeout never means "the agent had the whole
    // handle timeout". But the agent IS alive — a starved emulator's dump is
    // just slow — so, like the action ladders, the probe rides it out to the
    // handle deadline instead of throwing after the 2s fault window, and a
    // persistent one is then thrown unchanged so session recovery fires.
    const budgets: number[] = [];
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5250ms' };
    });
    const client = makeMockClient({ findElements });
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await new ElementHandle(client, _text('X'), 30_000).isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/Agent command timed out/);
    // Re-read the whole 30 s: the action backoff settles at one read per 500 ms.
    expect(findElements.mock.calls.length).toBeGreaterThan(55);
    for (const b of budgets) expect(b).toBeLessThanOrEqual(250);
    expect(budgets.slice(0, -1).every((b) => b === 250)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(29_500);
    expect(elapsed).toBeLessThanOrEqual(30_000);
  });

  it('re-probes stale snapshots until the handle timeout and reads the element once a tick lands (review follow-up)', async () => {
    // Stale = the screen is busy (animating spinner). That is normal, so —
    // like find()/waitFor — keep re-probing for the handle timeout, not the
    // short fault window; the element IS there and gets read between frames.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> =>
      ++calls < 12
        ? { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Spinner'), 10_000);
    let elapsed = -1;
    expect(await withFakeClock(10_000, async () => {
      const start = Date.now();
      const result = await handle.isVisible();
      elapsed = Date.now() - start;
      return result;
    })).toBe(true);
    expect(calls).toBe(12);
    // 11 retry gaps of the action backoff (0, 20, 100, 100, then 500 ms):
    // well past the 2s fault window, well short of the timeout.
    expect(elapsed).toBe(3720);
  });

  it('throws a descriptive error — never a silent answer — when the hierarchy never settles (review follow-up)', async () => {
    // A silent "hidden" would take the ready branch on exactly the screen that
    // produces stale snapshots. Fail loudly, with what happened and guidance,
    // and without the raw agent string as the headline.
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null',
    }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Spinner'), 5000);
    const err = await withFakeClock(10_000, () => handle.isHidden()).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Could not read the state of .*Spinner/);
    // Reports what happened (reads + elapsed), not a budget: reads on the
    // action backoff (0, 0, 20, 120, 220, then every 500ms to 4720, and the
    // last capped at the deadline, 5000ms); after that no read fits.
    expect(err.message).toMatch(/kept changing \(stale snapshot\) across 15 reads over 5000ms/);
    expect(err.message).toMatch(/not\.toBeVisible\(\) or waitFor\(\)/);
    expect(findElements).toHaveBeenCalledTimes(15);
  });

  it('gives a short handle timeout its second tick, like find() (review follow-up)', async () => {
    // timeout: 400 — one stale read at 0ms must not hard-fail the probe; the
    // find()-backed path on main got a second tick at 250ms and usually
    // answered. Every read carries min(250ms, time left) — a 1ms floor is
    // fine, the daemon's headroom bounds the dump — so no minimum budget
    // gate can eat the retry.
    const budgets: number[] = [];
    let calls = 0;
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      return ++calls === 1
        ? { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(5000, () => new ElementHandle(client, _text('X'), 400).isVisible())).toBe(true);
    // The re-read comes at once (the action backoff starts at 0 ms), so it
    // still has a whole read budget.
    expect(budgets).toEqual([250, 250]);
  });

  it('a momentary agent command timeout between a stale tick and a good read is ridden out (review follow-up)', async () => {
    // "Agent command timed out" is in the worker's recoverable-infrastructure
    // patterns: thrown from a probe, it tears down and recovers the session.
    // A single one is a blip like any other fault and is retried.
    const budgets: number[] = [];
    let calls = 0;
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      calls++;
      if (calls === 1) return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
      if (calls === 2) return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 1000ms' };
      return makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('X'), 30_000).isVisible())).toBe(true);
    expect(calls).toBe(3);
    expect(budgets).toEqual([250, 250, 250]);
  });

  it('a stale read followed by persistent agent command timeouts surfaces the timeout at the handle deadline, not a stall error (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [],
      errorMessage: ++calls === 1 ? 'Element is stale (UI changed): null' : 'Agent command timed out after 1000ms',
    }));
    const client = makeMockClient({ findElements });
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await new ElementHandle(client, _text('X'), 30_000).isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/Agent command timed out/);
    // A slow agent gets the handle deadline (like an action), then the real
    // error — not "Could not read the state" — so session recovery matches.
    expect(elapsed).toBeGreaterThanOrEqual(29_500);
    expect(elapsed).toBeLessThanOrEqual(30_000);
  });

  it('a fault that is slow to fail is not re-read once the fault window has less than a poll gap left (review follow-up)', async () => {
    // Every read takes 1.5s to fail (a socket that is slow to refuse). The
    // window, not the handle timeout, decides whether another read is issued.
    const budgets: number[] = [];
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      await new Promise((r) => setTimeout(r, 1500));
      return { requestId: '1', elements: [], errorMessage: 'Not connected to agent' };
    });
    const client = makeMockClient({ findElements });
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await new ElementHandle(client, _text('X'), 30_000).isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/Not connected to agent/);
    // Fault at 1500ms opens a window to 3500ms; re-reads at once (fails at
    // 3000) and 20ms later (fails at ~4520; 480ms was left when it was
    // issued); then less than a read's budget is left, so it is thrown.
    expect(budgets).toEqual([250, 250, 250]);
    expect(elapsed).toBeGreaterThanOrEqual(4520);
    expect(elapsed).toBeLessThan(4600);
  });

  it('bounds the reads a filter({ has }) chain issues by the same budget (review follow-up)', async () => {
    // The re-timed clone carries the budget into every read the chain issues
    // in sequence — here the parent query and the `has` child query — so an
    // operand's or the handle's own long timeout never leaks into a re-read.
    const reads: Array<{ sel: string; budget: number }> = [];
    let calls = 0;
    const findElements = vi.fn(async (sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      reads.push({ sel: JSON.stringify(sel), budget: budget! });
      calls++;
      // Parent reads succeed; the child read is stale so the probe re-reads.
      if (calls % 2 === 1) return makeFindElementsResponse([makeElementInfo({ elementId: 'card', visible: true })]);
      return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
    });
    const client = makeMockClient({ findElements });
    const child = new ElementHandle(client, _text('Sale'), 30_000);
    const handle = new ElementHandle(client, _role('listitem'), 3000).filter({ has: child });
    await expect(withFakeClock(10_000, () => handle.isVisible())).rejects.toThrow(/Could not read the state of/);
    // Each tick issues parent then child; both carry that tick's budget.
    expect(reads.length % 2).toBe(0);
    for (let i = 0; i < reads.length; i += 2) {
      expect(reads[i + 1].budget).toBe(reads[i].budget);
      expect(reads[i].budget).toBeLessThanOrEqual(250);
      expect(reads[i].budget).toBeGreaterThanOrEqual(1);
    }
    expect(reads[0].budget).toBe(250);
  });

  it('explains a single stale read that left no room for another as the read using the budget — not as a too-short timeout (review follow-up)', async () => {
    // A 5000ms handle whose one read took 4900ms: the message must not say
    // "timeout is 5000ms, so it was not retried" (reads as "raise it").
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      await new Promise((r) => setTimeout(r, 4900));
      return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
    });
    const client = makeMockClient({ findElements });
    const err = await withFakeClock(10_000, () => new ElementHandle(client, _text('X'), 5000).isVisible()).catch((e) => e);
    expect(err.message).toMatch(
      /a single read returned a stale snapshot .*; it took 4900ms, and the 100ms left of the 5000ms timeout is not enough for another read \(a re-read needs at least 250ms\)/,
    );
    expect(err.message).not.toMatch(/so it was not retried/);
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('applies the read budget on modified handles too, so .first()/.nth()/.filter() probes cannot overrun the timeout (review follow-up)', async () => {
    // _resolveOne() → _resolveAll() reads with the handle's OWN timeout; on a
    // wedged agent that is timeout + headroom per read. The probe re-times the
    // tree per read, as _resolveForWaitTick does.
    const budgets: number[] = [];
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
    });
    const client = makeMockClient({ findElements });
    const base = new ElementHandle(client, _text('X'), 3000);
    for (const handle of [base.first(), base.nth(2), base.filter({ hasText: 'Y' })]) {
      budgets.length = 0;
      await expect(withFakeClock(5000, () => handle.isVisible())).rejects.toThrow(/Could not read the state of/);
      // One read budget per read (the last gets what is left: 1ms floor);
      // reads on the action backoff: 0, 0, 20, 120, 220, 720 … 2720, 3000 ms.
      expect(budgets.length).toBe(11);
      for (const b of budgets.slice(0, -1)) expect(b).toBe(250);
      expect(budgets.at(-1)!).toBeGreaterThanOrEqual(1);
    }
  });

  it('surfaces a fault that persists, after the short fault window — even if stale ticks preceded it (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [],
      errorMessage: ++calls <= 2 ? 'Element is stale (UI changed): null' : 'UiAutomation not connected',
    }));
    const client = makeMockClient({ findElements });
    let elapsed = -1;
    await expect(withFakeClock(60_000, async () => {
      const start = Date.now();
      try {
        return await new ElementHandle(client, _text('X'), 30_000).isVisible();
      } finally {
        elapsed = Date.now() - start;
      }
    })).rejects.toThrow(/findElements failed: UiAutomation not connected/);
    // Stale ticks (0.5s) + fault window (2s): nowhere near the 30s timeout.
    expect(elapsed).toBeLessThan(5000);
  });

  it('gives every momentary fault the same short grace, not just the first one (review follow-up)', async () => {
    // Fault, then stale churn past the first fault window, then ONE more blip,
    // then the element. The second blip must be retried (its window re-opens),
    // not thrown at once because the first window elapsed long ago.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      if (calls === 1 || calls === 12) return { requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' };
      if (calls < 12) return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
      return makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(60_000, () => new ElementHandle(client, _text('X'), 30_000).isVisible())).toBe(true);
    expect(calls).toBe(13);
  });

  it('issues every read with one poll interval of budget, so the call cannot overrun the handle timeout (review follow-up)', async () => {
    // The daemon's headroom bounds the dump, not this budget; a small budget
    // keeps a wedged agent from holding the call for timeout + headroom.
    const budgets: number[] = [];
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
    });
    const client = makeMockClient({ findElements });
    await expect(withFakeClock(5000, () => new ElementHandle(client, _text('X'), 3000).isVisible()))
      .rejects.toThrow(/kept changing/);
    expect(budgets.length).toBe(11);
    for (const b of budgets) expect(b).toBeLessThanOrEqual(250);
  });

  it('a later stale tick clears a momentary fault, so stale churn reports churn — not the recovered fault (review follow-up)', async () => {
    // Convention shared with _strictResolve/_waitForEnabled/waitFor: a
    // definitive agent answer drops the remembered fault. Otherwise a
    // long-gone "Not connected to agent" blip could trigger session-level
    // recovery for a device that was merely animating.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [],
      errorMessage: ++calls === 1 ? 'Not connected to agent' : 'Element is stale (UI changed): null',
    }));
    const client = makeMockClient({ findElements });
    const err = await withFakeClock(10_000, () => new ElementHandle(client, _text('X'), 5000).isVisible()).catch((e) => e);
    expect(err.message).toMatch(/Could not read the state of/);
    expect(err.message).not.toMatch(/Not connected to agent/);
    // The diagnostic counts stale reads as stale reads, and says a fault occurred.
    expect(err.message).toMatch(/across 14 reads over 5000ms \(plus 1 momentary agent fault that cleared\)/);
    expect(calls).toBe(15);
  });

  it('a handle from all() is a live nth(i) locator, so a check and the tap it guards describe the same element — whatever is at that index NOW (PILOT-346)', async () => {
    // The PILOT-346 scenario: rows = [A, B, C]; tapping rows[0] removes A and
    // the list shifts up. `if (await rows[1].isVisible()) await rows[1].tap()`
    // must check and tap the SAME element — the one now at index 1 (C) —
    // never check C and tap the captured B.
    let live = [
      makeElementInfo({ elementId: 'a', text: 'A', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
      makeElementInfo({ elementId: 'b', text: 'B', bounds: { left: 0, top: 10, right: 10, bottom: 20 } }),
      makeElementInfo({ elementId: 'c', text: 'C', bounds: { left: 0, top: 20, right: 10, bottom: 30 } }),
    ];
    const tap = vi.fn(async (_sel: unknown, _t: unknown, id?: string) => {
      live = live.filter((e) => e.elementId !== id); // the tapped row is removed
      return successResponse();
    });
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(live)), tap });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();
    expect(rows).toHaveLength(3);
    await rows[0].tap();
    expect(tap).toHaveBeenLastCalledWith(undefined, expect.any(Number), 'a');
    // Every reader and the action agree on the element now at index 1.
    expect(await rows[1].isVisible()).toBe(true);
    expect(await rows[1].isHidden()).toBe(false);
    expect((await rows[1].find()).text).toBe('C');
    expect(await rows[1].getText()).toBe('C');
    expect((await rows[1].boundingBox())?.y).toBe(20);
    await rows[1].tap();
    expect(tap).toHaveBeenLastCalledWith(undefined, expect.any(Number), 'c');
    // Nothing is at the captured last index any more.
    expect(await rows[2].count()).toBe(0);
    expect(await withFakeClock(5000, () => rows[2].exists())).toBe(false);
    expect(await withFakeClock(5000, () => rows[2].isVisible())).toBe(false);
  });

  it('filter() on a handle from all() narrows THAT row, like Playwright: row i if it matches, nothing otherwise (PILOT-346)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'a', text: 'Apple' }),
        makeElementInfo({ elementId: 'b', text: 'Banana — sold out' }),
      ])),
    });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();
    expect(await rows[1].filter({ hasText: 'sold out' }).count()).toBe(1);
    expect((await rows[1].filter({ hasText: 'sold out' }).find()).elementId).toBe('b');
    // Row 0 does not match: the filter yields nothing. It never re-indexes
    // over the filtered set (that would be `list.filter(…).nth(0)`).
    expect(await rows[0].filter({ hasText: 'sold out' }).count()).toBe(0);
    expect(await rows[0].filter({ hasNotText: 'sold out' }).count()).toBe(1);
  });

  it('and()/or() on a handle from all() take THAT row as the left operand (PILOT-346)', async () => {
    const rowsInfo = [
      makeElementInfo({ elementId: 'a', text: 'A', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
      makeElementInfo({ elementId: 'b', text: 'B', bounds: { left: 0, top: 10, right: 10, bottom: 20 } }),
    ];
    const client = makeMockClient({
      // getByRole("button") matches only B (identity = bounds + text; ids churn per read).
      findElements: vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('button') ? [{ ...rowsInfo[1], elementId: 'b2' }] : rowsInfo)),
    });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();
    const button = new ElementHandle(client, _role('button'), 5000);
    expect(await rows[0].and(button).count()).toBe(0); // row 0 is not a button
    expect(await rows[1].and(button).count()).toBe(1); // row 1 is
    expect(await rows[0].or(button).count()).toBe(2); // A, plus the button
    expect(await rows[1].or(button).count()).toBe(1); // B, de-duplicated
  });

  it('an all() handle is accepted as the OTHER operand too, and names that row (PILOT-346)', async () => {
    const rowsInfo = [
      makeElementInfo({ elementId: 'a', text: 'A', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
      makeElementInfo({ elementId: 'b', text: 'B', bounds: { left: 0, top: 10, right: 10, bottom: 20 } }),
    ];
    const client = makeMockClient({
      findElements: vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('button') ? [{ ...rowsInfo[1], elementId: 'b2' }] : rowsInfo)),
    });
    const list = new ElementHandle(client, _role('listitem'), 5000);
    const rows = await list.all();
    const button = new ElementHandle(client, _role('button'), 5000);
    expect(await button.and(rows[1]).count()).toBe(1);
    expect(await button.and(rows[0]).count()).toBe(0);
    expect(await button.or(rows[0]).count()).toBe(2);
    // As a `has` operand it is a plain locator like any other (its modifiers
    // are PILOT-361's concern) — no longer refused.
    expect(() => list.filter({ has: rows[0] })).not.toThrow();
  });

  it('works with timeout: 0 — one read on the daemon default deadline, no artificial 1ms budget (review follow-up)', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Absent'), 0);
    expect(await handle.isVisible()).toBe(false);
    expect(findElements).toHaveBeenCalledTimes(1);
    // 0 is passed through: the daemon treats it as "use the default deadline".
    expect(findElements).toHaveBeenCalledWith(expect.anything(), 0);
  });

  it('timeout: 0 is single-shot — an unreliable tick is not retried (review follow-up)', async () => {
    const stale = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null',
    }));
    await expect(new ElementHandle(makeMockClient({ findElements: stale }), _text('X'), 0).isVisible())
      .rejects.toThrow(/a single read returned a stale snapshot .*; timeout is 0 \(single-shot\), so it was not retried/);
    expect(stale).toHaveBeenCalledTimes(1);

    const fault = vi.fn(async (): Promise<FindElementsResponse> => ({
      requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
    }));
    await expect(new ElementHandle(makeMockClient({ findElements: fault }), _text('X'), 0).isVisible())
      .rejects.toThrow(/findElements failed/);
    expect(fault).toHaveBeenCalledTimes(1);
  });
});

describe('isHidden()', () => {
  it('is the opposite of isVisible for a found element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: false })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await handle.isHidden()).toBe(true);
    expect(await handle.isVisible()).toBe(false);
  });

  it('returns false for a visible element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: true })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await handle.isHidden()).toBe(false);
  });

  it('returns true immediately when the element is absent — no auto-wait, no throw', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Absent'), 20_000);
    const start = Date.now();
    expect(await handle.isHidden()).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(findElements).toHaveBeenCalledTimes(2); // one read + the confirming read
  });

  it('returns true for an absent element on a modified handle (.first())', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    expect(await new ElementHandle(client, _text('Absent'), 20_000).first().isHidden()).toBe(true);
  });

  it('still enforces strict mode on an ambiguous selector', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () =>
        makeFindElementsResponse([
          makeElementInfo({ elementId: 'a', visible: false }),
          makeElementInfo({ elementId: 'b', visible: false }),
        ])),
    });
    const err = await new ElementHandle(client, _text('Dup'), 5000).isHidden().catch((e) => e);
    expect(err).toBeInstanceOf(StrictModeViolationError);
  });

  it('does not report a momentary agent fault as hidden — retries and reads the state once it clears', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    expect(await withFakeClock(5000, () => new ElementHandle(client, _text('X'), 5000).isHidden())).toBe(false);
    expect(calls).toBe(2);
  });

  it('surfaces a persistent agent fault instead of returning true', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async (): Promise<FindElementsResponse> => ({
        requestId: '1', elements: [], errorMessage: 'UiAutomation not connected',
      })),
    });
    await expect(withFakeClock(5000, () => new ElementHandle(client, _text('X'), 600).isHidden()))
      .rejects.toThrow(/findElements failed: UiAutomation not connected/);
  });
});

describe('isEnabled()', () => {
  it('returns enabled state from found element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ enabled: false })])),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    expect(await handle.isEnabled()).toBe(false);
  });

  it('waits for the element and throws when it never appears (Playwright contract, unlike isVisible)', async () => {
    // A negative answer must describe a real element: absence is an error, not
    // "not enabled", or a broken screen would read as a disabled control.
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Absent'), 600);
    await expect(withFakeClock(5000, () => handle.isEnabled())).rejects.toThrow(/was not found after waiting 600ms/);
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// New Locator API tests (PILOT-13 through PILOT-17)
// ═══════════════════════════════════════════════════════════════════════

const threeItems: ElementInfo[] = [
  makeElementInfo({ elementId: 'el-1', text: 'Apple', resourceId: 'item_1', bounds: { left: 0, top: 0, right: 100, bottom: 50 } }),
  makeElementInfo({ elementId: 'el-2', text: 'Banana', resourceId: 'item_2', bounds: { left: 0, top: 50, right: 100, bottom: 100 } }),
  makeElementInfo({ elementId: 'el-3', text: 'Cherry', resourceId: 'item_3', bounds: { left: 0, top: 100, right: 100, bottom: 150 } }),
];

// ─── count() (PILOT-14) ───

describe('count()', () => {
  it('returns the number of matching elements', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.count()).toBe(3);
  });

  it('returns 0 when no elements match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.count()).toBe(0);
  });

  it('reads with the poll-tick budget, not the handle timeout — the read loop owns the deadline (review follow-up)', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('listitem'), 7000);
    await handle.count();
    expect(findElements).toHaveBeenCalledWith(handle._selector, 250);
  });

  it('refuses a non-integer nth() index up front', () => {
    const handle = new ElementHandle(makeMockClient(), _role('listitem'), 5000);
    expect(() => handle.nth(1.5)).toThrow(/nth\(\) requires an integer index, got 1.5/);
    expect(() => handle.nth(NaN)).toThrow(/requires an integer index/);
    expect(() => handle.nth(1)).not.toThrow();
    expect(() => handle.nth(-1)).not.toThrow();
  });

  it('honours the positional index, like exists() and toHaveCount() (Playwright: first().count() is 1)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.first().count()).toBe(1);
    expect(await handle.nth(2).count()).toBe(1);
    expect(await handle.last().count()).toBe(1);
    expect(await handle.nth(3).count()).toBe(0);
  });

  it('on a handle from all() answers live by index — 1 while the row exists, 0 once the list has shrunk', async () => {
    let live = threeItems;
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(live)),
    });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();
    expect(rows).toHaveLength(3);
    expect(await rows[2].count()).toBe(1);
    live = threeItems.slice(0, 2);
    expect(await rows[2].count()).toBe(0);
    expect(await rows[0].count()).toBe(1);
  });
});

// ─── all() (PILOT-13) ───

describe('all()', () => {
  it('returns an array of ElementHandles for each match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const items = await handle.all();
    expect(items).toHaveLength(3);
    items.forEach((item) => {
      expect(item).toBeInstanceOf(ElementHandle);
      expect(item._client).toBe(client);
      expect(item._timeoutMs).toBe(5000);
    });
  });

  it('returns empty array when no elements match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const items = await handle.all();
    expect(items).toEqual([]);
  });

  it('honours the positional index, like count() (Playwright: first().all() has one handle)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const first = await handle.first().all();
    expect(first).toHaveLength(1);
    expect(await first[0].getText()).toBe('Apple');
    // The one handle is the live positional locator itself: all() on it
    // yields one handle for the same element (as WebViewLocator does).
    const again = await first[0].all();
    expect(again).toHaveLength(1);
    expect(await again[0].getText()).toBe('Apple');
    const last = await handle.last().all();
    expect(last).toHaveLength(1);
    expect(await last[0].getText()).toBe('Cherry');
    expect(await handle.nth(5).all()).toEqual([]);
  });

  it('a handle from last()/nth(k).all() is the live positional locator — it names whatever is last/kth NOW (PILOT-346)', async () => {
    let live = threeItems;
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(live)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const [last] = await handle.last().all();
    const [second] = await handle.nth(1).all();
    expect(await last.getText()).toBe('Cherry');
    expect(await second.getText()).toBe('Banana');
    live = threeItems.slice(0, 2); // Cherry gone
    expect(await last.getText()).toBe('Banana'); // last() is live
    expect(await second.getText()).toBe('Banana');
    expect(await last.count()).toBe(1);
    expect(await last.exists()).toBe(true);
    live = threeItems.slice(0, 1); // Banana gone too
    expect(await second.count()).toBe(0);
    expect(await withFakeClock(5000, () => second.exists())).toBe(false);
  });

  it('indexes the collapsed match set, so rows[i] and nth(i) agree on platforms that report an element twice (iOS)', async () => {
    // iOS renders a React Native <Text testID> as a parent StaticText plus an
    // inner child with identical text and bounds; the collapser keeps the first.
    const dup = (id: string, text: string, top: number) =>
      makeElementInfo({ elementId: id, text, bounds: { left: 0, top, right: 100, bottom: top + 20 } });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        dup('a', 'Apple', 0), dup('a-inner', 'Apple', 0), dup('b', 'Banana', 20), dup('b-inner', 'Banana', 20),
      ])),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const rows = await handle.all();
    expect(rows).toHaveLength(2);
    expect(await handle.count()).toBe(2);
    expect((await rows[1].find()).elementId).toBe('b');
    expect((await handle.nth(1).find()).elementId).toBe('b');
  });

  it('returned handles resolve to the correct element via nth index', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse(threeItems));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const items = await handle.all();

    // Each handle's find() should resolve to the correct element by index
    const second = await items[1].find();
    expect(second.text).toBe('Banana');
  });

  it('positional narrowing on a handle from all() composes instead of re-indexing the original set, like WebViewLocator (PILOT-346)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const items = await handle.all();

    // rows[i] is one element: first()/last()/nth(0)/nth(-1) of it are itself …
    expect(await items[2].first().getText()).toBe('Cherry');
    expect(await items[2].last().getText()).toBe('Cherry');
    expect(await items[0].nth(0).getText()).toBe('Apple');
    expect(await items[0].nth(-1).getText()).toBe('Apple');
    // … and there is no second element in it.
    expect(await items[1].nth(1).count()).toBe(0);
    expect(await items[1].nth(-2).count()).toBe(0);
    expect(await items[1].nth(1).first().count()).toBe(0);
    expect(await items[1].nth(1).all()).toEqual([]);
  });
});

// ─── first(), last(), nth() (PILOT-15) ───

describe('first()', () => {
  it('returns a new ElementHandle (lazy — does not resolve)', () => {
    const client = makeMockClient();
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const first = handle.first();
    expect(first).toBeInstanceOf(ElementHandle);
    expect(first).not.toBe(handle);
    expect(first._selector).toBe(handle._selector);
    // findElements should not have been called yet
    expect(client.findElements).not.toHaveBeenCalled();
  });

  it('find() resolves to the first matching element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const result = await handle.first().find();
    expect(result.text).toBe('Apple');
  });

  it('exists() returns true when at least one element matches', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.first().exists()).toBe(true);
  });

  it('exists() returns false when no elements match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.first().exists()).toBe(false);
  });
});

describe('last()', () => {
  it('find() resolves to the last matching element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const result = await handle.last().find();
    expect(result.text).toBe('Cherry');
  });

  it('throws when no elements match', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    // find() now waits on modified handles too (review follow-up). With no
    // match at all the error carries no positional detail: `nth(-1)` is an
    // index the user never wrote and "found 0" adds nothing to "not found".
    const handle = new ElementHandle(client, _role('listitem'), 300);
    const err = await withFakeClock(5000, () => handle.last().find()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 300ms\. To find a locator that matches, pick the element in UI mode/);
  });
});

describe('nth()', () => {
  it('find() resolves to the element at the given index', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const result = await handle.nth(1).find();
    expect(result.text).toBe('Banana');
  });

  it('supports negative indices (counting from end)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const result = await handle.nth(-2).find();
    expect(result.text).toBe('Banana');
  });

  it('throws when index is out of bounds', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 300);
    await expect(withFakeClock(5000, () => handle.nth(5).find()))
      .rejects.toThrow(/nth\(5\): expected at least 6 element\(s\), but found 3/);
  });

  it('throws when negative index is out of bounds', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 300);
    await expect(withFakeClock(5000, () => handle.nth(-4).find())).rejects.toThrow(/nth\(-4\)/);
  });

  it('keeps the last confirmed element count through stale ticks, and refreshes it on the next counted tick (review follow-up)', async () => {
    // Tick 1: three items (nth(5) misses "found 3"); tick 2 stale (carries no
    // count — must not discard the diagnostic); tick 3: two items. The
    // deadline error quotes the most recent COUNTED tick.
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> => {
      calls++;
      if (calls === 1) return makeFindElementsResponse(threeItems);
      if (calls === 2) return { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' };
      return makeFindElementsResponse(threeItems.slice(0, 2));
    });
    const client = makeMockClient({ findElements });
    const err = await withFakeClock(5000, () => new ElementHandle(client, _role('listitem'), 600).nth(5).find()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 600ms \(nth\(5\): expected at least 6 element\(s\), but found 2\)/);

    // Stale for the rest of the wait: the tick-1 count is the best information there is.
    calls = 0;
    const staleAfterFirst = vi.fn(async (): Promise<FindElementsResponse> =>
      ++calls === 1
        ? makeFindElementsResponse(threeItems)
        : { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' });
    const err2 = await withFakeClock(5000, () =>
      new ElementHandle(makeMockClient({ findElements: staleAfterFirst }), _role('listitem'), 600).nth(5).find()).catch((e) => e);
    expect(err2.message).toMatch(/was not found after waiting 600ms \(nth\(5\): .*found 3\)/);
  });

  it('timeout: 0 keeps the positional diagnostic on the single-shot error (review follow-up)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(threeItems)) });
    await expect(new ElementHandle(client, _role('listitem'), 0).nth(5).find())
      .rejects.toThrow(/^Element not found: .*\(nth\(5\): expected at least 6 element\(s\), but found 3\)/);
  });

  it('nth(5).tap() on an EMPTY list keeps the positional detail — nothing else in the error names the index (review follow-up)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
      tap: vi.fn(async () => successResponse()),
    });
    const err = await withFakeClock(5000, () => new ElementHandle(client, _role('listitem'), 600).nth(5).tap()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 600ms \(nth\(5\): expected at least 6 element\(s\), but found 0\)\. It may be off-screen in a scrollable list/);
  });

  it('first().tap() with nothing matching carries no positional detail — the index was never the user\'s (review follow-up)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
      tap: vi.fn(async () => successResponse()),
    });
    const err = await withFakeClock(5000, () => new ElementHandle(client, _role('button'), 600).first().tap()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 600ms\. It may be off-screen in a scrollable list/);
  });

  it('tap() on an out-of-range nth handle names the index and the count in the deadline error, like find() (review follow-up)', async () => {
    // _waitForEnabled (tap/longPress/doubleTap/setChecked) used to lose the
    // positional diagnostic that _strictResolve (type/find) keeps, so
    // nth(5).tap() read as a plain "not found" while nth(5).type() explained.
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      tap: vi.fn(async () => successResponse()),
    });
    const handle = new ElementHandle(client, _role('listitem'), 600);
    await expect(withFakeClock(5000, () => handle.nth(5).tap()))
      .rejects.toThrow(/was not found after waiting 600ms \(nth\(5\): expected at least 6 element\(s\), but found 3\)/);
  });

  it('tap() keeps the last confirmed positional count through stale ticks, like find() (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async (): Promise<FindElementsResponse> =>
      ++calls === 1
        ? makeFindElementsResponse(threeItems)
        : { requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed): null' });
    const client = makeMockClient({ findElements, tap: vi.fn(async () => successResponse()) });
    const err = await withFakeClock(5000, () => new ElementHandle(client, _role('listitem'), 600).nth(5).tap()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 600ms \(nth\(5\): .*found 3\)/);
  });

  it('bounds each poll tick of find()/tap() on a modified handle so the wait cannot overrun its deadline (review follow-up)', async () => {
    // _strictResolve/_waitForEnabled read modified handles through
    // _resolveOne(), which used the handle's OWN timeout per read (and an
    // and/or operand's own, often 30s, one): a tick issued late in the wait
    // could run a whole extra timeout (+ headroom per read of the chain on a
    // wedged agent). Each tick now carries the same 250ms budget as an
    // unmodified read; the daemon's headroom bounds the dump.
    const budgets: number[] = [];
    const findElements = vi.fn(async (_sel: unknown, budget?: number): Promise<FindElementsResponse> => {
      budgets.push(budget!);
      return makeFindElementsResponse([]);
    });
    const client = makeMockClient({ findElements, tap: vi.fn(async () => successResponse()) });
    const operand = new ElementHandle(client, _role('button'), 30_000);
    const handle = new ElementHandle(client, _text('X'), 2000);
    for (const run of [
      () => handle.first().find(),
      () => handle.nth(1).tap(),
      () => handle.and(operand).find(),
      () => handle.or(operand).tap(),
    ]) {
      budgets.length = 0;
      let elapsed = -1;
      await expect(withFakeClock(10_000, async () => {
        const start = Date.now();
        try {
          return await run();
        } finally {
          elapsed = Date.now() - start;
        }
      })).rejects.toThrow(/was not found after waiting 2000ms/);
      expect(budgets.length).toBeGreaterThan(1);
      for (const b of budgets) expect(b).toBeLessThanOrEqual(250);
      expect(elapsed).toBeLessThanOrEqual(2250);
    }
  });

  it('tap() on nth handle uses resolved element selector', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      tap,
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    await handle.nth(1).tap();
    // Banana is elementId 'el-2'; a positional handle dispatches by the exact
    // resolved element's cached id (selector arg undefined), so the agent acts
    // on that element rather than re-finding by selector.
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'el-2');
  });

  it('longPress() on nth handle targets the resolved element by id', async () => {
    const longPress = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      longPress,
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    await handle.nth(2).longPress(500);
    expect(longPress).toHaveBeenCalledWith(undefined, 500, expect.any(Number), 'el-3');
  });

  it('type() on nth handle targets the resolved element by id', async () => {
    const typeText = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      typeText,
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    await handle.nth(0).type('hello');
    expect(typeText).toHaveBeenCalledWith(undefined, 'hello', expect.any(Number), expect.any(Number), 'el-1');
  });
});

// ─── Positional actions on elements sharing an a11y property ───
//
// A positional handle resolves to a SPECIFIC element, then dispatches the
// action by that element's agent-cached id — so the action lands on it even
// when its only identifying property (resourceId → contentDescription → text)
// is shared by an EARLIER match (which a bare selector would hit first). This
// holds for gesture AND non-gesture actions alike.
describe('positional actions on shared-property matches', () => {
  // Two delete buttons, each contentDesc "bin", no testID — the reported case.
  const twoBins = [
    makeElementInfo({ elementId: 'bin-0', contentDescription: 'bin', text: '' }),
    makeElementInfo({ elementId: 'bin-1', contentDescription: 'bin', text: '' }),
  ];

  it('last().tap() targets the second bin by its cached id, not the first match', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      tap,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.last().tap();
    // Dispatched by elementId 'bin-1' with no selector — NOT contentDesc("bin")
    // (which the agent would act on by first match = the first bin).
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'bin-1');
  });

  it('first().tap() targets the first bin by its cached id', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      tap,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.first().tap();
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'bin-0');
  });

  it('last().longPress() targets the second bin by id', async () => {
    const longPress = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      longPress,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.last().longPress(400);
    expect(longPress).toHaveBeenCalledWith(undefined, 400, expect.any(Number), 'bin-1');
  });

  it('resolves the match set once (auto-wait reused, no redundant query) on a positional tap', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse(twoBins));
    const client = makeMockClient({ findElements, tap: vi.fn(async () => successResponse()) });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.last().tap();
    // The auto-wait resolves the element (with its id); addressing by id needs
    // no further query (one findElements, not two).
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('type() on a shared-property positional handle now targets the resolved element by id', async () => {
    const typeText = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      typeText,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    // Non-gesture actions work too now (no error): dispatched by id 'bin-1'.
    await handle.last().type('x');
    expect(typeText).toHaveBeenCalledWith(undefined, 'x', expect.any(Number), expect.any(Number), 'bin-1');
  });

  it('re-resolves to a fresh id and retries when the cached id goes stale', async () => {
    let tapCalls = 0;
    const tap = vi.fn(async () => {
      tapCalls += 1;
      // First dispatch: the cached id was invalidated (e.g. by an intervening
      // snapshot) between resolve and act. Second dispatch (fresh id): success.
      return tapCalls === 1
        ? failureResponse("Element 'bin-1' not found. It may have gone stale.")
        : successResponse();
    });
    const findElements = vi.fn(async () => makeFindElementsResponse(twoBins));
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.last().tap();
    expect(tap).toHaveBeenCalledTimes(2);
    // The retry re-runs .last() against a fresh resolve → still id 'bin-1'.
    expect(tap).toHaveBeenNthCalledWith(2, undefined, expect.any(Number), 'bin-1');
  });

  it('a stale retry gets what is left of the budget, not the full budget again (PILOT-223)', async () => {
    // The iOS agent can spend a dispatch's whole budget waiting out a cover
    // and then report the target gone ("stale"). The retry must be bounded by
    // the action's original deadline, or one tap could run ~4x its timeout.
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const budgets: number[] = [];
      const tap = vi.fn(async (_sel: unknown, timeoutMs?: number) => {
        budgets.push(timeoutMs ?? -1);
        if (budgets.length === 1) {
          now += 3000; // the agent waited 3 s on a cover, then the target went
          return failureResponse("Element 'bin-1' not found. It may have gone stale.");
        }
        return successResponse();
      });
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
        tap,
      });
      const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
      await handle.last().tap();
      expect(budgets).toHaveLength(2);
      expect(budgets[0]).toBe(5000);
      expect(budgets[1]).toBe(2000);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('does not treat a covered-element failure as stale, even when the cover says "stale" (PILOT-223)', async () => {
    const tap = vi.fn(async () => ({
      ...failureResponse('Element is covered by button "Stale data", so a touch would land on it instead'),
      errorType: 'ELEMENT_COVERED',
    }));
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      tap,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await expect(handle.last().tap()).rejects.toThrow(/covered by button "Stale data"/);
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('retries on the Android StaleObjectException wording too', async () => {
    let tapCalls = 0;
    const tap = vi.fn(async () => {
      tapCalls += 1;
      // Android wraps a live StaleObjectException as "Element is stale
      // (UI changed): …" — distinct from the "gone stale" cache-miss message.
      return tapCalls === 1
        ? failureResponse('Element is stale (UI changed): StaleObjectException')
        : successResponse();
    });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      tap,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await handle.last().tap();
    expect(tap).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry a normal action failure', async () => {
    const tap = vi.fn(async () => failureResponse('Tap target not found'));
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(twoBins)),
      tap,
    });
    const handle = new ElementHandle(client, _contentDesc('bin'), 5000);
    await expect(handle.last().tap()).rejects.toThrow('Tap target not found');
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('a stale retry on a handle from all() re-resolves live by index for a fresh id', async () => {
    let tapCalls = 0;
    const tap = vi.fn(async () =>
      (tapCalls += 1) === 1 ? failureResponse('Element is stale (UI changed)') : successResponse(),
    );
    // Every read mints fresh ids, as the agents do. Read 1 is all()'s, read 2
    // the tap's own enabled-wait (a live locator never reuses all()'s read),
    // read 3 the re-resolve after the stale dispatch.
    let findCalls = 0;
    const findElements = vi.fn(async () => {
      findCalls += 1;
      return makeFindElementsResponse([
        makeElementInfo({ elementId: `r${findCalls}-0`, contentDescription: 'bin' }),
        makeElementInfo({ elementId: `r${findCalls}-1`, contentDescription: 'bin' }),
      ]);
    });
    const client = makeMockClient({ findElements, tap });
    const items = await new ElementHandle(client, _contentDesc('bin'), 5000).all();
    await items[1].tap();
    expect(findCalls).toBe(3);
    expect(tap).toHaveBeenNthCalledWith(1, undefined, expect.any(Number), 'r2-1');
    expect(tap).toHaveBeenNthCalledWith(2, undefined, expect.any(Number), 'r3-1');
  });

  it('a device read that fails inside the enabled-wait of an all() handle surfaces the agent error, not "is disabled" (review follow-up)', async () => {
    let findCalls = 0;
    const findElements = vi.fn(async () => {
      findCalls += 1;
      if (findCalls > 1) throw new Error('findElements failed: UiAutomation not connected');
      return makeFindElementsResponse([makeElementInfo({ elementId: 'e0', enabled: false }), makeElementInfo({ elementId: 'e1', enabled: false })]);
    });
    const client = makeMockClient({ findElements, tap: vi.fn(async () => successResponse()) });
    const items = await new ElementHandle(client, _role('listitem'), 1000).all();
    await expect(withFakeClock(5000, () => items[1].tap())).rejects.toThrow(/UiAutomation not connected/);
  });

  it('after the list shrank, an action on an all() handle reports the row gone in the element\'s terms, and a reader WAITS with device reads and fails descriptively (review follow-up)', async () => {
    let tapCalls = 0;
    const tap = vi.fn(async () =>
      (tapCalls += 1) === 1 ? failureResponse('Element is stale (UI changed)') : successResponse(),
    );
    let findCalls = 0;
    const findElements = vi.fn(async () => {
      findCalls += 1;
      // Reads 1-2 (all(), the tap's enabled-wait) see 3 rows; the list then
      // shrinks to 1 before the stale retry's re-resolve.
      const n = findCalls <= 2 ? 3 : 1;
      return makeFindElementsResponse(Array.from({ length: n }, (_, i) => makeElementInfo({ elementId: `r${findCalls}-${i}`, text: `row ${i}` })));
    });
    const client = makeMockClient({ findElements, tap });
    const items = await new ElementHandle(client, _role('listitem'), 1000).all();
    // The stale retry re-resolves against a 1-row list; rows[2] can no longer
    // be satisfied. The tap reports that in the element's terms, not as a raw
    // internal nth() error.
    await expect(items[2].tap()).rejects.toThrow(/Element getByRole\("listitem"\) changed while being acted on and could not be found again: nth\(2\)/);
    const before = findCalls;
    const err = await withFakeClock(5000, () => items[2].find()).catch((e) => e);
    expect(err.message).toMatch(/was not found after waiting 1000ms \(nth\(2\): expected at least 3 element\(s\), but found 1\)$/);
    // Each tick read the device.
    expect(findCalls).toBeGreaterThan(before + 1);
  });

  it('a stale retry re-resolves live, and so does every later reader on the handle (PILOT-346)', async () => {
    let tapCalls = 0;
    const tap = vi.fn(async () =>
      (tapCalls += 1) === 1 ? failureResponse('Element is stale (UI changed)') : successResponse(),
    );
    let findCalls = 0;
    const findElements = vi.fn(async () => {
      findCalls += 1;
      // Reads 1-2: all() and the tap's enabled-wait (the first dispatch uses
      // read 2's id, which goes stale); read 3 onwards: fresh ids.
      const tag = findCalls <= 2 ? 'stale' : 'fresh';
      return makeFindElementsResponse([
        makeElementInfo({ elementId: `${tag}-0`, text: `${tag} zero` }),
        makeElementInfo({ elementId: `${tag}-1`, text: `${tag} one` }),
      ]);
    });
    const client = makeMockClient({ findElements, tap });
    const items = await new ElementHandle(client, _role('listitem'), 5000).all();
    await items[1].tap();
    expect(findCalls).toBe(3);
    expect(tap).toHaveBeenNthCalledWith(1, undefined, expect.any(Number), 'stale-1');
    expect(tap).toHaveBeenNthCalledWith(2, undefined, expect.any(Number), 'fresh-1');
    // A reader is one more live read — nothing is cached on the handle.
    expect((await items[1].find()).elementId).toBe('fresh-1');
    expect(findCalls).toBe(4);
    // A plain nth(1) locator: narrowing it further composes (see all()).
    expect((await items[1].first().find()).elementId).toBe('fresh-1');
  });
});

// ─── allTextContents() (PILOT-346) ───

describe('allTextContents()', () => {
  it('returns every match\'s text in order from ONE hierarchy read', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse(threeItems));
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await handle.allTextContents()).toEqual(['Apple', 'Banana', 'Cherry']);
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('is [] for no match — no wait, no throw — and is exempt from strict mode', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await handle.allTextContents()).toEqual([]);
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('honours every modifier, like count(): filters, the positional index and what is chained after it', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(threeItems)) });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    expect(await handle.filter({ hasNotText: 'Banana' }).allTextContents()).toEqual(['Apple', 'Cherry']);
    expect(await handle.last().allTextContents()).toEqual(['Cherry']);
    expect(await handle.nth(1).filter({ hasText: 'Banana' }).allTextContents()).toEqual(['Banana']);
    expect(await handle.nth(1).filter({ hasText: 'Apple' }).allTextContents()).toEqual([]);
    expect(await handle.first().nth(1).allTextContents()).toEqual([]);
  });

  it('collapses accessibility-tree duplicates like count() and all() do', async () => {
    const dup = (id: string, text: string, top: number) =>
      makeElementInfo({ elementId: id, text, bounds: { left: 0, top, right: 100, bottom: top + 20 } });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([dup('a', 'Apple', 0), dup('a2', 'Apple', 0), dup('b', 'Banana', 20)])),
    });
    expect(await new ElementHandle(client, _role('listitem'), 5000).allTextContents()).toEqual(['Apple', 'Banana']);
  });

  it('surfaces a daemon-level failure instead of reporting an empty list', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' })),
    });
    await expect(new ElementHandle(client, _role('listitem'), 5000).allTextContents())
      .rejects.toThrow('findElements failed: UiAutomation not connected');
  });
});

// ─── One-shot readers ride out a stale snapshot (review follow-up) ───

describe('count()/all()/allTextContents() re-read a stale snapshot until it settles', () => {
  const stale = (): FindElementsResponse => ({ requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed) mid-query' });

  it('a mid-render read is re-read, then answered — none of the three throws on one stale tick', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => (++calls % 2 === 1 ? stale() : makeFindElementsResponse(threeItems)));
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await withFakeClock(5000, () => handle.count())).toBe(3);
    expect(await withFakeClock(5000, () => handle.allTextContents())).toEqual(['Apple', 'Banana', 'Cherry']);
    expect((await withFakeClock(5000, () => handle.all())).length).toBe(3);
    expect(calls).toBe(6); // stale + settled, three times
  });

  it('every re-read carries the poll-tick budget, not the handle timeout; timeout 0 reads once on the daemon default (review follow-up)', async () => {
    const budgets: number[] = [];
    let calls = 0;
    const findElements = vi.fn(async (_sel: unknown, budget?: number) => {
      budgets.push(budget!);
      return ++calls < 3 ? stale() : makeFindElementsResponse(threeItems);
    });
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 30_000);
    expect(await withFakeClock(5000, () => handle.count())).toBe(3);
    expect(budgets).toEqual([250, 250, 250]);
    // A has-filter chained after the index reads its children within the same budget.
    budgets.length = 0;
    calls = 0;
    const has = new ElementHandle(makeMockClient({ findElements }), _role('button'), 30_000);
    await withFakeClock(5000, () => handle.nth(1).filter({ has }).count());
    for (const b of budgets) expect(b).toBe(250);
    budgets.length = 0;
    await new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 0).count();
    expect(budgets).toEqual([0]);
  });

  it('a slow-but-alive agent (command timeout on a 250 ms read) is re-read to the deadline, not failed on the first tick (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new Error('findElements failed: Agent command timed out after 5250ms');
      return makeFindElementsResponse(threeItems);
    });
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await withFakeClock(5000, () => handle.allTextContents())).toEqual(['Apple', 'Banana', 'Cherry']);
    expect(calls).toBe(3);
    const wedged = makeMockClient({ findElements: vi.fn(async () => { throw new Error('findElements failed: Agent command timed out after 5250ms'); }) });
    await expect(withFakeClock(5000, () => new ElementHandle(wedged, _role('listitem'), 1000).count()))
      .rejects.toThrow(/Agent command timed out/);
  });

  it('a genuinely empty screen is still answered at once — no waiting for the element', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await handle.count()).toBe(0);
    expect(await handle.allTextContents()).toEqual([]);
    expect(findElements).toHaveBeenCalledTimes(2);
  });

  it('a screen that never settles surfaces the stale error at the handle timeout; timeout 0 is single-shot; other faults propagate at once', async () => {
    const neverSettles = makeMockClient({ findElements: vi.fn(async () => stale()) });
    await expect(withFakeClock(5000, () => new ElementHandle(neverSettles, _role('listitem'), 1000).count()))
      .rejects.toThrow(/is stale \(UI changed\)/);
    expect(neverSettles.findElements).toHaveBeenCalledTimes(7); // 0, 0, 20, 120, 220, 720, 1000 ms
    const singleShot = makeMockClient({ findElements: vi.fn(async () => stale()) });
    await expect(new ElementHandle(singleShot, _role('listitem'), 0).allTextContents()).rejects.toThrow(/is stale/);
    expect(singleShot.findElements).toHaveBeenCalledTimes(1);
    // A momentary agent command failure is re-read within the probes' 2 s
    // grace window and then surfaced — not hidden for the whole timeout.
    const faulting = makeMockClient({ findElements: vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' })) });
    await expect(withFakeClock(10_000, () => new ElementHandle(faulting, _role('listitem'), 5000).all())).rejects.toThrow(/UiAutomation not connected/);
    // Reads at 0, 0, 20, 120, 220, 720, 1220, 1720 and 2220 ms: the first one
    // past the 2 s window surfaces the fault.
    expect(faulting.findElements).toHaveBeenCalledTimes(9);
    // A fatal error (a user stop) propagates at once.
    const aborted = makeMockClient({ findElements: vi.fn(async () => { throw new TestAbortedError('stopped'); }) });
    await expect(new ElementHandle(aborted, _role('listitem'), 5000).count()).rejects.toThrow(/stopped/);
    expect(aborted.findElements).toHaveBeenCalledTimes(1);
  });

  it('a momentary "findElements failed" fault during churn is re-read and then answered, like exists() (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls === 1 ? { requestId: '1', elements: [], errorMessage: 'node detached mid-dump' } : makeFindElementsResponse(threeItems));
    const handle = new ElementHandle(makeMockClient({ findElements }), _role('listitem'), 5000);
    expect(await withFakeClock(5000, () => handle.count())).toBe(3);
    expect(calls).toBe(2);
  });
});

// ─── filter({ hasText }) skips a text field's typed value (PILOT-1404) ───

describe("filter({ hasText }) on an Android text field", () => {
  const fieldAndRow = () => new ElementHandle(makeMockClient({
    findElements: vi.fn(async () => makeFindElementsResponse([
      makeElementInfo({ elementId: 'f', className: 'android.widget.EditText', text: 'Apollo 11', hint: 'Search', bounds: { left: 0, top: 0, right: 100, bottom: 50 } }),
      makeElementInfo({ elementId: 'r', className: 'android.widget.TextView', text: 'Apollo 11', bounds: { left: 0, top: 50, right: 100, bottom: 100 } }),
    ])),
  }), _className('android.view.View'), 5000);

  it("doesn't read the typed value as text, by a string or a RegExp", async () => {
    for (const hasText of ['Apollo', /^Apollo 11$/]) {
      expect((await fieldAndRow().filter({ hasText }).all()).length).toBe(1);
      expect((await fieldAndRow().filter({ hasText }).find()).elementId).toBe('r');
    }
  });

  it('hasNotText keeps the field', async () => {
    expect((await fieldAndRow().filter({ hasNotText: 'Apollo' }).find()).elementId).toBe('f');
  });
});

describe("filter({ hasText }) on an iOS read-only text view (PILOT-1417)", () => {
  it('reads its text, which is no typed value', async () => {
    const handle = new ElementHandle(makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'v', className: 'XCUIElementTypeTextView', role: 'text', text: 'Terms of Service' }),
      ])),
    }), _className('XCUIElementTypeTextView'), 5000);
    expect((await handle.filter({ hasText: 'Terms' }).find()).elementId).toBe('v');
  });

  it('is suggested as getByText in a strict-mode error, unlike an editable one', () => {
    const err = buildStrictModeViolationError('getByRole("text")', [
      makeElementInfo({ role: '', className: 'XCUIElementTypeTextView', text: 'Terms of Service', contentDescription: '' }),
      makeElementInfo({ role: 'textfield', className: 'XCUIElementTypeTextView', text: 'Buy milk', contentDescription: '' }),
    ]);
    expect(err.message).toContain('aka device.getByText("Terms of Service", { exact: true })');
    expect(err.message).not.toContain('getByText("Buy milk"');
  });
});

describe("filter({ hasText }) on an iOS text field (PILOT-1417)", () => {
  const fieldAndRow = () => new ElementHandle(makeMockClient({
    findElements: vi.fn(async () => makeFindElementsResponse([
      makeElementInfo({ elementId: 'f', className: 'XCUIElementTypeSearchField', text: 'Apollo 11', hint: 'Search', bounds: { left: 0, top: 0, right: 100, bottom: 50 } }),
      makeElementInfo({ elementId: 'r', className: 'XCUIElementTypeStaticText', text: 'Apollo 11', contentDescription: 'Apollo 11', bounds: { left: 0, top: 50, right: 100, bottom: 100 } }),
    ])),
  }), _className('XCUIElementTypeOther'), 5000);

  it("doesn't read the typed value as text, by a string or a RegExp", async () => {
    for (const hasText of ['Apollo', /^Apollo 11$/]) {
      expect((await fieldAndRow().filter({ hasText }).all()).length).toBe(1);
      expect((await fieldAndRow().filter({ hasText }).find()).elementId).toBe('r');
    }
  });

  it('hasNotText keeps the field', async () => {
    expect((await fieldAndRow().filter({ hasNotText: 'Apollo' }).find()).elementId).toBe('f');
  });
});

// ─── Positional composition (PILOT-346) ───

describe('modifiers after a positional index compose in call order (Playwright)', () => {
  const list = () => new ElementHandle(makeMockClient({
    findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
  }), _role('listitem'), 5000);

  it('nth(i).filter(…) keeps row i if it matches — not the i-th matching row', async () => {
    expect(await list().nth(1).filter({ hasText: 'Banana' }).count()).toBe(1);
    expect((await list().nth(1).filter({ hasText: 'Banana' }).find()).text).toBe('Banana');
    expect(await list().nth(1).filter({ hasText: 'Apple' }).count()).toBe(0);
    expect(await list().nth(1).filter({ hasNotText: 'Apple' }).count()).toBe(1);
    // The other order is unchanged: filter first, then index the filtered set.
    expect((await list().filter({ hasText: /^[BC]/ }).nth(0).find()).text).toBe('Banana');
  });

  it('first().nth(1) matches nothing; first().first() is first(); last().nth(-1) is last()', async () => {
    expect(await list().first().nth(1).count()).toBe(0);
    expect((await list().first().first().find()).text).toBe('Apple');
    expect((await list().last().nth(-1).find()).text).toBe('Cherry');
    expect((await list().nth(1).last().find()).text).toBe('Banana');
    expect(await list().last().nth(-2).count()).toBe(0);
  });

  it('several steps compose left to right, and all() on the result yields it or nothing', async () => {
    const h = list().nth(1).filter({ hasText: 'Banana' }).first().filter({ hasNotText: 'Zzz' });
    expect(await h.count()).toBe(1);
    expect((await h.find()).text).toBe('Banana');
    const one = await h.all();
    expect(one).toHaveLength(1);
    expect(await one[0].getText()).toBe('Banana');
    expect(await list().nth(1).filter({ hasText: 'Zzz' }).all()).toEqual([]);
  });

  it('filter({ has }) after a positional index applies to that row', async () => {
    const button = makeElementInfo({ elementId: 'btn', role: 'button', bounds: { left: 10, top: 60, right: 50, bottom: 90 } }); // inside Banana
    const client = makeMockClient({
      findElements: vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('button') ? [button] : threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const has = new ElementHandle(client, _role('button'), 5000);
    expect(await handle.nth(1).filter({ has }).count()).toBe(1);
    expect(await handle.nth(0).filter({ has }).count()).toBe(0);
    expect(await handle.nth(0).filter({ hasNot: has }).count()).toBe(1);
  });

  it('a composed handle acts on its element by id, and a miss is reported in its terms', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(threeItems)), tap });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    await handle.nth(1).filter({ hasText: 'Banana' }).tap();
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'el-2');
    // Single-shot miss names the composed chain, not the bare selector.
    await expect(new ElementHandle(client, _role('listitem'), 0).nth(1).filter({ hasText: 'Zzz' }).find())
      .rejects.toThrow('Element not found: getByRole("listitem").nth(1).filter(…×1)');
    await expect(new ElementHandle(client, _role('listitem'), 0).first().nth(1).find())
      .rejects.toThrow('Element not found: getByRole("listitem").first().nth(1)');
  });

  it('a has/hasNot filter chained after the index is applied in assertion, exists() and waitFor ticks, and its child read is bounded by the tick budget, not the handle timeout (review follow-up)', async () => {
    const button = makeElementInfo({ elementId: 'btn', role: 'button', bounds: { left: 10, top: 60, right: 50, bottom: 90 } }); // inside Banana
    const reads: Array<[string, number]> = [];
    const findElements = vi.fn(async (selector: Selector, budget?: number) => {
      const isButton = formatSelector(selector).includes('button');
      reads.push([isButton ? 'button' : 'list', budget!]);
      return makeFindElementsResponse(isButton ? [button] : threeItems);
    });
    const client = makeMockClient({ findElements });
    const has = new ElementHandle(client, _role('button'), 30_000);
    const list = new ElementHandle(client, _role('listitem'), 30_000);

    // Assertion tick: the filter applies (row 1 has the button, row 0 does not) …
    expect((await list.nth(1).filter({ has })._resolveForAssertion(250, true)).map((e) => e.text)).toEqual(['Banana']);
    expect(await list.nth(0).filter({ has })._resolveForAssertion(250, true)).toEqual([]);
    expect((await list.nth(0).filter({ hasNot: has })._resolveForAssertion(250, true)).map((e) => e.text)).toEqual(['Apple']);
    // … and EVERY read of the tick, the child read included, carried the tick budget.
    expect(reads).toEqual([['list', 250], ['button', 250], ['list', 250], ['button', 250], ['list', 250], ['button', 250]]);

    // exists() reads through the same tick.
    reads.length = 0;
    expect(await list.nth(1).filter({ has }).exists()).toBe(true);
    expect(await withFakeClock(5000, () => list.nth(0).filter({ has }).exists())).toBe(false);
    expect(reads.length).toBeGreaterThan(0);
    for (const [, budget] of reads) expect(budget).toBeLessThanOrEqual(250);

    // waitFor: attached resolves for the matching row; every read of a tick is
    // bounded by waitFor's own per-tick budget (500 ms), never the 30 s timeout.
    reads.length = 0;
    await list.nth(1).filter({ has }).waitFor({ state: 'attached' });
    expect(reads.map(([k]) => k)).toEqual(['list', 'button']);
    for (const [, budget] of reads) expect(budget).toBeLessThanOrEqual(500);
    reads.length = 0;
    await withFakeClock(5000, () => list.nth(0).filter({ has }).waitFor({ state: 'detached', timeout: 800 }));
    expect(reads.some(([k]) => k === 'button')).toBe(true);
    for (const [, budget] of reads) expect(budget).toBeLessThanOrEqual(800);
  });

  it('a has/hasNot filter over nothing to filter issues no child read — an out-of-range index ahead of it, or an empty match set, answers at once (review follow-up)', async () => {
    const reads: string[] = [];
    const findElements = vi.fn(async (selector: Selector) => {
      const isButton = formatSelector(selector).includes('button');
      reads.push(isButton ? 'button' : 'list');
      if (isButton) return { requestId: '1', elements: [], errorMessage: 'momentary fault' }; // would poison the tick if issued
      return makeFindElementsResponse(threeItems);
    });
    const client = makeMockClient({ findElements });
    const has = new ElementHandle(client, _role('button'), 5000);
    const list = new ElementHandle(client, _role('listitem'), 5000);
    // Post-index: nth(9) of three rows is nothing → no child read, no fault.
    expect(await list.nth(9).filter({ has }).count()).toBe(0);
    expect(await list.nth(9).filter({ hasNot: has })._resolveForAssertion(250, false)).toEqual([]);
    await list.nth(9).filter({ has }).waitFor({ state: 'detached' });
    // Pre-index: an empty match set → no child read either.
    const empty = new ElementHandle(makeMockClient({ findElements: vi.fn(async (selector: Selector) => {
      reads.push(formatSelector(selector).includes('button') ? 'button' : 'list');
      return makeFindElementsResponse([]);
    }) }), _role('listitem'), 5000);
    expect(await empty.filter({ has }).count()).toBe(0);
    expect(reads.filter((r) => r === 'button')).toEqual([]);
    expect(reads.filter((r) => r === 'list').length).toBeGreaterThanOrEqual(4);
  });

  it('a stale or faulty child read of a post-index has filter is classified like the match read in waitFor: stale ticks retry (and never resolve "detached"), a persistent fault surfaces at the deadline (review follow-up)', async () => {
    const button = makeElementInfo({ elementId: 'btn', role: 'button', bounds: { left: 10, top: 60, right: 50, bottom: 90 } }); // inside Banana
    const stale = (): FindElementsResponse => ({ requestId: '1', elements: [], errorMessage: 'Element is stale (UI changed) mid-query' });
    let buttonReads = 0;
    const findElements = vi.fn(async (selector: Selector) => {
      if (!formatSelector(selector).includes('button')) return makeFindElementsResponse(threeItems);
      buttonReads += 1;
      return buttonReads <= 2 ? stale() : makeFindElementsResponse([button]);
    });
    const client = makeMockClient({ findElements });
    const has = new ElementHandle(client, _role('button'), 5000);
    const row = new ElementHandle(client, _role('listitem'), 5000).nth(1).filter({ has });

    // Two stale child reads, then the button is read: attached resolves.
    await withFakeClock(5000, () => row.waitFor({ state: 'attached' }));
    expect(buttonReads).toBe(3);

    // A stale child read is an unreliable tick, never a confirmed "detached":
    // the row stays attached once the child read lands, so the wait times out.
    buttonReads = 0;
    await expect(withFakeClock(5000, () => row.waitFor({ state: 'detached', timeout: 800 })))
      .rejects.toThrow(/did not reach state "detached"/);
    expect(buttonReads).toBeGreaterThan(2);

    // A persistently faulting child read is retried within the budget and
    // then surfaces as the agent error, not as "did not reach state".
    const faulting = makeMockClient({
      findElements: vi.fn(async (selector: Selector) =>
        formatSelector(selector).includes('button')
          ? { requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' }
          : makeFindElementsResponse(threeItems)),
    });
    const faultyHas = new ElementHandle(faulting, _role('button'), 5000);
    await expect(withFakeClock(5000, () =>
      new ElementHandle(faulting, _role('listitem'), 5000).nth(1).filter({ has: faultyHas }).waitFor({ state: 'attached', timeout: 800 })))
      .rejects.toThrow(/UiAutomation not connected/);
  });

  it('a positional miss after an index keeps the nth() diagnostic, naming how many elements there were to pick from (review follow-up)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(threeItems)) });
    const handle = new ElementHandle(client, _role('listitem'), 1000);
    await expect(withFakeClock(5000, () => handle.first().nth(5).tap()))
      .rejects.toThrow(/getByRole\("listitem"\)\.first\(\)\.nth\(5\) was not found after waiting 1000ms \(nth\(5\): expected at least 6 element\(s\), but found 1\)\. It may be off-screen in a scrollable list/);
    await expect(withFakeClock(5000, () => handle.nth(1).filter({ hasText: 'Banana' }).nth(-2).find()))
      .rejects.toThrow(/\(nth\(-2\): expected at least 2 element\(s\), but found 1\)$/);
    // The leading index keeps its own message, unchanged.
    await expect(withFakeClock(5000, () => handle.nth(5).find()))
      .rejects.toThrow(/was not found after waiting 1000ms \(nth\(5\): expected at least 6 element\(s\), but found 3\)$/);
  });

  it('_describe() renders a post-index chain on and()/or() handles too, and never "undefined" (review follow-up)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(threeItems)) });
    const a = new ElementHandle(client, _role('listitem'), 0);
    const b = new ElementHandle(client, _role('button'), 0);
    await expect(a.and(b).first().filter({ hasText: 'Zzz' }).find())
      .rejects.toThrow('Element not found: getByRole("listitem") AND getByRole("button").first().filter(…×1)');
    await expect(a.or(b).last().nth(2).find())
      .rejects.toThrow('Element not found: getByRole("listitem") OR getByRole("button").last().nth(2)');
    // A malformed shape (post without an index) still renders the steps only,
    // and every reader ignores the steps — count() agrees with find().
    const malformed = new ElementHandle(client, _role('listitem'), 5000, { post: [{ nth: 1 }] });
    expect(malformed['_describe']()).toBe('getByRole("listitem").nth(1)');
    expect(await malformed.count()).toBe(3);
    expect(await malformed['_resolveForAssertion'](250, false)).toHaveLength(3);
  });

  it('the composed positional step applies to an and()/or() operand and a scope parent too', async () => {
    const button = makeElementInfo({ elementId: 'btn', role: 'button', bounds: { left: 10, top: 60, right: 50, bottom: 90 } }); // inside Banana
    const client = makeMockClient({
      findElements: vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(formatSelector(selector).includes('button') ? [button] : threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const other = new ElementHandle(client, _role('listitem'), 5000);
    // nth(1).filter(Zzz) is empty → the intersection is empty; the union is the other operand alone.
    expect(await handle.nth(1).filter({ hasText: 'Zzz' }).and(other).count()).toBe(0);
    expect(await other.and(handle.nth(1).filter({ hasText: 'Zzz' })).count()).toBe(0);
    expect(await handle.nth(1).filter({ hasText: 'Zzz' }).or(other.first()).count()).toBe(1);
    // Scope parent: `nth(1).filter(Banana).getByRole('button')` finds the button inside Banana …
    expect(await handle.nth(1).filter({ hasText: 'Banana' }).getByRole('button').count()).toBe(1);
    // … and an empty composed parent has no children in scope.
    expect(await handle.nth(1).filter({ hasText: 'Zzz' }).getByRole('button').count()).toBe(0);
  });
});

// ─── filter() (PILOT-16) ───

describe('filter()', () => {
  it('returns a new lazy ElementHandle', () => {
    const client = makeMockClient();
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const filtered = handle.filter({ hasText: 'Apple' });
    expect(filtered).toBeInstanceOf(ElementHandle);
    expect(filtered).not.toBe(handle);
    expect(client.findElements).not.toHaveBeenCalled();
  });

  describe('hasText', () => {
    it('filters by substring match', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const count = await handle.filter({ hasText: 'an' }).count();
      expect(count).toBe(1); // Only "Banana" contains "an"
    });

    it('filters by RegExp', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const count = await handle.filter({ hasText: /^[AB]/ }).count();
      expect(count).toBe(2); // Apple and Banana
    });

    it('find() returns the first matching element', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const result = await handle.filter({ hasText: 'Cherry' }).find();
      expect(result.text).toBe('Cherry');
    });
  });

  describe('hasNotText', () => {
    it('excludes elements matching the text', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const count = await handle.filter({ hasNotText: 'Apple' }).count();
      expect(count).toBe(2); // Banana and Cherry
    });

    it('excludes elements matching a RegExp', async () => {
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const items = await handle.filter({ hasNotText: /rry$/ }).all();
      expect(items).toHaveLength(2); // Apple and Banana
    });
  });

  describe('has (child selector)', () => {
    it('keeps elements that contain a descendant matching the selector', async () => {
      const parentElements: ElementInfo[] = [
        makeElementInfo({ elementId: 'p1', text: 'Card 1', bounds: { left: 0, top: 0, right: 200, bottom: 100 } }),
        makeElementInfo({ elementId: 'p2', text: 'Card 2', bounds: { left: 0, top: 100, right: 200, bottom: 200 } }),
      ];
      const childElements: ElementInfo[] = [
        makeElementInfo({ elementId: 'c1', text: 'Premium', bounds: { left: 10, top: 10, right: 90, bottom: 40 } }),
      ];

      const findElements = vi.fn(async (selector: Selector) => {
        const proto = selectorToProto(selector);
        // Child selector is _text('Premium').within(_role('listitem')), so it has a parent
        if (proto.parent) return makeFindElementsResponse(childElements);
        return makeFindElementsResponse(parentElements);
      });
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const premium = new ElementHandle(client, _text('Premium'), 5000);
      const count = await handle.filter({ has: premium }).count();
      // Only Card 1 contains the "Premium" child (bounds overlap)
      expect(count).toBe(1);
    });
  });

  describe('hasNot (child selector)', () => {
    it('excludes elements that contain a descendant matching the selector', async () => {
      const parentElements: ElementInfo[] = [
        makeElementInfo({ elementId: 'p1', text: 'Card 1', bounds: { left: 0, top: 0, right: 200, bottom: 100 } }),
        makeElementInfo({ elementId: 'p2', text: 'Card 2', bounds: { left: 0, top: 100, right: 200, bottom: 200 } }),
      ];
      const childElements: ElementInfo[] = [
        makeElementInfo({ elementId: 'c1', text: 'Disabled', bounds: { left: 10, top: 110, right: 90, bottom: 140 } }),
      ];

      const findElements = vi.fn(async (selector: Selector) => {
        const proto = selectorToProto(selector);
        // Child selector is _text('Disabled').within(_role('listitem')), so it has a parent
        if (proto.parent) return makeFindElementsResponse(childElements);
        return makeFindElementsResponse(parentElements);
      });
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const disabled = new ElementHandle(client, _text('Disabled'), 5000);
      const count = await handle.filter({ hasNot: disabled }).count();
      // Card 2 contains the "Disabled" child, so only Card 1 remains
      expect(count).toBe(1);
    });
  });

  describe('combined filters', () => {
    it('applies hasText and hasNotText together', async () => {
      const items: ElementInfo[] = [
        makeElementInfo({ elementId: 'e1', text: 'Apple Pie' }),
        makeElementInfo({ elementId: 'e2', text: 'Apple Sauce' }),
        makeElementInfo({ elementId: 'e3', text: 'Banana Split' }),
      ];
      const client = makeMockClient({
        findElements: vi.fn(async () => makeFindElementsResponse(items)),
      });
      const handle = new ElementHandle(client, _role('listitem'), 5000);
      const result = await handle
        .filter({ hasText: 'Apple' })
        .filter({ hasNotText: 'Pie' })
        .count();
      expect(result).toBe(1); // Only "Apple Sauce"
    });
  });

  it('filter() composes with nth()', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    // Filter to items not containing "Apple", then pick the last
    const result = await handle.filter({ hasNotText: 'Apple' }).last().find();
    expect(result.text).toBe('Cherry');
  });
});

// ─── and() (PILOT-17) ───

describe('and()', () => {
  it('returns elements matching both selectors (intersection)', async () => {
    const buttonsEls: ElementInfo[] = [
      makeElementInfo({ elementId: 'e1', text: 'Submit', resourceId: 'btn1' }),
      makeElementInfo({ elementId: 'e2', text: 'Cancel', resourceId: 'btn2' }),
    ];
    const submitEls: ElementInfo[] = [
      makeElementInfo({ elementId: 'e1', text: 'Submit', resourceId: 'btn1' }),
    ];

    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'Submit') return makeFindElementsResponse(submitEls);
      return makeFindElementsResponse(buttonsEls);
    });
    const client = makeMockClient({ findElements });

    const buttons = new ElementHandle(client, _role('button'), 5000);
    const submit = new ElementHandle(client, _text('Submit'), 5000);
    const result = await buttons.and(submit).count();
    expect(result).toBe(1);
  });

  it('returns empty when no elements match both', async () => {
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text) {
        return makeFindElementsResponse([
          makeElementInfo({ elementId: 'e3', text: 'Other' }),
        ]);
      }
      return makeFindElementsResponse([
        makeElementInfo({ elementId: 'e1', text: 'Submit' }),
      ]);
    });
    const client = makeMockClient({ findElements });

    const buttons = new ElementHandle(client, _role('button'), 5000);
    const other = new ElementHandle(client, _text('Other'), 5000);
    expect(await buttons.and(other).count()).toBe(0);
  });

  it('and() with tap() resolves and taps the matching element', async () => {
    const tap = vi.fn(async () => successResponse());
    const intersectEl = makeElementInfo({ elementId: 'e1', text: 'Submit', resourceId: 'btn-submit' });
    const findElements = vi.fn(async () => makeFindElementsResponse([intersectEl]));
    const client = makeMockClient({ findElements, tap });

    const buttons = new ElementHandle(client, _role('button'), 5000);
    const submit = new ElementHandle(client, _text('Submit'), 5000);
    await buttons.and(submit).tap();

    // and() is a modified handle → dispatches by the resolved element's id.
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'e1');
  });

  // PILOT-349: both agents mint a fresh elementId on every findElements, so
  // the two operand reads never share an id. The mock below behaves like a
  // real agent — same elements, new ids each read — which is what the
  // id-reusing mocks above never exercised.
  describe('on a device that mints a fresh elementId per read (PILOT-349)', () => {
    const ROW = { left: 0, top: 100, right: 400, bottom: 160 };
    const OTHER_ROW = { left: 0, top: 160, right: 400, bottom: 220 };
    let nextId = 0;
    const churn = (els: ElementInfo[]) => els.map((e) => ({ ...e, elementId: `id-${++nextId}` }));

    it('intersects operands by stable identity (bounds + text), not by id', async () => {
      const buttons = [
        makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 6', role: 'button', bounds: OTHER_ROW }),
      ];
      const item5 = [makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW })];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(selectorToProto(selector).text === 'Item 5' ? item5 : buttons)));
      const client = makeMockClient({ findElements });

      const handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _text('Item 5'), 5000));
      const els = await handle._resolveAll();
      expect(els.map((e) => e.text)).toEqual(['Item 5']);
      // The left operand's entry (and therefore its id) is the one kept, so
      // the action that follows addresses the element the left read saw.
      expect(els[0].elementId).toMatch(/^id-/);
      expect(els[0].role).toBe('button');
    });

    it('does not conflate same-text elements at different bounds', async () => {
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(
          selectorToProto(selector).text === 'Save'
            ? [makeElementInfo({ text: 'Save', bounds: OTHER_ROW })]
            : [makeElementInfo({ text: 'Save', role: 'button', bounds: ROW })])));
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _text('Save'), 5000));
      expect(await handle._resolveAll()).toEqual([]);
    });

    it('never matches zero-size (clipped) elements across reads — Android reports every clipped element at 0,0,0,0', async () => {
      // Two rows' icon-only buttons scrolled out of view: same empty text,
      // same degenerate rect. Keyed by position they would be one element
      // and the intersection would name both; keyed by id they match nothing.
      const ZERO = { left: 0, top: 0, right: 0, bottom: 0 };
      const findElements = vi.fn(async () =>
        makeFindElementsResponse(churn([
          makeElementInfo({ text: '', role: 'button', contentDescription: 'Delete', bounds: ZERO, visible: false }),
          makeElementInfo({ text: '', role: 'button', contentDescription: 'Share', bounds: ZERO, visible: false }),
        ])));
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _contentDesc('Delete'), 5000));
      expect(await handle._resolveAll()).toEqual([]);
    });

    it('honours a positional index on either operand (PILOT-347)', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
        makeElementInfo({ text: 'Item 3', role: 'button', bounds: { left: 0, top: 220, right: 400, bottom: 280 } }),
      ];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(formatSelector(selector).includes('getByRole') ? rows : rows.slice(1))));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const items = new ElementHandle(client, _text('Item'), 5000); // matches Items 2 and 3
      // Left index: the FIRST button is Item 1, which the right does not have.
      expect(await buttons.first().and(items)._resolveAll()).toEqual([]);
      // Left index naming a shared row intersects to exactly that row.
      expect((await buttons.nth(1).and(items)._resolveAll()).map((e) => e.text)).toEqual(['Item 2']);
      // Right index: only the LAST item (Item 3) is on the right side.
      expect((await buttons.and(items.last())._resolveAll()).map((e) => e.text)).toEqual(['Item 3']);
      // Without an index the whole sets intersect.
      expect((await buttons.and(items)._resolveAll()).map((e) => e.text)).toEqual(['Item 2', 'Item 3']);
    });

    it('applies an operand index and the combined handle\'s own index each exactly once', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
        makeElementInfo({ text: 'Item 3', role: 'button', bounds: { left: 0, top: 220, right: 400, bottom: 280 } }),
      ];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(formatSelector(selector).includes('getByRole') ? rows : rows.slice(1))));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const items = new ElementHandle(client, _text('Item'), 5000);
      // Outer index over the intersection [Item 2, Item 3].
      expect((await buttons.and(items).first().find()).text).toBe('Item 2');
      expect((await buttons.and(items).last().find()).text).toBe('Item 3');
      expect((await buttons.and(items).nth(1).find()).text).toBe('Item 3');
      // Inner index narrows the operand first; the outer index then applies
      // to the one-element result, not to the raw operand again.
      expect((await buttons.nth(1).and(items).first().find()).text).toBe('Item 2');
      expect(await buttons.nth(1).and(items).nth(1).count()).toBe(0);
    });

    it('an out-of-range or negative operand index narrows that operand to nothing / the counted-from-end match', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
        makeElementInfo({ text: 'Item 3', role: 'button', bounds: { left: 0, top: 220, right: 400, bottom: 280 } }),
      ];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(formatSelector(selector).includes('getByRole') ? rows : rows.slice(1))));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const items = new ElementHandle(client, _text('Item'), 5000);
      // Out of range on either side: that operand is empty, so the
      // intersection is empty — a count/exists answer, never a throw.
      expect(await buttons.nth(7).and(items).count()).toBe(0);
      expect(await buttons.and(items.nth(7)).count()).toBe(0);
      expect(await buttons.nth(-9).and(items).exists()).toBe(false);
      // A negative index counts from the end of the OPERAND's matches.
      expect((await buttons.nth(-2).and(items)._resolveAll()).map((e) => e.text)).toEqual(['Item 2']);
    });

    it('a nested combinator keeps its own positional index when it becomes an operand', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
        makeElementInfo({ text: 'Item 3', role: 'button', bounds: { left: 0, top: 220, right: 400, bottom: 280 } }),
      ];
      const findElements = vi.fn(async (selector: Selector) => {
        const f = formatSelector(selector);
        if (f.includes('getByRole')) return makeFindElementsResponse(churn(rows));
        if (f.includes('"Item 3"')) return makeFindElementsResponse(churn([rows[2]]));
        return makeFindElementsResponse(churn(rows.slice(1)));
      });
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const items = new ElementHandle(client, _text('Item'), 5000);
      const item3 = new ElementHandle(client, _text('Item 3'), 5000);
      // (buttons ∪ items).first() is Item 1, which items does not match.
      expect(await buttons.or(items).first().and(items).count()).toBe(0);
      // (buttons.first() ∪ item3) = [Item 1, Item 3]; ∩ items keeps Item 3.
      expect((await buttons.first().or(item3).and(items)._resolveAll()).map((e) => e.text)).toEqual(['Item 3']);
      // (buttons ∩ items).last() is Item 3; ∪ item3 de-duplicates to one.
      expect(await buttons.and(items).last().or(item3).count()).toBe(1);
    });

    it('a getBy* scoped under a combinator resolves the operand index before scoping by containment', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
      ];
      const labels = [
        makeElementInfo({ text: 'Label', bounds: { left: 10, top: 110, right: 100, bottom: 150 } }),
        makeElementInfo({ text: 'Label', bounds: { left: 10, top: 170, right: 100, bottom: 210 } }),
      ];
      const findElements = vi.fn(async (selector: Selector) => {
        const f = formatSelector(selector);
        if (f.includes('"Label"')) return makeFindElementsResponse(churn(labels));
        if (f.includes('getByRole')) return makeFindElementsResponse(churn(rows));
        return makeFindElementsResponse(churn(rows.slice(1))); // items: Item 2 only
      });
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const items = new ElementHandle(client, _text('Item'), 5000);
      // buttons.nth(1) ∩ items is Item 2: only the label inside THAT row is in scope.
      const inScope = await buttons.nth(1).and(items).getByText('Label')._resolveAll();
      expect(inScope.map((e) => e.bounds!.top)).toEqual([170]);
      // An empty intersection scopes to nothing rather than to every row.
      expect(await buttons.first().and(items).getByText('Label').count()).toBe(0);
    });

    it('refuses an xpath operand on either side (its text and bounds come from a different agent read)', () => {
      const client = makeMockClient();
      const byXpath = new ElementHandle(client, _xpath('//android.widget.Button'), 5000);
      const buttons = new ElementHandle(client, _role('button'), 5000);
      expect(() => byXpath.and(buttons)).toThrow(/and\(\) cannot combine an xpath locator/);
      expect(() => buttons.and(byXpath)).toThrow(/and\(\) cannot combine an xpath locator/);
      expect(() => byXpath.or(buttons)).toThrow(/or\(\) cannot combine an xpath locator/);
      expect(() => buttons.or(byXpath)).toThrow(/or\(\) cannot combine an xpath locator/);
      // The xpath may be hiding up the chain: a getBy* scoped off it (nested
      // selector parent), a modified xpath parent (scopeParent), or an inner
      // and()/or() built on one.
      expect(() => byXpath.getByText('Y').and(buttons)).toThrow(/and\(\) cannot combine an xpath locator/);
      expect(() => byXpath.first().getByText('Y').or(buttons)).toThrow(/or\(\) cannot combine an xpath locator/);
      const labels = new ElementHandle(client, _text('Y'), 5000);
      // (the inner or() is built first, so it is the one that refuses)
      expect(() => buttons.and(labels.or(byXpath.getByText('Z')))).toThrow(/or\(\) cannot combine an xpath locator/);
    });

    it('never lets two id-less, bounds-less elements share a key (a proto default no agent emits)', async () => {
      const nameless = () => makeElementInfo({ elementId: '', text: 'A' });
      const findElements = vi.fn(async () => makeFindElementsResponse([nameless(), nameless()]));
      const client = makeMockClient({ findElements });
      const a = new ElementHandle(client, _role('button'), 5000);
      const b = new ElementHandle(client, _text('A'), 5000);
      expect(await a.and(b)._resolveAll()).toEqual([]);
      expect(await a.or(b)._resolveAll()).toHaveLength(4);
    });

    it('an element without bounds only matches itself (by id)', async () => {
      // No bounds → no stable identity. Mocks that reuse ids still intersect
      // (the behaviour every other test here relies on); churned ids do not.
      const stable = [makeElementInfo({ elementId: 'fixed', text: 'A' })];
      let client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(stable)) });
      let handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _text('A'), 5000));
      expect(await handle._resolveAll()).toHaveLength(1);

      client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse(churn(stable))) });
      handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _text('A'), 5000));
      expect(await handle._resolveAll()).toEqual([]);
    });

    it('a clipped or() duplicate fails fast with a strict violation (documented limitation, PILOT-360 tracks the design)', async () => {
      // Both operands read one off-screen element; ids differ per read and a
      // zero-size rect has no cross-read identity, so the union holds two
      // entries and strict mode refuses the ambiguity immediately.
      const ZERO = { left: 0, top: 0, right: 0, bottom: 0 };
      const findElements = vi.fn(async () =>
        makeFindElementsResponse(churn([makeElementInfo({ text: 'Item 25', visible: false, bounds: ZERO })])));
      const client = makeMockClient({ findElements });
      const union = new ElementHandle(client, _text('Item 25'), 5000).or(new ElementHandle(client, _contentDesc('Item 25'), 5000));
      await expect(union.find()).rejects.toThrow(/resolved to 2 elements/);
      await expect(union.tap()).rejects.toThrow(/resolved to 2 elements/);
    });

    it('carries the config-derived typing delay onto the combined handle', async () => {
      const typeText = vi.fn(async () => successResponse());
      const findElements = vi.fn(async () =>
        makeFindElementsResponse(churn([makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW })])));
      const client = makeMockClient({ findElements, typeText });
      const field = new ElementHandle(client, _role('button'), 5000, { typingDelay: 50 });
      const visible = new ElementHandle(client, _text('Item 5'), 5000);
      await field.and(visible).type('hello');
      // typeText(selector, text, timeoutMs, typingDelayMs, elementId)
      expect(typeText).toHaveBeenCalledWith(undefined, 'hello', expect.any(Number), 50, expect.any(String));
      typeText.mockClear();
      await field.or(visible).type('hi');
      expect(typeText).toHaveBeenCalledWith(undefined, 'hi', expect.any(Number), 50, expect.any(String));
    });

    it('carries the config-derived double-tap interval onto the combined handle', async () => {
      const doubleTap = vi.fn(async () => successResponse());
      const findElements = vi.fn(async () =>
        makeFindElementsResponse(churn([makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW })])));
      const client = makeMockClient({ findElements, doubleTap });
      const a = new ElementHandle(client, _role('button'), 5000, { doubleTapInterval: 75 });
      const b = new ElementHandle(client, _text('Item 5'), 5000);
      await a.and(b).doubleTap();
      // doubleTap(selector, timeoutMs, intervalMs, elementId)
      expect(doubleTap).toHaveBeenCalledWith(undefined, expect.any(Number), 75, expect.any(String));
      doubleTap.mockClear();
      await a.or(b).doubleTap();
      expect(doubleTap).toHaveBeenCalledWith(undefined, expect.any(Number), 75, expect.any(String));
    });

    it('count(), find() and tap() all see the intersection', async () => {
      const tap = vi.fn(async () => successResponse());
      const findElements = vi.fn(async () =>
        makeFindElementsResponse(churn([makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW })])));
      const client = makeMockClient({ findElements, tap });
      const handle = new ElementHandle(client, _role('button'), 5000).and(new ElementHandle(client, _text('Item 5'), 5000));
      expect(await handle.count()).toBe(1);
      expect((await handle.find()).text).toBe('Item 5');
      await handle.tap();
      expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), expect.stringMatching(/^id-/));
    });
  });
});

// ─── or() (PILOT-17) ───

describe('or()', () => {
  it('returns elements matching either selector (union, deduped)', async () => {
    const okEls: ElementInfo[] = [
      makeElementInfo({ elementId: 'e1', text: 'OK' }),
    ];
    const confirmEls: ElementInfo[] = [
      makeElementInfo({ elementId: 'e2', text: 'Confirm' }),
    ];

    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'OK') return makeFindElementsResponse(okEls);
      return makeFindElementsResponse(confirmEls);
    });
    const client = makeMockClient({ findElements });

    const ok = new ElementHandle(client, _text('OK'), 5000);
    const confirm = new ElementHandle(client, _text('Confirm'), 5000);
    expect(await ok.or(confirm).count()).toBe(2);
  });

  it('deduplicates elements present in both selectors', async () => {
    const sharedEl = makeElementInfo({ elementId: 'e1', text: 'Submit' });
    const findElements = vi.fn(async () => makeFindElementsResponse([sharedEl]));
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _role('button'), 5000);
    const b = new ElementHandle(client, _text('Submit'), 5000);
    expect(await a.or(b).count()).toBe(1);
  });

  it('or() with tap() uses the first available element', async () => {
    const tap = vi.fn(async () => successResponse());
    const okEl = makeElementInfo({ elementId: 'e1', text: 'OK', resourceId: '' });
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'OK') return makeFindElementsResponse([okEl]);
      return makeFindElementsResponse([]); // "Confirm" not present
    });
    const client = makeMockClient({ findElements, tap });

    const ok = new ElementHandle(client, _text('OK'), 5000);
    const confirm = new ElementHandle(client, _text('Confirm'), 5000);
    await ok.or(confirm).tap();

    // or() is a modified handle → dispatches by the resolved element's id.
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'e1');
  });

  it('or() throws when neither selector matches', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });

    // find() waits on modified handles too (review follow-up on PILOT-287):
    // short timeout, and the deadline error names the or() handle.
    const a = new ElementHandle(client, _text('OK'), 300);
    const b = new ElementHandle(client, _text('Confirm'), 300);
    await expect(withFakeClock(5000, () => a.or(b).find())).rejects.toThrow(/was not found after waiting 300ms/);
  });

  // PILOT-349: see the matching and() block — real agents mint a fresh id per
  // read, so an element both operands match used to appear twice.
  describe('on a device that mints a fresh elementId per read (PILOT-349)', () => {
    const ROW = { left: 0, top: 100, right: 400, bottom: 160 };
    const OTHER_ROW = { left: 0, top: 160, right: 400, bottom: 220 };
    let nextId = 0;
    const churn = (els: ElementInfo[]) => els.map((e) => ({ ...e, elementId: `id-${++nextId}` }));

    it('de-duplicates an element both operands match, keeping the left read first', async () => {
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(
          selectorToProto(selector).text === 'Item 5'
            ? [makeElementInfo({ text: 'Item 5', bounds: ROW })]
            : [makeElementInfo({ text: 'Item 5', role: 'button', bounds: ROW }), makeElementInfo({ text: 'Item 6', role: 'button', bounds: OTHER_ROW })])));
      const client = makeMockClient({ findElements });

      // Same element via two selectors → one match, not a strict-mode violation.
      const same = new ElementHandle(client, _text('Item 5'), 5000).or(new ElementHandle(client, _text('Item 5'), 5000));
      expect(await same.count()).toBe(1);
      expect((await same.find()).text).toBe('Item 5');

      // Overlapping unions keep the left operand's entry, then the right's extras.
      const union = new ElementHandle(client, _role('button'), 5000).or(new ElementHandle(client, _text('Item 5'), 5000));
      const els = await union._resolveAll();
      expect(els.map((e) => e.text)).toEqual(['Item 5', 'Item 6']);
      expect(els[0].role).toBe('button');
    });

    it('keeps distinct same-text elements at different bounds apart', async () => {
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(
          selectorToProto(selector).text === 'Save'
            ? [makeElementInfo({ text: 'Save', bounds: OTHER_ROW })]
            : [makeElementInfo({ text: 'Save', role: 'button', bounds: ROW })])));
      const client = makeMockClient({ findElements });
      const handle = new ElementHandle(client, _role('button'), 5000).or(new ElementHandle(client, _text('Save'), 5000));
      expect(await handle.count()).toBe(2);
    });

    it('never merges zero-size (clipped) elements — a union is never smaller than one operand alone', async () => {
      // Two clipped icon buttons and a clipped link: zero-size bounds,
      // identical (empty) text. None of them has a cross-read identity, so
      // all three survive; only the shared 'Help' row (real bounds, matched by
      // both operands) is merged.
      const ZERO = { left: 0, top: 0, right: 0, bottom: 0 };
      const help = makeElementInfo({ text: 'Help', role: 'button', bounds: ROW });
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(
          formatSelector(selector).includes('link')
            ? [makeElementInfo({ text: '', role: 'link', bounds: ZERO }), help]
            : [makeElementInfo({ text: '', role: 'button', bounds: ZERO }), makeElementInfo({ text: '', role: 'button', bounds: ZERO }), help])));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const links = new ElementHandle(client, _role('link'), 5000);
      expect(await buttons.count()).toBe(3);
      const els = await buttons.or(links)._resolveAll();
      // Screen order: the positioned 'Help' row first, then the geometry-less
      // clipped entries in operand order (left's two buttons, right's link).
      expect(els.map((e) => [e.role, e.text])).toEqual([['button', 'Help'], ['button', ''], ['button', ''], ['link', '']]);
    });

    it('honours a positional index on either operand (PILOT-347)', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
      ];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(formatSelector(selector).includes('getByRole') ? rows : [makeElementInfo({ text: 'Help', bounds: { left: 0, top: 300, right: 400, bottom: 340 } })])));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const help = new ElementHandle(client, _text('Help'), 5000);
      expect((await buttons.first().or(help)._resolveAll()).map((e) => e.text)).toEqual(['Item 1', 'Help']);
      // Screen order, not operand order: Item 2 (top 160) is above Help (300).
      expect((await help.or(buttons.last())._resolveAll()).map((e) => e.text)).toEqual(['Item 2', 'Help']);
      // The union's own index composes with an operand index, each applied
      // exactly once, over the union's SCREEN order — first() on a union is
      // the topmost match regardless of which operand contributed it.
      expect((await buttons.first().or(help).last().find()).text).toBe('Help');
      expect((await help.or(buttons.first()).first().find()).text).toBe('Item 1');
    });

    it('an out-of-range operand index leaves the union to the other operand', async () => {
      const rows = [
        makeElementInfo({ text: 'Item 1', role: 'button', bounds: ROW }),
        makeElementInfo({ text: 'Item 2', role: 'button', bounds: OTHER_ROW }),
      ];
      const findElements = vi.fn(async (selector: Selector) =>
        makeFindElementsResponse(churn(formatSelector(selector).includes('getByRole') ? rows : [makeElementInfo({ text: 'Help', bounds: { left: 0, top: 300, right: 400, bottom: 340 } })])));
      const client = makeMockClient({ findElements });
      const buttons = new ElementHandle(client, _role('button'), 5000);
      const help = new ElementHandle(client, _text('Help'), 5000);
      expect((await buttons.nth(7).or(help)._resolveAll()).map((e) => e.text)).toEqual(['Help']);
      expect((await help.or(buttons.nth(-9))._resolveAll()).map((e) => e.text)).toEqual(['Help']);
      // Both operands empty: an empty union, reported — not thrown — by count().
      expect(await buttons.nth(7).or(help.nth(3)).count()).toBe(0);
    });
  });
});

// ─── Chaining multiple and()/or() ───

describe('chaining and()', () => {
  it('a.and(b).and(c) matches elements in all three', async () => {
    const shared = makeElementInfo({ elementId: 'e1', text: 'Submit' });
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'B') {
        return makeFindElementsResponse([
          shared,
          makeElementInfo({ elementId: 'e2', text: 'Other' }),
        ]);
      }
      if (proto.text === 'C') {
        return makeFindElementsResponse([shared]);
      }
      // A
      return makeFindElementsResponse([
        shared,
        makeElementInfo({ elementId: 'e3', text: 'Extra' }),
      ]);
    });
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _text('A'), 5000);
    const b = new ElementHandle(client, _text('B'), 5000);
    const c = new ElementHandle(client, _text('C'), 5000);
    const count = await a.and(b).and(c).count();
    expect(count).toBe(1);
    const result = await a.and(b).and(c).first().find();
    expect(result.text).toBe('Submit');
  });
});

describe('chaining or()', () => {
  it('a.or(b).or(c) matches elements in any of the three', async () => {
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'A') return makeFindElementsResponse([makeElementInfo({ elementId: 'e1', text: 'A' })]);
      if (proto.text === 'B') return makeFindElementsResponse([makeElementInfo({ elementId: 'e2', text: 'B' })]);
      if (proto.text === 'C') return makeFindElementsResponse([makeElementInfo({ elementId: 'e3', text: 'C' })]);
      return makeFindElementsResponse([]);
    });
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _text('A'), 5000);
    const b = new ElementHandle(client, _text('B'), 5000);
    const c = new ElementHandle(client, _text('C'), 5000);
    const count = await a.or(b).or(c).count();
    expect(count).toBe(3);
  });
});

// ─── Composition / integration ───

describe('method composition', () => {
  it('filter().first() works correctly', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const result = await handle.filter({ hasNotText: 'Apple' }).first().find();
    expect(result.text).toBe('Banana');
  });

  it('or().nth() works correctly', async () => {
    const aEls = [makeElementInfo({ elementId: 'e1', text: 'A' })];
    const bEls = [makeElementInfo({ elementId: 'e2', text: 'B' })];
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'A') return makeFindElementsResponse(aEls);
      return makeFindElementsResponse(bEls);
    });
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _text('A'), 5000);
    const b = new ElementHandle(client, _text('B'), 5000);
    const result = await a.or(b).nth(1).find();
    expect(result.text).toBe('B');
  });

  it('all() handles resolve correctly for iteration with assertions', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const items = await handle.all();

    // Simulate the Playwright-style pattern: iterate and check visibility
    for (const item of items) {
      const info = await item.find();
      expect(info.visible).toBe(true);
    }
  });

  it('action methods on unmodified handle pass the direct selector to the agent', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ tap });
    const sel = _text('Button');
    const handle = new ElementHandle(client, sel, 5000);

    await handle.tap();

    // findElements runs once for the strict-mode uniqueness check
    // (PILOT-226), but the action itself still receives the raw selector —
    // the agent re-resolves it on-device.
    expect(client.findElements).toHaveBeenCalled();
    // tap forwards the remaining budget from _waitForEnabled(), which is
    // `deadline - Date.now()` — on a slow tick CI run that can be 4999ms
    // rather than exactly 5000. Assert the call shape, not the exact value.
    expect(tap).toHaveBeenCalledWith(sel, expect.any(Number));
  });

  it('modified handle dispatches by element id (no derived selector)', async () => {
    const tap = vi.fn(async () => successResponse());
    const elWithDesc = makeElementInfo({
      elementId: 'e1',
      text: '',
      resourceId: '',
      contentDescription: 'Close button',
    });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([elWithDesc])),
      tap,
    });
    const handle = new ElementHandle(client, _role('button'), 5000);
    await handle.first().tap();

    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'e1');
  });

  it('filter().and() applies filter before intersection, not after', async () => {
    // a has elements e1 ("Apple"), e2 ("Banana"), e3 ("Cherry")
    // b has elements e2 ("Banana")
    // a.filter({ hasText: "an" }).and(b) should:
    //   1. Filter a → [e2 "Banana"] (only one contains "an")
    //   2. Intersect with b → [e2 "Banana"]
    // NOT: intersect first → [e2], then filter → [e2] (same result here but different semantics)
    const aEls = [
      makeElementInfo({ elementId: 'e1', text: 'Apple' }),
      makeElementInfo({ elementId: 'e2', text: 'Banana' }),
      makeElementInfo({ elementId: 'e3', text: 'Cherry' }),
    ];
    const bEls = [
      makeElementInfo({ elementId: 'e2', text: 'Banana' }),
      makeElementInfo({ elementId: 'e3', text: 'Cherry' }),
    ];
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'B') return makeFindElementsResponse(bEls);
      return makeFindElementsResponse(aEls);
    });
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _text('A'), 5000);
    const b = new ElementHandle(client, _text('B'), 5000);

    // Without the fix, filter would be applied after and(), giving wrong results
    const count = await a.filter({ hasText: 'an' }).and(b).count();
    expect(count).toBe(1);
    const result = await a.filter({ hasText: 'an' }).and(b).first().find();
    expect(result.text).toBe('Banana');
  });

  it('acts on an element with no addressable property via its cached id', async () => {
    // Element-id addressing means even a property-less element (no resourceId,
    // contentDescription, or text) is actionable — the agent has it cached.
    const tap = vi.fn(async () => successResponse());
    const bareEl = makeElementInfo({
      elementId: 'e1',
      text: '',
      resourceId: '',
      contentDescription: '',
    });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([bareEl])),
      tap,
    });
    const handle = new ElementHandle(client, _role('button'), 5000);
    await handle.first().tap();
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'e1');
  });

  it('doubleTap() on nth handle targets the resolved element by id', async () => {
    const doubleTap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      doubleTap,
    });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    await handle.nth(1).doubleTap();
    expect(doubleTap).toHaveBeenCalledWith(undefined, expect.any(Number), expect.any(Number), 'el-2');
  });

  it('a.and(b).filter(F) applies filter after intersection', async () => {
    // a has e1 ("Apple"), e2 ("Banana"), e3 ("Cherry")
    // b has e1 ("Apple"), e2 ("Banana")
    // a.and(b) = [e1, e2], then .filter({ hasText: "an" }) = [e2 "Banana"]
    // This is DIFFERENT from a.filter(F).and(b) which is:
    //   a.filter(F) = [e2], then AND b = [e2]
    const aEls = [
      makeElementInfo({ elementId: 'e1', text: 'Apple' }),
      makeElementInfo({ elementId: 'e2', text: 'Banana' }),
      makeElementInfo({ elementId: 'e3', text: 'Cherry' }),
    ];
    const bEls = [
      makeElementInfo({ elementId: 'e1', text: 'Apple' }),
      makeElementInfo({ elementId: 'e2', text: 'Banana' }),
    ];
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'B') return makeFindElementsResponse(bEls);
      return makeFindElementsResponse(aEls);
    });
    const client = makeMockClient({ findElements });

    const a = new ElementHandle(client, _text('A'), 5000);
    const b = new ElementHandle(client, _text('B'), 5000);

    // a.and(b).filter(F): intersection first, then filter
    const result = await a.and(b).filter({ hasText: 'an' }).count();
    expect(result).toBe(1);
    const el = await a.and(b).filter({ hasText: 'an' }).first().find();
    expect(el.text).toBe('Banana');

    // Verify it's different from a.filter(F).and(b) when results would differ:
    // a.filter({ hasNotText: 'Apple' }) = [e2 Banana, e3 Cherry]
    // then .and(b) = intersection with [e1, e2] = [e2 Banana]
    const altResult = await a.filter({ hasNotText: 'Apple' }).and(b).count();
    expect(altResult).toBe(1); // Only Banana in both
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Element Actions tests (PILOT-2: PILOT-18 through PILOT-28)
// ═══════════════════════════════════════════════════════════════════════

// ─── doubleTap() (PILOT-18) ───

describe('doubleTap()', () => {
  it('delegates to client.doubleTap with selector and timeout', async () => {
    const doubleTap = vi.fn(async () => successResponse());
    const client = makeMockClient({ doubleTap });
    const sel = _text('Button');
    const handle = new ElementHandle(client, sel, 4000);
    await handle.doubleTap();
    expect(doubleTap).toHaveBeenCalledWith(sel, expect.any(Number), 0);
  });

  it('passes intervalMs to client.doubleTap when specified', async () => {
    const doubleTap = vi.fn(async () => successResponse());
    const client = makeMockClient({ doubleTap });
    const sel = _text('Button');
    const handle = new ElementHandle(client, sel, 4000);
    await handle.doubleTap({ intervalMs: 100 });
    expect(doubleTap).toHaveBeenCalledWith(sel, expect.any(Number), 100);
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      doubleTap: vi.fn(async () => failureResponse('Double tap target not found')),
    });
    const handle = new ElementHandle(client, _text('Missing'), 5000);
    await expect(handle.doubleTap()).rejects.toThrow('Double tap target not found');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      doubleTap: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.doubleTap()).rejects.toThrow('Double tap failed');
  });

  it('unmodified handle passes the direct selector to the agent', async () => {
    const doubleTap = vi.fn(async () => successResponse());
    const client = makeMockClient({ doubleTap });
    const sel = _text('Button');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.doubleTap();
    // findElements runs once for the strict-mode uniqueness check (PILOT-226)
    expect(client.findElements).toHaveBeenCalled();
    expect(doubleTap).toHaveBeenCalledWith(sel, expect.any(Number), 0);
  });
});

// ─── dragTo() (PILOT-19) ───

describe('dragTo()', () => {
  it('delegates to client.dragAndDrop with source and target selectors', async () => {
    const dragAndDrop = vi.fn(async () => successResponse());
    const client = makeMockClient({ dragAndDrop });
    const sourceSel = _text('Item 1');
    const targetSel = _text('Drop Zone');
    const source = new ElementHandle(client, sourceSel, 5000);
    const target = new ElementHandle(client, targetSel, 5000);
    await source.dragTo(target);
    // Unmodified handles → both ends dispatched by selector (no element ids).
    expect(dragAndDrop).toHaveBeenCalledWith(sourceSel, targetSel, expect.any(Number), {
      sourceElementId: undefined,
      targetElementId: undefined,
    });
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      dragAndDrop: vi.fn(async () => failureResponse('Drag failed')),
    });
    const source = new ElementHandle(client, _text('Item'), 5000);
    const target = new ElementHandle(client, _text('Zone'), 5000);
    await expect(source.dragTo(target)).rejects.toThrow('Drag failed');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      dragAndDrop: vi.fn(async () => failureResponse('')),
    });
    const source = new ElementHandle(client, _text('Item'), 5000);
    const target = new ElementHandle(client, _text('Zone'), 5000);
    await expect(source.dragTo(target)).rejects.toThrow('Drag and drop failed');
  });

  it('targets each end by its resolved element id for modified handles', async () => {
    const dragAndDrop = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      dragAndDrop,
    });
    const source = new ElementHandle(client, _role('listitem'), 5000);
    const target = new ElementHandle(client, _role('listitem'), 5000);
    await source.first().dragTo(target.last());
    // first() → el-1, last() → el-3; both ends addressed by id, no selectors.
    expect(dragAndDrop).toHaveBeenCalledWith(undefined, undefined, expect.any(Number), {
      sourceElementId: 'el-1',
      targetElementId: 'el-3',
    });
  });
});

// ─── setChecked() (PILOT-20) ───

describe('setChecked()', () => {
  it('taps when current state differs from desired state and verifies', async () => {
    const tap = vi.fn(async () => successResponse());
    let callCount = 0;
    const client = makeMockClient({
      findElements: vi.fn(async () => {
        callCount++;
        // First call: unchecked, second call (verification): checked
        const checked = callCount > 1;
        return makeFindElementsResponse([makeElementInfo({ checked, text: 'Switch', resourceId: 'sw1' })]);
      }),
      tap,
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    await handle.setChecked(true);
    expect(tap).toHaveBeenCalled();
  });

  it('setChecked() on a handle from all() confirms the change from a fresh read — one tap, no blind re-tap (review follow-up)', async () => {
    // The confirmation must read the device (a handle from all() is a live
    // nth(i) locator, never a capture) or it would double-toggle.
    const device = { checked: [false, false] };
    const tap = vi.fn(async (_sel: unknown, _t: unknown, id?: string) => {
      const i = Number(id!.slice(1));
      device.checked[i] = !device.checked[i];
      return successResponse();
    });
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(device.checked.map((c, i) => makeElementInfo({ elementId: `s${i}`, role: 'switch', checked: c }))));
    const client = makeMockClient({ findElements, tap });
    const rows = await new ElementHandle(client, _role('switch'), 5000).all();
    await withFakeClock(10_000, () => rows[1].setChecked(true));
    expect(tap).toHaveBeenCalledTimes(1);
    expect(device.checked).toEqual([false, true]);
  });

  it('does not treat a covered-element failure as stale, even when the cover says "stale" (PILOT-223)', async () => {
    const findElements = vi.fn(async () =>
      makeFindElementsResponse([makeElementInfo({ elementId: 'sw', checked: false, text: 'Switch', resourceId: 'sw1' })]));
    const tap = vi.fn(async () => ({
      ...failureResponse('Element is covered by button "Stale data", so a touch would land on it instead'),
      errorType: 'ELEMENT_COVERED',
    }));
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    await expect(handle.setChecked(true)).rejects.toThrow(/covered by button "Stale data"/);
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('on a stale retry, skips the tap if the re-resolved element is already in the desired state', async () => {
    // First resolve: unchecked (so it decides to tap). The tap fails stale.
    // The re-resolve sees it already checked (the change that staled it set it)
    // → must NOT tap again (a second tap would uncheck it).
    let findCount = 0;
    const findElements = vi.fn(async () => {
      findCount += 1;
      return makeFindElementsResponse([
        makeElementInfo({ elementId: 'sw', checked: findCount > 1, text: 'Switch', resourceId: 'sw1' }),
      ]);
    });
    let tapCount = 0;
    const tap = vi.fn(async () => {
      tapCount += 1;
      return tapCount === 1
        ? failureResponse("Element 'sw' not found. It may have gone stale.")
        : successResponse();
    });
    const client = makeMockClient({ findElements, tap });
    // Modified handle → dispatches by element id (the path the stale retry guards).
    const handle = new ElementHandle(client, _text('Switch'), 5000).first();
    await handle.setChecked(true);
    // Only the first (stale) tap happened; the retry was skipped because the
    // re-resolved switch was already checked.
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('on a stale retry, taps the fresh element when still not in the desired state', async () => {
    let findCount = 0;
    const findElements = vi.fn(async () => {
      findCount += 1;
      // Stays unchecked until after the retry tap (call 3 = post-tap verify).
      return makeFindElementsResponse([
        makeElementInfo({ elementId: 'sw', checked: findCount >= 3, text: 'Switch', resourceId: 'sw1' }),
      ]);
    });
    let tapCount = 0;
    const tap = vi.fn(async () => {
      tapCount += 1;
      return tapCount === 1
        ? failureResponse("Element 'sw' not found. It may have gone stale.")
        : successResponse();
    });
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Switch'), 5000).first();
    await handle.setChecked(true);
    // Stale first tap → re-resolve still unchecked → retry tap (dispatched by id).
    expect(tap).toHaveBeenCalledTimes(2);
    expect(tap).toHaveBeenNthCalledWith(2, undefined, expect.any(Number), 'sw');
  });

  it('does not tap when current state matches desired state', async () => {
    const tap = vi.fn(async () => successResponse());
    const el = makeElementInfo({ checked: true, text: 'Switch', resourceId: 'sw1' });
    const findResult = { requestId: '1', found: true, element: el, errorMessage: '' };
    const client = makeMockClient({
      findElement: vi.fn(async () => findResult),
      findElements: vi.fn(async () => makeFindElementsResponse([el])),
      tap,
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    await handle.setChecked(true);
    expect(tap).not.toHaveBeenCalled();
  });

  it('taps to uncheck when element is checked and desired is false', async () => {
    const tap = vi.fn(async () => successResponse());
    let callCount = 0;
    const makEl = () => { callCount++; return makeElementInfo({ checked: callCount <= 1, text: 'Switch', resourceId: 'sw1' }); };
    const client = makeMockClient({
      findElement: vi.fn(async () => ({ requestId: '1', found: true, element: makEl(), errorMessage: '' })),
      findElements: vi.fn(async () => makeFindElementsResponse([makEl()])),
      tap,
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    await handle.setChecked(false);
    expect(tap).toHaveBeenCalled();
  });

  it('throws when tap fails', async () => {
    const el = makeElementInfo({ checked: false, text: 'Switch', resourceId: 'sw1' });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([el])),
      tap: vi.fn(async () => failureResponse('Tap failed')),
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    await expect(handle.setChecked(true)).rejects.toThrow('Tap failed');
  });

  it('throws when state does not change after tap', async () => {
    const tap = vi.fn(async () => successResponse());
    // Always returns unchecked — simulates a non-responsive checkbox
    const el = makeElementInfo({ checked: false, text: 'Switch', resourceId: 'sw1' });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([el])),
      tap,
    });
    // Use a short timeout so the retry loop exhausts quickly in the test
    const handle = new ElementHandle(client, _text('Switch'), 1500);
    await expect(handle.setChecked(true)).rejects.toThrow('did not change after tap');
    // With retry, tap should have been called more than once
    expect(tap.mock.calls.length).toBeGreaterThanOrEqual(1);
  }, 10000);

  it('works on modified handles', async () => {
    const tap = vi.fn(async () => successResponse());
    let callCount = 0;
    const client = makeMockClient({
      findElements: vi.fn(async () => {
        callCount++;
        const items = [
          makeElementInfo({ elementId: 'e1', text: 'Switch 1', resourceId: 'sw1', checked: true }),
          makeElementInfo({
            elementId: 'e2',
            text: 'Switch 2',
            resourceId: 'sw2',
            // First call: unchecked, second call (verification): checked
            checked: callCount > 1,
          }),
        ];
        return makeFindElementsResponse(items);
      }),
      tap,
    });
    const handle = new ElementHandle(client, _role('switch'), 5000);
    await handle.nth(1).setChecked(true);
    // Dispatched by the resolved switch's cached id 'e2'.
    expect(tap).toHaveBeenCalledWith(undefined, expect.any(Number), 'e2');
  });
});

// ─── selectOption() (PILOT-21) ───

describe('selectOption()', () => {
  it('delegates to client.selectOption with string option', async () => {
    const selectOption = vi.fn(async () => successResponse());
    const client = makeMockClient({ selectOption });
    const sel = _text('Dropdown');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.selectOption('Option 2');
    expect(selectOption).toHaveBeenCalledWith(sel, 'Option 2', expect.any(Number));
  });

  it('delegates to client.selectOption with index option', async () => {
    const selectOption = vi.fn(async () => successResponse());
    const client = makeMockClient({ selectOption });
    const sel = _text('Dropdown');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.selectOption({ index: 1 });
    expect(selectOption).toHaveBeenCalledWith(sel, { index: 1 }, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      selectOption: vi.fn(async () => failureResponse('Option not found')),
    });
    const handle = new ElementHandle(client, _text('Dropdown'), 5000);
    await expect(handle.selectOption('Missing')).rejects.toThrow('Option not found');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      selectOption: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.selectOption('A')).rejects.toThrow('Select option failed');
  });
});

// ─── screenshot() (PILOT-22) ───

describe('screenshot()', () => {
  it('delegates to client.takeElementScreenshot and returns Buffer', async () => {
    const takeElementScreenshot = vi.fn(async () => screenshotResponse());
    const client = makeMockClient({ takeElementScreenshot });
    const sel = _text('Image');
    const handle = new ElementHandle(client, sel, 5000);
    const result = await handle.screenshot();
    expect(takeElementScreenshot).toHaveBeenCalledWith(sel, expect.any(Number));
    expect(result).toEqual(Buffer.from('PNG_DATA'));
  });

  it('targets the resolved element by id for modified handles', async () => {
    const takeElementScreenshot = vi.fn(async () => screenshotResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(threeItems)),
      takeElementScreenshot,
    });
    const handle = new ElementHandle(client, _role('image'), 5000);
    await handle.first().screenshot();
    expect(takeElementScreenshot).toHaveBeenCalledWith(undefined, expect.any(Number), 'el-1');
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      takeElementScreenshot: vi.fn(async () => ({
        requestId: '1',
        success: false,
        data: Buffer.alloc(0),
        errorMessage: 'Screenshot capture failed',
      })),
    });
    const handle = new ElementHandle(client, _text('Image'), 5000);
    await expect(handle.screenshot()).rejects.toThrow('Screenshot capture failed');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      takeElementScreenshot: vi.fn(async () => ({
        requestId: '1',
        success: false,
        data: Buffer.alloc(0),
        errorMessage: '',
      })),
    });
    const handle = new ElementHandle(client, _text('Image'), 5000);
    await expect(handle.screenshot()).rejects.toThrow('Element screenshot failed');
  });
});

// ─── boundingBox() (PILOT-23) ───

describe('boundingBox()', () => {
  it('returns bounding box from element bounds', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ bounds: { left: 10, top: 20, right: 110, bottom: 70 } }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Header'), 5000);
    const box = await handle.boundingBox();
    expect(box).toEqual({ x: 10, y: 20, width: 100, height: 50 });
  });

  it('returns null when element has no bounds', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ bounds: undefined }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Header'), 5000);
    const box = await handle.boundingBox();
    expect(box).toBeNull();
  });

  it('works on modified handles', async () => {
    const items = [
      makeElementInfo({ elementId: 'e1', text: 'A', resourceId: 'a', bounds: { left: 0, top: 0, right: 50, bottom: 50 } }),
      makeElementInfo({ elementId: 'e2', text: 'B', resourceId: 'b', bounds: { left: 50, top: 0, right: 150, bottom: 80 } }),
    ];
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(items)),
    });
    const handle = new ElementHandle(client, _role('button'), 5000);
    const box = await handle.last().boundingBox();
    expect(box).toEqual({ x: 50, y: 0, width: 100, height: 80 });
  });

  it('waits for a late element on a modified handle instead of failing on the first empty read (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls < 3
        ? makeFindElementsResponse([])
        : makeFindElementsResponse([makeElementInfo({ elementId: 'e1', bounds: { left: 0, top: 0, right: 50, bottom: 50 } })]));
    const client = makeMockClient({ findElements });
    const box = await withFakeClock(5000, () => new ElementHandle(client, _role('button'), 5000).first().boundingBox());
    expect(box).toEqual({ x: 0, y: 0, width: 50, height: 50 });
    expect(calls).toBe(3);
  });

  it('reports a timed-out wait on a modified handle, not a single-read positional miss (review follow-up)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    await expect(withFakeClock(5000, () => new ElementHandle(client, _role('button'), 1000).first().boundingBox()))
      .rejects.toThrow(/was not found after waiting 1000ms\. To find a locator that matches, pick the element in UI mode/);
  });
});

// ─── pinchIn() / pinchOut() (PILOT-24) ───

describe('pinchIn()', () => {
  it('delegates to client.pinchZoom with default scale 0.5', async () => {
    const pinchZoom = vi.fn(async () => successResponse());
    const client = makeMockClient({ pinchZoom });
    const sel = _text('Map');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.pinchIn();
    expect(pinchZoom).toHaveBeenCalledWith(sel, 0.5, expect.any(Number));
  });

  it('accepts custom scale', async () => {
    const pinchZoom = vi.fn(async () => successResponse());
    const client = makeMockClient({ pinchZoom });
    const sel = _text('Map');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.pinchIn({ scale: 0.3 });
    expect(pinchZoom).toHaveBeenCalledWith(sel, 0.3, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      pinchZoom: vi.fn(async () => failureResponse('Pinch failed')),
    });
    const handle = new ElementHandle(client, _text('Map'), 5000);
    await expect(handle.pinchIn()).rejects.toThrow('Pinch failed');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      pinchZoom: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.pinchIn()).rejects.toThrow('Pinch in failed');
  });
});

// PILOT-825: a scale that is not a pinch in the asked direction is refused
// before any device work, instead of being sent as a no-op (or opposite) pinch.
describe('pinch scale validation', () => {
  const cases: Array<[string, (h: ElementHandle) => Promise<void>, RegExp]> = [
    ['pinchIn scale 1', (h) => h.pinchIn({ scale: 1 }), /pinchIn\(\) scale must be between 0 and 1 \(exclusive\), got 1/],
    ['pinchIn scale above 1', (h) => h.pinchIn({ scale: 2 }), /pinchIn\(\) scale must be between 0 and 1 \(exclusive\), got 2; use pinchOut\(\) to zoom in/],
    ['pinchIn scale 0', (h) => h.pinchIn({ scale: 0 }), /pinchIn\(\) scale must be between 0 and 1 \(exclusive\), got 0/],
    ['pinchIn negative scale', (h) => h.pinchIn({ scale: -0.5 }), /got -0\.5/],
    ['pinchIn NaN scale', (h) => h.pinchIn({ scale: Number.NaN }), /got NaN/],
    ['pinchOut scale 1', (h) => h.pinchOut({ scale: 1 }), /pinchOut\(\) scale must be a finite number above 1, got 1/],
    ['pinchOut scale below 1', (h) => h.pinchOut({ scale: 0.5 }), /pinchOut\(\) scale must be a finite number above 1, got 0\.5; use pinchIn\(\) to zoom out/],
    ['pinchOut infinite scale', (h) => h.pinchOut({ scale: Number.POSITIVE_INFINITY }), /got Infinity/],
  ];
  for (const [name, call, message] of cases) {
    it(`refuses ${name} without touching the device`, async () => {
      const client = makeMockClient({ pinchZoom: vi.fn(async () => successResponse()) });
      const handle = new ElementHandle(client, _text('Map'), 5000);
      await expect(call(handle)).rejects.toThrow(message);
      expect(client.pinchZoom).not.toHaveBeenCalled();
      expect(client.findElement).not.toHaveBeenCalled();
    });
  }
});

describe('pinchOut()', () => {
  it('delegates to client.pinchZoom with default scale 2.0', async () => {
    const pinchZoom = vi.fn(async () => successResponse());
    const client = makeMockClient({ pinchZoom });
    const sel = _text('Map');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.pinchOut();
    expect(pinchZoom).toHaveBeenCalledWith(sel, 2.0, expect.any(Number));
  });

  it('accepts custom scale', async () => {
    const pinchZoom = vi.fn(async () => successResponse());
    const client = makeMockClient({ pinchZoom });
    const sel = _text('Map');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.pinchOut({ scale: 3.0 });
    expect(pinchZoom).toHaveBeenCalledWith(sel, 3.0, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      pinchZoom: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.pinchOut()).rejects.toThrow('Pinch out failed');
  });
});

// ─── focus() / blur() (PILOT-25) ───

describe('focus()', () => {
  it('delegates to client.focus with selector and timeout', async () => {
    const focus = vi.fn(async () => successResponse());
    const client = makeMockClient({ focus });
    const sel = _text('Email');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.focus();
    expect(focus).toHaveBeenCalledWith(sel, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      focus: vi.fn(async () => failureResponse('Cannot focus')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.focus()).rejects.toThrow('Cannot focus');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      focus: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.focus()).rejects.toThrow('Focus failed');
  });

  it('unmodified handle passes the direct selector to the agent', async () => {
    const focus = vi.fn(async () => successResponse());
    const client = makeMockClient({ focus });
    const sel = _text('Input');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.focus();
    // findElements runs once for the strict-mode uniqueness check (PILOT-226)
    expect(client.findElements).toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith(sel, expect.any(Number));
  });
});

describe('blur()', () => {
  it('delegates to client.blur with selector and timeout', async () => {
    const blur = vi.fn(async () => successResponse());
    const client = makeMockClient({ blur });
    const sel = _text('Email');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.blur();
    expect(blur).toHaveBeenCalledWith(sel, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      blur: vi.fn(async () => failureResponse('Cannot blur')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.blur()).rejects.toThrow('Cannot blur');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      blur: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.blur()).rejects.toThrow('Blur failed');
  });
});

// ─── isChecked() (PILOT-26) ───

describe('isChecked()', () => {
  it('returns true when element is checked', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ checked: true })])),
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    expect(await handle.isChecked()).toBe(true);
  });

  it('returns false when element is not checked', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ checked: false })])),
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000);
    expect(await handle.isChecked()).toBe(false);
  });

  it('waits for the element and throws when it never appears (Playwright contract, unlike isVisible)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    const handle = new ElementHandle(client, _text('Switch'), 600);
    await expect(withFakeClock(5000, () => handle.isChecked())).rejects.toThrow(/was not found after waiting 600ms/);
  });
});

// ─── inputValue() (PILOT-27) ───

describe('inputValue()', () => {
  it('returns the text value of the element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ text: 'user@example.com' })])),
    });
    const handle = new ElementHandle(client, _text('Email'), 5000);
    expect(await handle.inputValue()).toBe('user@example.com');
  });

  it('returns empty string when field is empty', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ text: '' })])),
    });
    const handle = new ElementHandle(client, _text('Email'), 5000);
    expect(await handle.inputValue()).toBe('');
  });
});

// ─── highlight() (PILOT-28) ───

describe('highlight()', () => {
  it('delegates to client.highlight with selector and timeout', async () => {
    const highlight = vi.fn(async () => successResponse());
    const client = makeMockClient({ highlight });
    const sel = _text('Submit');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.highlight();
    expect(highlight).toHaveBeenCalledWith(sel, undefined, expect.any(Number));
  });

  it('passes durationMs option', async () => {
    const highlight = vi.fn(async () => successResponse());
    const client = makeMockClient({ highlight });
    const sel = _text('Submit');
    const handle = new ElementHandle(client, sel, 5000);
    await handle.highlight({ durationMs: 2000 });
    expect(highlight).toHaveBeenCalledWith(sel, 2000, expect.any(Number));
  });

  it('throws on failure', async () => {
    const client = makeMockClient({
      highlight: vi.fn(async () => failureResponse('Highlight failed')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.highlight()).rejects.toThrow('Highlight failed');
  });

  it('throws default message when errorMessage is empty', async () => {
    const client = makeMockClient({
      highlight: vi.fn(async () => failureResponse('')),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.highlight()).rejects.toThrow('Highlight failed');
  });
});

// ─── waitFor ───

describe('waitFor', () => {
  it('resolves immediately when element is already visible (default state)', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ visible: true }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor();
  });

  it('resolves immediately for state "attached" when element exists', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ visible: false }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'attached' });
  });

  it('resolves immediately for state "hidden" when element does not exist', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'hidden' });
  });

  it('resolves for state "hidden" when element exists but is not visible', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ visible: false }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'hidden' });
  });

  it('resolves immediately for state "detached" when element does not exist', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'detached' });
  });

  it('polls until element becomes visible', async () => {
    let callCount = 0;
    const client = makeMockClient({
      findElements: vi.fn(async () => {
        callCount++;
        if (callCount < 3) return makeFindElementsResponse([]);
        return makeFindElementsResponse([makeElementInfo({ visible: true })]);
      }),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'visible' });
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it('aborts the poll loop promptly when the client abort signal fires (PILOT-222)', async () => {
    const ac = new AbortController();
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
      _getAbortSignal: vi.fn(() => ac.signal),
    } as Partial<TapsmithGrpcClient>);
    // Long timeout: only the abort can end this wait inside vitest's budget.
    const handle = new ElementHandle(client, _text('Hello'), 60_000);
    const wait = handle.waitFor({ state: 'visible' });
    setTimeout(() => ac.abort(), 20);
    // Must surface the abort, NOT the "did not reach state" timeout error.
    await expect(wait).rejects.toSatisfy(isAbortError);
  });

  it('polls until element becomes detached', async () => {
    let callCount = 0;
    const client = makeMockClient({
      findElements: vi.fn(async () => {
        callCount++;
        if (callCount < 3) return makeFindElementsResponse([makeElementInfo()]);
        return makeFindElementsResponse([]);
      }),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await handle.waitFor({ state: 'detached' });
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it('throws after timeout when state is not reached', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 500);
    await expect(handle.waitFor({ state: 'visible', timeout: 500 }))
      .rejects.toThrow(/did not reach state "visible" after 500ms/);
  });

  it('respects custom timeout option', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ visible: false }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 30000);
    const start = Date.now();
    await expect(handle.waitFor({ state: 'visible', timeout: 300 }))
      .rejects.toThrow(/did not reach state "visible"/);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
  });

  it('propagates infrastructure errors instead of polling', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => { throw new Error('gRPC unavailable'); }),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000);
    await expect(handle.waitFor()).rejects.toThrow('gRPC unavailable');
  });

  it('works with .first() modifier', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'a', visible: true }),
        makeElementInfo({ elementId: 'b', visible: true }),
      ])),
    });
    const handle = new ElementHandle(client, _text('Hello'), 5000).first();
    await handle.waitFor({ state: 'visible' });
  });

  it('respects nthIndex — only checks the targeted element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'a', visible: false }),
        makeElementInfo({ elementId: 'b', visible: true }),
      ])),
    });
    // .first() targets index 0 which is NOT visible
    const handle = new ElementHandle(client, _text('Hello'), 500).first();
    await expect(handle.waitFor({ state: 'visible', timeout: 500 }))
      .rejects.toThrow(/did not reach state "visible"/);
  });

  it('respects nthIndex for detached state with .last()', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([
        makeElementInfo({ elementId: 'a' }),
        makeElementInfo({ elementId: 'b' }),
      ])),
    });
    // .last() targets index -1 which exists — so 'detached' should fail
    const handle = new ElementHandle(client, _text('Hello'), 500).last();
    await expect(handle.waitFor({ state: 'detached', timeout: 500 }))
      .rejects.toThrow(/did not reach state "detached"/);
  });
});

// ─── isEditable ───

describe('isEditable', () => {
  it('returns true for enabled textfield', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ role: 'textfield', enabled: true })])),
    });
    const handle = new ElementHandle(client, _text('Email'), 5000);
    expect(await handle.isEditable()).toBe(true);
  });

  it('returns false for disabled textfield', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ role: 'textfield', enabled: false })])),
    });
    const handle = new ElementHandle(client, _text('Email'), 5000);
    expect(await handle.isEditable()).toBe(false);
  });

  it('returns false for non-textfield element', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([makeElementInfo({ role: 'button', enabled: true })])),
    });
    const handle = new ElementHandle(client, _text('Submit'), 5000);
    expect(await handle.isEditable()).toBe(false);
  });

  it('waits for the element and throws when it never appears (Playwright contract, unlike isVisible)', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    const handle = new ElementHandle(client, _text('Email'), 600);
    await expect(withFakeClock(5000, () => handle.isEditable())).rejects.toThrow(/was not found after waiting 600ms/);
  });

  it('waits through a screen transition on a modified handle too (.first()) — review follow-up', async () => {
    // Modified handles used to route through the single-shot _resolveOne() and
    // fail instantly with "nth(0): expected at least 1 element(s)" mid-transition.
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls < 3
        ? makeFindElementsResponse([])
        : makeFindElementsResponse([makeElementInfo({ role: 'textfield', enabled: true })]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('textfield'), 5000).first();
    expect(await handle.isEditable()).toBe(true);
    expect(calls).toBe(3);
  });

  it('throws the documented "not found after waiting" error on a modified handle when absent', async () => {
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    const handle = new ElementHandle(client, _role('button'), 300).first();
    await expect(handle.isEnabled()).rejects.toThrow(/was not found after waiting 300ms/);
  });

  it('timeout: 0 on an unmodified handle is one real read, not a throw without querying (pre-existing gap)', async () => {
    // _strictResolve returns early at 0 (actions then hand the raw selector to
    // the agent); find() used to fall through to that and throw "Element not
    // found" with zero findElements calls.
    const present = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ enabled: false })]));
    expect(await new ElementHandle(makeMockClient({ findElements: present }), _role('button'), 0).isEnabled()).toBe(false);
    expect(present).toHaveBeenCalledTimes(1);
    // 0 is passed through: the daemon treats it as "use the default deadline".
    expect(present).toHaveBeenCalledWith(expect.anything(), 0);

    const absent = vi.fn(async () => makeFindElementsResponse([]));
    await expect(new ElementHandle(makeMockClient({ findElements: absent }), _role('button'), 0).getText())
      .rejects.toThrow(/Element not found/);
    expect(absent).toHaveBeenCalledTimes(1);

    // Still strict at 0.
    const two = vi.fn(async () => makeFindElementsResponse([
      makeElementInfo({ elementId: 'a', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
      makeElementInfo({ elementId: 'b', bounds: { left: 0, top: 20, right: 10, bottom: 30 } }),
    ]));
    const err = await new ElementHandle(makeMockClient({ findElements: two }), _role('button'), 0).find().catch((e) => e);
    expect(err).toBeInstanceOf(StrictModeViolationError);
  });

  it('keeps the timeout: 0 opt-out single-shot on a modified handle', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    // One error shape for a plain miss, whatever the handle shape (the
    // positional `nth(0): expected at least 1 …` is an implementation detail).
    await expect(new ElementHandle(client, _role('button'), 0).first().isEnabled()).rejects.toThrow(/^Element not found: /);
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('waits through a screen transition before reading (regression guard for e2e is-editable)', async () => {
    // Right after a navigation tap the field may not be in the tree yet; the
    // reader must auto-wait rather than take a single-shot snapshot.
    let calls = 0;
    const findElements = vi.fn(async () =>
      ++calls < 3
        ? makeFindElementsResponse([])
        : makeFindElementsResponse([makeElementInfo({ role: 'textfield', enabled: true })]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Email'), 5000);
    expect(await handle.isEditable()).toBe(true);
    expect(calls).toBe(3);
  });
});

// ─── Same-target duplicate collapsing (PILOT-226) ───
// The iOS accessibility tree exposes some text elements twice: a parent
// StaticText carrying the attributes (testID, traits) and an inner child
// with identical label and pixel-identical bounds. That must not count as
// a strict-mode ambiguity.

describe('same-target duplicate collapsing', () => {
  const parent = makeElementInfo({
    elementId: 'p',
    text: '0',
    resourceId: 'counter-value',
    bounds: { left: 16, top: 674, right: 386, bottom: 751 },
  });
  const childDup = makeElementInfo({
    elementId: 'c',
    text: '0',
    resourceId: '',
    bounds: { left: 16, top: 674, right: 386, bottom: 751 },
  });

  it('tap() does not throw strict violation for an identical parent/child pair', async () => {
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([parent, childDup])),
      tap,
    });
    const handle = new ElementHandle(client, _text('0'), 5000);
    await handle.tap();
    expect(tap).toHaveBeenCalled();
  });

  it('find() resolves to the attribute-carrying first occurrence', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([parent, childDup])),
    });
    const handle = new ElementHandle(client, _text('0'), 5000);
    const el = await handle.find();
    expect(el.resourceId).toBe('counter-value');
  });

  it('count() reports collapsed visual elements', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([parent, childDup])),
    });
    const handle = new ElementHandle(client, _text('0'), 5000);
    expect(await handle.count()).toBe(1);
  });

  it('still throws for distinct elements with the same text at different bounds', async () => {
    const other = makeElementInfo({
      elementId: 'q',
      text: '0',
      bounds: { left: 16, top: 100, right: 386, bottom: 150 },
    });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([other, parent, childDup])),
    });
    const handle = new ElementHandle(client, _text('0'), 5000);
    await expect(handle.tap()).rejects.toThrow(/^strict mode violation/);
  });

  it('does not collapse zero-area elements', async () => {
    const hiddenA = makeElementInfo({ elementId: 'a', text: 'x', bounds: { left: 0, top: 0, right: 0, bottom: 0 } });
    const hiddenB = makeElementInfo({ elementId: 'b', text: 'x', bounds: { left: 0, top: 0, right: 0, bottom: 0 } });
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([hiddenA, hiddenB])),
    });
    const handle = new ElementHandle(client, _text('x'), 5000);
    expect(await handle.count()).toBe(2);
  });
});

describe('strict violation suggestion escaping', () => {
  it('escapes quotes/backslashes/newlines in suggested locators', async () => {
    const elements = [
      makeElementInfo({ text: 'Say "hi"\nnow', bounds: { left: 0, top: 0, right: 10, bottom: 10 } }),
      makeElementInfo({ text: 'Say "hi" later', bounds: { left: 0, top: 20, right: 10, bottom: 30 } }),
    ];
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse(elements)),
    });
    const handle = new ElementHandle(client, _textContains('Say'), 5000);
    const err = await handle.tap().then(
      () => { throw new Error('expected tap to reject'); },
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain('device.getByText("Say \\"hi\\"\\nnow", { exact: true })');
    expect((err as Error).message).toContain('device.getByText("Say \\"hi\\" later", { exact: true })');
  });
});

describe('review follow-ups (PR #124)', () => {
  it('type() on a positional handle auto-waits for the element to appear', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return makeFindElementsResponse(calls >= 3 ? [makeElementInfo({ text: 'Email', resourceId: 'email' })] : []);
    });
    const typeText = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, typeText });
    const handle = new ElementHandle(client, _textContains('Email'), 5000);
    await handle.first().type('hi');
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(typeText).toHaveBeenCalled();
  });

  it('type() throws "not found" after the timeout when the element never appears', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const handle = new ElementHandle(client, _text('Ghost'), 400);
    await expect(handle.type('x')).rejects.toThrow(/was not found after waiting/);
  });

  it('actions surface a daemon errorMessage instead of reporting "not found"', async () => {
    // The error is retried within the budget (it may be a momentary agent
    // blip); when it persists, the deadline surfaces the real cause.
    const client = makeMockClient({
      findElements: vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' })),
    });
    const handle = new ElementHandle(client, _text('X'), 600);
    await expect(handle.tap()).rejects.toThrow(/findElements failed: UiAutomation not connected/);
  });

  it('count() surfaces a daemon errorMessage instead of returning 0', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'agent socket closed' })),
    });
    const handle = new ElementHandle(client, _text('X'), 5000);
    await expect(handle.count()).rejects.toThrow(/findElements failed: agent socket closed/);
  });
});

describe('transient stale snapshot handling (wait-for flake regression)', () => {
  // The Android agent stamps this onto a transient UIAutomator
  // StaleObjectException when the hierarchy changes mid-snapshot (e.g. a
  // React re-render right after a tap). PILOT-226's strict pre-action resolve
  // used to report it as a hard "findElements failed", failing the action
  // even with timeout budget left — the cause of the flaky wait-for tests.
  const STALE_MSG = 'Element is stale (UI changed): null';

  it('tap() retries through a transient stale snapshot and then succeeds', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // First snapshot is stale (UI still re-rendering), the next settles.
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: STALE_MSG }
        : makeFindElementsResponse([makeElementInfo({ text: 'Show banner' })]);
    });
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Show banner'), 5000);

    await handle.tap();

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('a stale snapshot that never settles times out as "not found", not a hard failure', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: STALE_MSG }));
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Show banner'), 400);

    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);
    // Polled across multiple ticks rather than failing fast on the first stale.
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
    expect(tap).not.toHaveBeenCalled();
  });

  it('a persistent daemon error is retried within the budget and surfaces its real cause at the deadline', async () => {
    // A momentary agent internal error (e.g. an exception thrown while the
    // hierarchy is mid-re-render) recovers on the next tick, so actions
    // retry it instead of aborting. When it PERSISTS, the deadline surfaces
    // the real error — not a generic "not found".
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 600);

    await expect(handle.tap()).rejects.toThrow(/findElements failed: UiAutomation not connected/);
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
  });

  it('tap() rides out a momentary agent internal error and then acts', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 5000);

    await handle.tap();

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('waitFor() retries through a transient stale snapshot and then resolves', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: STALE_MSG }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 5000);

    await handle.waitFor({ state: 'visible' });

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('waitFor() retries a persistent daemon error and surfaces its real cause at the deadline', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 600);

    await expect(handle.waitFor({ state: 'visible' })).rejects.toThrow(/findElements failed: UiAutomation not connected/);
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
  });

  it('waitFor() rides out a momentary agent internal error and then resolves', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 5000);

    await handle.waitFor({ state: 'visible' });

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('waitFor({ state: "detached" }) does not resolve off an agent internal error tick', async () => {
    // An error tick is not a confirmed empty set — 'detached' must not
    // falsely resolve on it (the agent may just have blipped mid-re-render
    // while the element is still attached).
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Unknown error' }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 700);

    await expect(handle.waitFor({ state: 'detached' })).rejects.toThrow(/did not reach state "detached"/);
  });

  it('filter({ has }) surfaces a daemon error from child resolution instead of mis-filtering', async () => {
    // Parent resolves fine; the has-probe (child) resolution hits a daemon
    // error. Without surfacing it, childElements=[] would silently filter out
    // every parent and count() would return 0 instead of failing.
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.parent) return { requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' };
      return makeFindElementsResponse([
        makeElementInfo({ elementId: 'p1', bounds: { left: 0, top: 0, right: 100, bottom: 100 } }),
      ]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('listitem'), 5000);
    const badge = new ElementHandle(client, _text('Badge'), 5000);

    await expect(handle.filter({ has: badge }).count()).rejects.toThrow(/findElements failed: UiAutomation not connected/);
  });

  it('waitFor({ state: "detached" }) does not resolve on a transient stale snapshot — retries first', async () => {
    // A stale tick is unreliable, not a confirmed absence: it must NOT
    // immediately satisfy 'detached' (which reads an empty result as the
    // target state). Without retrying, the first stale blip would resolve
    // prematurely on tick 1.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: STALE_MSG }
        : makeFindElementsResponse([]); // genuinely gone on the settled tick
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 5000);

    await handle.waitFor({ state: 'detached' });

    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

describe('transient agent-command timeout handling (slow-emulator flake regression)', () => {
  // The Rust daemon stamps this when the on-device agent is alive (socket
  // connected, command written) but too slow to answer a findElements within
  // the per-poll read window — e.g. an uninterruptible UIAutomator hierarchy
  // dump on a CPU-starved CI emulator. It used to abort the whole action on the
  // first slow tick; now action auto-wait loops retry it within their budget.
  const AGENT_TIMEOUT_MSG = 'Agent command timed out after 5.25s';

  it('tap() retries through a transient agent timeout and then succeeds', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // First tick times out at the agent (slow dump); the next answers.
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: AGENT_TIMEOUT_MSG }
        : makeFindElementsResponse([makeElementInfo({ text: 'Settings' })]);
    });
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Settings'), 5000);

    await handle.tap();

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(tap).toHaveBeenCalledTimes(1);
  });

  it('a persistent agent timeout surfaces the infra error (not "not found") so session recovery fires', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: AGENT_TIMEOUT_MSG }));
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Settings'), 400);

    // Must preserve the "Agent command timed out" wording (a
    // RECOVERABLE_INFRASTRUCTURE_PATTERN) rather than collapse to "not found".
    await expect(handle.tap()).rejects.toThrow(/Agent command timed out/);
    // Retried across ticks within the budget rather than aborting on tick 1.
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
    expect(tap).not.toHaveBeenCalled();
  });

  it('waitFor() retries through a transient agent timeout and then resolves', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: AGENT_TIMEOUT_MSG }
        : makeFindElementsResponse([makeElementInfo({ visible: true })]);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 5000);

    await handle.waitFor({ state: 'visible' });

    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('waitFor() surfaces a persistent agent timeout as the infra error, not "did not reach state"', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: AGENT_TIMEOUT_MSG }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 400);

    await expect(handle.waitFor({ state: 'visible' })).rejects.toThrow(/Agent command timed out/);
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
  });

  it('scrollIntoView() retries through a transient agent timeout by re-probing — without a blind swipe', async () => {
    const bounds = { left: 0, top: 10, right: 100, bottom: 40 };
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // First probe times out at the agent; the next tick answers with the
      // element visible on screen. A timed-out tick says nothing about where
      // the element is, so it must NOT trigger a swipe that could displace an
      // already-visible target (PILOT-283) — just re-probe.
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: AGENT_TIMEOUT_MSG }
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Target'), 5000);

    await handle.scrollIntoView();

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('setChecked() surfaces a persistent agent timeout during confirmation as the infra error, not "did not change"', async () => {
    // Resolve + tap succeed; the post-tap confirmation poll then times out for
    // the whole budget. The action must surface the infra error (→ session
    // recovery), not the generic "did not change" synthetic failure.
    let calls = 0;
    const el = makeElementInfo({ checked: false, text: 'Switch', resourceId: 'sw1' });
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? makeFindElementsResponse([el]) // initial resolve → unchecked element
        : { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' };
    });
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Switch'), 800);

    await expect(handle.setChecked(true)).rejects.toThrow(/Agent command timed out/);
    expect(tap).toHaveBeenCalledTimes(1);
  }, 10000);

  it('scrollIntoView() does not swipe again when a stabilization poll times out on an already-visible target', async () => {
    const bounds = { left: 0, top: 10, right: 100, bottom: 40 };
    let findCalls = 0;
    const findElements = vi.fn(async () => {
      findCalls++;
      // Calls 1-2: not on screen (probe + first-swipe confirmation re-probe
      // both miss) → one swipe; call 3: target visible; call 4 onwards: the
      // post-scroll stabilization read times out at the agent. The daemon
      // surfaces this as errorMessage on the response, not a rejection.
      if (findCalls < 3) return makeFindElementsResponse([]);
      if (findCalls === 3) return makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
      return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.5s' };
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Target'), 5000);

    await handle.scrollIntoView();

    // The target is already visible, so this must stop stabilizing and succeed
    // — NOT fall through to another swipe that could scroll it back off-screen
    // — and it breaks on the first errored read rather than re-probing all 10
    // ticks (which, with a real ~5s-per-probe timeout, wasted ~50s).
    expect(findElements).toHaveBeenCalledTimes(4);
    expect(swipe).toHaveBeenCalledTimes(1); // only the pre-visible swipe, no extra
  });

  it('scrollIntoView() surfaces a persistent agent timeout as the infra error, not "not visible after N scroll(s)"', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Target'), 5000);

    await expect(handle.scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(/Agent command timed out/);
    // Retried by re-probing across the budget rather than aborting on tick 1;
    // timed-out ticks carry no position information, so no blind swipes.
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
    expect(swipe).not.toHaveBeenCalled();
  }, 10000);

  it('a recovered agent reports a genuine "not found", not the earlier timeout', async () => {
    // Agent times out on the first tick, then recovers and answers cleanly
    // (empty) for the rest of the budget. The element genuinely never appears,
    // so the action must fail as "not found" — NOT resurface the stale timeout,
    // which would falsely trigger session recovery for a plain missing element.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' }
        : makeFindElementsResponse([]); // agent responsive, element absent
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Ghost'), 800);

    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);
    await expect(handle.tap()).rejects.not.toThrow(/Agent command timed out/);
  });

  it('waitFor() after a recovered agent reports "did not reach state", not the earlier timeout', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' }
        : makeFindElementsResponse([]); // responsive, never reaches 'visible'
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Banner'), 800);

    await expect(handle.waitFor({ state: 'visible' })).rejects.toThrow(/did not reach state/);
  });

  it('a persistent non-timeout daemon error surfaces its real cause at the deadline', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' }));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('X'), 600);

    await expect(handle.tap()).rejects.toThrow(/findElements failed: UiAutomation not connected/);
    expect(findElements.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('scoped selector descriptions (review follow-up)', () => {
  it('renders chained getBy* syntax, not .locator(getBy*())', async () => {
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([])),
    });
    const parent = new ElementHandle(client, _role('list'), 300);
    const child = parent.getByText('Row', { exact: true });
    await expect(withFakeClock(5000, () => child.find())).rejects.toThrow(
      'getByRole("list").getByText("Row", { exact: true })',
    );
  });
});

describe('scrollIntoView agent-fault policy (review follow-up, PILOT-345)', () => {
  it('re-probes through a momentary agent fault instead of failing the scroll — and does not swipe blind on it', async () => {
    // The other poll loops (actions, waitFor, the visibility probes) already
    // treated a `findElements failed: …` tick as a momentary fault to retry;
    // the scroll probe alone aborted on it. One primitive now classifies a
    // tick for all of them.
    const bounds = { left: 0, top: 10, right: 100, bottom: 40 };
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'node detached mid-read' }
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Target'), 5000);

    await handle.scrollIntoView();

    expect(calls).toBe(2);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('surfaces a persistent daemon errorMessage as the real cause instead of swiping to the max', async () => {
    const findElements = vi.fn(async () => ({ requestId: '1', elements: [], errorMessage: 'agent gone' }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Target'), 5000);
    // Unreliable ticks have their own bound (maxScrolls + 1); once it is spent
    // the remembered fault — not a generic "not visible after N scroll(s)" —
    // is thrown, and no tick without position information swiped.
    await expect(handle.scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(/findElements failed: agent gone/);
    expect(findElements).toHaveBeenCalledTimes(2);
    expect(swipe).not.toHaveBeenCalled();
  });
});

describe('scrollIntoView no-op on already-visible targets (PILOT-283)', () => {
  const bounds = { left: 0, top: 372, right: 340, bottom: 502 };

  it('returns without swiping (or idle-waiting) when the target is visible on the first probe', async () => {
    const findElements = vi.fn(async () =>
      makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]));
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Gesture Tester'), 5000);

    await handle.scrollIntoView();

    expect(findElements).toHaveBeenCalledTimes(1);
    expect(swipe).not.toHaveBeenCalled();
    expect(waitForIdle).not.toHaveBeenCalled();
  });

  it('confirms a first-tick miss (idle wait + re-probe) and skips the swipe when the target turns out visible', async () => {
    // Right after navigation the a11y tree can lag the rendered screen and
    // report a plainly-visible element as absent — without any error. The
    // old behavior swiped on that phantom miss, shifting the element under
    // the pinned app bar so the follow-up tap silently missed.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? makeFindElementsResponse([]) // lagging tree: valid response, element "absent"
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Gesture Tester'), 5000);

    await handle.scrollIntoView();

    expect(waitForIdle).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledTimes(2);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('still swipes when the confirmed first-tick miss persists (genuinely off-screen element)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // Probe + confirmation re-probe both miss → swipe; then visible.
      return calls < 3
        ? makeFindElementsResponse([])
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, element: makeElementInfo({ visible: true, bounds }), errorMessage: '',
    }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, findElement, swipe });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('a failing idle wait does not block the scroll (best effort)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 3
        ? makeFindElementsResponse([])
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, element: makeElementInfo({ visible: true, bounds }), errorMessage: '',
    }));
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => { throw new Error('waitForIdle unsupported'); });
    const client = makeMockClient({ findElements, findElement, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('confirms the first affirmative miss even when an earlier tick was unreliable (review follow-up)', async () => {
    // Tick 0 is a transient agent timeout (no swipe, re-probe); tick 1 is the
    // FIRST affirmative miss. The idle-wait confirmation must still run — it
    // guards the first swipe, not literally iteration 0 — and here the
    // confirmation probe finds the target visible, so no swipe happens.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' };
      }
      if (calls === 2) return makeFindElementsResponse([]); // first affirmative miss
      return makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]); // confirmation probe
    });
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Gesture Tester'), 5000);

    await handle.scrollIntoView();

    expect(waitForIdle).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledTimes(3);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('does not swipe on a stale-snapshot tick (no position information)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      return calls < 2
        ? { requestId: '1', elements: [], errorMessage: 'snapshot is stale (UI changed) mid-query' }
        : makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Gesture Tester'), 5000);

    await handle.scrollIntoView();

    expect(swipe).not.toHaveBeenCalled();
  });

  it('unreliable ticks do not consume the swipe budget (review follow-up)', async () => {
    // maxScrolls: 1 with an unreliable first tick. If unreliable ticks ate
    // the budget, the single allowed swipe would never happen and the scroll
    // would fail; instead the miss that follows still gets its swipe.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' };
      }
      // calls 2-3: affirmative miss (probe + first-swipe confirmation probe)
      if (calls <= 3) return makeFindElementsResponse([]);
      return makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, element: makeElementInfo({ visible: true, bounds }), errorMessage: '',
    }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, findElement, swipe });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000);

    await handle.scrollIntoView({ maxScrolls: 1 });

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('runs the pre-swipe miss confirmation at most once (review follow-up)', async () => {
    // miss → confirmation (unreliable) → miss again: the second miss must not
    // re-trigger the idle wait — one confirmation attempt per scrollIntoView.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) return makeFindElementsResponse([]); // first miss
      if (calls === 2) {
        // confirmation probe hits a transient timeout
        return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' };
      }
      if (calls === 3) return makeFindElementsResponse([]); // miss again → swipe, no re-confirm
      return makeFindElementsResponse([makeElementInfo({ visible: true, bounds })]);
    });
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, element: makeElementInfo({ visible: true, bounds }), errorMessage: '',
    }));
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, findElement, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000);

    await handle.scrollIntoView();

    expect(waitForIdle).toHaveBeenCalledTimes(1);
    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('propagates a user stop from the idle wait instead of swallowing it (review follow-up)', async () => {
    // The confirmation idle wait is best-effort for infra errors, but a user
    // stop (PILOT-222) must abort scrollIntoView immediately — no further
    // probes or swipes.
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => { throw new TestAbortedError(); });
    const client = makeMockClient({ findElements, swipe, waitForIdle });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000);

    await expect(handle.scrollIntoView()).rejects.toSatisfy(isAbortError);
    expect(findElements).toHaveBeenCalledTimes(1); // no post-abort confirmation probe
    expect(swipe).not.toHaveBeenCalled();
  });

  it('reports the number of swipes actually performed when giving up (review follow-up)', async () => {
    // Every tick is a stale snapshot: no swipe is ever performed, so the
    // error must say "0 scroll(s)", not claim the full maxScrolls budget ran.
    const findElements = vi.fn(async () => ({
      requestId: '1', elements: [], errorMessage: 'snapshot is stale (UI changed) mid-query',
    }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Ghost'), 5000);

    await expect(handle.scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(/not visible after 0 scroll\(s\)/);
    expect(swipe).not.toHaveBeenCalled();
  });
});

describe('scrollIntoView() picks the swipe direction from where the element is (PILOT-891)', () => {
  const onScreen = { left: 0, top: 372, right: 340, bottom: 502 };
  // iOS lists off-screen elements with their real frames (PILOT-800).
  const above = { left: 0, top: -900, right: 340, bottom: -770 };
  const below = { left: 0, top: 1400, right: 340, bottom: 1530 };
  const leftOf = { left: -800, top: 372, right: -460, bottom: 502 };

  /** findElements answers from `script` in order, repeating the last entry. */
  function scripted(script: (ElementInfo | null)[]) {
    let i = 0;
    return vi.fn(async () => {
      const el = script[Math.min(i++, script.length - 1)];
      return makeFindElementsResponse(el ? [el] : []);
    });
  }
  const offScreen = (bounds: ElementInfo['bounds']) => makeElementInfo({ visible: false, bounds });
  const visible = makeElementInfo({ visible: true, bounds: onScreen });
  const directions = (swipe: ReturnType<typeof vi.fn>) => swipe.mock.calls.map((c) => c[0]);

  it('swipes "down" (revealing what is above) for an element whose frame is above the screen', async () => {
    // Probe + confirming re-probe both see it above; one swipe brings it on.
    const findElements = scripted([offScreen(above), offScreen(above), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['down']);
  });

  it('swipes "up" (revealing what is below) for an element whose frame is below the screen', async () => {
    const findElements = scripted([offScreen(below), offScreen(below), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 80'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['up']);
  });

  it('swipes "right" (revealing what is to the left) for an element whose frame is left of the screen', async () => {
    const findElements = scripted([offScreen(leftOf), offScreen(leftOf), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Card 1'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['right']);
  });

  it('swipes "up", the old default, while the element is not in the tree (Android lists on-screen nodes only)', async () => {
    const findElements = scripted([null, null, ...afterSwipe(null), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 25'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['up', 'up']);
  });

  it('treats a zero-size frame (a row Android clipped out of view) as an unknown position', async () => {
    const clipped = offScreen({ left: 0, top: 0, right: 0, bottom: 0 });
    const findElements = scripted([clipped, clipped, visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 25'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['up']);
  });

  it('keeps the last direction its position called for while the element drops out of the tree', async () => {
    const findElements = scripted([offScreen(above), offScreen(above), ...afterSwipe(null), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['down', 'down']);
  });

  it('re-reads the position before every swipe, so an overshoot is scrolled back', async () => {
    const findElements = scripted([offScreen(above), offScreen(above), ...afterSwipe(offScreen(below)), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView();

    expect(directions(swipe)).toEqual(['down', 'up']);
  });

  it('an explicit direction overrides the position', async () => {
    const findElements = scripted([offScreen(above), offScreen(above), ...afterSwipe(offScreen(above)), visible]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    // "down" scrolls toward what is below: a finger swipe "up", every time.
    await new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView({ direction: 'down' });

    expect(directions(swipe)).toEqual(['up', 'up']);
  });

  it('names the directions its position chose when it gives up', async () => {
    const findElements = scripted([offScreen(above), offScreen(above), offScreen(below)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await expect(new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(
      'scrollIntoView: getByText("Item 1", { exact: true }) was not visible after 2 scroll(s) in direction "up", then "down" ' +
        '(chosen from where the element was)',
    );
  });

  it('says the position was unknown, and how to scroll up instead, when the element never showed its frame', async () => {
    const findElements = scripted([null]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await expect(new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(
      'scrollIntoView: getByText("Item 1", { exact: true }) was not visible after 1 scroll(s) in direction "down" ' +
        '(the default: the element was not on screen or in the tree, so its position was not known; ' +
        'pass { direction: "up" } for an element above the screen)',
    );
  });

  it('keeps the explicit-direction failure message', async () => {
    const findElements = scripted([null]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await expect(
      new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView({ direction: 'up', maxScrolls: 1 }),
    ).rejects.toThrow(/was not visible after 1 scroll\(s\) in direction "up"\. No scrollable container was found on screen/);
  });
});

// PILOT-929: scrollIntoView() takes `direction` the way scroll() does — the
// way the view scrolls, so "down" reveals what is below. The swipe it sends is
// the opposite way (the finger moves up to scroll down).
describe('scrollIntoView() direction is the way the view scrolls, as scroll() takes it (PILOT-929)', () => {
  const visible = makeElementInfo({ visible: true });
  /** Absent for two probes (miss + confirmation), then visible after one swipe. */
  function afterOneSwipe() {
    let i = 0;
    return vi.fn(async () => makeFindElementsResponse(i++ < 2 ? [] : [visible]));
  }
  const directions = (swipe: ReturnType<typeof vi.fn>) => swipe.mock.calls.map((c) => c[0]);

  it.each([
    ['down', 'up'],
    ['up', 'down'],
    ['right', 'left'],
    ['left', 'right'],
    ['UP', 'down'],
    ['Down', 'up'],
  ])('direction "%s" swipes the finger "%s"', async (direction, finger) => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: afterOneSwipe(), swipe });

    await new ElementHandle(client, _text('Item 9'), 5000).scrollIntoView({ direction });

    expect(directions(swipe)).toEqual([finger]);
  });

  it('refuses an unknown direction before reading or swiping anything', async () => {
    const swipe = vi.fn(async () => successResponse());
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements, swipe });

    await expect(
      new ElementHandle(client, _text('Item 9'), 5000).scrollIntoView({ direction: 'sideways' }),
    ).rejects.toThrow(
      'scrollIntoView(): direction must be "up", "down", "left" or "right" (the way the view scrolls, so "down" ' +
        'reveals what is below), got "sideways"',
    );
    expect(swipe).not.toHaveBeenCalled();
    expect(findElements).not.toHaveBeenCalled();
  });
});

// PILOT-929: a swipe that changes nothing on screen means the content is at
// its end (or the swipe missed the list): stop there, and say so, instead of
// swiping out the rest of maxScrolls.
describe('scrollIntoView() stops at the end of the scrollable content (PILOT-929)', () => {
  const absent = () => vi.fn(async () => makeFindElementsResponse([]));
  /** A screen whose list has content to scroll (PILOT-1324), `tag` telling one read from another. */
  const s = (tag: string) =>
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">' +
    '<node class="android.widget.ScrollView" scrollable="true" bounds="[0,0][1080,2400]">' +
    `<node class="android.widget.TextView" text="${tag}" bounds="[0,100][1080,200]"/></node></node></hierarchy>`;
  const directions = (swipe: ReturnType<typeof vi.fn>) => swipe.mock.calls.map((c) => c[0]);

  it('fails after the first swipe that changes nothing, not after maxScrolls', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('a'), s('b'), s('c'), s('c')])),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 10 })).rejects.toThrow(
      'scrollIntoView: reached the end of the scrollable content without finding getByText("Item 99", { exact: true }) ' +
        'on screen: the screen stopped changing after 3 scroll(s) in direction "down" ' +
        '(the default: the element was not on screen or in the tree, so its position was not known; ' +
        'pass { direction: "up" } for an element above the screen). ' +
        // PILOT-1588: the earlier swipes moved the content, so the last one
        // found its end; "did not move it" would contradict them.
        'Earlier scrolls moved the content in the scrollable at [0,0][1080,2400], so the last one found its end: ' +
        'if the element is in another list, scroll() that list.',
    );
    expect(swipe).toHaveBeenCalledTimes(3);
  });

  it('says the swipe did not move the content only when no swipe moved it', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('same')])),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView()).rejects.toThrow(
      'If the content can scroll further, the swipe inside the scrollable at [0,0][1080,2400] did not move it: ' +
        'scroll() the list that holds the element.',
    );
  });

  it('fails after one swipe when the content is already at its end', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('same')])),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView()).rejects.toThrow(
      /^scrollIntoView: reached the end of the scrollable content without finding .* the screen stopped changing after 1 scroll\(s\)/,
    );
    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('with an explicit direction, suggests the other one', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('same')])),
    });

    await expect(
      new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ direction: 'up' }),
    ).rejects.toThrow(
      'the screen stopped changing after 1 scroll(s) in direction "up" (pass { direction: "down" } to scroll the other way). ',
    );
    expect(directions(swipe)).toEqual(['down']);
  });

  it('with a direction chosen from the element\'s position, says so', async () => {
    const above = makeElementInfo({ visible: false, bounds: { left: 0, top: -900, right: 340, bottom: -770 } });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: vi.fn(async () => makeFindElementsResponse([above])),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('same')])),
    });

    await expect(new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView()).rejects.toThrow(
      'the screen stopped changing after 1 scroll(s) in direction "up" (chosen from where the element was). ',
    );
  });

  it('judges only what is on screen, so off-screen cells a table relabels do not hide the end (UITableView)', async () => {
    const dump = (offScreenLabel: string) =>
      `<hierarchy><Application bounds="[0,0][402,874]"><XCUIElementTypeTable type="XCUIElementTypeTable" bounds="[0,0][402,874]">` +
      `<Cell label="${offScreenLabel}" bounds="[0,-300][402,-256]"/>` +
      '<Cell label="Row 100" bounds="[0,760][402,804]"/></XCUIElementTypeTable></Application></hierarchy>';
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([dump('Row 11'), dump('Row 15'), dump('Row 12')])),
    });

    await expect(new ElementHandle(client, _text('Row 999'), 5000).scrollIntoView({ maxScrolls: 10 })).rejects.toThrow(
      /reached the end of the scrollable content .* stopped changing after 1 scroll\(s\)/,
    );
    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('re-reads once after an idle wait before calling it the end, so a lagging tree is not mistaken for one', async () => {
    let probes = 0;
    // Two probes before swipe 1, its watch reads and probe, one after the idle
    // wait (PILOT-1588), one more once the re-read shows the screen changed
    // (PILOT-1324), then seen in swipe 2's watch.
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(++probes > 2 + WATCH_READS + 1 + 1 + 1 ? [makeElementInfo({ visible: true })] : []),
    );
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    // Before swipe 1: <a/>. After it, still <a/> at first, then <b/> once idle.
    const client = makeMockClient({
      findElements,
      swipe,
      waitForIdle,
      getUiHierarchy: vi.fn(hierarchySequence([s('a'), s('a'), s('b'), s('c')])),
    });

    await new ElementHandle(client, _text('Item 9'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(2);
    // One idle wait confirms the first miss (as before), one confirms the unchanged screen.
    expect(waitForIdle).toHaveBeenCalledTimes(2);
  });

  it('reads the screen once per swipe, and not after the element comes into view', async () => {
    let probes = 0;
    // Two probes before swipe 1, its watch reads and probe, then seen in swipe 2's watch.
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(++probes > 2 + WATCH_READS + 1 ? [makeElementInfo({ visible: true })] : []),
    );
    const getUiHierarchy = vi.fn(hierarchySequence());
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, getUiHierarchy, swipe });

    await new ElementHandle(client, _text('Item 9'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(2);
    expect(getUiHierarchy).toHaveBeenCalledTimes(2);
  });

  it('keeps swiping to maxScrolls when the screen cannot be read', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(async () => ({ requestId: '1', hierarchyXml: '', errorMessage: 'dump failed' })),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 3 })).rejects.toThrow(
      /was not visible after 3 scroll\(s\)/,
    );
    expect(swipe).toHaveBeenCalledTimes(3);
  });

  it('keeps swiping when a screen read throws', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(async () => { throw new Error('Agent command timed out'); }),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(
      /was not visible after 2 scroll\(s\)/,
    );
    expect(swipe).toHaveBeenCalledTimes(2);
  });

  it('propagates a user stop from a screen read', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(async () => { throw new TestAbortedError(); }),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView()).rejects.toSatisfy(isAbortError);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('says it reached the end when the last allowed swipe changed nothing', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([s('a'), s('b'), s('b')])),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(
      /reached the end of the scrollable content .* stopped changing after 2 scroll\(s\)/,
    );
  });
});

// PILOT-1324: a screen that a swipe did not change is the end of the content
// only when something on it has content to scroll. A screen still loading its
// list (a spinner, nothing that scrolls yet) is waited for, up to the timeout,
// and the scroll goes on once it changes.
describe('scrollIntoView() waits for content that is still loading (PILOT-1324)', () => {
  /** An Android screen showing only a spinner: nothing on it scrolls. */
  const spinner =
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">' +
    '<node class="android.widget.ProgressBar" bounds="[480,1140][600,1260]"/></node></hierarchy>';
  /** The list that replaces it, `n` making each dump differ. */
  const list = (n: number) =>
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">' +
    `<node class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,200][1080,2400]">` +
    `<node class="android.widget.TextView" text="Fake Podcast ${n}" bounds="[0,200][1080,400]"/>` +
    '<node class="android.widget.TextView" text="Fake Podcast 20" bounds="[0,400][1080,600]"/></node></node></hierarchy>';
  const absent = () => vi.fn(async () => makeFindElementsResponse([]));

  it('keeps waiting while a spinner is all there is, then scrolls the list that replaces it to the element', async () => {
    let loaded = false;
    let swipesSinceLoad = 0;
    const swipe = vi.fn(async () => {
      if (loaded) swipesSinceLoad++;
      return successResponse();
    });
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> => {
      // Before swipe 1, after it, its confirm, one read of the wait: the spinner.
      loaded = ++reads > 4;
      return { requestId: '1', hierarchyXml: loaded ? list(reads) : spinner, errorMessage: '' };
    });
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(swipesSinceLoad > 0 ? [makeElementInfo({ visible: true })] : []));
    const client = makeMockClient({ findElements, swipe, getUiHierarchy });

    await new ElementHandle(client, _text('Fake Podcast 7'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(2);
  });

  it('waits when the only scrollable on screen is a chip bar beside the loading list, which the swipe cannot move', async () => {
    const chips =
      '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">' +
      '<node class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,200][1080,350]">' +
      '<node class="android.widget.Button" text="All" bounds="[20,220][320,330]"/>' +
      '<node class="android.widget.Button" text="News" bounds="[340,220][640,330]"/></node>' +
      '<node class="android.widget.ProgressBar" bounds="[480,1140][600,1260]"/></node></hierarchy>';
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: absent(), swipe, getUiHierarchy: vi.fn(hierarchySequence([chips])) });

    await expect(new ElementHandle(client, _text('Fake Podcast 7'), 400).scrollIntoView()).rejects.toThrow(
      /was not on screen after waiting 400ms: .* the scrollable at \[0,200\]\[1080,350\] that the swipe ran in was not seen to have content to scroll that way/,
    );
    // The same with the direction given: a chip bar has nothing to scroll up and down either way.
    await expect(new ElementHandle(client, _text('Fake Podcast 7'), 400).scrollIntoView({ direction: 'down' })).rejects.toThrow(
      /was not on screen after waiting 400ms/,
    );
  });

  it('fails at the timeout when the screen never changes and nothing on it scrolls, saying so', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: absent(), swipe, getUiHierarchy: vi.fn(hierarchySequence([spinner])) });

    const began = Date.now();
    await expect(new ElementHandle(client, _text('Fake Podcast 7'), 400).scrollIntoView()).rejects.toThrow(
      'scrollIntoView: getByText("Fake Podcast 7", { exact: true }) was not on screen after waiting 400ms: ' +
        'the screen stopped changing after 1 scroll(s) in direction "down" ' +
        '(the default: the element was not on screen or in the tree, so its position was not known; ' +
        'pass { direction: "up" } for an element above the screen), and nothing on it has content to scroll, ' +
        'so its content may still be loading. If it loads later, pass a longer timeout; ' +
        'if the content can scroll, scroll() the list that holds the element (for example getByRole("scrollview").scroll("down")).',
    );
    expect(Date.now() - began).toBeGreaterThanOrEqual(380);
    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('waits up to its own timeout option rather than the device timeout', async () => {
    const client = makeMockClient({ findElements: absent(), swipe: vi.fn(async () => successResponse()), getUiHierarchy: vi.fn(hierarchySequence([spinner])) });

    const began = Date.now();
    await expect(new ElementHandle(client, _text('Item'), 60_000).scrollIntoView({ timeout: 300 })).rejects.toThrow(
      /was not on screen after waiting 300ms/,
    );
    expect(Date.now() - began).toBeLessThan(5000);
  });

  it('refuses a timeout that is not a positive number of milliseconds', async () => {
    const client = makeMockClient();
    await expect(new ElementHandle(client, _text('Item'), 5000).scrollIntoView({ timeout: 0 })).rejects.toThrow(
      /scrollIntoView\(\): timeout must be a positive, finite number of milliseconds/,
    );
    await expect(new ElementHandle(client, _text('Item'), 5000).scrollIntoView({ timeout: 0.5 })).rejects.toThrow(
      /timeout is in milliseconds/,
    );
  });

  it('finds an element that appears while it waits, with no further swipe', async () => {
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> => {
      reads++;
      return { requestId: '1', hierarchyXml: spinner, errorMessage: '' };
    });
    // Seen once the wait has read the screen once.
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(reads > 3 ? [makeElementInfo({ visible: true })] : []));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy });

    await new ElementHandle(client, _text('Fake Podcast 1'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('waits again on the same deadline when the screen changes but still has nothing to scroll', async () => {
    const other = spinner.replace('ProgressBar', 'TextView" text="Searching…');
    const swipe = vi.fn(async () => successResponse());
    // Spinner through swipe 1's wait, then a message that also never scrolls.
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([spinner, spinner, spinner, spinner, other])),
    });

    const began = Date.now();
    await expect(new ElementHandle(client, _text('Item'), 600).scrollIntoView()).rejects.toThrow(
      /was not on screen after waiting 600ms: the screen stopped changing after 2 scroll\(s\)/,
    );
    expect(Date.now() - began).toBeLessThan(3000);
    expect(swipe).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting through reads that fail', async () => {
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> =>
      ++reads <= 3 ? { requestId: '1', hierarchyXml: spinner, errorMessage: '' } : { requestId: '1', hierarchyXml: '', errorMessage: 'dump failed' });
    const client = makeMockClient({ findElements: absent(), swipe: vi.fn(async () => successResponse()), getUiHierarchy });

    await expect(new ElementHandle(client, _text('Item'), 1500).scrollIntoView()).rejects.toThrow(/was not on screen after waiting 1500ms/);
    expect(reads).toBeGreaterThan(4);
  });

  it('propagates a user stop while it waits', async () => {
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> => {
      if (++reads > 4) throw new TestAbortedError();
      return { requestId: '1', hierarchyXml: spinner, errorMessage: '' };
    });
    const client = makeMockClient({ findElements: absent(), swipe: vi.fn(async () => successResponse()), getUiHierarchy });

    await expect(new ElementHandle(client, _text('Item'), 5000).scrollIntoView()).rejects.toSatisfy(isAbortError);
  });

  it('does not wait at the end of a list that scrolls (PILOT-929 still holds)', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: absent(), swipe, getUiHierarchy: vi.fn(hierarchySequence([list(0)])) });

    const began = Date.now();
    await expect(new ElementHandle(client, _text('Item 99'), 30_000).scrollIntoView()).rejects.toThrow(
      /reached the end of the scrollable content .* stopped changing after 1 scroll\(s\)/,
    );
    expect(Date.now() - began).toBeLessThan(5000);
  });

  it('looks again for the element before swiping on, when the screen changed while it confirmed the end', async () => {
    // The list grows during the confirm: its new rows hold the element.
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> => {
      reads++;
      return { requestId: '1', hierarchyXml: list(reads < 3 ? 0 : 1), errorMessage: '' };
    });
    const findElements = vi.fn(async () =>
      makeFindElementsResponse(reads >= 3 ? [makeElementInfo({ visible: true })] : []));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy });

    await new ElementHandle(client, _text('Fake Podcast 1'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  describe('iOS', () => {
    const emptyTable =
      '<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">' +
      '<XCUIElementTypeTable type="XCUIElementTypeTable" bounds="[0,100][402,874]"/>' +
      '<XCUIElementTypeActivityIndicator type="XCUIElementTypeActivityIndicator" bounds="[180,400][222,442]"/>' +
      '</XCUIElementTypeApplication></hierarchy>';
    const fullTable = (n: number) =>
      '<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">' +
      '<XCUIElementTypeTable type="XCUIElementTypeTable" bounds="[0,100][402,874]">' +
      `<XCUIElementTypeCell type="XCUIElementTypeCell" label="Row ${n}" bounds="[0,100][402,144]"/>` +
      '<XCUIElementTypeCell type="XCUIElementTypeCell" label="Row 20" bounds="[0,860][402,904]"/>' +
      '</XCUIElementTypeTable></XCUIElementTypeApplication></hierarchy>';
    const tableRegion = { left: 0, top: 100, right: 402, bottom: 874 };
    const steps = (moved: (i: number) => ScrollStepResponse['moved'], found: (i: number) => boolean) => {
      let i = 0;
      return vi.fn(async (): Promise<ScrollStepResponse> => {
        const n = i++;
        return {
          requestId: '1',
          elements: found(n) ? [makeElementInfo({ text: 'Row 30', visible: true, bounds: { left: 0, top: 500, right: 402, bottom: 544 } })] : [],
          errorMessage: '',
          moved: moved(n),
          swiped: true,
          unsupported: false,
          region: tableRegion,
        };
      });
    };
    const handle = (client: TapsmithGrpcClient, timeout = 5000) =>
      new ElementHandle(client, _text('Row 30'), timeout, { platform: 'ios' } as never);

    it('does not take two still steps in an empty table for its end, and steps on once its rows load', async () => {
      let reads = 0;
      const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> =>
        ({ requestId: '1', hierarchyXml: ++reads <= 3 ? emptyTable : fullTable(reads), errorMessage: '' }));
      const scrollStep = steps((i) => (i < 2 ? 'MOVED_NO' : 'MOVED_YES'), (i) => i >= 3);
      const row = makeElementInfo({ text: 'Row 30', visible: true, bounds: { left: 0, top: 500, right: 402, bottom: 544 } });
      const findElements = vi.fn(async () => makeFindElementsResponse(scrollStep.mock.calls.length > 3 ? [row] : []));
      const client = makeMockClient({ scrollStep, findElements, getUiHierarchy });

      await handle(client).scrollIntoView();

      expect(scrollStep).toHaveBeenCalledTimes(4);
    });

    it('fails at the timeout when the table never loads', async () => {
      const scrollStep = steps(() => 'MOVED_NO', () => false);
      const client = makeMockClient({
        scrollStep,
        findElements: vi.fn(async () => makeFindElementsResponse([])),
        getUiHierarchy: vi.fn(hierarchySequence([emptyTable])),
      });

      await expect(handle(client, 400).scrollIntoView()).rejects.toThrow(/was not on screen after waiting 400ms/);
    });

    it('still stops at the end of a table with rows after two still steps', async () => {
      const scrollStep = steps(() => 'MOVED_NO', () => false);
      let n = 0;
      const client = makeMockClient({
        scrollStep,
        findElements: vi.fn(async () => makeFindElementsResponse([])),
        getUiHierarchy: vi.fn(async () => ({ requestId: '1', hierarchyXml: fullTable(n++), errorMessage: '' })),
      });

      await expect(handle(client, 30_000).scrollIntoView()).rejects.toThrow(/reached the end of the scrollable content/);
    });
  });
});

// PILOT-934: each swipe runs inside the scroll container that holds the
// element (picked from the dump scrollIntoView() reads before each swipe), so
// it cannot start outside a dialog or on a header above the list. The screen
// is swiped only when nothing on screen scrolls, and the error then says so.
describe('scrollIntoView() swipes inside the scroll container (PILOT-934)', () => {
  const absent = () => vi.fn(async () => makeFindElementsResponse([]));
  const regions = (swipe: ReturnType<typeof vi.fn>) =>
    swipe.mock.calls.map((c) => (c as unknown[])[1] as { region?: unknown }).map((o) => o.region);
  /** An Android screen: a header, then a list (PILOT-348), `n` making each dump differ. */
  const listScreen = (n: number) =>
    `<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">` +
    `<node class="android.widget.TextView" text="30 items ${n}" bounds="[0,63][1080,563]"/>` +
    `<node class="android.widget.ScrollView" scrollable="true" bounds="[0,563][1080,2400]"/></node></hierarchy>`;
  const listRegion = { left: 0, top: 563, right: 1080, bottom: 2400 };

  it('swipes inside the list below a fixed header, not across the middle of the screen', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1), listScreen(2)].concat(listScreen(3)))),
    });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow();

    expect(regions(swipe)).toEqual([listRegion, listRegion]);
    expect(swipe).toHaveBeenCalledWith('up', { speed: 2000, distance: 0.6, region: listRegion });
  });

  it("swipes inside the scroll view that holds an off-screen element whose frame the tree reports (iOS)", async () => {
    const offScreenRow = makeElementInfo({ text: 'Max Calories', visible: false, bounds: { left: 20, top: 1200, right: 382, bottom: 1244 } });
    const findElements = vi.fn(async () => makeFindElementsResponse([offScreenRow]));
    const sheet = (n: number) =>
      `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" bounds="[0,0][402,874]"/>` +
      `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" label="${n}" bounds="[20,400][382,800]">` +
      `<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" label="Max Calories" bounds="[20,1200][382,1244]"/>` +
      `</XCUIElementTypeScrollView></XCUIElementTypeApplication></hierarchy>`;
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([sheet(0), sheet(1)])) });

    await expect(new ElementHandle(client, _text('Max Calories'), 5000).scrollIntoView({ maxScrolls: 1 })).rejects.toThrow();

    expect(regions(swipe)).toEqual([{ left: 20, top: 400, right: 382, bottom: 800 }]);
  });

  it('keeps the last container while the element is still moving, so its frame matches nothing in the dump (iOS)', async () => {
    // The probe reads Card 15 at x=2200, then at x=1800; each dump has it
    // somewhere else, as momentum carries the carousel on.
    const card = (left: number) =>
      makeElementInfo({ text: 'Card 15', visible: false, bounds: { left, top: 200, right: left + 200, bottom: 400 } });
    let probes = 0;
    const findElements = vi.fn(async () => makeFindElementsResponse([card(probes++ < 2 ? 2200 : 1800)]));
    const carousel = (cardLeft: number) =>
      `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeCollectionView type="XCUIElementTypeCollectionView" value="${cardLeft}" bounds="[0,200][402,400]">` +
      `<XCUIElementTypeCell type="XCUIElementTypeCell" label="Card 15" bounds="[${cardLeft},200][${cardLeft + 200},400]"/>` +
      `</XCUIElementTypeCollectionView></XCUIElementTypeScrollView></XCUIElementTypeApplication></hierarchy>`;
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements,
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([carousel(2200), carousel(1650), carousel(1500)])),
    });

    await expect(
      new ElementHandle(client, _text('Card 15'), 5000).scrollIntoView({ direction: 'right', maxScrolls: 2 }),
    ).rejects.toThrow();

    const carouselRegion = { left: 0, top: 200, right: 402, bottom: 400 };
    expect(regions(swipe)).toEqual([carouselRegion, carouselRegion]);
  });

  it('keeps the last container when a screen read fails, rather than swiping the screen', async () => {
    let reads = 0;
    const getUiHierarchy = vi.fn(async (): Promise<UiHierarchyResponse> => {
      reads++;
      return reads === 1
        ? { requestId: '1', hierarchyXml: listScreen(0), errorMessage: '' }
        : { requestId: '1', hierarchyXml: '', errorMessage: 'dump failed' };
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: absent(), swipe, getUiHierarchy });

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 3 })).rejects.toThrow();

    expect(regions(swipe)).toEqual([listRegion, listRegion, listRegion]);
  });

  it('swipes the screen when nothing on screen scrolls, and the failure says so', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: absent(), swipe });

    await expect(
      new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ direction: 'down', maxScrolls: 2 }),
    ).rejects.toThrow(
      'scrollIntoView: getByText("Item 99", { exact: true }) was not visible after 2 scroll(s) in direction "down". ' +
        'No scrollable container was found on screen, so the swipe crossed the middle of the screen: if the element is ' +
        'in a list, scroll() that list instead (for example getByRole("scrollview").scroll("down")).',
    );
    expect(regions(swipe)).toEqual([undefined, undefined]);
  });

  it('names the container it swiped in when the content stopped moving', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: absent(),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([listScreen(0)])),
    });

    await expect(
      new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ direction: 'up' }),
    ).rejects.toThrow(
      'scrollIntoView: reached the end of the scrollable content without finding getByText("Item 99", { exact: true }) ' +
        'on screen: the screen stopped changing after 1 scroll(s) in direction "up" (pass { direction: "down" } to scroll ' +
        'the other way). If the content can scroll further, the swipe inside the scrollable at [0,563][1080,2400] did not ' +
        'move it: scroll() the list that holds the element.',
    );
  });
});

describe('scrollIntoView() drags without momentum on Android (PILOT-973)', () => {
  // An Android screen: a header, then a list, `n` making each dump differ.
  const listScreen = (n: number) =>
    `<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">` +
    `<node class="android.widget.TextView" text="30 items ${n}" bounds="[0,63][1080,563]"/>` +
    `<node class="android.widget.ScrollView" scrollable="true" bounds="[0,563][1080,2400]"/></node></hierarchy>`;
  const listRegion = { left: 0, top: 563, right: 1080, bottom: 2400 };
  const row = (top: number) =>
    makeElementInfo({ text: 'Item 25', visible: true, bounds: { left: 0, top, right: 1080, bottom: top + 150 } });
  /** findElements answers from `script` in order (null = not in the tree), repeating the last entry. */
  function scripted(script: (ElementInfo | null)[], log?: number[]) {
    let i = 0;
    return vi.fn(async () => {
      log?.push(performance.now());
      const el = script[Math.min(i++, script.length - 1)];
      return makeFindElementsResponse(el ? [el] : []);
    });
  }
  const handle = (client: TapsmithGrpcClient, platform?: 'android' | 'ios') =>
    new ElementHandle(client, _text('Item 25'), 5000, (platform ? { platform } : {}) as never);

  it('asks the Android agent for drags, in the list that holds the element', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: scripted([null, null, null, row(1000)]),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1), listScreen(2)])),
    });

    await handle(client, 'android').scrollIntoView();

    expect(swipe.mock.calls).toEqual([
      ['up', { speed: 2000, distance: 0.6, region: listRegion, drag: true }],
      ['up', { speed: 2000, distance: 0.6, region: listRegion, drag: true }],
    ]);
  });

  it('leaves iOS swipes, and swipes on an unknown platform, as they were', async () => {
    for (const platform of ['ios', undefined] as const) {
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({
        findElements: scripted([null, null, ...afterSwipe(row(1000))]),
        swipe,
        getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1)])),
      });

      await handle(client, platform).scrollIntoView();

      expect(swipe.mock.calls).toEqual([['up', { speed: 2000, distance: 0.6, region: listRegion }]]);
    }
  });

  it('reads the screen again as soon as a drag returns: there is no momentum to watch', async () => {
    // Fake timers (performance.now included), so the gap below is the time
    // the implementation waits, not how busy the host is.
    vi.useFakeTimers();
    try {
      const reads: number[] = [];
      let swipedAt = 0;
      const swipe = vi.fn(async () => {
        swipedAt = performance.now();
        return successResponse();
      });
      // Probe and confirmation miss; after the drag a miss, then after the
      // second the row, then two equal reads that settle it.
      const client = makeMockClient({
        findElements: scripted([null, null, null, row(1000)], reads),
        swipe,
        getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1), listScreen(2)])),
      });

      const done = handle(client, 'android').scrollIntoView();
      await vi.runAllTimersAsync();
      await done;

      // Two before the first drag, one after each drag, two to settle: no watch reads.
      expect(reads).toHaveLength(2 + 1 + 1 + 2);
      expect(swipe).toHaveBeenCalledTimes(2);
      // The read after the last drag comes at once, with no fake time passing:
      // not after the 100 ms watch interval.
      expect(reads[4 - 1] - swipedAt).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows 10 drags by default on Android and iOS, where a drag moves the list less than a fling did; 5 elsewhere', async () => {
    for (const [platform, budget] of [['android', 10], ['ios', 10], [undefined, 5]] as const) {
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({ findElements: scripted([null]), swipe });

      await expect(handle(client, platform).scrollIntoView()).rejects.toThrow(
        new RegExp(`not visible after ${budget} scroll\\(s\\).*Raise maxScrolls \\(${budget}\\)`),
      );
      expect(swipe).toHaveBeenCalledTimes(budget);
    }
    // The iOS swipes each watch the list for 500 ms.
  }, 20_000);

  it('keeps an explicit maxScrolls on Android', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements: scripted([null]), swipe });

    await expect(handle(client, 'android').scrollIntoView({ maxScrolls: 3 })).rejects.toThrow(/not visible after 3 scroll\(s\)/);
    expect(swipe).toHaveBeenCalledTimes(3);
  });

  it('flings sideways and watches the list, so a pager that turns only on a fling still turns', async () => {
    // An androidx ViewPager turns a page on a slow release only past 0.6 of a
    // page, which a 0.6 drag minus touch slop never reaches; a fling turns it.
    const card = (left: number) =>
      makeElementInfo({ text: 'Item 25', visible: true, bounds: { left, top: 600, right: left + 400, bottom: 900 } });
    const pagerScreen = (n: number) =>
      `<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">` +
      `<node class="androidx.viewpager.widget.ViewPager" scrollable="true" text="${n}" bounds="[0,500][1080,1000]"/></node></hierarchy>`;
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: scripted([null, null, ...afterSwipe(card(300))]),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([pagerScreen(0), pagerScreen(1)])),
    });

    await handle(client, 'android').scrollIntoView({ direction: 'right' });

    expect(swipe.mock.calls).toEqual([['left', { speed: 2000, distance: 0.6, region: { left: 0, top: 500, right: 1080, bottom: 1000 } }]]);
  });

  it('still waits for a row that keeps moving after a drag to stop before it returns', async () => {
    // A pager snapping to its page after the lift: the row moves for three
    // reads, then holds for two.
    const findElements = scripted([null, null, row(1000), row(900), row(800), row(700), row(700), row(700)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1)])) });

    await handle(client, 'android').scrollIntoView();

    expect(findElements).toHaveBeenCalledTimes(8);
    expect(swipe).toHaveBeenCalledTimes(1);
  });
});

describe('scrollIntoView() makes each scroll step one device call (PILOT-998)', () => {
  const listScreen = (n: number) =>
    `<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">` +
    `<node class="android.widget.TextView" text="30 items ${n}" bounds="[0,63][1080,563]"/>` +
    `<node class="android.widget.ScrollView" scrollable="true" bounds="[0,563][1080,2400]"/></node></hierarchy>`;
  const listRegion = { left: 0, top: 563, right: 1080, bottom: 2400 };
  const row = (top: number, visible = true) =>
    makeElementInfo({ text: 'Item 25', visible, bounds: { left: 0, top, right: 1080, bottom: top + 150 } });
  const handle = (client: TapsmithGrpcClient, platform: 'android' | 'ios' = 'android') =>
    new ElementHandle(client, _text('Item 25'), 5000, { platform } as never);
  type Step = Partial<ScrollStepResponse>;
  /** scrollStep answers from `script` in order, repeating the last entry. */
  function steps(script: Step[]) {
    let i = 0;
    return vi.fn(async (): Promise<ScrollStepResponse> => ({
      requestId: '1',
      elements: [],
      errorMessage: '',
      moved: 'MOVED_YES',
      swiped: true,
      unsupported: false,
      ...script[Math.min(i++, script.length - 1)],
    }));
  }
  const stepArgs = (scrollStep: ReturnType<typeof steps>) =>
    scrollStep.mock.calls.map((c) => (c as unknown[])[2]);

  it('confirms the first miss inside the first Android step, and does not drag for an element on screen', async () => {
    const scrollStep = steps([{ elements: [row(1000)], swiped: false, moved: 'MOVED_UNSPECIFIED' }]);
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const getUiHierarchy = vi.fn(hierarchySequence());
    const waitForIdle = vi.fn(async () => successResponse());
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ scrollStep, findElements, getUiHierarchy, waitForIdle, swipe });

    await handle(client).scrollIntoView();

    expect(stepArgs(scrollStep)).toEqual([{ direction: 'up', distance: 0.8, findFirst: true }]);
    // No probe, no idle wait, no swipe: the step did all of it. One screen
    // read checks the element is not under a bar over its list (PILOT-1370).
    expect(findElements).not.toHaveBeenCalled();
    expect(waitForIdle).not.toHaveBeenCalled();
    expect(getUiHierarchy).toHaveBeenCalledTimes(1);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('steps in the list the agent picked until the element shows, with no screen read while the list moves', async () => {
    const scrollStep = steps([
      { region: listRegion },
      { region: listRegion },
      { elements: [row(1000)], region: listRegion },
    ]);
    const findElements = vi.fn(async () => makeFindElementsResponse([row(1000)]));
    const getUiHierarchy = vi.fn(hierarchySequence());
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ scrollStep, findElements, getUiHierarchy, swipe });

    await handle(client).scrollIntoView();

    expect(stepArgs(scrollStep)).toEqual([
      { direction: 'up', distance: 0.8, findFirst: true },
      { direction: 'up', distance: 0.8, region: listRegion },
      { direction: 'up', distance: 0.8, region: listRegion },
    ]);
    // No read while the list moves; one once the row shows, to check that
    // no bar over the list hides it (PILOT-1370).
    expect(getUiHierarchy).toHaveBeenCalledTimes(1);
    expect(swipe).not.toHaveBeenCalled();
    // One equal read settles a row a step found: nothing flings after a step.
    expect(findElements).toHaveBeenCalledTimes(1);
  });

  it('reads the screen after a step that saw nothing move, and stops at the end of the content (PILOT-929)', async () => {
    const scrollStep = steps([{ region: listRegion }, { region: listRegion, moved: 'MOVED_NO' }]);
    const getUiHierarchy = vi.fn(hierarchySequence([listScreen(0)]));
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ scrollStep, getUiHierarchy, findElements });

    await expect(handle(client).scrollIntoView()).rejects.toThrow(/reached the end of the scrollable content.*after 3 scroll\(s\)/);
    expect(scrollStep).toHaveBeenCalledTimes(3);
  });

  it('looks for the element once more before calling an unchanged screen the end of the content (PILOT-1588)', async () => {
    // A step's find read a tree one drag behind (Compose sends no events while
    // a lazy list scrolls), so the row on screen was missed and the screen
    // read the same twice: the element is looked for again before failing.
    const scrollStep = steps([{ region: listRegion, moved: 'MOVED_NO' }]);
    const findElements = vi.fn(async () => makeFindElementsResponse([row(1000)]));
    const getUiHierarchy = vi.fn(hierarchySequence([listScreen(0)]));
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ scrollStep, findElements, getUiHierarchy, waitForIdle });

    await handle(client).scrollIntoView();

    expect(scrollStep).toHaveBeenCalledTimes(2);
    expect(waitForIdle).toHaveBeenCalledTimes(1);
  });

  it('says the content moved before it stopped when a step saw it move', async () => {
    const scrollStep = steps([{ region: listRegion }, { region: listRegion, moved: 'MOVED_NO' }]);
    const getUiHierarchy = vi.fn(hierarchySequence([listScreen(0)]));
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ scrollStep, getUiHierarchy, findElements });

    const err = await handle(client).scrollIntoView().catch((e: Error) => e);
    expect((err as Error).message).toContain(
      'Earlier scrolls moved the content in the scrollable at [0,563][1080,2400], so the last one found its end',
    );
    expect((err as Error).message).not.toContain('did not move it');
  });

  it("settles a row found by a step that could not tell whether its list stopped with two equal pairs, not one", async () => {
    // An iOS list still moving when the step's wait ran out: the row is
    // watched as after a fling, so a tap does not land on a creeping list.
    const scrollStep = steps([{ region: listRegion }, { elements: [row(1000)], moved: 'MOVED_UNSPECIFIED' }]);
    const findElements = vi.fn(async () => makeFindElementsResponse([row(1000)]));
    const client = makeMockClient({ scrollStep, findElements, getUiHierarchy: vi.fn(hierarchySequence([listScreen(0)])) });

    await handle(client).scrollIntoView();

    expect(findElements).toHaveBeenCalledTimes(2);
  });

  it("takes a step's region as the scroll container when it could not tell whether the list moved", async () => {
    const scrollStep = steps([{ region: listRegion, moved: 'MOVED_UNSPECIFIED' }, { elements: [row(1000)] }]);
    const getUiHierarchy = vi.fn(hierarchySequence([listScreen(0), listScreen(1)]));
    const client = makeMockClient({ scrollStep, getUiHierarchy, findElements: vi.fn(async () => makeFindElementsResponse([row(1000)])) });

    await handle(client).scrollIntoView();

    // The screen read that picks the container, and the in-view check (PILOT-1370).
    expect(getUiHierarchy).toHaveBeenCalledTimes(2);
    expect(stepArgs(scrollStep)[1]).toEqual({ direction: 'up', distance: 0.8, region: listRegion });
  });

  it('scrolls the old way on a device that cannot make steps, asking only once', async () => {
    const scrollStep = vi.fn(async () => unsupportedStep());
    const swipe = vi.fn(async () => successResponse());
    let probes = 0;
    const findElements = vi.fn(async () => makeFindElementsResponse(probes++ < 3 ? [] : [row(1000)]));
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({
      scrollStep,
      swipe,
      findElements,
      waitForIdle,
      getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1), listScreen(2)])),
    });

    await handle(client).scrollIntoView();

    expect(scrollStep).toHaveBeenCalledTimes(1);
    // The first-miss confirmation the step would have made is made here.
    expect(waitForIdle).toHaveBeenCalledTimes(1);
    expect(swipe.mock.calls[0]).toEqual(['up', { speed: 2000, distance: 0.6, region: listRegion, drag: true }]);
  });

  it('only checks, never drags, with maxScrolls: 0', async () => {
    const scrollStep = steps([{ elements: [row(1000)], region: listRegion }]);
    const client = makeMockClient({ scrollStep, findElements: vi.fn(async () => makeFindElementsResponse([])) });

    await expect(handle(client).scrollIntoView({ maxScrolls: 0 })).rejects.toThrow(/not visible after 0 scroll\(s\)/);
    expect(scrollStep).not.toHaveBeenCalled();
  });

  it('never steps for a modified handle, or sideways on Android', async () => {
    const scrollStep = steps([{ elements: [row(1000)] }]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ scrollStep, swipe, findElements: vi.fn(async () => makeFindElementsResponse([])) });

    await expect(handle(client).first().scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(/not visible after 1 scroll/);
    await expect(handle(client).scrollIntoView({ direction: 'right', maxScrolls: 1 })).rejects.toThrow(/not visible after 1 scroll/);
    expect(scrollStep).not.toHaveBeenCalled();
    expect(swipe).toHaveBeenCalledTimes(2);
  });

  it('retries a step that failed on the device as a momentary fault, and surfaces it when it persists', async () => {
    const scrollStep = steps([{ swiped: false, errorMessage: 'Failed to swipe up: the device refused the drag' }]);
    const client = makeMockClient({ scrollStep, findElements: vi.fn(async () => makeFindElementsResponse([])) });

    await expect(handle(client).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(/scrollStep failed: Failed to swipe up/);
    // Retried, not given up on at the first failure: the first step and the
    // steps after it, each on a miss read in between.
    expect(scrollStep.mock.calls.length).toBeGreaterThan(1);
    expect(stepArgs(scrollStep)[0]).toEqual({ direction: 'up', distance: 0.8, findFirst: true });
    expect(stepArgs(scrollStep).slice(1).every((a) => (a as { findFirst?: boolean }).findFirst === undefined)).toBe(true);
  });

  it('goes on after a step that failed once, judging the next miss by a fresh read', async () => {
    // A step whose device answer failed (a find that timed out after the
    // drag) says nothing about where the row is: the scroll probes and steps
    // again rather than giving up, and only a step that answered counts.
    const scrollStep = steps([
      { region: listRegion },
      { swiped: false, errorMessage: 'Agent command timed out' },
      { elements: [row(1000)], region: listRegion },
    ]);
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ scrollStep, findElements, getUiHierarchy: vi.fn(hierarchySequence([listScreen(0), listScreen(1)])) });
    findElements.mockResolvedValueOnce(makeFindElementsResponse([]));
    findElements.mockResolvedValue(makeFindElementsResponse([row(1000)]));

    await handle(client).scrollIntoView();

    expect(scrollStep).toHaveBeenCalledTimes(3);
    expect(findElements).toHaveBeenCalled();
  });

  it("reads the screen for the element's own container when a moved step finds it off to the side", async () => {
    // iOS: the element turns up in the tree to the left of a vertical list
    // (a carousel above it). The fast path does not turn onto the other axis
    // in the vertical list's region: it reads the screen for that element's
    // container.
    const tableRegion = { left: 0, top: 100, right: 402, bottom: 874 };
    const screen = (n: number) =>
      `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeTable type="XCUIElementTypeTable" label="${n}" bounds="[0,100][402,874]">` +
      `<XCUIElementTypeCollectionView type="XCUIElementTypeCollectionView" bounds="[0,300][402,500]">` +
      `<XCUIElementTypeCell type="XCUIElementTypeCell" label="Item 25" bounds="[-900,320][-700,480]"/>` +
      `</XCUIElementTypeCollectionView>` +
      `</XCUIElementTypeTable></XCUIElementTypeApplication></hierarchy>`;
    const card = (left: number, visible: boolean) =>
      makeElementInfo({ text: 'Item 25', visible, bounds: { left, top: 320, right: left + 200, bottom: 480 } });
    const scrollStep = steps([{ elements: [card(-900, false)] }, { elements: [card(100, true)] }]);
    const getUiHierarchy = vi.fn(hierarchySequence([screen(0), screen(1), screen(2)]));
    const findElements = vi.fn()
      .mockResolvedValueOnce(makeFindElementsResponse([]))
      .mockResolvedValueOnce(makeFindElementsResponse([]))
      .mockResolvedValue(makeFindElementsResponse([card(100, true)]));
    const client = makeMockClient({ scrollStep, getUiHierarchy, findElements });

    await handle(client, 'ios').scrollIntoView();

    // Two reads to pick containers, and the in-view check once it shows (PILOT-1370).
    expect(getUiHierarchy).toHaveBeenCalledTimes(3);
    expect(stepArgs(scrollStep)).toEqual([
      { direction: 'up', distance: 0.8, region: tableRegion },
      { direction: 'right', distance: 0.8, region: { left: 0, top: 300, right: 402, bottom: 500 } },
    ]);
  });

  it('holds a step to strict mode', async () => {
    const other = makeElementInfo({ text: 'Item 25', visible: true, bounds: { left: 0, top: 1500, right: 1080, bottom: 1650 } });
    const scrollStep = steps([{ region: listRegion }, { elements: [row(1000), other] }]);
    const client = makeMockClient({ scrollStep, findElements: vi.fn(async () => makeFindElementsResponse([])) });

    await expect(handle(client).scrollIntoView()).rejects.toThrow(/strict mode violation/i);
  });

  describe('on iOS', () => {
    const table = (n: number) =>
      `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeTable type="XCUIElementTypeTable" label="${n}" bounds="[0,100][402,874]">` +
      // A row past the bottom edge: the table has content to scroll (PILOT-1324).
      `<XCUIElementTypeCell type="XCUIElementTypeCell" label="Row 20" bounds="[0,860][402,904]"/>` +
      `</XCUIElementTypeTable></XCUIElementTypeApplication></hierarchy>`;
    const tableRegion = { left: 0, top: 100, right: 402, bottom: 874 };
    const cell = (top: number, visible: boolean) =>
      makeElementInfo({ text: 'Item 25', visible, bounds: { left: 0, top, right: 402, bottom: top + 44 } });

    it('steps in the container the first screen read found, after confirming the first miss', async () => {
      const scrollStep = steps([{ elements: [cell(2000, false)] }, { elements: [cell(500, true)] }]);
      const waitForIdle = vi.fn(async () => successResponse());
      const client = makeMockClient({
        scrollStep,
        waitForIdle,
        findElements: vi.fn(async () => makeFindElementsResponse([cell(2400, false)])),
        getUiHierarchy: vi.fn(hierarchySequence([table(0)])),
      });
      // The settle reads after the step find the row where the step left it.
      client.findElements = vi.fn()
        .mockResolvedValueOnce(makeFindElementsResponse([cell(2400, false)]))
        .mockResolvedValueOnce(makeFindElementsResponse([cell(2400, false)]))
        .mockResolvedValue(makeFindElementsResponse([cell(500, true)]));

      await handle(client, 'ios').scrollIntoView();

      expect(waitForIdle).toHaveBeenCalledTimes(1);
      expect(stepArgs(scrollStep)).toEqual([
        { direction: 'up', distance: 0.8, region: tableRegion },
        { direction: 'up', distance: 0.8, region: tableRegion },
      ]);
    });

    it('scrolls back for a row carried off screen with a short step: a drag, not a fling (PILOT-935)', async () => {
      // The step finds the row, then the list re-lays out and pushes it above.
      const scrollStep = steps([{ elements: [cell(500, true)] }, { elements: [cell(300, true)] }]);
      let reads = 0;
      const findElements = vi.fn(async () => {
        reads++;
        if (reads <= 2) return makeFindElementsResponse([cell(2400, false)]);
        if (reads <= 4) return makeFindElementsResponse([cell(-60, false)]);
        return makeFindElementsResponse([cell(300, true)]);
      });
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({ scrollStep, findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([table(0), table(1)])) });

      await handle(client, 'ios').scrollIntoView();

      expect(stepArgs(scrollStep)[1]).toEqual({ direction: 'down', distance: 0.3, region: tableRegion });
      expect(swipe).not.toHaveBeenCalled();
    });

    it("stops at the end of a table whose screen read never repeats, once two steps saw the table hold still", async () => {
      // A UITableView hands back its reused cells' children in another order
      // after every drag, and a large-title bar can shift a point, so the
      // screen read never matches the one before (PILOT-929's check): the
      // step's own judgement of its list, made at rest, decides.
      let n = 0;
      const changing = vi.fn(async () => ({ requestId: '1', hierarchyXml: table(n++), errorMessage: '' }));
      const scrollStep = steps([{ elements: [] }, { elements: [], moved: 'MOVED_NO' }]);
      const client = makeMockClient({ scrollStep, getUiHierarchy: changing, findElements: vi.fn(async () => makeFindElementsResponse([])) });

      await expect(handle(client, 'ios').scrollIntoView({ direction: 'up', maxScrolls: 10 })).rejects.toThrow(
        /reached the end of the scrollable content.*after 3 scroll\(s\) in direction "up"/,
      );
      expect(scrollStep).toHaveBeenCalledTimes(3);
    });

    it('swipes when nothing on screen scrolls, as there is no container to step in', async () => {
      const scrollStep = steps([{ elements: [cell(500, true)] }]);
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({
        scrollStep,
        swipe,
        findElements: vi.fn(async () => makeFindElementsResponse([])),
        getUiHierarchy: vi.fn(hierarchySequence()),
      });

      await expect(handle(client, 'ios').scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(/not visible after 1 scroll/);
      expect(scrollStep).not.toHaveBeenCalled();
      expect(swipe).toHaveBeenCalledTimes(1);
    });

    it('swipes sideways rather than stepping when the only container is one that may not hold the element', async () => {
      // The element is not on screen, so the region is the largest scrollable,
      // a list that scrolls up and down. A slow sideways drag there is the
      // edge swipe that pops the screen; a fling is not.
      const scrollStep = steps([{ elements: [] }]);
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({
        scrollStep,
        swipe,
        findElements: vi.fn(async () => makeFindElementsResponse([])),
        getUiHierarchy: vi.fn(hierarchySequence([table(0)])),
      });

      // The table has nothing to scroll sideways, so the unchanged screen is
      // waited on rather than taken for its end (PILOT-1324): a short timeout.
      await expect(handle(client, 'ios').scrollIntoView({ direction: 'left', maxScrolls: 1, timeout: 300 })).rejects.toThrow(/after 1 scroll/);
      expect(scrollStep).not.toHaveBeenCalled();
      // A fling, as before steps: not a drag, not a slow gentle swipe.
      expect(swipe).toHaveBeenCalledWith('right', { speed: 2000, distance: 0.6, region: tableRegion });
    });

    it('swipes sideways rather than stepping when the scrollable nearest the element is too small to swipe in', async () => {
      // A 40 pt chip row inside the table: the table around it is the region,
      // but it scrolls only up and down.
      const chips = `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
        `<XCUIElementTypeTable type="XCUIElementTypeTable" bounds="[0,100][402,874]">` +
        `<XCUIElementTypeCollectionView type="XCUIElementTypeCollectionView" bounds="[0,200][402,240]">` +
        `<XCUIElementTypeButton type="XCUIElementTypeButton" label="Item 25" bounds="[500,204][560,236]"/>` +
        `</XCUIElementTypeCollectionView></XCUIElementTypeTable></XCUIElementTypeApplication></hierarchy>`;
      const chip = makeElementInfo({ text: 'Item 25', visible: false, bounds: { left: 500, top: 204, right: 560, bottom: 236 } });
      const scrollStep = steps([{ elements: [] }]);
      const swipe = vi.fn(async () => successResponse());
      const client = makeMockClient({
        scrollStep,
        swipe,
        findElements: vi.fn(async () => makeFindElementsResponse([chip])),
        getUiHierarchy: vi.fn(hierarchySequence([chips])),
      });

      await expect(handle(client, 'ios').scrollIntoView({ direction: 'right', maxScrolls: 1 })).rejects.toThrow(/after 1 scroll/);
      expect(scrollStep).not.toHaveBeenCalled();
      expect(swipe).toHaveBeenCalledWith('left', expect.objectContaining({ region: tableRegion }));
    });

    it('still steps up and down in the largest container when the element is not on screen', async () => {
      const scrollStep = steps([{ elements: [] }]);
      const client = makeMockClient({
        scrollStep,
        findElements: vi.fn(async () => makeFindElementsResponse([])),
        getUiHierarchy: vi.fn(hierarchySequence([table(0)])),
      });

      await expect(handle(client, 'ios').scrollIntoView({ direction: 'down', maxScrolls: 1 })).rejects.toThrow(/after 1 scroll/);
      expect(stepArgs(scrollStep)).toEqual([{ direction: 'up', distance: 0.8, region: tableRegion }]);
    });
  });
});

describe('scrollIntoView() checks the element is still on screen once the list has stopped (PILOT-935)', () => {
  // A Flutter ListView on iOS: the scroll view under a 118 pt app bar. Its
  // rows' frames are clipped to the viewport, so a row sliding off the top
  // keeps top=118 while its bottom shrinks.
  const listDump = (n: number) =>
    `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" label="Items ${n}" bounds="[0,0][402,118]"/>` +
    `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" bounds="[0,118][402,782]"/>` +
    `</XCUIElementTypeApplication></hierarchy>`;
  const at = (top: number, bottom: number, visible = true) =>
    makeElementInfo({ text: 'Item 40', visible, bounds: { left: 0, top, right: 402, bottom } });
  const gone = makeElementInfo({ text: 'Item 40', visible: false, bounds: { left: 0, top: 0, right: 0, bottom: 0 } });

  /** findElements answers from `script` in order (null = not in the tree), repeating the last entry. */
  function scripted(script: (ElementInfo | null)[]) {
    let i = 0;
    return vi.fn(async () => {
      const el = script[Math.min(i++, script.length - 1)];
      return makeFindElementsResponse(el ? [el] : []);
    });
  }
  const swipes = (swipe: ReturnType<typeof vi.fn>) =>
    swipe.mock.calls.map((c) => {
      const o = (c as unknown[])[1] as { speed: number; distance: number };
      return [c[0], o.speed, o.distance];
    });
  const listClient = (findElements: TapsmithGrpcClient['findElements'], swipe: TapsmithGrpcClient['swipe']) =>
    makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([listDump(0), listDump(1), listDump(2), listDump(3)])) });

  it('waits until the whole frame holds, not only its top: a clipped row sliding off the top keeps top=118', async () => {
    // Probe + confirmation miss → swipe. Then the row slides under the top
    // edge: top pinned at 118, bottom shrinking, and it ends gone. The old
    // settle (top only) called it settled at [0,118][402,150].
    const findElements = scripted([null, null, at(118, 190), at(118, 150), at(118, 150), at(118, 120), gone, gone, gone, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ maxScrolls: 20 });

    // The first swipe scrolls down; the second, gentle, scrolls back up.
    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('watches for the element while the list is still moving, so a row the momentum carries past is not missed', async () => {
    // On screen only at the second read after the swipe; gone by the time the
    // list stops. Reading only after the settle never saw it, and swiped on.
    const findElements = scripted([null, null, null, at(400, 472), gone, gone, gone, gone, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('counts the time its reads take toward the watch: a slow read that ends after it stands as the next probe', async () => {
    // A large UIKit table, where one read takes ~450 ms: one read per swipe,
    // as before the watch, not four more.
    const findElements = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 450));
      return makeFindElementsResponse([]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await expect(new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(
      /not visible after 1 scroll\(s\)/,
    );

    // Probe and confirmation before the swipe, then one read after it.
    expect(findElements).toHaveBeenCalledTimes(3);
  });

  it('turns back gently when the frame the tree reports says a swipe went past the element (UIKit)', async () => {
    const below = at(1400, 1472, false);
    const above = at(-600, -528, false);
    const findElements = scripted([below, below, ...afterSwipe(above), at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('scrolls back, gently, when momentum carried the element off screen after it was seen (Flutter: zero frame)', async () => {
    const findElements = scripted([null, null, at(400, 472), gone, gone, gone, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('scrolls back when the element dropped out of the tree while the list was settling (Android lists on-screen nodes only)', async () => {
    // Seen at the first watch read, then out of the tree for every settle
    // read: 10, plus the 4 the early sighting adds.
    const findElements = scripted([null, null, at(400, 472), ...Array<null>(14).fill(null), at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('scrolls back toward the frame the tree reports for it, when it reports one (UIKit)', async () => {
    // Carried past the top: the tree reports its real frame above the screen.
    const above = at(-300, -228, false);
    const findElements = scripted([null, null, at(400, 472), above, above, above, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe).map((s) => s[0])).toEqual(['up', 'down']);
  });

  it('keeps scrolling back, gently, when the first swipe back does not reach the element', async () => {
    for (const direction of [undefined, 'down'] as const) {
      const findElements = scripted([null, null, at(400, 472), gone, gone, gone, ...afterSwipe(gone), at(300, 372)]);
      const swipe = vi.fn(async () => successResponse());
      const client = listClient(findElements, swipe);

      await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView(direction ? { direction } : undefined);

      expect(swipes(swipe)).toEqual([
        ['up', 2000, 0.6],
        ['down', 1000, 0.3],
        ['down', 1000, 0.3],
      ]);
    }
  });

  it('scrolls back even with an explicit direction: the element was seen, so where it is is known', async () => {
    const findElements = scripted([null, null, at(400, 472), gone, gone, gone, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ direction: 'down' });

    expect(swipes(swipe).map((s) => s[0])).toEqual(['up', 'down']);
  });

  it('nudges a row left cut at the top edge of its list back into it', async () => {
    // Seen whole mid-fling, then clipped to a 22 pt sliver at the top edge.
    const findElements = scripted([null, null, at(150, 222), at(118, 140), at(118, 140), at(118, 140), at(250, 322)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('nudges a row left cut at the bottom edge on, the same way', async () => {
    // UIKit frames are not clipped: the row reaches past the list's bottom.
    const findElements = scripted([null, null, at(740, 812), at(740, 812), at(740, 812), at(500, 572)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['up', 1000, 0.3],
    ]);
  });

  it('leaves a row resting whole against an edge alone: a swipe further would only pull past the end of the content', async () => {
    // The first row, back at the top of the list (a pull past it could start
    // a pull-to-refresh), and the last row at the bottom.
    for (const [row, direction] of [
      [at(118, 190), 'up'],
      [at(710, 782), 'down'],
    ] as const) {
      const findElements = scripted([null, null, row]);
      const swipe = vi.fn(async () => successResponse());
      const client = listClient(findElements, swipe);

      await new ElementHandle(client, _text('Item 1'), 5000).scrollIntoView({ direction, maxScrolls: 15 });

      expect(swipe).toHaveBeenCalledTimes(1);
    }
  });

  it('nudges in a sliver of a row the list stopped on as it entered, though it was never seen whole', async () => {
    // Flutter clips the row to the list: 12 pt of it show at the bottom edge.
    const findElements = scripted([null, null, at(770, 782), at(770, 782), at(770, 782), at(600, 672)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['up', 1000, 0.3],
    ]);
  });

  it('stops nudging when a nudge would undo the last one: the element is too long to fit wholly inside', async () => {
    // A 640 pt card in the 664 pt list: cut at the top, nudged down 200 pt,
    // now cut at the bottom; nudging back would swing it to and fro.
    const findElements = scripted([null, null, at(100, 740), at(100, 740), at(100, 740), at(300, 940)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Card'), 5000).scrollIntoView({ maxScrolls: 15 });

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['down', 1000, 0.3],
    ]);
  });

  it('settles at least as long after a swipe as before the watch, when the watch sees the element early', async () => {
    // Seen at the first watch read (~100 ms after the swipe), then still
    // moving for 12 more reads: the 10-read settle alone would stop while it
    // moves; the 400 ms the watch saved buys 4 more reads.
    const moving = Array.from({ length: 12 }, (_, i) => at(300 + 10 * i, 372 + 10 * i));
    const findElements = scripted([null, null, at(290, 362), ...moving, at(420, 492)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    // Probe and confirmation, the watch read, then 12 moving reads and 2 still ones.
    expect(findElements).toHaveBeenCalledTimes(2 + 1 + 12 + 2);
    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('stops nudging once a nudge leaves the element where it was', async () => {
    // The last row reaches past the list's bottom and the content is at its
    // end: a nudge cannot move it.
    const findElements = scripted([null, null, at(740, 812)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 50'), 5000).scrollIntoView({ maxScrolls: 15 });

    expect(swipes(swipe)).toEqual([
      ['up', 2000, 0.6],
      ['up', 1000, 0.3],
    ]);
  });

  it('judges a horizontal list along its own axis', async () => {
    const card = (left: number, right: number) =>
      makeElementInfo({ text: 'Card 9', visible: true, bounds: { left, top: 200, right, bottom: 400 } });
    const carousel = (n: number) =>
      `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][402,874]">` +
      `<XCUIElementTypeCollectionView type="XCUIElementTypeCollectionView" label="${n}" bounds="[0,200][402,400]"/>` +
      `</XCUIElementTypeApplication></hierarchy>`;
    // Scrolling right, momentum leaves Card 9 cut at the left edge.
    const findElements = scripted([null, null, card(-150, 50), card(-150, 50), card(-150, 50), card(100, 300)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([carousel(0), carousel(1)])) });

    await new ElementHandle(client, _text('Card 9'), 5000).scrollIntoView({ direction: 'right' });

    expect(swipes(swipe)).toEqual([
      ['left', 2000, 0.6],
      ['right', 1000, 0.3],
    ]);
  });

  it('leaves an element taller than its list alone: it cannot fit, and it is on screen', async () => {
    const findElements = scripted([null, null, at(100, 900), at(100, 900), at(100, 900)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('a row resting inside its list is done: no extra swipe', async () => {
    const findElements = scripted([null, null, at(300, 372)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('without a known list (the screen was swiped) it does not judge edges, but still scrolls back for a vanished element', async () => {
    const sliver = scripted([null, null, at(118, 120), at(118, 120), at(118, 120)]);
    const swipe1 = vi.fn(async () => successResponse());
    await new ElementHandle(makeMockClient({ findElements: sliver, swipe: swipe1 }), _text('Item 40'), 5000).scrollIntoView();
    expect(swipe1).toHaveBeenCalledTimes(1);

    const vanished = scripted([null, null, at(400, 472), gone, gone, gone, at(300, 372)]);
    const swipe2 = vi.fn(async () => successResponse());
    await new ElementHandle(makeMockClient({ findElements: vanished, swipe: swipe2 }), _text('Item 40'), 5000).scrollIntoView();
    expect(swipes(swipe2).map((s) => s[0])).toEqual(['up', 'down']);
  });

  it('counts the swipes back toward maxScrolls, and says so when they run out', async () => {
    const findElements = scripted([null, null, at(400, 472), gone]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await expect(new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(
      'scrollIntoView: getByText("Item 40", { exact: true }) was not visible after 2 scroll(s) in direction "down", then "up" ' +
        '(chosen from where the element was). It was on screen after a scroll, but the list kept moving and carried it off; ' +
        'raise maxScrolls (2) to let it scroll back further.',
    );
    expect(swipe).toHaveBeenCalledTimes(2);
  });

  it('drops the unknown-position hint once the element was seen and carried off', async () => {
    const findElements = scripted([null, null, at(400, 472), gone]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await expect(new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(
      'scrollIntoView: getByText("Item 40", { exact: true }) was not visible after 1 scroll(s) in direction "down". ' +
        'It was on screen after a scroll, but the list kept moving and carried it off; raise maxScrolls (1) to let it scroll back further.',
    );
  });

  it('mentions maxScrolls when the swipe budget runs out', async () => {
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(vi.fn(async () => makeFindElementsResponse([])), swipe);

    await expect(new ElementHandle(client, _text('Item 99'), 5000).scrollIntoView({ maxScrolls: 2 })).rejects.toThrow(
      /was not visible after 2 scroll\(s\) in direction "down" .*\. Raise maxScrolls \(2\) to scroll further\.$/,
    );
  });

  it('returns once the budget is spent with the element still on screen, even if cut at the edge', async () => {
    const findElements = scripted([null, null, at(118, 140)]);
    const swipe = vi.fn(async () => successResponse());
    const client = listClient(findElements, swipe);

    await new ElementHandle(client, _text('Item 40'), 5000).scrollIntoView({ maxScrolls: 1 });

    expect(swipe).toHaveBeenCalledTimes(1);
  });
});

describe('scrollIntoView() scrolls in an element on screen but out of its list\'s view (PILOT-1370)', () => {
  // A React Native screen on an iPad: the list ends at 1307, above a bottom
  // tab bar. iOS frames are not clipped, so the "+" button just below the
  // list, behind the tab bar, is "visible". Full-screen wrappers and an
  // empty toolbar host are drawn after the list, as React Native's are.
  const screen = (plus: string, overBar = '') =>
    `<hierarchy><XCUIElementTypeApplication type="XCUIElementTypeApplication" bounds="[0,0][1032,1376]">` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,0][1032,1307]">` +
    `<XCUIElementTypeScrollView type="XCUIElementTypeScrollView" bounds="[0,70][1032,1307]">` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,70][1032,2400]">` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" identifier="counter plus button" bounds="${plus}"/>` +
    `</XCUIElementTypeOther></XCUIElementTypeScrollView>` +
    `<XCUIElementTypeToolbar type="XCUIElementTypeToolbar" label="Toolbar" tapsmith-empty-bar-host="true" bounds="[0,0][1032,1307]"/>` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,0][1032,1376]"/>` +
    overBar +
    `</XCUIElementTypeOther>` +
    `<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,1307][1032,1376]">` +
    `<XCUIElementTypeButton type="XCUIElementTypeButton" label="Catalog, tab, 1 of 3" bounds="[0,1307][344,1356]"/>` +
    `</XCUIElementTypeOther></XCUIElementTypeApplication></hierarchy>`;
  const plusAt = (top: number) =>
    makeElementInfo({ resourceId: 'counter plus button', visible: true, bounds: { left: 100, top, right: 140, bottom: top + 40 } });
  const frame = (top: number) => `[100,${top}][140,${top + 40}]`;
  /** findElements answers from `script` in order, repeating the last entry. */
  function scripted(script: ElementInfo[]) {
    let i = 0;
    return vi.fn(async () => makeFindElementsResponse([script[Math.min(i++, script.length - 1)]]));
  }
  const swipeCalls = (swipe: ReturnType<typeof vi.fn>) =>
    swipe.mock.calls.map((c) => {
      const o = (c as unknown[])[1] as { distance: number; region?: unknown };
      return [c[0], o.distance, o.region];
    });
  const list = { left: 0, top: 70, right: 1032, bottom: 1307 };

  it('scrolls down, gently, for an element just below its list, behind a tab bar', async () => {
    const findElements = scripted([plusAt(1307), plusAt(936)]);
    const swipe = vi.fn(async () => successResponse());
    const getUiHierarchy = vi.fn(hierarchySequence([screen(frame(1307)), screen(frame(936))]));
    const client = makeMockClient({ findElements, swipe, getUiHierarchy });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipeCalls(swipe)).toEqual([['up', 0.3, list]]);
  });

  it('scrolls up for an element above its list, under a header', async () => {
    const findElements = scripted([plusAt(30), plusAt(400)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([screen(frame(30))])) });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipeCalls(swipe)).toEqual([['down', 0.3, list]]);
  });

  it('scrolls in an element inside its list that a bar laid over the list covers', async () => {
    const bar = '<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,1247][1032,1307]">' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" label="Add to cart" bounds="[0,1247][1032,1307]"/></XCUIElementTypeOther>';
    const findElements = scripted([plusAt(1255), plusAt(900)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([screen(frame(1255), bar)])) });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipeCalls(swipe)).toEqual([['up', 0.3, { ...list, bottom: 1247 }]]);
  });

  it('does not swipe sideways for an element reaching past the side of a list that scrolls only up and down', async () => {
    const chip = makeElementInfo({ resourceId: 'counter plus button', visible: true, bounds: { left: 1000, top: 600, right: 1080, bottom: 640 } });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements: scripted([chip]),
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([screen('[1000,600][1080,640]')])),
    });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipe).not.toHaveBeenCalled();
  });

  it('nudges in a row a search swipe left under a bar laid over the list', async () => {
    const bar = '<XCUIElementTypeOther type="XCUIElementTypeOther" bounds="[0,1247][1032,1307]">' +
      '<XCUIElementTypeButton type="XCUIElementTypeButton" label="Add to cart" bounds="[0,1247][1032,1307]"/></XCUIElementTypeOther>';
    const offScreen = makeElementInfo({ resourceId: 'counter plus button', visible: false, bounds: { left: 100, top: 1600, right: 140, bottom: 1640 } });
    // Off screen below, then (after the search swipe) under the bar, then above it.
    const findElements = scripted([offScreen, offScreen, plusAt(1255), plusAt(1255), plusAt(1255), plusAt(1255), plusAt(900)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({
      findElements,
      swipe,
      getUiHierarchy: vi.fn(hierarchySequence([screen(frame(1600), bar), screen(frame(1255), bar), screen(frame(900), bar)])),
    });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipeCalls(swipe)).toEqual([
      ['up', 0.6, list],
      ['up', 0.3, { ...list, bottom: 1247 }],
    ]);
  });

  it('does not swipe for an element inside its list, with nothing over it', async () => {
    const findElements = scripted([plusAt(600)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([screen(frame(600))])) });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipe).not.toHaveBeenCalled();
  });

  it('stops after one swipe when the list cannot move it further (the end of the content)', async () => {
    const findElements = scripted([plusAt(1307)]);
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, getUiHierarchy: vi.fn(hierarchySequence([screen(frame(1307))])) });

    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('skips the check with maxScrolls 0, and returns as before when the screen cannot be read', async () => {
    const swipe = vi.fn(async () => successResponse());
    const getUiHierarchy = vi.fn(hierarchySequence([screen(frame(1307))]));
    const client = makeMockClient({ findElements: scripted([plusAt(1307)]), swipe, getUiHierarchy });
    await new ElementHandle(client, _testId('counter plus button'), 5000).scrollIntoView({ maxScrolls: 0 });
    expect(swipe).not.toHaveBeenCalled();
    expect(getUiHierarchy).not.toHaveBeenCalled();

    const failing = makeMockClient({
      findElements: scripted([plusAt(1307)]),
      swipe,
      getUiHierarchy: vi.fn(async (): Promise<UiHierarchyResponse> => ({ requestId: '1', hierarchyXml: '', errorMessage: 'dump failed' })),
    });
    await new ElementHandle(failing, _testId('counter plus button'), 5000).scrollIntoView();
    expect(swipe).not.toHaveBeenCalled();
  });
});

describe("scrollIntoView honours the handle's modifiers (PILOT-345)", () => {
  const rowBounds = (top: number) => ({ left: 0, top, right: 400, bottom: top + 60 });
  const row = (id: string, text: string, visible: boolean, top: number) =>
    makeElementInfo({ elementId: id, text, visible, bounds: rowBounds(top) });

  it('filter({ hasText }) scrolls until THAT row is visible instead of judging the raw selector (ambiguous here)', async () => {
    // getByRole("listitem") alone matches every rendered row. Before the fix
    // the probe read that raw selector: two visible rows → a strict-mode
    // violation from scrollIntoView (or, with one raw match, "already
    // visible" and no swipe — the next test). The filter is applied first now.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // Probe + first-swipe confirmation see only Apple and Banana; after the
      // swipe Zebra has scrolled on screen.
      const rows = [row('r1', 'Apple', true, 100), row('r2', 'Banana', true, 200)];
      if (calls >= 3) rows.push(row('r9', 'Zebra', true, 300));
      return makeFindElementsResponse(rows);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' });

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it("swipes when the raw selector's only match is visible but the filter excludes it (the PILOT-345 scenario)", async () => {
    // The unfiltered probe saw Apple visible, concluded the target was already
    // on screen and never swiped; the follow-up tap then failed "not found"
    // with nothing in the error pointing at the scroll.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      const rows = [row('r1', 'Apple', true, 100)];
      if (calls >= 3) rows.push(row('r9', 'Zebra', true, 300));
      return makeFindElementsResponse(rows);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' });

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('a positional modifier after a filter (.filter().first()) indexes the FILTERED set', async () => {
    // Before the fix nth() was the one modifier the probe honoured — applied
    // to the raw matches, where index 0 was Apple (visible) → no swipe. It
    // must pick the first *Zebra* row.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      const rows = [row('r1', 'Apple', true, 100), row('r2', 'Banana', true, 200)];
      if (calls >= 3) rows.push(row('r9', 'Zebra 1', true, 300), row('r10', 'Zebra 2', true, 360));
      return makeFindElementsResponse(rows);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' }).first();

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('and() intersects the operands before judging visibility', async () => {
    // Two buttons on the left; the right operand narrows to the off-screen
    // one. Before the fix the raw left selector (two matches) was a strict
    // violation. Both operands are read on every probe tick.
    let calls = 0;
    const findElements = vi.fn(async (selector: Selector) => {
      calls++;
      const proto = selectorToProto(selector);
      const scrolled = calls > 4; // ticks 1-2 (probe, confirmation) miss; tick 3 sees it
      const ok = row('e2', 'OK', scrolled, scrolled ? 500 : 2000);
      if (proto.text === 'OK') return makeFindElementsResponse([ok]);
      return makeFindElementsResponse([row('e1', 'Cancel', true, 100), ok]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const buttons = new ElementHandle(client, _role('button'), 5000);
    const okText = new ElementHandle(client, _text('OK'), 5000);

    await buttons.and(okText).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('or() unites the operands before judging visibility — the right operand alone can satisfy the scroll', async () => {
    // The or-handle carries the LEFT operand's selector. Before the fix the
    // probe read that raw selector, so an element only the right operand
    // matches never counted: the scroll swiped to exhaustion and failed.
    let rightReads = 0;
    const findElements = vi.fn(async (selector: Selector) => {
      const proto = selectorToProto(selector);
      if (proto.text === 'Zèbre') {
        rightReads++;
        // Ticks 1-2 (probe, confirmation) miss; from tick 3 (post-swipe) the
        // right operand's element is on screen.
        return makeFindElementsResponse(rightReads >= 3 ? [row('z', 'Zèbre', true, 300)] : []);
      }
      return makeFindElementsResponse([]); // the left operand never matches
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const left = new ElementHandle(client, _text('Zebra'), 5000);
    const right = new ElementHandle(client, _text('Zèbre'), 5000);

    await left.or(right).scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('an or() union that reads one clipped element twice fails fast with a strict violation (documented limitation)', async () => {
    // Both operands match the same off-screen row. Clipped, it is reported at
    // 0,0,0,0 by both reads with no geometry to merge by, so the union holds
    // two entries. Strict mode refuses the ambiguity immediately — the
    // documented remedy is to scroll through one operand or a single selector.
    const ZERO = { left: 0, top: 0, right: 0, bottom: 0 };
    const findElements = vi.fn(async () =>
      makeFindElementsResponse([
        makeElementInfo({ elementId: `id-${Math.random()}`, text: 'Item 25', visible: false, bounds: ZERO }),
      ]));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const byText = new ElementHandle(client, _text('Item 25'), 5000);
    const byDesc = new ElementHandle(client, _contentDesc('Item 25'), 5000);

    await expect(byText.or(byDesc).scrollIntoView()).rejects.toThrow(/resolved to 2 elements/);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('a strict violation with a VISIBLE candidate still fails scrollIntoView immediately (real ambiguity)', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([
      row('a', 'Delete', true, 100),
      row('b', 'Delete', true, 200),
    ]));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    await expect(new ElementHandle(client, _text('Delete'), 5000).scrollIntoView()).rejects.toThrow(/resolved to 2 elements/);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('an ambiguous locator fails fast even when every match is off-screen — no scroll budget is spent', async () => {
    const ZERO = { left: 0, top: 0, right: 0, bottom: 0 };
    const findElements = vi.fn(async () => makeFindElementsResponse([
      makeElementInfo({ elementId: `a-${Math.random()}`, text: 'Delete row 1', visible: false, bounds: ZERO }),
      makeElementInfo({ elementId: `b-${Math.random()}`, text: 'Delete row 2', visible: false, bounds: ZERO }),
    ]));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    await expect(
      new ElementHandle(client, _textContains('Delete'), 5000).scrollIntoView({ maxScrolls: 1 }),
    ).rejects.toThrow(/resolved to 2 elements/);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('a scoped child (parent.first().getByText) is judged within its parent, not against a same-text element elsewhere', async () => {
    // Two lists on screen. The target text exists, visible, in the SECOND
    // list; the first list's copy is off-screen until one swipe. Before the
    // fix the probe read the raw child selector, saw the other list's copy
    // visible and never swiped.
    const lists = [
      makeElementInfo({ elementId: 'list1', bounds: { left: 0, top: 500, right: 400, bottom: 1200 } }),
      makeElementInfo({ elementId: 'list2', bounds: { left: 0, top: 1300, right: 400, bottom: 2000 } }),
    ];
    let childReads = 0;
    const findElements = vi.fn(async (selector: Selector) => {
      const desc = formatSelector(selector);
      if (desc.includes('getByText')) {
        childReads++;
        const children = [row('z-other', 'Zebra', true, 1500)]; // inside list2, visible
        if (childReads >= 3) children.push(row('z-in', 'Zebra', true, 700)); // inside list1, after the swipe
        return makeFindElementsResponse(children);
      }
      return makeFindElementsResponse(lists);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const child = new ElementHandle(client, _testId('list'), 5000).first().getByText('Zebra');

    await child.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('probes with the poll-tick budget, not the handle timeout', async () => {
    // A filtered handle with a 30s timeout re-times the whole chain to one
    // poll interval per read, so a wedged agent cannot hold a probe for the
    // timeout plus headroom — the same rule the waiting loops and isVisible()
    // follow.
    const findElements = vi.fn(async () => makeFindElementsResponse([row('r9', 'Zebra', true, 300)]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('listitem'), 30_000).filter({ hasText: 'Zebra' });

    await handle.scrollIntoView();

    expect(findElements).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledWith(handle._selector, 250);
  });

  it('the post-swipe stabilization reads the modified handle too — never the raw selector', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      const rows = [row('r1', 'Apple', true, 100)];
      if (calls >= 3) rows.push(row('r9', 'Zebra', true, 300));
      return makeFindElementsResponse(rows);
    });
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, element: makeElementInfo({ visible: true }), errorMessage: '',
    }));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, findElement, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' });

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    expect(findElement).not.toHaveBeenCalled();
    // probe, confirmation, post-swipe probe, then two stabilization reads that
    // both match the probe's position → settled
    expect(findElements).toHaveBeenCalledTimes(5);
  });

  it('a stale snapshot on a modified handle is an unreliable tick — re-probed, never swiped on', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) return { requestId: '1', elements: [], errorMessage: 'snapshot is stale (UI changed) mid-query' };
      return makeFindElementsResponse([row('r9', 'Zebra', true, 300)]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' });

    await handle.scrollIntoView();

    expect(calls).toBe(2);
    expect(swipe).not.toHaveBeenCalled();
  });

  it('a handle from all() reads live before every probe, so a row that was off-screen at all() still scrolls into view (review follow-up)', async () => {
    // rows[i] is a live nth(i) locator: a scroll exists to watch the screen
    // change, and every probe reads the device rather than what all() saw.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // Call 1: all()'s read, Zebra rendered off-screen. Calls 2-3: the
      // probe's and the confirmation's reads, unchanged → swipe. From call 4
      // (post-swipe probe, then stabilization) Zebra is on screen.
      const onScreen = calls >= 4;
      return makeFindElementsResponse([
        row('r0', 'Apple', true, 100),
        row('r1', 'Banana', true, 200),
        row('r2', 'Zebra', onScreen, onScreen ? 300 : 2000),
      ]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();

    await rows[2].scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    expect(findElements.mock.calls.length).toBeGreaterThanOrEqual(4);
    // A reader after the scroll addresses the row where it is NOW.
    expect((await rows[2].boundingBox())?.y).toBe(300);
  });

  it('a handle from all() whose row has scrolled away since all() swipes instead of reporting it visible (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // Visible at all() (call 1); gone off-screen by the time of the scroll
      // (calls 2-3); back after one swipe (call 4 onwards).
      const onScreen = calls === 1 || calls >= 4;
      return makeFindElementsResponse([
        row('r0', 'Apple', true, 100),
        row('r2', 'Zebra', onScreen, onScreen ? 300 : -500),
      ]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();

    await rows[1].scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
  });

  it('an ambiguous stabilization read is waited out — it neither fails a scroll whose target is already visible nor swipes again (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      if (calls === 3) return makeFindElementsResponse([row('r9', 'Zebra', true, 300)]); // visible
      // Every stabilization tick: a second same-text row is passing through.
      return makeFindElementsResponse([row('r9', 'Zebra', true, 300), row('r10', 'Zebra', true, 900)]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // 3 pre-visible reads + all stabilization ticks (never a clean reading):
    // 10, plus 4 because the element was seen at the first read after the swipe.
    expect(findElements).toHaveBeenCalledTimes(17);
  });

  it('a one-tick miss during post-swipe stabilization is waited out, not taken as "settled" (review follow-up)', async () => {
    // The old stabilization read let the agent wait 500ms for the element; the
    // single-shot read must not turn a cell flickering out of the tree
    // mid-deceleration into an early return that hands a moving list to the
    // next tap.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      if (calls === 4) return makeFindElementsResponse([]); // stabilization tick 1: flicker
      return makeFindElementsResponse([row('r9', 'Zebra', true, 300)]); // visible, then stable
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // probe, confirmation, post-swipe probe, flicker tick, then a tick that
    // re-establishes the position and two more that hold it → settled.
    expect(findElements).toHaveBeenCalledTimes(7);
  });

  it('one matching position read is not "settled" — the position must hold for two consecutive ticks (review follow-up)', async () => {
    // A stalled frame or a velocity null mid-deceleration can make two raw
    // reads 100ms apart agree; the replaced Android read settled agent-side
    // before answering, so a lone match must not end stabilization.
    let calls = 0;
    const tops = [300, 300, 220, 160, 160, 160]; // stall, then motion resumes, then still
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      return makeFindElementsResponse([row('r9', 'Zebra', true, tops[Math.min(calls - 3, tops.length - 1)])]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // post-swipe probe (300), tick 300 (1 stable), 220 (reset), 160, 160 (1), 160 (2) → settled
    expect(findElements).toHaveBeenCalledTimes(8);
  });

  it('an unreadable tick restarts the settle count — two matching reads around a gap are not stillness (review follow-up)', async () => {
    let calls = 0;
    // post-swipe probe 300; then 300 (1 stable), miss (restart), 300 (1), 300 (2) → settled
    const reads: Array<number | null> = [300, 300, null, 300, 300];
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      const r = reads[Math.min(calls - 3, reads.length - 1)];
      return makeFindElementsResponse(r === null ? [] : [row('r9', 'Zebra', true, r)]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // 2 misses + probe + 5 stabilization reads: 300 (1), gap, 300 (re-established), 300 (1), 300 (2)
    expect(findElements).toHaveBeenCalledTimes(8);
  });

  it('an ambiguous stabilization tick restarts the settle count like any other unreadable tick (review follow-up)', async () => {
    let calls = 0;
    // post-swipe probe 300; then 300 (1), two matches (restart), 300 (1), 300 (2) → settled
    const reads: Array<number | 'ambiguous'> = [300, 300, 'ambiguous', 300, 300];
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      const r = reads[Math.min(calls - 3, reads.length - 1)];
      return makeFindElementsResponse(
        r === 'ambiguous'
          ? [row('r9', 'Zebra', true, 300), row('r10', 'Zebra', true, 900)]
          : [row('r9', 'Zebra', true, r)],
      );
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // 2 misses + probe + 5 stabilization reads: 300 (1), ambiguous, 300 (re-established), 300 (1), 300 (2)
    expect(findElements).toHaveBeenCalledTimes(8);
  });

  it('bounds missing for one tick after the probe saw them are a gap, not "no position to settle" (review follow-up)', async () => {
    let calls = 0;
    // post-swipe probe 300; then no bounds (restart), 300 (1), 300 (2) → settled
    const reads: Array<number | null> = [300, null, 300, 300];
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      const r = reads[Math.min(calls - 3, reads.length - 1)];
      return makeFindElementsResponse([
        r === null
          ? makeElementInfo({ elementId: 'r9', text: 'Zebra', visible: true, bounds: undefined })
          : row('r9', 'Zebra', true, r),
      ]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    // 2 misses + probe + 4 stabilization reads: no bounds, 300 (re-established), 300 (1), 300 (2)
    expect(findElements).toHaveBeenCalledTimes(7);
  });

  it('DOCUMENTED CONTRACT: rows[i].scrollIntoView() on a list whose window shifts stops on whatever is at index i, because rows[i] IS .nth(i) (PILOT-346)', async () => {
    // A virtualised list renders a moving window. all() saw [A, B, C]; after
    // one swipe the rendered window is [B, C, D]. rows[2] is the live nth(2)
    // locator, so it now denotes D — the api-reference all() section says so
    // and tells users to name the row instead. Pinned so the behaviour is
    // explicit, not because it is desirable.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      const before = [row('a', 'A', true, 100), row('b', 'B', true, 200), row('c', 'C', false, 900)];
      const after = [row('b', 'B', true, 100), row('c', 'C', true, 200), row('d', 'D', true, 300)];
      return makeFindElementsResponse(calls >= 4 ? after : before);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();

    await rows[2].scrollIntoView(); // C is captured off-screen → one swipe

    expect(swipe).toHaveBeenCalledTimes(1);
    // Index 2 of the scrolled window is D: the scroll stopped on it and the
    // handle describes it.
    expect((await rows[2].find()).elementId).toBe('d');
    expect((await rows[2].boundingBox())?.y).toBe(300);
  });

  it('an element without bounds ends stabilization after one read — there is no position to settle (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      return makeFindElementsResponse([makeElementInfo({ elementId: 'nb', text: 'Zebra', visible: true, bounds: undefined })]);
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await handle.scrollIntoView();

    expect(swipe).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledTimes(4); // probe, confirmation, post-swipe probe, one stabilization read
  });

  it('a user stop raised by the all() re-capture inside the scroll probe propagates (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) return makeFindElementsResponse([row('r0', 'Apple', true, 100), row('r2', 'Zebra', false, 2000)]);
      throw new TestAbortedError(); // the first re-capture: the user stopped the run
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();

    await expect(rows[1].scrollIntoView()).rejects.toSatisfy(isAbortError);
    expect(swipe).not.toHaveBeenCalled();
    expect(findElements).toHaveBeenCalledTimes(2);
  });

  it('scrollIntoView() on an all() row that is already visible re-reads once and does not swipe (review follow-up)', async () => {
    // The zero-swipe path still refreshes the capture: the handle then
    // describes the row as it is now, not as it was captured.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      // Captured at y=300 (call 1); a banner has since nudged the list to y=340.
      return makeFindElementsResponse([row('r0', 'Apple', true, 100), row('r2', 'Zebra', true, calls === 1 ? 300 : 340)]);
    });
    const swipe = vi.fn(async () => successResponse());
    const waitForIdle = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe, waitForIdle });
    const rows = await new ElementHandle(client, _role('listitem'), 5000).all();

    await rows[1].scrollIntoView();

    expect(swipe).not.toHaveBeenCalled();
    expect(waitForIdle).not.toHaveBeenCalled();
    expect(findElements).toHaveBeenCalledTimes(2); // the capture, then one live probe
    expect((await rows[1].boundingBox())?.y).toBe(340);
  });

  it('a user stop during post-swipe stabilization propagates instead of being waited out (review follow-up)', async () => {
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls < 3) return makeFindElementsResponse([]); // probe + confirmation miss → swipe
      if (calls === 3) return makeFindElementsResponse([row('r9', 'Zebra', true, 300)]); // visible
      throw new TestAbortedError(); // stabilization tick: the user stopped the run
    });
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _text('Zebra'), 5000);

    await expect(handle.scrollIntoView()).rejects.toSatisfy(isAbortError);
    expect(swipe).toHaveBeenCalledTimes(1);
    expect(findElements).toHaveBeenCalledTimes(4); // nothing after the abort
  });

  it('an all() handle whose one refresh timed out still reports "not found" once the agent recovers (review follow-up)', async () => {
    // tap() on a captured-but-disabled row: the first re-capture times out at
    // the agent, every later one answers cleanly with a shorter list. The
    // deadline error must be the genuine positional miss — not the long-cleared
    // timeout, which would also trip session-level recovery.
    let calls = 0;
    const findElements = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return makeFindElementsResponse([
          row('r0', 'A', true, 100), row('r1', 'B', true, 200), row('r2', 'C', true, 300),
          row('r3', 'D', true, 400), { ...row('r4', 'E', true, 500), enabled: false },
        ]);
      }
      if (calls === 2) return { requestId: '1', elements: [], errorMessage: 'Agent command timed out after 5.25s' };
      return makeFindElementsResponse([row('r0', 'A', true, 100), row('r1', 'B', true, 200), row('r2', 'C', true, 300)]);
    });
    const client = makeMockClient({ findElements });
    const rows = await new ElementHandle(client, _role('listitem'), 800).all();

    await expect(rows[4].tap()).rejects.toThrow(/was not found after waiting 800ms \(nth\(4\): expected at least 5 element\(s\), but found 3\)/);
  });

  it('an ambiguous filtered handle is still a strict-mode violation', async () => {
    const findElements = vi.fn(async () =>
      makeFindElementsResponse([row('r9', 'Zebra 1', true, 300), row('r10', 'Zebra 2', true, 360)]));
    const swipe = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, swipe });
    const handle = new ElementHandle(client, _role('listitem'), 5000).filter({ hasText: 'Zebra' });

    await expect(handle.scrollIntoView()).rejects.toBeInstanceOf(StrictModeViolationError);
    expect(swipe).not.toHaveBeenCalled();
  });
});

// ─── Action trace lifecycle (PILOT-244) ───

describe('action trace lifecycle (PILOT-244)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  interface TraceHarness {
    collector: TraceCollector;
    traceCapture: TraceCapture;
    lifecycle: { event: AnyTraceEvent; lifecycle?: 'started' | 'completed' }[];
  }

  function makeTraceHarness(options: { screenshots?: boolean } = {}): TraceHarness {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapsmith-eh-trace-'));
    tempDirs.push(tempDir);
    const collector = new TraceCollector({
      mode: 'on', screenshots: options.screenshots ?? false, snapshots: false, sources: false,
      attachments: true, network: false, deviceLogs: false, daemonLogs: false,
    }, tempDir);
    const lifecycle: TraceHarness['lifecycle'] = [];
    collector.setEventCallback((event, _screenshots, life) => {
      lifecycle.push({ event, lifecycle: life });
    });
    const traceCapture: TraceCapture = {
      collector,
      takeScreenshot: async () => undefined,
      captureHierarchy: async () => undefined,
    };
    return { collector, traceCapture, lifecycle };
  }

  const actionEvents = (h: TraceHarness): ActionTraceEvent[] =>
    h.collector.events.filter((e): e is ActionTraceEvent => e.type === 'action');

  it('records a visibility probe under its own name with the resolved state, not as a failed find (PILOT-287)', async () => {
    const h = makeTraceHarness();
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])) });
    const handle = new ElementHandle(client, _text('Absent'), 20_000, { traceCapture: h.traceCapture });

    expect(await handle.isVisible()).toBe(false);

    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success, a.log])).toEqual([['isVisible', true, ['Visible: false']]]);
    expect(h.lifecycle.filter((e) => e.lifecycle === 'started').map((e) => (e.event as ActionTraceEvent).action))
      .toEqual(['isVisible']);
  });

  it('records allTextContents() as its own query row — started, then completed with the count, or failed with the read error (review follow-up)', async () => {
    const h = makeTraceHarness();
    let fail = false;
    const findElements = vi.fn(async () =>
      fail ? { requestId: '1', elements: [], errorMessage: 'UiAutomation not connected' } : makeFindElementsResponse(threeItems));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _role('listitem'), 1000, { traceCapture: h.traceCapture });

    expect(await handle.allTextContents()).toEqual(['Apple', 'Banana', 'Cherry']);
    fail = true;
    await expect(withFakeClock(5000, () => handle.allTextContents())).rejects.toThrow(/UiAutomation not connected/);

    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success])).toEqual([['allTextContents', true], ['allTextContents', false]]);
    expect(actions[0].log).toEqual(['Found 3 element(s)']);
    expect(actions[1].error).toMatch(/UiAutomation not connected/);
    expect(h.lifecycle.filter((e) => e.lifecycle === 'started').map((e) => (e.event as ActionTraceEvent).action))
      .toEqual(['allTextContents', 'allTextContents']);
  });

  /** A harness that records frame captures, in order, alongside the calls under test (PILOT-1078). */
  function orderedHarness(): { h: TraceHarness; order: string[] } {
    const h = makeTraceHarness({ screenshots: true });
    const order: string[] = [];
    h.traceCapture.takeScreenshot = async () => { order.push('capture'); return undefined; };
    return { h, order };
  }

  const startedIndexes = (h: TraceHarness): number[] =>
    h.lifecycle.filter((e) => e.lifecycle === 'started').map((e) => e.event.actionIndex);

  it('captures scrollIntoView()\'s frame before it scrolls, so the previous row\'s "after" is not the scrolled screen (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    const target = makeElementInfo({ visible: true, bounds: { left: 0, top: 100, right: 200, bottom: 150 } });
    let swiped = false;
    const findElements = vi.fn(async () => makeFindElementsResponse(swiped ? [target] : []));
    const findElement = vi.fn(async () => ({ requestId: '1', found: swiped, element: swiped ? target : undefined, errorMessage: '' }));
    const swipe = vi.fn(async () => { order.push('swipe'); swiped = true; return successResponse(); });
    const client = makeMockClient({ findElements, findElement, swipe });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000, { traceCapture: h.traceCapture });

    await handle.scrollIntoView({ maxScrolls: 2 });

    expect(order).toEqual(['capture', 'swipe']);
    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success, a.log])).toEqual([['scrollIntoView', true, ['Visible after 1 scroll(s)']]]);
    // The in-flight row and the completed row share the index the start capture reserved.
    expect(startedIndexes(h)).toEqual([actions[0].actionIndex]);
  });

  it('captures a failed scrollIntoView()\'s frame once, before it scrolls (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    const swipe = vi.fn(async () => { order.push('swipe'); return successResponse(); });
    const client = makeMockClient({ findElements: vi.fn(async () => makeFindElementsResponse([])), swipe });
    const handle = new ElementHandle(client, _text('Never'), 5000, { traceCapture: h.traceCapture });

    await expect(handle.scrollIntoView({ maxScrolls: 1 })).rejects.toThrow(/not visible after 1 scroll/);

    expect(order).toEqual(['capture', 'swipe']);
    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success])).toEqual([['scrollIntoView', false]]);
    expect(startedIndexes(h)).toEqual([actions[0].actionIndex]);
  });

  it('captures waitFor()\'s frame before it waits, not when the state is reached (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    let reads = 0;
    const findElements = vi.fn(async () => {
      order.push('read');
      return makeFindElementsResponse(++reads >= 3 ? [makeElementInfo({ visible: true })] : []);
    });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Later'), 5000, { traceCapture: h.traceCapture });

    await withFakeClock(5000, () => handle.waitFor());

    expect(order).toEqual(['capture', 'read', 'read', 'read']);
    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success])).toEqual([['waitFor(visible)', true]]);
    expect(startedIndexes(h)).toEqual([actions[0].actionIndex]);
  });

  it('captures a timed-out waitFor()\'s frame once, before it waits (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    const findElements = vi.fn(async () => { order.push('read'); return makeFindElementsResponse([]); });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Never'), 300, { traceCapture: h.traceCapture });

    await expect(withFakeClock(5000, () => handle.waitFor())).rejects.toThrow();

    expect(order[0]).toBe('capture');
    expect(order.filter((o) => o === 'capture')).toHaveLength(1);
    expect(actionEvents(h).map((a) => [a.action, a.success])).toEqual([['waitFor(visible)', false]]);
  });

  it('captures find()\'s frame before it waits for the element (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    let reads = 0;
    const el = makeElementInfo({ visible: true, text: 'Later' });
    const findElements = vi.fn(async () => { order.push('read'); return makeFindElementsResponse(++reads >= 2 ? [el] : []); });
    // The bounds lookup taken alongside the start capture (not yet on screen).
    const findElement = vi.fn(async () => ({ requestId: '1', found: false, errorMessage: 'Element not found' }));
    const client = makeMockClient({ findElements, findElement });
    const handle = new ElementHandle(client, _text('Later'), 5000, { traceCapture: h.traceCapture });

    await withFakeClock(5000, () => handle.find());

    expect(order[0]).toBe('capture');
    expect(order.filter((o) => o === 'capture')).toHaveLength(1);
    const actions = actionEvents(h);
    expect(actions.map((a) => [a.action, a.success])).toEqual([['find', true]]);
    expect(startedIndexes(h)).toEqual([actions[0].actionIndex]);
  });

  it('records the bounds read with scrollIntoView()\'s start frame, not where the scroll left the element (PILOT-1078)', async () => {
    const { h } = orderedHarness();
    const scrolledTo = { left: 0, top: 100, right: 200, bottom: 150 };
    const target = makeElementInfo({ visible: true, bounds: scrolledTo });
    let swiped = false;
    const findElements = vi.fn(async () => makeFindElementsResponse(swiped ? [target] : []));
    // Below the fold when the frame is taken: the start lookup finds nothing.
    const findElement = vi.fn(async () => ({ requestId: '1', found: swiped, element: swiped ? target : undefined, errorMessage: '' }));
    const swipe = vi.fn(async () => { swiped = true; return successResponse(); });
    const client = makeMockClient({ findElements, findElement, swipe });
    const handle = new ElementHandle(client, _text('Below The Fold'), 5000, { traceCapture: h.traceCapture });

    await handle.scrollIntoView({ maxScrolls: 2 });

    // No box over a pre-scroll frame the element is not in.
    expect(actionEvents(h)[0].bounds).toBeUndefined();
  });

  it('records the bounds read with find()\'s start frame when the element moves during the wait (PILOT-1078)', async () => {
    const { h } = orderedHarness();
    const atStart = { left: 0, top: 10, right: 100, bottom: 40 };
    const atEnd = { left: 0, top: 300, right: 100, bottom: 330 };
    let lookups = 0;
    const findElement = vi.fn(async () => ({
      requestId: '1', found: true, errorMessage: '',
      element: makeElementInfo({ visible: true, text: 'Row', bounds: lookups++ === 0 ? atStart : atEnd }),
    }));
    const findElements = vi.fn(async () => makeFindElementsResponse([makeElementInfo({ visible: true, text: 'Row', bounds: atEnd })]));
    const client = makeMockClient({ findElement, findElements });
    const handle = new ElementHandle(client, _text('Row'), 5000, { traceCapture: h.traceCapture });

    const found = await handle.find();

    expect(found.bounds).toEqual(atEnd);
    const row = actionEvents(h)[0];
    expect(row.action).toBe('find');
    expect(row.bounds).toEqual(atStart);
    // The streamed in-flight row carries the same start bounds.
    const started = h.lifecycle.find((e) => e.lifecycle === 'started')!.event as ActionTraceEvent;
    expect(started.bounds).toEqual(atStart);
  });

  it('records no start bounds for a modified handle, rather than the first match\'s (PILOT-1078)', async () => {
    const first = { left: 0, top: 10, right: 100, bottom: 40 };
    const second = { left: 0, top: 50, right: 100, bottom: 80 };
    const rows = [
      makeElementInfo({ visible: true, text: 'Row', bounds: first }),
      makeElementInfo({ visible: true, text: 'Row', bounds: second }),
    ];
    // The start lookup can only resolve the bare selector: it would answer with the first row.
    const findElement = vi.fn(async () => ({ requestId: '1', found: true, errorMessage: '', element: rows[0] }));
    const findElements = vi.fn(async () => makeFindElementsResponse(rows));
    const client = makeMockClient({ findElement, findElements });
    const { h } = orderedHarness();
    const handle = new ElementHandle(client, _text('Row'), 5000, { traceCapture: h.traceCapture });

    for (const target of [handle.nth(1), handle.filter({ hasText: 'Row' }).last()]) {
      await target.find();
      await target.waitFor();
    }

    const actions = actionEvents(h);
    expect(actions.map((a) => a.action)).toEqual(['find', 'waitFor(visible)', 'find', 'waitFor(visible)']);
    for (const a of actions) expect(a.bounds).toBeUndefined();
    for (const e of h.lifecycle.filter((l) => l.lifecycle === 'started')) {
      expect((e.event as ActionTraceEvent).bounds).toBeUndefined();
    }
    expect(findElement).not.toHaveBeenCalled();
  });

  it('still captures an instant read\'s frame after the read, so tracing does not delay it (PILOT-1078)', async () => {
    const { h, order } = orderedHarness();
    const findElements = vi.fn(async () => { order.push('read'); return makeFindElementsResponse([]); });
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Absent'), 5000, { traceCapture: h.traceCapture });

    expect(await handle.count()).toBe(0);

    expect(order).toEqual(['read', 'capture']);
  });

  it('emits a started lifecycle event before the auto-wait resolves (live in-flight)', async () => {
    const h = makeTraceHarness();
    // findElements stays pending until released, so the action is mid auto-wait.
    let releaseFind!: (v: FindElementsResponse) => void;
    const findElements = vi.fn(
      () => new Promise<FindElementsResponse>((res) => { releaseFind = res; }),
    );
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Later'), 5000, { traceCapture: h.traceCapture });

    const tapPromise = handle.tap();
    await Promise.resolve(); // let the up-front _emitActionStarted flush

    const started = h.lifecycle.filter((e) => e.lifecycle === 'started');
    expect(started).toHaveLength(1);
    expect((started[0].event as ActionTraceEvent).category).toBe('tap');
    // Still in-flight: no completed event while the auto-wait is pending.
    expect(h.lifecycle.some((e) => e.lifecycle === 'completed')).toBe(false);

    releaseFind(makeFindElementsResponse([makeElementInfo()]));
    await tapPromise;
    expect(actionEvents(h).map((e) => e.action)).toEqual(['tap']);
  });

  it('records a failed action event when element resolution times out', async () => {
    const h = makeTraceHarness();
    const findElements = vi.fn(async () => makeFindElementsResponse([])); // never found
    const tap = vi.fn(async () => successResponse());
    const client = makeMockClient({ findElements, tap });
    const handle = new ElementHandle(client, _text('Missing'), 300, { traceCapture: h.traceCapture });

    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);
    expect(tap).not.toHaveBeenCalled();

    const events = actionEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0].category).toBe('tap');
    expect(events[0].success).toBe(false);
    expect(events[0].error).toMatch(/was not found after waiting/);
    // The matching started fired too, so the live in-flight slot is cleared.
    expect(h.lifecycle.filter((e) => e.lifecycle === 'started')).toHaveLength(1);
    expect(h.lifecycle.filter((e) => e.lifecycle === 'completed')).toHaveLength(1);
  });

  it('attributes trailing time to the failed action, not the previous (beforeAll) action', async () => {
    const h = makeTraceHarness();
    // Simulate a prior completed action — e.g. a beforeAll route() registration.
    h.collector.addActionEvent({
      category: 'other', action: 'route',
      duration: 5, success: true,
      hasScreenshotBefore: false, hasScreenshotAfter: false,
      hasHierarchyBefore: false, hasHierarchyAfter: false,
    });
    const routeEvent = actionEvents(h).find((e) => e.action === 'route')!;
    const routeWallBefore = routeEvent.wallDuration;

    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Missing'), 200, { traceCapture: h.traceCapture });
    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);

    // Test ends ~30s after the failed tap — this is what finalizeTimeline allocates.
    h.collector.finalizeTimeline(Date.now() + 30_000);

    const tapEvent = actionEvents(h).find((e) => e.action === 'tap')!;
    expect(tapEvent.trailingTime ?? 0).toBeGreaterThan(0);
    // The beforeAll route must NOT have absorbed the trailing time.
    expect(routeEvent.trailingTime ?? 0).toBe(0);
    expect(routeEvent.wallDuration).toBe(routeWallBefore);
  });

  it('traces previously-untraced actions (focus) with started + completed on success', async () => {
    const h = makeTraceHarness();
    const focus = vi.fn(async () => successResponse());
    const client = makeMockClient({ focus });
    const handle = new ElementHandle(client, _text('Field'), 5000, { traceCapture: h.traceCapture });

    await handle.focus();

    const events = actionEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('focus');
    expect(events[0].success).toBe(true);
    expect(h.lifecycle.filter((e) => e.lifecycle === 'started').length).toBeGreaterThanOrEqual(1);
  });

  it('dragTo attributes a target-not-found to the dragTo action', async () => {
    const h = makeTraceHarness();
    const findElements = vi.fn(async (sel: Selector) => {
      const value = (sel.kind as { value?: string }).value;
      return makeFindElementsResponse(value === 'Target' ? [] : [makeElementInfo()]);
    });
    const client = makeMockClient({ findElements });
    const source = new ElementHandle(client, _text('Source'), 300, { traceCapture: h.traceCapture });
    const target = new ElementHandle(client, _text('Target'), 300, { traceCapture: h.traceCapture });

    await expect(source.dragTo(target)).rejects.toThrow(/was not found after waiting/);

    const events = actionEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('dragTo');
    expect(events[0].success).toBe(false);
  });

  it('setChecked: already-in-desired-state emits one success event without tapping', async () => {
    const h = makeTraceHarness();
    const tap = vi.fn(async () => successResponse());
    const el = makeElementInfo({ checked: true, text: 'Switch' });
    const client = makeMockClient({
      findElement: vi.fn(async () => ({ requestId: '1', found: true, element: el, errorMessage: '' })),
      findElements: vi.fn(async () => makeFindElementsResponse([el])),
      tap,
    });
    const handle = new ElementHandle(client, _text('Switch'), 5000, { traceCapture: h.traceCapture });

    await handle.setChecked(true);

    expect(tap).not.toHaveBeenCalled();
    const events = actionEvents(h).filter((e) => e.action === 'setChecked');
    expect(events).toHaveLength(1);
    expect(events[0].success).toBe(true);
  });

  it('setChecked: state never changes → single failed event after tapping', async () => {
    const h = makeTraceHarness();
    const tap = vi.fn(async () => successResponse());
    const el = makeElementInfo({ checked: false, text: 'Switch' });
    const client = makeMockClient({
      findElement: vi.fn(async () => ({ requestId: '1', found: true, element: el, errorMessage: '' })),
      findElements: vi.fn(async () => makeFindElementsResponse([el])),
      tap,
    });
    const handle = new ElementHandle(client, _text('Switch'), 600, { traceCapture: h.traceCapture });

    await expect(handle.setChecked(true)).rejects.toThrow(/did not change after tap/);

    expect(tap).toHaveBeenCalledTimes(1);
    const events = actionEvents(h).filter((e) => e.action === 'setChecked');
    expect(events).toHaveLength(1);
    expect(events[0].success).toBe(false);
  }, 10000);

  it('still records the failed action when the before-capture throws', async () => {
    const h = makeTraceHarness();
    // Simulate an unresponsive device: the failure-path capture rejects. The
    // failed action must still be recorded (the capture is guarded separately).
    vi.spyOn(h.collector, 'captureBeforeAction').mockRejectedValue(new Error('capture boom'));
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Missing'), 200, { traceCapture: h.traceCapture });

    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);

    const events = actionEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0].action).toBe('tap');
    expect(events[0].success).toBe(false);
    expect(events[0].hasScreenshotBefore).toBe(false);
  });

  it('adds no trace overhead and still throws when no trace capture is attached', async () => {
    const findElements = vi.fn(async () => makeFindElementsResponse([]));
    const client = makeMockClient({ findElements });
    const handle = new ElementHandle(client, _text('Missing'), 200); // no traceCapture
    await expect(handle.tap()).rejects.toThrow(/was not found after waiting/);
  });
});
