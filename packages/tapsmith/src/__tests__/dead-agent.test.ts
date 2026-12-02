/**
 * A stopped on-device agent (PILOT-1563): every locator read comes back from
 * the daemon as "Failed to connect to agent socket: …". Polls must not spend
 * their whole timeout retrying that — they fail within a short grace, with an
 * error that names the agent and still carries the daemon's cause (the
 * runner's session recovery matches on it).
 *
 * Runs the real gRPC client against a fake daemon, so the classification is
 * exercised end to end: client → locator ladder → expect.
 */
import { afterEach, beforeEach, describe, expect as vitestExpect, it } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as path from 'node:path';
import { pickFreePort } from '../port-utils.js';
import { TapsmithGrpcClient } from '../grpc-client.js';
import { ElementHandle } from '../element-handle.js';
import { expect as tapsmithExpect } from '../expect.js';
import { _text } from '../selectors.js';
import { isRecoverableInfrastructureError } from '../worker-protocol.js';

const PROTO_PATH = path.resolve(import.meta.dirname, '../../../../proto/tapsmith.proto');

/** The daemon's answer when the adb forward has no agent behind it. */
const DEAD_AGENT = 'Failed to connect to agent socket: the agent closed the connection without answering '
  + '(not listening yet, or its process is gone)';

const ELEMENT = {
  elementId: 'el-1',
  className: 'android.widget.TextView',
  text: 'Hello',
  enabled: true,
  visible: true,
  bounds: { left: 0, top: 0, right: 100, bottom: 50 },
  viewportRatio: 1,
};

/** What the fake daemon answers each find with, in order; the last repeats. */
type Answer = 'dead' | 'found' | 'absent';

// Without the fix each failing case waits out its 30 s timeout.
describe('a stopped on-device agent', { timeout: 15_000 }, () => {
  let server: grpc.Server;
  let client: TapsmithGrpcClient;
  let answers: Answer[];
  let finds: number;

  const next = (): Answer => answers[Math.min(finds++, answers.length - 1)];
  const reply = (answer: Answer): { elements: unknown[]; errorMessage: string } =>
    answer === 'dead'
      ? { elements: [], errorMessage: DEAD_AGENT }
      : { elements: answer === 'found' ? [ELEMENT] : [], errorMessage: '' };

  beforeEach(async () => {
    answers = ['dead'];
    finds = 0;
    const def = protoLoader.loadSync(PROTO_PATH, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- proto-loader returns untyped package definitions
    const service = (grpc.loadPackageDefinition(def).tapsmith as any).TapsmithService.service as grpc.ServiceDefinition;
    server = new grpc.Server();
    server.addService(service, {
      findElements: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { requestId: '1', ...reply(next()) }),
      findElement: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => {
        const { elements, errorMessage } = reply(next());
        cb(null, { requestId: '1', found: elements.length > 0, element: elements[0], errorMessage });
      },
      tap: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { requestId: '1', success: true, errorMessage: '' }),
      startAgent: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { requestId: '1', success: true, errorMessage: '' }),
    });
    const port = await pickFreePort();
    await new Promise<void>((resolve, reject) => server.bindAsync(
      `127.0.0.1:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err) => (err ? reject(err) : resolve()),
    ));
    client = new TapsmithGrpcClient(`127.0.0.1:${port}`);
  });

  afterEach(async () => {
    client.close();
    await new Promise<void>((resolve) => server.tryShutdown(() => resolve()));
  });

  const locator = (timeoutMs = 30_000): ElementHandle => new ElementHandle(client, _text('Hello'), timeoutMs);

  /** Run `fn`, expecting it to throw; return the error and how long it took. */
  async function failure(fn: () => Promise<unknown>): Promise<{ err: Error; ms: number }> {
    const started = Date.now();
    try {
      await fn();
    } catch (err) {
      return { err: err as Error, ms: Date.now() - started };
    }
    throw new Error('expected a failure');
  }

  function expectAgentError(err: Error): void {
    vitestExpect(err.message).toContain('The Tapsmith agent on the device stopped answering');
    // The daemon's cause stays in the message, so session recovery still matches.
    vitestExpect(err.message).toContain(DEAD_AGENT);
    vitestExpect(isRecoverableInfrastructureError(err)).toBe(true);
  }

  it('fails toBeVisible() within a few seconds of a 30 s timeout, naming the agent', async () => {
    const { err, ms } = await failure(() => tapsmithExpect(locator()).toBeVisible());
    expectAgentError(err);
    vitestExpect(ms).toBeLessThan(5_000);
  });

  it('fails an absence assertion instead of passing it', async () => {
    const { err, ms } = await failure(() => tapsmithExpect(locator()).toBeHidden());
    expectAgentError(err);
    vitestExpect(ms).toBeLessThan(5_000);
  });

  it('fails an auto-waiting action and waitFor() the same way', async () => {
    const tap = await failure(() => locator().tap());
    expectAgentError(tap.err);
    vitestExpect(tap.ms).toBeLessThan(5_000);

    const wait = await failure(() => locator().waitFor());
    expectAgentError(wait.err);
    vitestExpect(wait.ms).toBeLessThan(5_000);
  });

  it('fails a non-waiting probe with the agent error', async () => {
    const { err } = await failure(() => locator().isVisible());
    vitestExpect(err.message).toContain(DEAD_AGENT);
  });

  it('retries a connect failure that clears on the next read', async () => {
    answers = ['dead', 'found'];
    await tapsmithExpect(locator()).toBeVisible();
  });

  it('keeps retrying while the agent answers between failures', async () => {
    // dead, absent, dead, absent, dead, absent, then found (~4 s in): the
    // failures span more than the grace, but the agent answers in between,
    // so the assertion keeps waiting for the element.
    answers = [...Array.from({ length: 3 }, (): Answer[] => ['dead', 'absent']).flat(), 'found'];
    await tapsmithExpect(locator()).toBeVisible();
  });

  it('fails a short timeout at its own deadline with the daemon error', async () => {
    const { err, ms } = await failure(() => tapsmithExpect(locator(500)).toBeVisible());
    vitestExpect(err.message).toContain(DEAD_AGENT);
    vitestExpect(ms).toBeLessThan(2_000);
  });
});
