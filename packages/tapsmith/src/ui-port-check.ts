/**
 * The `--ui-port` check that runs before any device work: a port another
 * process holds is known in milliseconds, so it must not surface only after
 * the daemon, device, agent and app have started.
 */

import * as net from 'node:net';

/** What a refused `--ui-port` says; the UI server's own bind failure says the same. */
export function uiPortInUseMessage(port: number): string {
  return `port ${port} is already in use — pass a different --ui-port or free the port`;
}

/**
 * Whether `port` can be bound the way the UI server binds it (loopback).
 * Only an address-in-use answer counts as busy: any other bind error is left
 * for the server's own start to report, with its own message.
 */
export function isUiPortBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'EADDRINUSE'));
    try {
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(false));
      });
    } catch {
      // A port Node refuses outright (above 65535) throws instead of emitting
      // an error: not busy, and the UI server's own start reports it.
      resolve(false);
    }
  });
}
