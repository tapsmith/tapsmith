/**
 * Telling a stopped on-device agent from a momentary fault.
 *
 * Locator reads (`findElement(s)`, `scrollStep`) report agent failures in
 * their `errorMessage`, and every poll loop retries those until its deadline:
 * most are momentary (a node detached mid-read). One kind is not. When the
 * agent's process is gone, the daemon cannot connect to it at all, and every
 * read until the session restarts the agent fails the same way. Retrying that
 * for an assertion's whole timeout (30 s by default, often more) only hides
 * the cause; with a long timeout the test times out first and the agent error
 * is never shown.
 *
 * So the client keeps one tracker per daemon connection. Once the reads have
 * found no agent for {@link AGENT_UNREACHABLE_GRACE_MS} in a row, it rewrites
 * the read's error to {@link AGENT_UNREACHABLE_SIGNATURE}, which the poll
 * loops treat as final (`isRetryableResolutionError`). The daemon's own
 * message stays in it, so the runner's session recovery still matches it.
 */

/**
 * How long reads may keep finding no agent before the failure is final.
 * Long enough to ride out an agent socket that is briefly down (the daemon
 * already retries a failed connect once per read); short enough that a dead
 * agent is reported in seconds. Same bound as the presence probes' fault
 * window (`PROBE_FAULT_RETRY_WINDOW_MS`).
 */
export const AGENT_UNREACHABLE_GRACE_MS = 2_000;

/**
 * A failed read that started this long after the previous one is not part of
 * the same run of failures: no poll loop waits this long between reads (they
 * back off to 1 s), so time passed outside one — a session recovery that
 * restarted the agent, say — and the grace starts again.
 */
export const AGENT_UNREACHABLE_STREAK_GAP_MS = 5_000;

/** Opening words of the error once the agent is taken to be gone. */
export const AGENT_UNREACHABLE_SIGNATURE = 'The Tapsmith agent on the device stopped answering';

/**
 * The daemon's messages for a read that found no agent to talk to
 * (`agent_comms.rs`): no connection could be made, or the connection broke
 * and a liveness ping then got no answer. Not "Agent command timed out": that
 * agent is alive but slow, and keeps the whole timeout.
 */
const UNREACHABLE_PATTERNS = [
  'Failed to connect to agent socket',
  'Timed out connecting to agent socket',
  'and agent is unreachable',
] as const;

/** Whether a daemon `errorMessage` says the agent could not be reached. */
export function isAgentUnreachableMessage(message: string): boolean {
  return UNREACHABLE_PATTERNS.some((pattern) => message.includes(pattern));
}

/** Whether `err` is the final "agent stopped answering" error. */
export function isAgentUnreachableError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(AGENT_UNREACHABLE_SIGNATURE);
}

/** Runs of failed reads on one daemon connection; see the module comment. */
export class AgentReachability {
  /** When the first read of the current run of failures started. */
  private _since: number | undefined;
  /** When the latest failed read of that run answered. */
  private _last: number | undefined;
  /** When the tracker was last reset: the agent answered, or was restarted. */
  private _resetAt: number | undefined;

  constructor(private readonly _now: () => number = Date.now) {}

  /**
   * Record a read's outcome and return its error message as it should reach
   * the caller: unchanged, or the final agent error once the agent has been
   * unreachable for the whole grace. `startedAt` is when the read was sent.
   */
  observe(errorMessage: string, startedAt: number): string {
    if (!isAgentUnreachableMessage(errorMessage)) {
      // The agent answered (a match, a miss, or an error of its own).
      this.reset();
      return errorMessage;
    }
    if (this._resetAt !== undefined && startedAt < this._resetAt) {
      // Sent before the agent last answered or was restarted (reads can
      // overlap: or() and and() read both sides at once), so its failure says
      // nothing about whether the agent is still there. Later reads decide.
      return errorMessage;
    }
    const now = this._now();
    if (this._since === undefined || this._last === undefined
      || startedAt - this._last > AGENT_UNREACHABLE_STREAK_GAP_MS) {
      this._since = startedAt;
    }
    this._last = now;
    const unreachableMs = now - this._since;
    if (unreachableMs < AGENT_UNREACHABLE_GRACE_MS) return errorMessage;
    return `${AGENT_UNREACHABLE_SIGNATURE} (no answer for ${(unreachableMs / 1000).toFixed(1)}s); `
      + `it may have crashed or been stopped. ${errorMessage}`;
  }

  /** Forget the current run of failures (the agent answered, or was restarted). */
  reset(): void {
    this._since = undefined;
    this._last = undefined;
    this._resetAt = this._now();
  }
}
