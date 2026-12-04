import * as net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isUiPortBusy, uiPortInUseMessage } from '../ui-port-check.js';

const open: net.Server[] = [];

function listen(port = 0): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    open.push(server);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('isUiPortBusy', () => {
  it('reports a port another server holds as busy', async () => {
    const holder = await listen();
    const { port } = holder.address() as net.AddressInfo;
    expect(await isUiPortBusy(port)).toBe(true);
  });

  it('reports a free port as free, and leaves it free', async () => {
    const holder = await listen();
    const { port } = holder.address() as net.AddressInfo;
    await new Promise((r) => holder.close(r));
    expect(await isUiPortBusy(port)).toBe(false);
    // The probe must not keep the port: the real server binds it next.
    await expect(listen(port)).resolves.toBeDefined();
  });

  it('does not call a port Node refuses outright busy, nor throw', async () => {
    expect(await isUiPortBusy(70000)).toBe(false);
  });

  it('names the port and the flag in its message', () => {
    expect(uiPortInUseMessage(8765)).toBe('port 8765 is already in use — pass a different --ui-port or free the port');
  });
});
