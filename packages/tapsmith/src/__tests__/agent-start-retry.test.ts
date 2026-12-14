import { describe, it, expect, vi } from 'vitest';
import {
  isRetryableAgentStartError,
  startAgentWithRetry,
} from '../worker-protocol.js';

// PILOT-948: on a loaded iOS CI runner the agent start failed before any
// test ran, and never got the retry the SDK keeps for transient starts.

const LAUNCH_TIMEOUT = 'The iOS agent could not launch dev.tapsmith.testapp on simulator SIM-1: '
  + 'Failed to launch dev.tapsmith.testapp: Timed out attempting to launch app.';
const NOT_INSTALLED = 'The iOS agent could not launch com.example.App on simulator SIM-1: '
  + 'Failed to launch com.example.App: The request to open "com.example.App" failed.\n'
  + 'com.example.App is not installed on this simulator.';
const AGENT_TIMEOUT = 'Timed out waiting for iOS agent to start on simulator SIM-1 after 150s. Killed xcodebuild.';

describe('isRetryableAgentStartError', () => {
  it("retries the runner's own launch timeout, which a slow runner hits on a cold start", () => {
    expect(isRetryableAgentStartError(new Error(LAUNCH_TIMEOUT))).toBe(true);
  });

  it('does not retry an app that is not installed', () => {
    expect(isRetryableAgentStartError(new Error(NOT_INSTALLED))).toBe(false);
  });

  it('keeps retrying the agent timeout and a dropped connection', () => {
    expect(isRetryableAgentStartError(new Error(AGENT_TIMEOUT))).toBe(true);
    expect(isRetryableAgentStartError(new Error('14 UNAVAILABLE: Connection dropped'))).toBe(true);
  });

  // PILOT-1640: a simulator's runner may be launched directly, and its host
  // exit is as transient as xcodebuild's.
  it('retries an early host exit, whichever process hosted the runner', () => {
    for (const host of ['xcodebuild', "the agent runner's simctl launch"]) {
      const message = `${host} exited with exit status: 65 before the iOS agent became ready on simulator SIM-1.`;
      expect(isRetryableAgentStartError(new Error(message))).toBe(true);
    }
  });
});

describe('startAgentWithRetry', () => {
  const noDelay = { delayMs: 0, loadAverage: () => ({ load: 312.4, cpus: 3 }) };

  it('returns the first attempt without retrying', async () => {
    const start = vi.fn(async () => 'ok');
    const onRetry = vi.fn();
    await expect(startAgentWithRetry(start, onRetry, noDelay)).resolves.toBe('ok');
    expect(start).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('retries a transient failure once and reports it', async () => {
    const start = vi.fn()
      .mockRejectedValueOnce(new Error(LAUNCH_TIMEOUT))
      .mockResolvedValueOnce('ok');
    const onRetry = vi.fn();
    await expect(startAgentWithRetry(start, onRetry, noDelay)).resolves.toBe('ok');
    expect(start).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ message: LAUNCH_TIMEOUT }));
  });

  it('fails a permanent error at once, unchanged', async () => {
    const start = vi.fn().mockRejectedValue(new Error(NOT_INSTALLED));
    await expect(startAgentWithRetry(start, vi.fn(), noDelay)).rejects.toThrow(NOT_INSTALLED);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('names the machine load when the retry also times out', async () => {
    const start = vi.fn()
      .mockRejectedValueOnce(new Error('14 UNAVAILABLE: Connection dropped'))
      .mockRejectedValueOnce(new Error(LAUNCH_TIMEOUT));
    const failure = startAgentWithRetry(start, vi.fn(), noDelay);
    await expect(failure).rejects.toThrow(LAUNCH_TIMEOUT);
    await expect(failure).rejects.toThrow(/load average 312\.4 on 3 CPUs.*did not start in 2 attempts/s);
    expect(start).toHaveBeenCalledTimes(2);
  });

  // PILOT-1591: the load note came after the whole xcodebuild excerpt, so the
  // cause was the last thing read. It belongs on the headline.
  it('puts the busy machine on the headline, above the xcodebuild excerpt', async () => {
    const excerpt = `${AGENT_TIMEOUT}\nLast ping: none answered\nxcodebuild output (last lines):\nCommand line invocation:`;
    const start = vi.fn().mockRejectedValue(new Error(excerpt));
    const err = await startAgentWithRetry(start, vi.fn(), noDelay).then(() => new Error('resolved'), (e: Error) => e);
    const [headline, ...rest] = err.message.split('\n');
    expect(headline).toBe(
      `${AGENT_TIMEOUT} The machine is busy (load average 312.4 on 3 CPUs), which slows every step of starting the agent, `
      + 'and it did not start in 2 attempts: run fewer workers or close other heavy work (on CI, use a larger runner or run fewer jobs on it).',
    );
    expect(rest).toEqual(['Last ping: none answered', 'xcodebuild output (last lines):', 'Command line invocation:']);
  });

  it('adds no load note when the machine is not short of CPU', async () => {
    const start = vi.fn().mockRejectedValue(new Error(LAUNCH_TIMEOUT));
    const failure = startAgentWithRetry(start, vi.fn(), { delayMs: 0, loadAverage: () => ({ load: 0.5, cpus: 10 }) });
    await expect(failure).rejects.toThrow(LAUNCH_TIMEOUT);
    await expect(failure).rejects.not.toThrow(/load average/);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('adds no load note when the retry fails some other way', async () => {
    const start = vi.fn()
      .mockRejectedValueOnce(new Error(AGENT_TIMEOUT))
      .mockRejectedValueOnce(new Error(NOT_INSTALLED));
    const failure = startAgentWithRetry(start, vi.fn(), noDelay);
    await expect(failure).rejects.toThrow(NOT_INSTALLED);
    await expect(failure).rejects.not.toThrow(/load average/);
  });

  it('rethrows a non-Error rejection as it came when it is not retried', async () => {
    const start = vi.fn().mockRejectedValue('boom');
    await expect(startAgentWithRetry(start, vi.fn(), noDelay)).rejects.toBe('boom');
  });
});
