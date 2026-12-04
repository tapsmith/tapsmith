import { describe, it, expect, vi } from 'vitest';
import { Device } from '../device.js';
import type { TapsmithGrpcClient } from '../grpc-client.js';
import type { NetworkRouteManager } from '../network.js';
import { takeActionWarnings } from '../action-warnings.js';
import { addHttpsPassthroughHint, routeMayMatchHttps } from '../https-passthrough-notice.js';

function makeDevice(httpsPassthrough: boolean): { device: Device; client: TapsmithGrpcClient } {
  const client = {
    startNetworkCapture: vi.fn(async () => ({ success: true, proxyPort: 1, errorMessage: '', httpsPassthrough })),
  } as unknown as TapsmithGrpcClient;
  const device = new Device(client, { timeout: 30_000 });
  device._routeManager = {
    addRoute: async () => {},
    ensureEventsSubscribed: () => {},
  } as unknown as NetworkRouteManager;
  device._setOnDemandNetworkCapture(async () => { await device._startNetworkCapture(); });
  return { device, client };
}

describe('route() on a device that passes HTTPS through', () => {
  it('warns for a glob route, naming the cause and the fix', async () => {
    const { device, client } = makeDevice(true);
    await device.route('**/todos/1', () => {});
    const warnings = takeActionWarnings(client);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('route(**/todos/1)');
    expect(warnings[0]).toContain('Google APIs image');
    expect(warnings[0]).toContain('npx tapsmith create-avd');
  });

  it('warns once per test for the same pattern registered twice', async () => {
    const { device, client } = makeDevice(true);
    await device.route('**/x', () => {});
    await device.route('**/x', () => {});
    expect(takeActionWarnings(client)).toHaveLength(1);
  });

  it('warns for a RegExp and a predicate, which may match HTTPS', async () => {
    const { device, client } = makeDevice(true);
    await device.route(/todos/, () => {});
    await device.route(() => true, () => {});
    expect(takeActionWarnings(client)).toHaveLength(2);
  });

  it('stays silent for an explicit http:// route', async () => {
    const { device, client } = makeDevice(true);
    await device.route('http://plain.example.com/**', () => {});
    expect(takeActionWarnings(client)).toEqual([]);
  });

  it('stays silent on a device that decrypts HTTPS', async () => {
    const { device, client } = makeDevice(false);
    await device.route('**/todos/1', () => {});
    expect(takeActionWarnings(client)).toEqual([]);
  });
});

describe('https passthrough notice helpers', () => {
  it('recognises explicit http:// strings only', () => {
    expect(routeMayMatchHttps('http://a.test/x')).toBe(false);
    expect(routeMayMatchHttps('HTTP://a.test/x')).toBe(false);
    expect(routeMayMatchHttps('https://a.test/x')).toBe(true);
    expect(routeMayMatchHttps('**/x')).toBe(true);
    expect(routeMayMatchHttps(/x/)).toBe(true);
  });

  it('adds the hint to a copy, once, and tolerates a frozen message', () => {
    const original = new Error('boom');
    const hinted = addHttpsPassthroughHint(original, 'alice')!;
    expect(original.message).toBe('boom');
    expect(hinted).not.toBe(original);
    expect(hinted).toBeInstanceOf(Error);
    expect(hinted.message).toContain('[alice]');
    expect(hinted.stack).toContain('none fired');
    expect(addHttpsPassthroughHint(hinted, 'alice')).toBe(hinted);
    expect(hinted.message.match(/none fired/g)).toHaveLength(1);
    const frozen = Object.freeze(new Error('x'));
    expect(() => addHttpsPassthroughHint(frozen, undefined)).not.toThrow();
    expect(addHttpsPassthroughHint(undefined, undefined)).toBeUndefined();
  });
});
