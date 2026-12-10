import { describe, expect, it } from 'vitest';
import { apnsPayload, fcmExtras, pushDetail, validatePush } from '../push.js';

describe('apnsPayload()', () => {
  it('puts title and body in aps.alert and data at the top level', () => {
    expect(apnsPayload({ title: 'Order shipped', body: 'Arrives Friday', data: { orderId: '42' } })).toEqual({
      aps: { alert: { title: 'Order shipped', body: 'Arrives Friday' } },
      orderId: '42',
    });
  });

  it('sends a push with neither title nor body as a background (content-available) push', () => {
    expect(apnsPayload({ data: { sync: 'inbox' } })).toEqual({
      aps: { 'content-available': 1 },
      sync: 'inbox',
    });
  });

  it('keeps a title-only alert without an empty body', () => {
    expect(apnsPayload({ title: 'Hi' })).toEqual({ aps: { alert: { title: 'Hi' } } });
  });

  it('deep-merges the ios escape hatch over the built payload', () => {
    expect(apnsPayload({
      title: 'Hi',
      data: { a: '1' },
      ios: { aps: { badge: 3, alert: { subtitle: 'Sub' } }, body: { nested: true } },
    })).toEqual({
      aps: { alert: { title: 'Hi', subtitle: 'Sub' }, badge: 3 },
      a: '1',
      body: { nested: true },
    });
  });
});

describe('apnsPayload() with an own __proto__ key', () => {
  it('keeps it as data instead of changing the prototype', () => {
    const ios = JSON.parse('{"__proto__":{"orderId":"42"}}') as Record<string, unknown>;
    const payload = apnsPayload({ title: 'Hi', ios });
    expect(Object.keys(payload)).toContain('__proto__');
    expect(Object.getOwnPropertyDescriptor(payload, '__proto__')?.value).toEqual({ orderId: '42' });
  });
});

describe('fcmExtras()', () => {
  it('builds a notification message: gcm.n.* keys, metadata and data', () => {
    const extras = fcmExtras({ title: 'Order shipped', body: 'Arrives Friday', data: { orderId: '42' } }, 'm-1', 1_700_000_000_000);
    expect(extras).toEqual({
      'google.message_id': 'm-1',
      'google.sent_time': '1700000000000',
      'google.delivered_priority': 'high',
      'google.original_priority': 'high',
      'gcm.n.e': '1',
      'gcm.n.title': 'Order shipped',
      'gcm.n.body': 'Arrives Friday',
      orderId: '42',
    });
  });

  it('builds a data-only message when there is neither title nor body', () => {
    const extras = fcmExtras({ data: { sync: 'inbox' } }, 'm-2', 1);
    expect(extras['gcm.n.e']).toBeUndefined();
    expect(extras['gcm.n.title']).toBeUndefined();
    expect(extras.sync).toBe('inbox');
  });

  it('sets the channel and lets android.extras override anything', () => {
    const extras = fcmExtras({
      title: 'Hi',
      android: { channelId: 'orders', extras: { 'gcm.n.image': 'https://x/y.png', 'google.original_priority': 'normal' } },
    }, 'm-3', 1);
    expect(extras['gcm.n.android_channel_id']).toBe('orders');
    expect(extras['gcm.n.image']).toBe('https://x/y.png');
    expect(extras['google.original_priority']).toBe('normal');
  });
});

describe('validatePush()', () => {
  it('accepts an empty push and a full one', () => {
    expect(() => validatePush({})).not.toThrow();
    expect(() => validatePush({
      title: 'a', body: 'b', data: { k: 'v' }, ios: { aps: { badge: 1 } }, android: { channelId: 'c', extras: { x: 'y' } },
    })).not.toThrow();
  });

  it('refuses a payload that is not an object', () => {
    expect(() => validatePush(undefined as never)).toThrow(/sendPush\(\) needs a notification object/);
    expect(() => validatePush('hi' as never)).toThrow(/sendPush\(\) needs a notification object/);
  });

  it('refuses non-string title and body', () => {
    expect(() => validatePush({ title: 3 as never })).toThrow(/`title` must be a string/);
    expect(() => validatePush({ body: null as never })).toThrow(/`body` must be a string/);
  });

  it('refuses data values that are not strings, naming the key and the fix', () => {
    expect(() => validatePush({ data: { orderId: 42 as never } }))
      .toThrow(/data\.orderId must be a string.*JSON\.stringify/s);
  });

  it('refuses the data keys FCM reserves and the aps key', () => {
    for (const key of ['from', 'notification', 'message_type', 'collapse_key', 'google.x', 'gcm.n.title', 'aps']) {
      expect(() => validatePush({ data: { [key]: 'v' } }), key).toThrow(/is reserved/);
    }
  });

  it('refuses an empty data key', () => {
    expect(() => validatePush({ data: { '': 'v' } })).toThrow(/empty key/);
  });

  it('refuses a non-object ios payload and non-string android extras', () => {
    expect(() => validatePush({ ios: [] as never })).toThrow(/`ios` must be an object/);
    expect(() => validatePush({ android: { extras: { a: 1 as never } } })).toThrow(/android\.extras\.a must be a string/);
    expect(() => validatePush({ android: { channelId: 5 as never } })).toThrow(/android\.channelId must be a string/);
  });
});

describe('pushDetail()', () => {
  it('describes the push for the trace row', () => {
    expect(pushDetail({ title: 'Order shipped' })).toBe('"Order shipped"');
    expect(pushDetail({ body: 'Only a body' })).toBe('"Only a body"');
    expect(pushDetail({ data: { a: '1', b: '2' } })).toBe('background push (data: a, b)');
    expect(pushDetail({})).toBe('background push');
  });
});
