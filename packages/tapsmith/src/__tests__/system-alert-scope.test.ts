/**
 * `device.systemAlert()` (PILOT-1379): locators that search the system's
 * alert over the app, not the app. Every locator built inside the scope must
 * carry it to the agent, and read as the code that built it.
 */
import { describe, it, expect, vi } from 'vitest';
import { ElementHandle } from '../element-handle.js';
import { LocatorScope } from '../locator-scope.js';
import { _role, _text, _xpath, formatSelector, selectorToProto, withParent, withScope, type Selector } from '../selectors.js';
import type { ElementInfo, FindElementsResponse, TapsmithGrpcClient } from '../grpc-client.js';
import { parseSelectorParts, selectorPartsCode } from '../trace-viewer/components/selector-parts.js';
import { locatorStringError } from '../trace-viewer/components/selector-matching.js';

function info(overrides: Partial<ElementInfo> = {}): ElementInfo {
  return {
    elementId: 'el-1', className: 'XCUIElementTypeButton', text: 'Allow', contentDescription: '', resourceId: '',
    enabled: true, visible: true, clickable: true, focusable: false, scrollable: false, hint: '', checked: false,
    selected: false, focused: false, role: 'button', viewportRatio: 1,
    bounds: { left: 10, top: 10, right: 100, bottom: 50 },
    ...overrides,
  };
}

function client(findElements = vi.fn(async (): Promise<FindElementsResponse> => ({ requestId: '1', elements: [info()], errorMessage: '' }))) {
  return {
    findElements,
    tap: vi.fn(async () => ({ requestId: '1', success: true, errorType: '', errorMessage: '', screenshot: Buffer.alloc(0) })),
  } as unknown as TapsmithGrpcClient;
}

function scope(c: TapsmithGrpcClient): LocatorScope {
  return new LocatorScope((selector) => new ElementHandle(c, selector, 2_000), 'systemAlert');
}

