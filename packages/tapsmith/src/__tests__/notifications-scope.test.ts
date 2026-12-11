/**
 * `device.notifications()` (PILOT-1632): locators that search the system's
 * notifications (iOS: SpringBoard's banners and Notification Center;
 * Android: System UI's heads-up notifications and shade), not the app.
 */
import { describe, it, expect, vi } from 'vitest';
import { ElementHandle } from '../element-handle.js';
import { LocatorScope } from '../locator-scope.js';
import { _text, selectorToProto, withScope, type Selector } from '../selectors.js';
import type { ElementInfo, FindElementsResponse, TapsmithGrpcClient } from '../grpc-client.js';
import { parseSelectorParts, selectorPartsCode } from '../trace-viewer/components/selector-parts.js';
import { locatorStringError } from '../trace-viewer/components/selector-matching.js';
import { notificationsScopeMissHint } from '../locator-miss-hint.js';

function info(overrides: Partial<ElementInfo> = {}): ElementInfo {
  return {
    elementId: 'n-1', className: 'XCUIElementTypeButton', text: 'New message from Ada', contentDescription: '', resourceId: '',
    enabled: true, visible: true, clickable: true, focusable: false, scrollable: false, hint: '', checked: false,
    selected: false, focused: false, role: 'button', viewportRatio: 1,
    bounds: { left: 10, top: 10, right: 380, bottom: 90 },
    ...overrides,
  };
}

function client(elements: ElementInfo[] = [info()]) {
  return {
    findElements: vi.fn(async (): Promise<FindElementsResponse> => ({ requestId: '1', elements, errorMessage: '' })),
    tap: vi.fn(async () => ({ requestId: '1', success: true, errorType: '', errorMessage: '', screenshot: Buffer.alloc(0) })),
  } as unknown as TapsmithGrpcClient;
}

function scope(c: TapsmithGrpcClient, platform?: 'ios' | 'android'): LocatorScope {
  return new LocatorScope((selector) => new ElementHandle(c, selector, 300, { platform }), 'notifications');
}

describe('a notifications scope', () => {
  it('builds locators that search the notifications, and says so to the agent', () => {
    const n = scope(client());
    for (const handle of [n.getByText('Ada'), n.getByRole('button', { name: /Ada/ }), n.getByText('x').getByText('y')]) {
      expect(handle._selector.scope).toBe('notifications');
      expect(selectorToProto(handle._selector).scope).toBe('notifications');
    }
  });

  it('reads as the code that built it', () => {
    expect(scope(client()).getByText('New message from Ada')._describe())
      .toBe('notifications().getByText("New message from Ada")');
  });

  it('refuses an xpath, naming the notifications', () => {
    expect(() => scope(client()).locator({ xpath: '//Button' }))
      .toThrow(/does not take an xpath inside notifications\(\).*not the system's notifications/);
  });

  it('taps a notification through the agent with the scoped selector', async () => {
    const c = client();
    await scope(c).getByText('New message from Ada').tap();
    const [sel] = (c.findElements as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [Selector];
    expect(sel.scope).toBe('notifications');
    const [tapSel] = (c.tap as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [Selector];
    expect(tapSel.scope).toBe('notifications');
  });

  it('says what it searched when nothing matched, and that an iOS banner does not stay', async () => {
    const error = await scope(client([]), 'ios').getByText('Gone').tap().then(() => undefined, (e: Error) => e);
    expect(error?.message).toContain('device.notifications() searches a notification banner on screen');
    expect(error?.message).toContain('Notification Center');
    expect(error?.message).toContain('about 5 seconds');
    // Not the app's hints: the alert check, the near misses, the picker.
    expect(error?.message).not.toContain('npx tapsmith');
  });

  it('names the shade and the heads-up rule on Android', () => {
    const hint = notificationsScopeMissHint('android');
    expect(hint).toContain('a heads-up notification');
    expect(hint).toContain('the notification shade');
    expect(hint).toContain('channel of high importance');
  });

  it('refuses scrolls and drags on iOS', async () => {
    const c = client();
    const n = scope(c, 'ios').getByText('Ada');
    await expect(n.scroll('down')).rejects.toThrow(/scroll\(\) does not work on a notification's elements \(device\.notifications\(\)\)/);
    await expect(n.scrollIntoView()).rejects.toThrow(/scrollIntoView\(\) does not work on a notification's elements/);
    expect(c.findElements).not.toHaveBeenCalled();
  });
});

describe('a notifications locator in the trace viewer', () => {
  it('reads as the code that built it in the action list', () => {
    const sel = withScope(_text('Ada'), 'notifications');
    expect(selectorPartsCode(parseSelectorParts(JSON.stringify(selectorToProto(sel)))!))
      .toBe('notifications().getByText("Ada", { exact: true })');
  });

  it('is not matched against the app\'s recorded hierarchy in the playground', () => {
    for (const spelling of ['device.', '', 'this.device.']) {
      expect(locatorStringError(`${spelling}notifications().getByText("Ada")`)).toMatch(/system's notifications/);
    }
  });
});
