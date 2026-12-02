import { describe, expect, it } from 'vitest';
import {
  AGENT_UNREACHABLE_GRACE_MS,
  AGENT_UNREACHABLE_SIGNATURE,
  AGENT_UNREACHABLE_STREAK_GAP_MS,
  AgentReachability,
  isAgentUnreachableError,
  isAgentUnreachableMessage,
} from '../agent-reachability.js';
import { isRetryableResolutionError } from '../element-handle.js';

const DEAD = 'Failed to connect to agent socket: the agent closed the connection without answering';

/** A tracker on a clock the test moves; `read(ms)` is a failed read taking `ms`. */
function tracker() {
  let now = 1_000_000;
  const reach = new AgentReachability(() => now);
  return {
    reach,
    advance: (ms: number) => { now += ms; },
    read: (message = DEAD, ms = 50): string => {
      const started = now;
      now += ms;
      return reach.observe(message, started);
    },
  };
}

describe('isAgentUnreachableMessage', () => {
  it.each([
    DEAD,
    'Failed to connect to agent socket: the agent did not send its authentication challenge within 5s',
    'Timed out connecting to agent socket',
    'Agent connection lost and agent is unreachable: Connection reset by peer',
    'Agent connection dropped (empty response) and agent is unreachable: agent returned empty response',
  ])('matches %s', (message) => {
    expect(isAgentUnreachableMessage(message)).toBe(true);
  });

  it.each([
    '',
    'Agent command timed out after 5.5s',
    'Agent connection dropped (empty response); reconnecting',
    'StaleObjectException: node is stale (UI changed)',
  ])('does not match %s', (message) => {
    expect(isAgentUnreachableMessage(message)).toBe(false);
  });
});

describe('AgentReachability', () => {
  it('passes the daemon error through for the grace, then makes it final', () => {
    const t = tracker();
    expect(t.read()).toBe(DEAD);
    t.advance(AGENT_UNREACHABLE_GRACE_MS - 200);
    expect(t.read(DEAD, 100)).toBe(DEAD);
    t.advance(100);
    const final = t.read();
    expect(final.startsWith(AGENT_UNREACHABLE_SIGNATURE)).toBe(true);
    expect(final).toContain('(no answer for 2.1s)');
    expect(final.endsWith(DEAD)).toBe(true);
  });

  it('counts a single slow read that ends past the grace', () => {
    const t = tracker();
    // A connect that times out takes 5 s on its own.
    expect(t.read('Timed out connecting to agent socket', 5_000)).toContain(AGENT_UNREACHABLE_SIGNATURE);
  });

  it('starts over when the agent answers between failures', () => {
    const t = tracker();
    t.read();
    t.advance(1_500);
    expect(t.read('', 10)).toBe('');
    t.advance(1_000);
    expect(t.read()).toBe(DEAD);
    t.advance(1_000);
    expect(t.read()).toBe(DEAD);
  });

  it('starts over when another agent error comes back', () => {
    const t = tracker();
    t.read();
    t.advance(1_500);
    t.read('Agent command timed out after 5.5s');
    t.advance(1_000);
    expect(t.read()).toBe(DEAD);
  });

  it('starts over after a gap no poll loop leaves between reads', () => {
    const t = tracker();
    t.read();
    t.advance(AGENT_UNREACHABLE_STREAK_GAP_MS + 1);
    expect(t.read()).toBe(DEAD);
    t.advance(1_000);
    expect(t.read()).toBe(DEAD);
  });

  it('starts over after reset()', () => {
    const t = tracker();
    t.read();
    t.advance(3_000);
    t.reach.reset();
    expect(t.read()).toBe(DEAD);
  });
});

describe('the final agent error', () => {
  it('is not retried by the poll loops, unlike the daemon error it wraps', () => {
    const t = tracker();
    t.read();
    t.advance(AGENT_UNREACHABLE_GRACE_MS);
    const final = new Error(`findElements failed: ${t.read()}`);
    expect(isAgentUnreachableError(final)).toBe(true);
    expect(isRetryableResolutionError(final)).toBe(false);
    expect(isRetryableResolutionError(new Error(`findElements failed: ${DEAD}`))).toBe(true);
  });
});