describe('a system-alert scope', () => {
  it('builds locators that search the system alert, and says so to the agent', () => {
    const alert = scope(client());
    for (const handle of [
      alert.getByRole('button', { name: 'Allow', exact: true }),
      alert.getByText('Allow'),
      alert.getByText(/notifications/i),
      alert.getByDescription('Allow'),
      alert.getByPlaceholder('Password'),
      alert.getByTestId('x'),
      alert.getByLabel('Password'),
      alert.locator({ id: 'x' }),
    ]) {
      expect(handle._selector.scope).toBe('systemAlert');
      expect(selectorToProto(handle._selector).scope).toBe('systemAlert');
    }
  });

  it('reads as the code that built it', () => {
    const alert = scope(client());
    expect(alert.getByRole('button', { name: 'Allow', exact: true })._describe())
      .toBe('systemAlert().getByRole("button", { name: "Allow", exact: true })');
    // A chained child does not repeat the scope call.
    expect(alert.getByRole('alert').getByText('Allow')._describe())
      .toBe('systemAlert().getByRole("alert").getByText("Allow")');
  });

  it('keeps chained getters and filter({ has }) in the scope', () => {
    const alert = scope(client());
    const child = alert.getByRole('alert').getByRole('button', { name: 'OK', exact: true });
    expect(child._selector.scope).toBe('systemAlert');
    expect(withParent(_text('OK'), withScope(_role('alert'), 'systemAlert')).scope).toBe('systemAlert');
  });

  it('leaves the app\'s locators unscoped', () => {
    const plain = _role('button', { name: 'Allow' });
    expect(plain.scope).toBeUndefined();
    expect(selectorToProto(plain)).not.toHaveProperty('scope');
    expect(formatSelector(plain)).toBe('getByRole("button", { name: "Allow" })');
    expect(withScope(withScope(plain, 'systemAlert'), undefined)).toEqual(plain);
  });

  it('refuses an xpath, which only the app\'s dump can answer', () => {
    expect(() => scope(client()).locator({ xpath: '//Button' })).toThrow(/does not take an xpath/);
    // Nor chained under one of its locators, or as a filter's child: an xpath
    // is matched against every window, the app's behind the alert included.
    const c = client();
    expect(() => scope(c).getByRole('alert').locator({ xpath: '//Button' })).toThrow(/does not take an xpath/);
    const xpathChild = new ElementHandle(c, _xpath('//Button'), 2_000);
    expect(() => scope(c).getByRole('alert').filter({ has: xpathChild })).toThrow(/does not take an xpath/);
    expect(() => scope(c).getByRole('alert').filter({ hasNot: xpathChild })).toThrow(/does not take an xpath/);
    // The app's own locators still take one.
    expect(() => new ElementHandle(c, _role('list'), 2_000).locator({ xpath: '//Button' })).not.toThrow();
  });

  it('taps the alert\'s button through the agent with the scoped selector', async () => {
    const c = client();
    await scope(c).getByRole('button', { name: 'Allow', exact: true }).tap();
    const [sel] = (c.findElements as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [Selector];
    expect(sel.scope).toBe('systemAlert');
    const [tapSel] = (c.tap as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [Selector];
    expect(tapSel.scope).toBe('systemAlert');
  });
});

describe('a strict-mode error from a system-alert locator', () => {
  const allow = info({ elementId: 'a', text: 'Allow', contentDescription: 'Allow', bounds: { left: 200, top: 400, right: 300, bottom: 440 } });
  const dontAllow = info({ elementId: 'd', text: 'Don’t Allow', contentDescription: 'Don’t Allow', bounds: { left: 90, top: 400, right: 190, bottom: 440 } });

  function strictClient(evaluateSelectors: ReturnType<typeof vi.fn>) {
    const c = client(vi.fn(async (): Promise<FindElementsResponse> => ({ requestId: '1', elements: [allow, dontAllow], errorMessage: '' })));
    (c as unknown as { evaluateSelectors: unknown }).evaluateSelectors = evaluateSelectors;
    return c;
  }

  it('suggests locators in the alert, checked in the alert', async () => {
    const evaluateSelectors = vi.fn(async (selectors: Selector[]) => ({
      requestId: '1', errorMessage: '',
      results: selectors.map((sel) => {
        const name = sel.kind.type === 'role' ? sel.kind.value.name : sel.kind.type === 'text' ? sel.kind.value : '';
        return { errorMessage: '', elements: [allow, dontAllow].filter((el) => el.text === name) };
      }),
    }));
    const c = strictClient(evaluateSelectors);
    const error = await scope(c).getByRole('button', { name: 'Allow' }).tap().then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain('aka device.systemAlert().getByRole("button", { name: "Don’t Allow", exact: true })');
    for (const [selectors] of evaluateSelectors.mock.calls as [Selector[]][]) {
      for (const sel of selectors) expect(sel.scope).toBe('systemAlert');
    }
  });

  it('suggests them in the alert when the agent cannot check them', async () => {
    const c = strictClient(vi.fn(async () => { throw new Error('unavailable'); }));
    const error = await scope(c).getByRole('button', { name: 'Allow' }).tap().then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain('aka device.systemAlert().getByRole("button", { name: "Don’t Allow", exact: true })');
    expect(error?.message).not.toMatch(/aka device\.getBy/);
  });
});

describe('a system-alert locator in the trace viewer', () => {
  it('reads as the code that built it in the action list', () => {
    const sel = withScope(_role('button', { name: 'Allow', exact: true }), 'systemAlert');
    expect(selectorPartsCode(parseSelectorParts(JSON.stringify(selectorToProto(sel)))!))
      .toBe('systemAlert().getByRole("button", { name: "Allow", exact: true })');
  });

  it('is not matched against the app\'s recorded hierarchy in the playground', () => {
    for (const spelling of ['device.', '', 'this.device.', 'page.']) {
      expect(locatorStringError(`${spelling}systemAlert().getByText("Allow")`)).toMatch(/system's alert/);
    }
    expect(locatorStringError('device.getByText("Allow")')).toBeNull();
  });
});


describe('gestures on a system alert element', () => {
  function iosScope(c: TapsmithGrpcClient): LocatorScope {
    return new LocatorScope((selector) => new ElementHandle(c, selector, 2_000, { platform: 'ios' }), 'systemAlert');
  }

  it('refuses scrolls and drags on iOS before they move the app behind the alert', async () => {
    const c = client();
    const allow = iosScope(c).getByRole('button', { name: 'Allow', exact: true });
    await expect(allow.scrollIntoView()).rejects.toThrow(/scrollIntoView\(\) does not work on a system alert's elements/);
    await expect(allow.scroll('down')).rejects.toThrow(/scroll\(\) does not work/);
    await expect(allow.dragTo(new ElementHandle(c, _text('x'), 2_000, { platform: 'ios' }))).rejects.toThrow(/dragTo\(\) does not work/);
    await expect(new ElementHandle(c, _text('x'), 2_000, { platform: 'ios' }).dragTo(allow)).rejects.toThrow(/dragTo\(\) does not work/);
    expect(c.findElements).not.toHaveBeenCalled();
  });
});
