/**
 * Assertion API for Tapsmith tests.
 *
 * Usage:
 *   // Locator assertions (auto-waiting)
 *   expect(device.element(text('Hello'))).toBeVisible();
 *   expect(device.element(role('button', 'Submit'))).not.toBeEnabled();
 *
 *   // Generic value assertions
 *   expect(5).toBe(5);
 *   expect("hello").toContain("ell");
 *
 *   // Soft assertions
 *   expect.soft(device.element(text('Header'))).toBeVisible();
 *
 *   // Poll assertions
 *   await expect.poll(async () => fetchCount()).toBe(5);
 */

import { ElementHandle, ELEMENT_HANDLE_BRAND, isStrictModeViolation, isRetryableResolutionError, isStaleSnapshotError } from "./element-handle.js";
import { EXPECT_RETRY_DELAYS_MS, backoff, estimateAttempts } from "./retry-schedule.js";
import { sleep } from "./abort.js";
import type { ElementInfo } from "./grpc-client.js";
import { formatSelector } from "./selectors.js";
import { ANDROID_ROLE_CLASSES, normalizeRole, type Role } from "./roles.js";
import { extractStack, getActiveTraceCollector, isFrameworkFrame } from "./trace/trace-collector.js";
import { WebViewLocator, WEBVIEW_LOCATOR_BRAND } from "./webview-locator.js";
import { defineStandIns, notSupportedYet } from "./not-supported.js";
import { elementAccessibleName } from "./accessible-name.js";
import { tagFailureKind } from './telemetry.js';

const DEFAULT_ASSERTION_TIMEOUT_MS = 5_000;
// Short server-side timeout for element lookups inside assertion polls.
// Must be > 0 because the Rust daemon treats 0 as "use 30s default".
// 100ms was too aggressive under multi-emulator load and produced false
// negatives where the UI was visibly present but the lookup timed out.
const POLL_FIND_TIMEOUT_MS = 500;

/**
 * Repeatedly call `check` until it returns the expected value or the timeout
 * is exceeded.
 *
 * @param negated When true, the poll succeeds as soon as `check` returns
 *   `false` — used for negated assertions (`.not.toBeVisible()` etc.) so they
 *   don't burn the entire timeout when the condition is already not met.
 * @param signal The run's abort signal: a user stop (PILOT-222) wakes the
 *   sleep between two reads at once instead of after up to a second.
 * @returns The raw `check()` result on the final attempt (callers compare this
 *   against `negated` to decide pass/fail).
 */
async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  negated: boolean,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const target = !negated; // true = want check() to be true; false = want false
  const deadline = Date.now() + timeoutMs;
  let lastTransientErr: Error | undefined;
  // Whether ANY tick completed a read. A stale-only budget (none did) is the
  // only state where "the assertion could not be evaluated" is true; once a
  // tick has completed, the assertion result is backed by a real observation.
  let anyTickCompleted = false;
  // Playwright's expect schedule: an immediate first read, then 100, 250,
  // 500 and every 1000 ms (PILOT-972).
  const nextDelay = backoff(EXPECT_RETRY_DELAYS_MS);
  while (Date.now() < deadline) {
    // On user stop (PILOT-222) each tick's RPC rejects with TestAbortedError,
    // which propagates out of the loop (see resolveTick), and so does the
    // sleep between two reads.
    try {
      const value = await check();
      anyTickCompleted = true;
      if (value === target) return value;
      // check() answered → agent responsive; drop any earlier transient timeout
      // so exhausting the budget reports the real assertion result, not infra.
      lastTransientErr = undefined;
    } catch (err) {
      // A transient agent-command timeout (slow-but-alive agent, e.g. a
      // hierarchy dump on a loaded CI emulator), a momentary agent command
      // failure (e.g. an exception thrown mid-re-render while reading a
      // detached node's attributes) or a stale read (the UI changed mid-dump —
      // an unreliable tick, retried by every action/wait ladder too) is
      // retried within the assertion budget instead of failing immediately.
      // Any other throw — a strict-mode violation or a real infrastructure
      // failure — propagates with its real cause.
      if (!isRetryableResolutionError(err) && !isStaleSnapshotError(err)) throw err;
      lastTransientErr = err as Error;
    }
    await sleep(nextDelay(deadline), signal);
  }
  // If the most recent tick was a transient timeout, surface it now (→ session
  // recovery) rather than running one more full agent read (~5s+) — whether the
  // deadline was crossed by the check() itself or by the poll-interval sleep.
  // A stale read is not an observation. If NO tick ever completed, the
  // assertion genuinely could not be evaluated — say exactly that, for either
  // polarity, with the agent's message as the cause. If earlier ticks DID
  // complete, they observed the assertion not met (a met tick returns early),
  // so report the ordinary assertion result instead of masking it with a
  // stall diagnosis.
  const staleOutcome = (err: Error): boolean => {
    if (!anyTickCompleted) {
      throw new Error(
        (timeoutMs > 0
          ? `The UI kept changing for the whole ${timeoutMs}ms assertion timeout, so no read completed `
          : 'The single non-waiting read (timeout: 0) landed mid-update, so no read completed ') +
          `and the assertion could not be evaluated (${err.message})`,
      );
    }
    return !target;
  };
  if (lastTransientErr) {
    if (isStaleSnapshotError(lastTransientErr)) return staleOutcome(lastTransientErr);
    throw lastTransientErr;
  }
  // Final attempt. With `timeout: 0` this is the ONLY read (the loop body
  // never ran), so a stale here goes through the same gate instead of
  // fabricating an "assertion not met" observation.
  try {
    return await check();
  } catch (err) {
    if (isStaleSnapshotError(err)) return staleOutcome(err as Error);
    throw err;
  }
}

function selectorDescription(handle: ElementHandle): string {
  // A chained getter's Selector no longer carries its parent (PILOT-850), and
  // an and()/or() handle's is one operand's, so name those by the code that
  // built them.
  return handle._isComposed() ? handle._describe() : formatSelector(handle._selector);
}

/**
 * Resolve the assertion target for one poll tick (PILOT-226).
 *
 * Strict by default: a selector matching more than one element throws a
 * StrictModeViolationError, which propagates out of the poll loop
 * immediately instead of silently checking the first match. Positional
 * modifiers (`.first()`/`.nth()`) and filters on the handle are honored.
 * Absence-style checks (toBeHidden, negated visibility/existence) pass
 * `strict: false` and evaluate their condition over the full match set.
 *
 * "No match" resolves to an empty array — it never throws — so callers
 * deliberately do NOT catch around this: anything thrown is a strict
 * violation or an infrastructure failure (daemon crash, gRPC disconnect)
 * that must fail the assertion with the real cause instead of burning the
 * timeout into a misleading "expected element to be visible" message.
 */
function resolveTick(handle: ElementHandle, strict: boolean): Promise<ElementInfo[]> {
  return handle._resolveForAssertion(POLL_FIND_TIMEOUT_MS, strict);
}

const EDITABLE_CLASSES = new Set(ANDROID_ROLE_CLASSES["textfield"]);

/**
 * The class fallback for an element the agent reported no role for. Not
 * listitem: a LinearLayout, RelativeLayout or FrameLayout is a listitem only
 * as a list's row, which only the agent can see (it reports "" for any
 * other), so the class alone must not make one.
 */
const CLASS_TO_ROLE_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [role, classes] of Object.entries(ANDROID_ROLE_CLASSES)) {
    if (role === "listitem") continue;
    for (const className of classes) {
      if (!(className in map)) {
        map[className] = role;
      }
    }
  }
  return map;
})();

// ─── Assertion object ───

/**
 * Assertions on a native locator, from `expect(locator)`. Each one retries
 * until it passes or its `timeout` runs out (default: the device timeout),
 * re-resolving the locator every time, as Playwright's web-first assertions do.
 */
export interface TapsmithAssertions {
  /** Negate the following assertion. */
  not: TapsmithAssertions;

  /**
   * Assert the element is visible on screen. With `visible: false`, assert
   * it is hidden instead, exactly like toBeHidden() (Playwright's option, so
   * one assertion can cover both states: `toBeVisible({ visible: isOpen })`).
   */
  toBeVisible(options?: { timeout?: number; visible?: boolean }): Promise<void>;

  /** Assert the element is enabled (interactive). */
  toBeEnabled(options?: { timeout?: number }): Promise<void>;

  /**
   * Assert the element's text matches: equals a string, or matches a RegExp.
   * With an array, the locator's elements (all of them, in order) must have
   * one text per item.
   */
  toHaveText(expected: TextExpected, options?: { timeout?: number }): Promise<void>;

  /** Assert the element exists in the UI hierarchy. */
  toExist(options?: { timeout?: number }): Promise<void>;

  /** Assert the element is in the checked state (checkbox, switch, radio). */
  toBeChecked(options?: { timeout?: number }): Promise<void>;

  /** Assert the element is disabled (not interactive). */
  toBeDisabled(options?: { timeout?: number }): Promise<void>;

  /** Assert the element is hidden (not visible or not in the hierarchy). */
  toBeHidden(options?: { timeout?: number }): Promise<void>;

  /** Assert the element has no text content. */
  toBeEmpty(options?: { timeout?: number }): Promise<void>;

  /** Assert the element currently has input/accessibility focus. */
  toBeFocused(options?: { timeout?: number }): Promise<void>;

  /**
   * Assert the element's text contains the given substring or matches a
   * RegExp. With an array, the locator's elements must contain the items in
   * order — other elements may come between them.
   */
  toContainText(
    expected: TextExpected,
    options?: { timeout?: number },
  ): Promise<void>;

  /** Assert the selector resolves to exactly N elements. */
  toHaveCount(count: number, options?: { timeout?: number }): Promise<void>;

  /** Assert the element has a specific attribute/property value. */
  toHaveAttribute(
    name: keyof ElementInfo,
    value: unknown,
    options?: { timeout?: number },
  ): Promise<void>;

  /** Assert the element has the given accessible name (contentDescription or text). */
  toHaveAccessibleName(
    name: string | RegExp,
    options?: { timeout?: number },
  ): Promise<void>;

  /** Assert the element has the given accessible description (hint). */
  toHaveAccessibleDescription(
    description: string | RegExp,
    options?: { timeout?: number },
  ): Promise<void>;

  /** Assert the element has a specific accessibility role. */
  toHaveRole(role: Role | (string & {}), options?: { timeout?: number }): Promise<void>;

  /** Assert an input field contains a specific value. */
  toHaveValue(value: string, options?: { timeout?: number }): Promise<void>;

  /** Assert the element is an editable input field. */
  toBeEditable(options?: { timeout?: number }): Promise<void>;

  /** Assert the element is within the visible viewport. */
  toBeInViewport(options?: { timeout?: number; ratio?: number }): Promise<void>;
}

/** One expected text: a string, or a RegExp tested against the text. */
type TextExpectation = string | RegExp;
/** What toHaveText / toContainText accept, as in Playwright. */
export type TextExpected = TextExpectation | readonly TextExpectation[];

/**
 * Test a RegExp afresh: a `g` or `y` RegExp's `test()` starts at its
 * `lastIndex`, which an earlier poll (or the caller) may have moved.
 */
function regexTest(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

function matchesStringOrRegExp(
  actual: string,
  expected: TextExpectation,
): boolean {
  if (typeof expected === "string") {
    return actual.includes(expected);
  }
  return regexTest(expected, actual);
}

function matchesExact(
  actual: string,
  expected: TextExpectation,
): boolean {
  if (typeof expected === "string") {
    return actual === expected;
  }
  return regexTest(expected, actual);
}

/**
 * Throw at once for an expected text of the wrong type — tests run through
 * tsx aren't type-checked, and a number or object would otherwise be
 * compared for the whole timeout and fail with a misleading message.
 */
function assertTextExpected(expected: unknown, assertion: string): asserts expected is TextExpected {
  const ok = (v: unknown): boolean => typeof v === "string" || v instanceof RegExp;
  if (ok(expected) || (Array.isArray(expected) && expected.every(ok))) return;
  const got = expected === null ? "null" : Array.isArray(expected) ? "an array with other values" : `a ${typeof expected}`;
  throw new TypeError(`${assertion}() expects a string, a RegExp or an array of them, got ${got}.`);
}

function isTextList(expected: TextExpected): expected is readonly TextExpectation[] {
  return Array.isArray(expected);
}

/** `"text"` or `/re/flags`, for messages. */
function formatExpectation(e: TextExpectation): string {
  return typeof e === "string" ? JSON.stringify(e) : String(e);
}

function formatTextList(items: readonly TextExpectation[]): string {
  return `[${items.map(formatExpectation).join(", ")}]`;
}

/** toContainText(array): the items match elements in order, others allowed between. */
function containsInOrder(texts: readonly string[], expected: readonly TextExpectation[]): boolean {
  let i = 0;
  for (const item of expected) {
    while (i < texts.length && !matchesStringOrRegExp(texts[i], item)) i++;
    if (i === texts.length) return false;
    i++;
  }
  return true;
}

// ─── Matcher options (PILOT-547) ───

/**
 * Playwright matcher options Tapsmith doesn't support, keyed
 * `<matcher>.<option>`, with what to write instead.
 */
const UNSUPPORTED_OPTION_HINTS: Readonly<Record<string, string>> = {
  "toBeEnabled.enabled": "Use toBeDisabled() or .not.toBeEnabled() instead.",
  "toBeChecked.checked": "Use .not.toBeChecked() instead.",
  "toBeEditable.editable": "Use .not.toBeEditable() instead.",
  "toHaveText.ignoreCase": "Use a RegExp with the i flag instead.",
  "toContainText.ignoreCase": "Use a RegExp with the i flag instead.",
};

/**
 * Check a matcher's options object: throw at once for anything but an
 * object (or nothing), and for an option the matcher does not support — an
 * ignored option makes an assertion silently check something else (PILOT-547:
 * `toBeVisible({ visible: false })` asserted visibility). Tests run through
 * tsx aren't type-checked, so the type alone does not catch this.
 */
function checkMatcherOptions(
  matcher: string,
  options: unknown,
  extraKeys: readonly string[],
): { timeout?: number } {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object" || Array.isArray(options)) {
    const got = Array.isArray(options) ? "an array" : `a ${typeof options}`;
    throw new TypeError(
      `${matcher}() expects an options object such as { timeout: 5000 }, got ${got}.`,
    );
  }
  const supported = ["timeout", ...extraKeys];
  for (const key of Object.keys(options)) {
    if (supported.includes(key)) continue;
    const hint = UNSUPPORTED_OPTION_HINTS[`${matcher}.${key}`];
    throw new TypeError(
      `${matcher}() does not support the option "${key}". Supported options: ${supported.join(", ")}.${hint ? ` ${hint}` : ""}`,
    );
  }
  return options as { timeout?: number };
}

/**
 * `toBeVisible({ visible })`: `false` asserts the element is hidden, as in
 * Playwright; omitted means `true`. Anything but a boolean is refused rather
 * than read for its truthiness.
 */
function visibleOption(options: { visible?: unknown } | null | undefined): boolean {
  const visible = options?.visible;
  if (visible === undefined) return true;
  if (typeof visible !== "boolean") {
    const got = visible === null ? "null" : `a ${typeof visible}`;
    throw new TypeError(`toBeVisible() option "visible" must be a boolean, got ${got}.`);
  }
  return visible;
}

/** Message suffix naming the option when toBeVisible asserts hiddenness. */
const VISIBLE_FALSE_SUFFIX = " (toBeVisible({ visible: false }))";

/**
 * The trace's expected value for toBeVisible({ visible: false }), so its
 * "toBeVisible" row says it checked the element was hidden.
 */
function visibleFalseExpected(negated: boolean): string {
  return `${negated ? "not hidden" : "hidden"} ({ visible: false })`;
}

/**
 * Wrap an assertion method to emit trace events when tracing is active.
 */
function wrapAssertionWithTrace(
  name: string,
  fn: (...args: unknown[]) => Promise<void>,
  handle: ElementHandle,
  negated: boolean,
): (...args: unknown[]) => Promise<void> {
  const trace = handle._traceCapture;
  if (!trace) return fn;

  return async (...args: unknown[]) => {
    const stack = extractStack(new Error().stack ?? "");
    const sourceLocation = stack[0];
    const selectorStr = selectorDescription(handle);
    const start = Date.now();

    // Capture before-screenshot and best-effort element bounds so the trace
    // viewer / UI mode can highlight the element immediately.
    const { actionIndex, captures: beforeCaptures } = await trace.collector.captureBeforeAction(
      trace.takeScreenshot,
      trace.captureHierarchy,
    );
    let beforeBounds: { left: number; top: number; right: number; bottom: number } | undefined;
    try {
      const res = await handle._client.findElement(handle._selector, 100);
      // findElement matches hidden elements (present in the hierarchy with a
      // real frame but visible=false) — only record bounds the viewer can
      // meaningfully draw over the screenshot.
      if (res.found && res.element?.visible && res.element.bounds) beforeBounds = res.element.bounds;
    } catch { /* best-effort */ }

    // Stream a "started" lifecycle signal so UI mode can render an in-flight
    // row with a spinner — auto-waiting assertions like toBeVisible can poll
    // for up to 30s before emitting their completed event.
    trace.collector._emitAssertionStarted({
      assertion: (negated ? "not." : "") + name,
      selector: selectorStr,
      sourceLocation,
      stack,
      deviceId: trace.deviceId,
      bounds: beforeBounds,
      soft: false,
      negated,
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasScreenshotAfter: false,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
      hasHierarchyAfter: false,
    }, actionIndex);

    let passed = true;
    let error: string | undefined;
    let caughtErr: unknown;

    // Side-channel for assertion functions to report expected/actual values
    // so the trace viewer can color-code them separately from the error message.
    handle._assertionResult = { expected: undefined, actual: undefined };

    // Local flag set by the fail handler — immune to interleaving from other actions
    let failedByTimeout = false;

    // The poll's own reads start here, after the before-capture: `attempts`
    // is estimated from this, so a slow screenshot is not counted as retries.
    const pollStart = Date.now();

    // Register pending operation so the runner can emit a failed event on timeout
    trace.collector.setPendingOperation((timeoutError: string) => {
      failedByTimeout = true;
      trace.collector.addAssertionEvent({
        assertion: (negated ? "not." : "") + name,
        selector: selectorStr,
        passed: false,
        soft: false,
        negated,
        duration: Date.now() - start,
        attempts: estimateAttempts(Date.now() - pollStart, EXPECT_RETRY_DELAYS_MS),
        error: timeoutError,
        sourceLocation,
        stack,
        deviceId: trace.deviceId,
        hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
        hasScreenshotAfter: false,
        hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
        hasHierarchyAfter: false,
      } as Parameters<typeof trace.collector.addAssertionEvent>[0], actionIndex);
    }, stack);

    try {
      await fn(...args);
    } catch (err) {
      passed = false;
      error = err instanceof Error ? err.message : String(err);
      caughtErr = err;
    }

    trace.collector.clearPendingOperation();

    // If the runner's timeout already emitted a failed event, skip the normal emit
    if (failedByTimeout) {
      if (caughtErr !== undefined) throw caughtErr;
      return;
    }

    // Snapshot duration before async capture so it reflects the actual
    // assertion time, not assertion + screenshot overhead.
    const duration = Date.now() - start;
    const attempts = estimateAttempts(Date.now() - pollStart, EXPECT_RETRY_DELAYS_MS);

    // Re-lookup bounds after assertion — element may have moved during polling.
    // The recorded bounds must describe an element that is visible in the
    // after state (the trace viewer draws them over the next action's
    // before-screenshot): if the element is now hidden or gone — the passing
    // case for toBeHidden / not.toBeVisible — record no bounds rather than a
    // rectangle over empty space. Same when the lookup errors: a missing box
    // is better than a stale one, so there is no before-bounds fallback.
    let bounds: typeof beforeBounds;
    try {
      const res = await handle._client.findElement(handle._selector, 100);
      if (res.found && res.element?.visible) bounds = res.element.bounds;
    } catch { /* best-effort — leave bounds unset */ }

    // Emit event immediately so _actionIndex increments before the runner
    // emits group-end boundaries.  No after-capture — the trace viewer uses
    // the next action's before-screenshot as the "after" view.
    const { expected: expectedVal, actual: actualVal } = handle._assertionResult;
    trace.collector.addAssertionEvent({
      assertion: (negated ? "not." : "") + name,
      selector: selectorStr,
      passed,
      soft: false,
      negated,
      duration,
      attempts,
      expected: expectedVal,
      actual: actualVal,
      error,
      bounds,
      sourceLocation,
      stack,
      deviceId: trace.deviceId,
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasScreenshotAfter: false,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
      hasHierarchyAfter: false,
    } as Parameters<typeof trace.collector.addAssertionEvent>[0], actionIndex);

    if (caughtErr !== undefined) {
      throw caughtErr;
    }
  };
}

function createAssertions(
  handle: ElementHandle,
  negated: boolean,
): TapsmithAssertions {
  const timeoutFor = (matcher: string, opts: unknown, extraKeys: readonly string[] = []) =>
    checkMatcherOptions(matcher, opts, extraKeys).timeout
      ?? handle._timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const poll = (check: () => Promise<boolean>, timeoutMs: number, pollNegated = false) =>
    pollUntil(check, timeoutMs, pollNegated, handle._client._getAbortSignal?.());

  const fail = (message: string, callsite?: Error): never => {
    const err = tagFailureKind(new Error(message), 'assertion');
    // Replace the stack so the top frame points to the test file (where the
    // assertion was called) rather than to Tapsmith internals.
    const source = callsite ?? err;
    if (source.stack) {
      // A stack opens with every line of its message (one for a callsite's
      // message-less Error): skip them all, or a multi-line message's later
      // lines (a toHaveText's element text) land among the frames.
      const header = source === err ? message.split('\n').length : 1;
      const frames = source.stack.split('\n').slice(header);
      // Move user frames (non-Tapsmith-internal) to the top so the test file
      // location is the first thing developers see — in every install
      // layout, not only the monorepo's packages/tapsmith (PILOT-841).
      const userFrames = frames.filter((l) => !isFrameworkFrame(l));
      const internalFrames = frames.filter((l) => isFrameworkFrame(l));
      const reordered = [...userFrames, ...internalFrames];
      err.stack = `Error: ${message}\n${reordered.join('\n')}`;
    }
    throw err;
  };

  /** Fail an array toHaveText / toContainText the way the single forms fail. */
  const reportTextList = (
    desc: string,
    verb: "have" | "contain",
    expected: readonly TextExpectation[],
    actual: string[],
    result: boolean,
  ): void => {
    const want = formatTextList(expected);
    const got = `[${actual.map((t) => JSON.stringify(t)).join(", ")}]`;
    if (!negated && !result) {
      handle._assertionResult = { expected: want, actual: got };
      fail(`Expected element ${desc} to ${verb} texts ${want}, but got ${got}`);
    }
    if (negated && result) {
      handle._assertionResult = { expected: `not ${want}`, actual: got };
      fail(`Expected element ${desc} NOT to ${verb} texts ${want}, but it did`);
    }
  };

  /**
   * toBeHidden(), and toBeVisible({ visible: false }) with `via` naming it.
   * check() returns true when hidden. With `.not`, negated=true makes poll
   * succeed when check returns false (= visible).
   */
  const expectHidden = async (timeout: number, via = ""): Promise<void> => {
    const desc = selectorDescription(handle);
    const result = await poll(async () => {
      // Absence check — non-strict, hidden means EVERY match is hidden.
      const els = await resolveTick(handle, false);
      return els.every((el) => !el.visible);
    }, timeout, negated);

    if (!negated && !result) {
      fail(`Expected element ${desc} to be hidden${via}, but it was visible`);
    }
    if (negated && result) {
      fail(`Expected element ${desc} NOT to be hidden${via}, but it was`);
    }
  };

  /**
   * Poll a single-element state or value matcher (PILOT-1198). The element
   * must exist in both polarities, as in Playwright: a tick with no match
   * answers `negated`, the one value that never settles the poll, so
   * `expect(missing).not.toBeChecked()` waits out its timeout and fails
   * instead of passing on `undefined?.checked !== true`. `missing` says
   * whether the last tick found nothing, so the failure can say so.
   */
  const pollElement = async (
    timeout: number,
    test: (el: ElementInfo) => boolean,
  ): Promise<{ result: boolean; missing: boolean }> => {
    let missing = false;
    const result = await poll(async () => {
      const els = await resolveTick(handle, true);
      missing = els.length === 0;
      return missing ? negated : test(els[0]);
    }, timeout, negated);
    return { result, missing };
  };

  /** Fail a single-element matcher whose last tick matched nothing. */
  const failMissing = async (expectation: string, timeout: number): Promise<never> => {
    // An nth(i) past the end is a positional miss: name the index and the
    // count, as an action does, rather than let it read as a selector miss.
    const detail = await handle._positionalMissDetailNow();
    const hint = await handle._locatorMissHelp({ waitedMs: timeout, positionalDetail: detail });
    return fail(
      `Expected element ${selectorDescription(handle)} ${negated ? "NOT " : ""}${expectation}, but no element matched${detail}${hint}`,
    );
  };

  /** Whether a poll result fails the assertion in this polarity. */
  const failed = (result: boolean): boolean => result === negated;

  const assertions: TapsmithAssertions = {
    get not(): TapsmithAssertions {
      return createAssertions(handle, !negated);
    },

    async toBeVisible(options) {
      const timeout = timeoutFor("toBeVisible", options, ["visible"]);
      // `visible: false` is toBeHidden(), `.not` included (Playwright).
      if (!visibleOption(options)) {
        handle._assertionResult = { expected: visibleFalseExpected(negated), actual: undefined };
        return expectHidden(timeout, VISIBLE_FALSE_SUFFIX);
      }
      const desc = selectorDescription(handle);
      let lastCount = 0;
      const result = await poll(async () => {
        // Negated form is an absence check — evaluate over all matches.
        const els = await resolveTick(handle, !negated);
        lastCount = els.length;
        return els.some((el) => el.visible);
      }, timeout, negated);

      if (!negated && !result) {
        // The hint explains a miss, not a match that isn't visible.
        const hint = lastCount === 0 ? await handle._locatorMissHelp({ waitedMs: timeout }) : '';
        fail(`Expected element ${desc} to be visible, but it was not${hint}`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be visible, but it was`);
      }
    },

    async toBeEnabled(options) {
      const timeout = timeoutFor("toBeEnabled", options);
      const desc = selectorDescription(handle);
      const { result, missing } = await pollElement(timeout, (el) => el.enabled === true);
      if (missing && failed(result)) await failMissing("to be enabled", timeout);

      if (!negated && !result) {
        fail(`Expected element ${desc} to be enabled, but it was not`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be enabled, but it was`);
      }
    },

    async toHaveText(expected, options) {
      assertTextExpected(expected, "toHaveText");
      const timeout = timeoutFor("toHaveText", options);
      const desc = selectorDescription(handle);
      if (isTextList(expected)) {
        // Every element the locator matches, in order (not strict).
        let lastTexts: string[] = [];
        const result = await poll(async () => {
          lastTexts = (await resolveTick(handle, false)).map((el) => el.text);
          return lastTexts.length === expected.length
            && lastTexts.every((text, i) => matchesExact(text, expected[i]));
        }, timeout, negated);
        reportTextList(desc, "have", expected, lastTexts, result);
        return;
      }
      const shown = typeof expected === "string" ? `"${expected}"` : String(expected);
      let lastText = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        lastText = el.text;
        return matchesExact(el.text, expected);
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + String(expected), actual: undefined };
        await failMissing(`to have text ${shown}`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: String(expected), actual: lastText };
        fail(
          `Expected element ${desc} to have text ${shown}, but got "${lastText}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(expected)}`, actual: lastText };
        fail(
          `Expected element ${desc} NOT to have text ${shown}, but it did`,
        );
      }
    },

    async toExist(options) {
      const timeout = timeoutFor("toExist", options);
      const desc = selectorDescription(handle);
      const result = await poll(async () => {
        // Negated form is an absence check — evaluate over all matches.
        const els = await resolveTick(handle, !negated);
        return els.length > 0;
      }, timeout, negated);

      if (!negated && !result) {
        const hint = await handle._locatorMissHelp({ waitedMs: timeout });
        fail(`Expected element ${desc} to exist, but it did not${hint}`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to exist, but it did`);
      }
    },

    // ─── PILOT-29: toBeChecked ───

    async toBeChecked(options) {
      const timeout = timeoutFor("toBeChecked", options);
      const desc = selectorDescription(handle);
      const { result, missing } = await pollElement(timeout, (el) => el.checked === true);
      if (missing && failed(result)) await failMissing("to be checked", timeout);

      if (!negated && !result) {
        fail(`Expected element ${desc} to be checked, but it was not`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be checked, but it was`);
      }
    },

    // ─── PILOT-30: toBeDisabled ───

    async toBeDisabled(options) {
      const timeout = timeoutFor("toBeDisabled", options);
      const desc = selectorDescription(handle);
      const { result, missing } = await pollElement(timeout, (el) => el.enabled === false);
      if (missing && failed(result)) await failMissing("to be disabled", timeout);

      if (!negated && !result) {
        fail(`Expected element ${desc} to be disabled, but it was not`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be disabled, but it was`);
      }
    },

    // ─── PILOT-31: toBeHidden ───

    async toBeHidden(options) {
      return expectHidden(timeoutFor("toBeHidden", options));
    },

    // ─── PILOT-32: toBeEmpty ───

    async toBeEmpty(options) {
      const timeout = timeoutFor("toBeEmpty", options);
      const desc = selectorDescription(handle);
      let lastText = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        lastText = el.text;
        return !el.text;
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: negated ? "not empty" : "(empty)", actual: undefined };
        await failMissing("to be empty", timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: '(empty)', actual: lastText };
        fail(
          `Expected element ${desc} to be empty, but it had text "${lastText}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: 'not empty', actual: '(empty)' };
        fail(`Expected element ${desc} NOT to be empty, but it was`);
      }
    },

    // ─── PILOT-33: toBeFocused ───

    async toBeFocused(options) {
      const timeout = timeoutFor("toBeFocused", options);
      const desc = selectorDescription(handle);
      const { result, missing } = await pollElement(timeout, (el) => el.focused === true);
      if (missing && failed(result)) await failMissing("to be focused", timeout);

      if (!negated && !result) {
        fail(`Expected element ${desc} to be focused, but it was not`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be focused, but it was`);
      }
    },

    // ─── PILOT-34: toContainText ───

    async toContainText(expected, options) {
      assertTextExpected(expected, "toContainText");
      const timeout = timeoutFor("toContainText", options);
      const desc = selectorDescription(handle);
      if (isTextList(expected)) {
        let lastTexts: string[] = [];
        const result = await poll(async () => {
          lastTexts = (await resolveTick(handle, false)).map((el) => el.text);
          return containsInOrder(lastTexts, expected);
        }, timeout, negated);
        reportTextList(desc, "contain", expected, lastTexts, result);
        return;
      }
      let lastText = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        lastText = el.text;
        return matchesStringOrRegExp(el.text, expected);
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: `${negated ? "not " : ""}containing ${String(expected)}`, actual: undefined };
        await failMissing(`to contain text ${String(expected)}`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: `containing ${String(expected)}`, actual: lastText };
        fail(
          `Expected element ${desc} to contain text ${String(expected)}, but got "${lastText}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not containing ${String(expected)}`, actual: lastText };
        fail(
          `Expected element ${desc} NOT to contain text ${String(expected)}, but it did`,
        );
      }
    },

    // ─── PILOT-35: toHaveCount ───

    async toHaveCount(count, options) {
      const timeout = timeoutFor("toHaveCount", options);
      const desc = selectorDescription(handle);
      let lastCount = 0;
      const result = await poll(async () => {
        // Non-strict: a count is a multi-element query. Resolved through the
        // handle, not its raw selector, so filter()/and()/or()/scope and the
        // positional index all apply — `expect(a.and(b)).toHaveCount(1)` used
        // to count every match of `a` (found alongside PILOT-349).
        const els = await resolveTick(handle, false);
        lastCount = els.length;
        return lastCount === count;
      }, timeout, negated);

      if (!negated && !result) {
        handle._assertionResult = { expected: String(count), actual: String(lastCount) };
        const hint = lastCount === 0 ? await handle._locatorMissHelp({ waitedMs: timeout }) : '';
        fail(
          `Expected element ${desc} to have count ${count}, but found ${lastCount}${hint}`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(count)}`, actual: String(lastCount) };
        fail(`Expected element ${desc} NOT to have count ${count}, but it did`);
      }
    },

    // ─── PILOT-36: toHaveAttribute ───

    async toHaveAttribute(name, value, options) {
      const timeout = timeoutFor("toHaveAttribute", options);
      const desc = selectorDescription(handle);
      let lastValue: unknown;
      const { result, missing } = await pollElement(timeout, (el) => {
        lastValue = (el as unknown as Record<string, unknown>)[name];
        return lastValue === value;
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + JSON.stringify(value), actual: undefined };
        await failMissing(`to have attribute "${name}" = ${JSON.stringify(value)}`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: JSON.stringify(value), actual: JSON.stringify(lastValue) };
        fail(
          `Expected element ${desc} to have attribute "${name}" = ${JSON.stringify(value)}, but got ${JSON.stringify(lastValue)}`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${JSON.stringify(value)}`, actual: JSON.stringify(lastValue) };
        fail(
          `Expected element ${desc} NOT to have attribute "${name}" = ${JSON.stringify(value)}, but it did`,
        );
      }
    },

    // ─── PILOT-37: toHaveAccessibleName ───

    async toHaveAccessibleName(name, options) {
      const timeout = timeoutFor("toHaveAccessibleName", options);
      const desc = selectorDescription(handle);
      let lastName = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        // The content description if set; else a text field's placeholder
        // (PILOT-834); else the text.
        lastName = elementAccessibleName(el);
        return matchesExact(lastName, name);
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + String(name), actual: undefined };
        await failMissing(`to have accessible name ${String(name)}`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: String(name), actual: lastName };
        fail(
          `Expected element ${desc} to have accessible name ${String(name)}, but got "${lastName}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(name)}`, actual: lastName };
        fail(
          `Expected element ${desc} NOT to have accessible name ${String(name)}, but it did`,
        );
      }
    },

    // ─── PILOT-37: toHaveAccessibleDescription ───

    async toHaveAccessibleDescription(description, options) {
      const timeout = timeoutFor("toHaveAccessibleDescription", options);
      const desc = selectorDescription(handle);
      let lastDesc = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        lastDesc = el.hint;
        return matchesExact(lastDesc, description);
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + String(description), actual: undefined };
        await failMissing(`to have accessible description ${String(description)}`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: String(description), actual: lastDesc };
        fail(
          `Expected element ${desc} to have accessible description ${String(description)}, but got "${lastDesc}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(description)}`, actual: lastDesc };
        fail(
          `Expected element ${desc} NOT to have accessible description ${String(description)}, but it did`,
        );
      }
    },

    // ─── PILOT-38: toHaveRole ───

    async toHaveRole(role, options) {
      const timeout = timeoutFor("toHaveRole", options);
      const desc = selectorDescription(handle);
      const expected = normalizeRole(role);
      let lastRole = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        // Use the role field from the agent if available, otherwise compute from className
        lastRole = el.role || classNameToRole(el.className);
        return normalizeRole(lastRole) === expected;
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + String(role), actual: undefined };
        await failMissing(`to have role "${role}"`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: String(role), actual: lastRole };
        fail(
          `Expected element ${desc} to have role "${role}", but got "${lastRole}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(role)}`, actual: lastRole };
        fail(`Expected element ${desc} NOT to have role "${role}", but it did`);
      }
    },

    // ─── PILOT-39: toHaveValue ───

    async toHaveValue(value, options) {
      const timeout = timeoutFor("toHaveValue", options);
      const desc = selectorDescription(handle);
      let lastValue = "";
      const { result, missing } = await pollElement(timeout, (el) => {
        lastValue = el.text;
        return el.text === value;
      });
      if (missing && failed(result)) {
        handle._assertionResult = { expected: (negated ? "not " : "") + String(value), actual: undefined };
        await failMissing(`to have value "${value}"`, timeout);
      }

      if (!negated && !result) {
        handle._assertionResult = { expected: String(value), actual: lastValue };
        fail(
          `Expected element ${desc} to have value "${value}", but got "${lastValue}"`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: `not ${String(value)}`, actual: lastValue };
        fail(
          `Expected element ${desc} NOT to have value "${value}", but it did`,
        );
      }
    },

    // ─── PILOT-40: toBeEditable ───

    async toBeEditable(options) {
      const timeout = timeoutFor("toBeEditable", options);
      const desc = selectorDescription(handle);
      const { result, missing } = await pollElement(timeout, (el) => {
        const isTextField =
          el.role === "textfield" || EDITABLE_CLASSES.has(el.className);
        return isTextField && el.enabled;
      });
      if (missing && failed(result)) await failMissing("to be editable", timeout);

      if (!negated && !result) {
        fail(`Expected element ${desc} to be editable, but it was not`);
      }
      if (negated && result) {
        fail(`Expected element ${desc} NOT to be editable, but it was`);
      }
    },

    // ─── PILOT-41: toBeInViewport ───

    async toBeInViewport(options) {
      const timeout = timeoutFor("toBeInViewport", options, ["ratio"]);
      const requiredRatio = options?.ratio ?? 0;
      const desc = selectorDescription(handle);
      let lastRatio = 0;
      let missing = false;
      const result = await poll(async () => {
        const els = await resolveTick(handle, true);
        // Unlike the other single-element matchers, a miss is an answer here:
        // Playwright's not.toBeInViewport() passes when nothing matches.
        missing = els.length === 0;
        if (!missing) {
          lastRatio = els[0].viewportRatio ?? 0;
          if (requiredRatio > 0) {
            return lastRatio >= requiredRatio;
          }
          return lastRatio > 0;
        }
        return false;
      }, timeout, negated);
      if (missing && !negated && !result) {
        handle._assertionResult = { expected: requiredRatio > 0 ? `ratio >= ${requiredRatio}` : 'in viewport', actual: undefined };
        await failMissing(`to be in viewport${requiredRatio > 0 ? ` with ratio >= ${requiredRatio}` : ""}`, timeout);
      }

      if (!negated && !result) {
        const ratioInfo =
          requiredRatio > 0 ? ` with ratio >= ${requiredRatio}` : "";
        handle._assertionResult = { expected: requiredRatio > 0 ? `ratio >= ${requiredRatio}` : 'in viewport', actual: `ratio ${lastRatio}` };
        fail(
          `Expected element ${desc} to be in viewport${ratioInfo}, but viewport ratio was ${lastRatio}`,
        );
      }
      if (negated && result) {
        handle._assertionResult = { expected: 'not in viewport', actual: `ratio ${lastRatio}` };
        fail(
          `Expected element ${desc} NOT to be in viewport, but it was (ratio: ${lastRatio})`,
        );
      }
    },
  };

  // Wrap with tracing if active
  if (handle._traceCapture) {
    const traced: TapsmithAssertions = {
      get not(): TapsmithAssertions {
        return createAssertions(handle, !negated);
      },
    } as TapsmithAssertions;

    for (const key of Object.keys(assertions) as (keyof TapsmithAssertions)[]) {
      if (key === "not") continue;
      const original = assertions[key] as (...args: unknown[]) => Promise<void>;
      (traced as unknown as Record<string, unknown>)[key] =
        wrapAssertionWithTrace(key, original.bind(assertions), handle, negated);
    }
    return traced;
  }

  return assertions;
}

/**
 * Resolve a class name to a role using the pre-computed reverse map.
 */
function classNameToRole(className: string): string {
  return CLASS_TO_ROLE_MAP[className] || "";
}

// Role aliases and the native role set live in roles.ts (PILOT-556), shared
// with getByRole's validation and the locator playground.

// ─── PILOT-42: Generic value assertions ───

/**
 * Assertions on a plain value. From `expect(value)` they check once and do
 * not wait. From `expect.poll(fn)` each one re-runs `fn` until it passes or
 * the poll's timeout runs out, and returns a promise to `await`.
 */
export interface GenericAssertions {
  /** Negate the following assertion. */
  not: GenericAssertions;

  /** Strict equality using Object.is. */
  toBe(expected: unknown): void;
  /** Deep equality. */
  toEqual(expected: unknown): void;
  /** Deep equality with type checking (no extra properties, no undefined vs missing). */
  toStrictEqual(expected: unknown): void;
  /** Assert value is truthy. */
  toBeTruthy(): void;
  /** Assert value is falsy. */
  toBeFalsy(): void;
  /** Assert value is not undefined. */
  toBeDefined(): void;
  /** Assert value is undefined. */
  toBeUndefined(): void;
  /** Assert value is null. */
  toBeNull(): void;
  /** Assert value is NaN. */
  toBeNaN(): void;
  /** Assert string/array contains item. */
  toContain(expected: unknown): void;
  /** Assert array contains an item matching deep equality. */
  toContainEqual(expected: unknown): void;
  /** Assert value has a .length property equal to expected. */
  toHaveLength(expected: number): void;
  /** Assert value has a property at the given path, optionally with a value. */
  toHaveProperty(path: string | string[], value?: unknown): void;
  /** Assert string matches a regex or string pattern. */
  toMatch(expected: string | RegExp): void;
  /** Assert object matches a subset of properties (deep). */
  toMatchObject(expected: Record<string, unknown>): void;
  /** Assert value is greater than expected. */
  toBeGreaterThan(expected: number): void;
  /** Assert value is greater than or equal to expected. */
  toBeGreaterThanOrEqual(expected: number): void;
  /** Assert value is less than expected. */
  toBeLessThan(expected: number): void;
  /** Assert value is less than or equal to expected. */
  toBeLessThanOrEqual(expected: number): void;
  /** Assert number is close to expected within precision digits. */
  toBeCloseTo(expected: number, numDigits?: number): void;
  /** Assert value is an instance of the given class. */
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  toBeInstanceOf(expected: Function): void;
  /** Assert function throws an error, optionally matching a message. */
  toThrow(expected?: string | RegExp | Error): void;
}

function deepEqual(a: unknown, b: unknown): boolean {
  function _deepEqual(a: unknown, b: unknown, visited: Map<unknown, unknown>): boolean {
    if (Object.is(a, b)) return true;
    if (a === null || b === null) return false;
    if (typeof a !== typeof b) return false;

    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    if (a instanceof RegExp && b instanceof RegExp) return a.toString() === b.toString();

    if (typeof a === "object" && typeof b === "object") {
      if (visited.has(a) && visited.get(a) === b) return true;
      visited.set(a, b);

      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;

      if (Array.isArray(aObj) !== Array.isArray(bObj)) return false;

      const aKeys = Object.keys(aObj);
      const bKeys = Object.keys(bObj);
      if (aKeys.length !== bKeys.length) return false;

      for (const key of aKeys) {
        if (
          !Object.prototype.hasOwnProperty.call(bObj, key) ||
          !_deepEqual(aObj[key], bObj[key], visited)
        ) {
          return false;
        }
      }
      return true;
    }
    return false;
  }
  return _deepEqual(a, b, new Map());
}

function deepStrictEqual(a: unknown, b: unknown): boolean {
  function _deepStrictEqual(a: unknown, b: unknown, visited: Map<unknown, unknown>): boolean {
    if (Object.is(a, b)) return true;
    if (a === null || b === null) return false;
    if (typeof a !== typeof b) return false;

    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    if (a instanceof RegExp && b instanceof RegExp) return a.toString() === b.toString();

    if (typeof a === "object" && typeof b === "object") {
      if (visited.has(a) && visited.get(a) === b) return true;
      visited.set(a, b);

      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;

      if (Array.isArray(aObj) !== Array.isArray(bObj)) return false;
      if (aObj.constructor !== bObj.constructor) return false;

      const aKeys = Object.keys(aObj);
      const bKeys = Object.keys(bObj);
      if (aKeys.length !== bKeys.length) return false;

      for (const key of aKeys) {
        if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
        if (!_deepStrictEqual(aObj[key], bObj[key], visited)) return false;
      }
      return true;
    }
    return false;
  }
  return _deepStrictEqual(a, b, new Map());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesObjectSubset(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  for (const key of Object.keys(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    const aVal = actual[key];
    const eVal = expected[key];
    if (isPlainObject(eVal) && isPlainObject(aVal)) {
      if (!matchesObjectSubset(aVal, eVal)) return false;
    } else {
      if (!deepEqual(aVal, eVal)) return false;
    }
  }
  return true;
}

function getPropertyAtPath(
  obj: unknown,
  path: string | string[],
): { exists: boolean; value: unknown } {
  const parts = Array.isArray(path) ? path : path.split(".");
  let current = obj;
  for (const part of parts) {
    if (current === null || current === undefined) return { exists: false, value: undefined };
    if (typeof current !== "object" && typeof current !== "function")
      return { exists: false, value: undefined };
    if (!Object.prototype.hasOwnProperty.call(current, part))
      return { exists: false, value: undefined };
    current = (current as Record<string, unknown>)[part];
  }
  return { exists: true, value: current };
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return `"${value}"`;
  if (typeof value === "object") {
    if (value === null) return "null";
    try {
      return JSON.stringify(value);
    } catch {
      return "[Circular Object]";
    }
  }
  return String(value);
}

function createGenericAssertions(
  actual: unknown,
  negated: boolean,
  onFail: (message: string) => void,
): GenericAssertions {
  const assert = (pass: boolean, message: string, negMessage: string) => {
    if (!negated && !pass) onFail(message);
    if (negated && pass) onFail(negMessage);
  };

  /** Emit a trace event for a generic value assertion. */
  const trace = (name: string, pass: boolean, expected?: unknown, failure?: string) => {
    const collector = getActiveTraceCollector();
    if (!collector) return;
    const stack = extractStack(new Error().stack ?? '');
    const finalPass = negated ? !pass : pass;
    collector.addAssertionEvent({
      assertion: (negated ? 'not.' : '') + name,
      passed: finalPass,
      soft: false,
      negated,
      duration: 0,
      attempts: 1,
      expected: expected !== undefined ? formatValue(expected) : undefined,
      actual: formatValue(actual),
      // The message the matcher throws, so the trace's step error is the
      // test's error (tapsmith_read_trace matches them to name the failed
      // step, PILOT-917) and the viewer shows what the reporter shows.
      error: finalPass ? undefined : failure ?? `Expected ${formatValue(actual)} ${negated ? 'not ' : ''}${name}${expected !== undefined ? ' ' + formatValue(expected) : ''}`,
      sourceLocation: stack[0],
      stack,
    });
  };

  /** Trace a matcher's outcome with the message it fails with, then assert. */
  const check = (name: string, pass: boolean, expected: unknown, message: string, negMessage: string) => {
    trace(name, pass, expected, negated ? negMessage : message);
    assert(pass, message, negMessage);
  };

  const assertions: GenericAssertions = {
    get not(): GenericAssertions {
      return createGenericAssertions(actual, !negated, onFail);
    },

    toBe(expected) {
      const pass = Object.is(actual, expected);
      check('toBe', pass, expected, `Expected ${formatValue(actual)} to be ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to be ${formatValue(expected)}`);
    },

    toEqual(expected) {
      const pass = deepEqual(actual, expected);
      check('toEqual', pass, expected, `Expected ${formatValue(actual)} to equal ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to equal ${formatValue(expected)}`);
    },

    toStrictEqual(expected) {
      const pass = deepStrictEqual(actual, expected);
      check('toStrictEqual', pass, expected, `Expected ${formatValue(actual)} to strictly equal ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to strictly equal ${formatValue(expected)}`);
    },

    toBeTruthy() {
      const pass = !!actual;
      check('toBeTruthy', pass, undefined, `Expected ${formatValue(actual)} to be truthy`, `Expected ${formatValue(actual)} not to be truthy`);
    },

    toBeFalsy() {
      const pass = !actual;
      check('toBeFalsy', pass, undefined, `Expected ${formatValue(actual)} to be falsy`, `Expected ${formatValue(actual)} not to be falsy`);
    },

    toBeDefined() {
      const pass = actual !== undefined;
      check('toBeDefined', pass, undefined, `Expected value to be defined, but it was undefined`, `Expected value to be undefined, but got ${formatValue(actual)}`);
    },

    toBeUndefined() {
      const pass = actual === undefined;
      check('toBeUndefined', pass, undefined, `Expected ${formatValue(actual)} to be undefined`, `Expected value not to be undefined`);
    },

    toBeNull() {
      const pass = actual === null;
      check('toBeNull', pass, undefined, `Expected ${formatValue(actual)} to be null`, `Expected value not to be null`);
    },

    toBeNaN() {
      const pass = Number.isNaN(actual);
      check('toBeNaN', pass, undefined, `Expected ${formatValue(actual)} to be NaN`, `Expected value not to be NaN`);
    },

    toContain(expected) {
      let pass = false;
      if (typeof actual === "string" && typeof expected === "string") {
        pass = actual.includes(expected);
      } else if (Array.isArray(actual)) {
        pass = actual.includes(expected);
      }
      check('toContain', pass, expected, `Expected ${formatValue(actual)} to contain ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to contain ${formatValue(expected)}`);
    },

    toContainEqual(expected) {
      const pass = Array.isArray(actual) && actual.some((item) => deepEqual(item, expected));
      check('toContainEqual', pass, expected, `Expected ${formatValue(actual)} to contain equal ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to contain equal ${formatValue(expected)}`);
    },

    toHaveLength(expected) {
      const length = (actual as { length?: number })?.length;
      const pass = length === expected;
      check('toHaveLength', pass, expected, `Expected length ${expected}, but got ${length}`, `Expected length not to be ${expected}`);
    },

    toHaveProperty(path, value?) {
      const result = getPropertyAtPath(actual, path);
      if (arguments.length >= 2) {
        const pass = result.exists && deepEqual(result.value, value);
        check('toHaveProperty', pass, value, `Expected property ${formatValue(path)} to be ${formatValue(value)}, but got ${formatValue(result.value)}`, `Expected property ${formatValue(path)} not to be ${formatValue(value)}`);
      } else {
        check('toHaveProperty', result.exists, path, `Expected property ${formatValue(path)} to exist`, `Expected property ${formatValue(path)} not to exist`);
      }
    },

    toMatch(expected) {
      const str = String(actual);
      const pass = typeof expected === "string" ? str.includes(expected) : expected.test(str);
      check('toMatch', pass, expected, `Expected ${formatValue(actual)} to match ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to match ${formatValue(expected)}`);
    },

    toMatchObject(expected) {
      const pass = isPlainObject(actual) && matchesObjectSubset(actual, expected);
      check('toMatchObject', pass, expected, `Expected ${formatValue(actual)} to match object ${formatValue(expected)}`, `Expected ${formatValue(actual)} not to match object ${formatValue(expected)}`);
    },

    toBeGreaterThan(expected) {
      if (typeof actual !== "number") {
        onFail(`Expected a number for toBeGreaterThan but got ${typeof actual}: ${formatValue(actual)}`);
        return;
      }
      const pass = actual > expected;
      check('toBeGreaterThan', pass, expected, `Expected ${formatValue(actual)} to be greater than ${expected}`, `Expected ${formatValue(actual)} not to be greater than ${expected}`);
    },

    toBeGreaterThanOrEqual(expected) {
      if (typeof actual !== "number") {
        onFail(`Expected a number for toBeGreaterThanOrEqual but got ${typeof actual}: ${formatValue(actual)}`);
        return;
      }
      const pass = actual >= expected;
      check('toBeGreaterThanOrEqual', pass, expected, `Expected ${formatValue(actual)} to be greater than or equal to ${expected}`, `Expected ${formatValue(actual)} not to be greater than or equal to ${expected}`);
    },

    toBeLessThan(expected) {
      if (typeof actual !== "number") {
        onFail(`Expected a number for toBeLessThan but got ${typeof actual}: ${formatValue(actual)}`);
        return;
      }
      const pass = actual < expected;
      check('toBeLessThan', pass, expected, `Expected ${formatValue(actual)} to be less than ${expected}`,
        `Expected ${formatValue(actual)} not to be less than ${expected}`,
      );
    },

    toBeLessThanOrEqual(expected) {
      if (typeof actual !== "number") {
        onFail(`Expected a number for toBeLessThanOrEqual but got ${typeof actual}: ${formatValue(actual)}`);
        return;
      }
      const pass = actual <= expected;
      check('toBeLessThanOrEqual', pass, expected, `Expected ${formatValue(actual)} to be less than or equal to ${expected}`, `Expected ${formatValue(actual)} not to be less than or equal to ${expected}`);
    },

    toBeCloseTo(expected, numDigits = 2) {
      if (typeof actual !== "number") {
        onFail(`Expected a number for toBeCloseTo but got ${typeof actual}: ${formatValue(actual)}`);
        return;
      }
      const precision = Math.pow(10, -numDigits) / 2;
      const pass = Math.abs(actual - expected) < precision;
      check('toBeCloseTo', pass, expected, `Expected ${formatValue(actual)} to be close to ${expected} (precision: ${numDigits} digits)`, `Expected ${formatValue(actual)} not to be close to ${expected} (precision: ${numDigits} digits)`);
    },

    toBeInstanceOf(expected) {
      const pass = actual instanceof expected;
      check('toBeInstanceOf', pass, undefined, `Expected ${formatValue(actual)} to be instance of ${expected.name}`, `Expected ${formatValue(actual)} not to be instance of ${expected.name}`);
    },

    toThrow(expected?) {
      if (typeof actual !== "function") {
        onFail("Expected a function for toThrow()");
        return;
      }
      let threw = false;
      let thrownError: unknown;
      try {
        (actual as () => unknown)();
      } catch (e) {
        threw = true;
        thrownError = e;
      }
      // Work out the failure first, so the trace records the message the
      // matcher throws (PILOT-917) and passes only when the matcher does.
      const failure = ((): string | undefined => {
        const message = thrownError instanceof Error ? thrownError.message : String(thrownError);
        if (!negated) {
          if (!threw) return "Expected function to throw, but it did not";
          if (typeof expected === "string" && !message.includes(expected)) {
            return `Expected thrown error to include "${expected}", but got "${message}"`;
          }
          if (expected instanceof RegExp && !expected.test(message)) {
            return `Expected thrown error to match ${expected}, but got "${message}"`;
          }
          if (expected instanceof Error && message !== expected.message) {
            return `Expected thrown error message "${expected.message}", but got "${message}"`;
          }
          return undefined;
        }
        if (!threw) return undefined;
        if (expected === undefined) return `Expected function not to throw, but it threw: ${message}`;
        // .not.toThrow(expected) fails only if the thrown error matches
        const matches = typeof expected === "string" ? message.includes(expected)
          : expected instanceof RegExp ? expected.test(message)
          : expected instanceof Error ? message === expected.message
          : false;
        return matches ? `Expected function not to throw error matching ${formatValue(expected)}` : undefined;
      })();
      trace('toThrow', negated ? failure !== undefined : failure === undefined, expected, failure);
      if (failure !== undefined) onFail(failure);
    },
  };

  defineStandIns(assertions, { toPass: TO_PASS_STAND_IN });
  return assertions;
}

/** Playwright's `expect(fn).toPass()` — see not-supported.ts. */
const TO_PASS_STAND_IN = notSupportedYet(
  "expect(fn).toPass",
  "Retry a value check with expect.poll(fn).toBe(...) instead.",
);

// ─── PILOT-43: Soft assertions ───

// Kept on globalThis so that every copy of this module loaded in one process
// (the SDK from dist and from a test file's own import, or a global CLI and a
// project's own install at another version) shares one record. The errors
// stay an array under the original key, which every SDK version reads and
// writes. Older copies empty the record by assigning a new array to the key
// when the test calls their flushSoftErrors(), so the key is an accessor that
// keeps what such an assignment replaces: the runner owns every error of the
// attempt and takes them all at its end. This copy's `flushSoftErrors()` only
// reads, keeping its place under a key of its own, so a test that reads its
// failures still fails, as in Playwright.
interface SoftErrorStore {
  /** The array on the shared key, which copies push to. */
  current: Error[];
  /** Errors in arrays an older copy's flush assigned away, oldest first. */
  replaced: Error[];
  /** How many of `current` the test has already read with `flushSoftErrors()`. */
  flushed: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _G = globalThis as any;
const SOFT_ERRORS_KEY = Symbol.for('tapsmith.softErrors');
const SOFT_ERROR_STORE_KEY = Symbol.for('tapsmith.softErrorStore');

function softErrorStore(): SoftErrorStore {
  let store = _G[SOFT_ERROR_STORE_KEY] as SoftErrorStore | undefined;
  if (store) return store;
  // An older copy loaded first may already have put a plain array here.
  const existing: unknown = _G[SOFT_ERRORS_KEY];
  const created: SoftErrorStore = { current: Array.isArray(existing) ? existing : [], replaced: [], flushed: 0 };
  store = created;
  Object.defineProperty(globalThis, SOFT_ERRORS_KEY, {
    configurable: true,
    get: () => created.current,
    set: (next: unknown) => {
      created.replaced.push(...created.current);
      created.current = Array.isArray(next) ? next : [];
      created.flushed = 0;
    },
  });
  _G[SOFT_ERROR_STORE_KEY] = store;
  return store;
}
softErrorStore();

function recordSoftError(err: Error): void { softErrorStore().current.push(err); }

/**
 * Return the soft assertion failures recorded since the previous call.
 *
 * Reading them does not clear them: the test still fails at its end when any
 * soft assertion failed. Use this to inspect or log the failures mid-test.
 */
export function flushSoftErrors(): Error[] {
  const store = softErrorStore();
  const errors = store.current.slice(store.flushed);
  store.flushed = store.current.length;
  return errors;
}

/**
 * Every soft assertion failure of the attempt, clearing the record. Called by
 * the test runner at the end of each attempt; not part of the public API.
 */
export function takeSoftErrors(): Error[] {
  const store = softErrorStore();
  const errors = [...store.replaced, ...store.current];
  store.replaced = [];
  store.current = [];
  store.flushed = 0;
  return errors;
}

function createSoftLocatorAssertions(
  handle: ElementHandle,
  negated: boolean,
): TapsmithAssertions {
  const inner = createAssertions(handle, negated);
  const wrapper: TapsmithAssertions = {} as TapsmithAssertions;

  Object.defineProperty(wrapper, "not", {
    get() {
      return createSoftLocatorAssertions(handle, !negated);
    },
  });

  for (const key of Object.keys(inner) as (keyof TapsmithAssertions)[]) {
    if (key === "not") continue;
    const original = inner[key] as (...args: unknown[]) => Promise<void>;
    (wrapper as unknown as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      try {
        await original.apply(inner, args);
      } catch (err) {
        recordSoftError(err instanceof Error ? err : new Error(String(err)));
      }
    };
  }
  return wrapper;
}

function createSoftWebViewAssertions(
  locator: WebViewLocator,
  negated: boolean,
): WebViewAssertions {
  const inner = createWebViewAssertions(locator, negated);
  const wrapper: WebViewAssertions = {} as WebViewAssertions;

  Object.defineProperty(wrapper, "not", {
    get() {
      return createSoftWebViewAssertions(locator, !negated);
    },
  });

  for (const key of Object.keys(inner) as (keyof WebViewAssertions)[]) {
    if (key === "not") continue;
    const original = inner[key] as (...args: unknown[]) => Promise<void>;
    (wrapper as unknown as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      try {
        await original.apply(inner, args);
      } catch (err) {
        recordSoftError(err instanceof Error ? err : new Error(String(err)));
      }
    };
  }
  return wrapper;
}

function createSoftGenericAssertions(actual: unknown, negated: boolean): GenericAssertions {
  return createGenericAssertions(actual, negated, (message) => {
    recordSoftError(tagFailureKind(new Error(message), 'assertion'));
  });
}

// ─── PILOT-44: Poll assertions ───

/** Options for `expect.poll()`. */
export interface PollOptions {
  /** How long to keep retrying, in milliseconds. Default 5000. */
  timeout?: number;
  /** Milliseconds to wait between tries, in order; the last one repeats. Default `[100, 250, 500, 1000]`, as in Playwright. */
  intervals?: number[];
}

function createPollAssertions(
  fn: () => unknown | Promise<unknown>,
  options: PollOptions,
): GenericAssertions {
  const timeout = options.timeout ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const intervals = options.intervals ?? EXPECT_RETRY_DELAYS_MS;

  // Return a GenericAssertions where each method polls until passing
  function wrapAssertion(
    check: (value: unknown) => void,
  ): () => Promise<void> {
    return async () => {
      const deadline = Date.now() + timeout;
      let intervalIdx = 0;

      while (true) {
        try {
          const value = await fn();
          check(value);
          return; // Assertion passed
        } catch (err) {
          // The try that reached the deadline is the last one; its failure
          // is the assertion's.
          if (Date.now() >= deadline) throw err instanceof Error ? err : new Error(String(err));
          if (process.env.TAPSMITH_DEBUG) {
            console.log(`[tapsmith.poll] Intermediate error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // Never sleep past the deadline: the default schedule's 1000 ms steps
        // would otherwise end the poll up to a second after its timeout. The
        // try that wakes at the deadline is then the final one.
        const interval = intervals[Math.min(intervalIdx, intervals.length - 1)];
        intervalIdx++;
        await new Promise((r) => setTimeout(r, Math.min(interval, Math.max(0, deadline - Date.now()))));
      }
    };
  }

  const throwOnFail = (msg: string) => {
    throw tagFailureKind(new Error(msg), 'assertion');
  };

  function makeGeneric(value: unknown, neg: boolean): GenericAssertions {
    return createGenericAssertions(value, neg, throwOnFail);
  }

  // Build a set of valid method names for eager validation
  const validMethods = new Set(
    Object.keys(createGenericAssertions(null, false, () => {})).filter(
      (k) => k !== "not",
    ),
  );

  const buildProxy = (negated: boolean): GenericAssertions => {
    const handler: ProxyHandler<GenericAssertions> = {
      get(_target, prop: string) {
        if (prop === "not") return buildProxy(!negated);
        if (prop === "then") return undefined; // Support await
        if (!validMethods.has(prop)) {
          return () =>
            Promise.reject(
              new Error(
                `expect.poll(): "${prop}" is not a valid assertion method`,
              ),
            );
        }
        return (...args: unknown[]) => {
          return wrapAssertion((value) => {
            const assertions = makeGeneric(value, negated);
            (assertions[prop as keyof GenericAssertions] as (...a: unknown[]) => void)(...args);
          })();
        };
      },
    };
    return new Proxy({} as GenericAssertions, handler);
  };

  return buildProxy(false);
}

// ─── WebView Assertions (PILOT-116) ───

/**
 * Assertions on a WebView locator, from `expect(webview.locator(…))`. Each one
 * retries until it passes or its `timeout` runs out (default: the locator's
 * timeout), re-querying the DOM every time.
 */
export interface WebViewAssertions {
  /** Negate the following assertion. */
  not: WebViewAssertions;
  /** With `visible: false`, asserts the element is hidden, like toBeHidden(). */
  toBeVisible(options?: { timeout?: number; visible?: boolean }): Promise<void>;
  /** Assert the element is hidden or not in the DOM. */
  toBeHidden(options?: { timeout?: number }): Promise<void>;
  /** Assert the element is in the DOM, visible or not. */
  toExist(options?: { timeout?: number }): Promise<void>;
  /** Assert the element's text equals `expected` (a string) or matches it (a RegExp). */
  toHaveText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Assert the element's text contains `expected` (a string) or matches it (a RegExp). */
  toContainText(expected: string | RegExp, options?: { timeout?: number }): Promise<void>;
  /** Assert the element's attribute `name` equals `value`. */
  toHaveAttribute(name: string, value: string, options?: { timeout?: number }): Promise<void>;
  /** Assert an input's value equals `expected`. */
  toHaveValue(expected: string, options?: { timeout?: number }): Promise<void>;
}

/**
 * A WebView text assertion takes a string or a RegExp. An array (Playwright's
 * multi-element form, supported natively since PILOT-548) is refused at once
 * rather than compared for the whole timeout.
 */
function assertWebViewTextExpected(expected: unknown, assertion: string): asserts expected is string | RegExp {
  if (Array.isArray(expected)) {
    throw new TypeError(
      `WebView ${assertion}() does not support an array of texts yet; assert each element's text separately (e.g. with .nth(i)).`,
    );
  }
  assertTextExpected(expected, assertion);
}

function createWebViewAssertions(
  locator: WebViewLocator,
  negated: boolean,
): WebViewAssertions {
  const timeoutFor = (matcher: string, opts: unknown, extraKeys: readonly string[] = []) =>
    checkMatcherOptions(matcher, opts, extraKeys).timeout
      ?? locator._timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const poll = (check: () => Promise<boolean>, timeoutMs: number, pollNegated = false) =>
    pollUntil(check, timeoutMs, pollNegated, locator._handle._getAbortSignal());

  const fail = (message: string): never => {
    throw tagFailureKind(new Error(message), 'assertion');
  };

  const traceAssertion = async (
    name: string,
    fn: () => Promise<void>,
    expected: () => string | undefined = () => undefined,
  ): Promise<void> => {
    const traceCtx = locator._handle._traceCtx;
    if (!traceCtx) return fn();

    const stack = extractStack(new Error().stack ?? "");
    const sourceLocation = stack[0];
    const selectorStr = `css=${locator._selector}`;
    const start = Date.now();

    const { actionIndex, captures: beforeCaptures } = await traceCtx.collector.captureBeforeAction(
      traceCtx.takeScreenshot,
      traceCtx.captureHierarchy,
    );

    // Stream a "started" lifecycle signal so UI mode can render an in-flight
    // row with a spinner during the WebView assertion's poll loop.
    traceCtx.collector._emitAssertionStarted({
      assertion: (negated ? "not." : "") + name,
      selector: selectorStr,
      sourceLocation,
      stack,
      deviceId: traceCtx.deviceId,
      soft: false,
      negated,
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasScreenshotAfter: false,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
      hasHierarchyAfter: false,
    }, actionIndex);

    let passed = true;
    let error: string | undefined;
    let caughtErr: unknown;
    let failedByTimeout = false;

    // As in wrapAssertionWithTrace: estimate `attempts` from the first read.
    const pollStart = Date.now();
    traceCtx.collector.setPendingOperation((timeoutError: string) => {
      failedByTimeout = true;
      traceCtx.collector.addAssertionEvent({
        assertion: (negated ? "not." : "") + name,
        selector: selectorStr,
        passed: false,
        soft: false,
        negated,
        duration: Date.now() - start,
        attempts: estimateAttempts(Date.now() - pollStart, EXPECT_RETRY_DELAYS_MS),
        expected: expected(),
        error: timeoutError,
        sourceLocation,
        stack,
        deviceId: traceCtx.deviceId,
        hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
        hasScreenshotAfter: false,
        hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
        hasHierarchyAfter: false,
      } as Parameters<typeof traceCtx.collector.addAssertionEvent>[0], actionIndex);
    }, stack);

    try {
      await fn();
    } catch (err) {
      passed = false;
      error = err instanceof Error ? err.message : String(err);
      caughtErr = err;
    }

    traceCtx.collector.clearPendingOperation();
    if (failedByTimeout) {
      if (caughtErr !== undefined) throw caughtErr;
      return;
    }

    const duration = Date.now() - start;
    const attempts = estimateAttempts(Date.now() - pollStart, EXPECT_RETRY_DELAYS_MS);

    let bounds: { left: number; top: number; right: number; bottom: number } | undefined;
    if (passed) {
      bounds = await locator._handle._getElementBounds(locator._selector, locator._finderJs);
    }

    traceCtx.collector.addAssertionEvent({
      assertion: (negated ? "not." : "") + name,
      selector: selectorStr,
      passed,
      soft: false,
      negated,
      duration,
      attempts,
      expected: expected(),
      error,
      bounds,
      sourceLocation,
      stack,
      deviceId: traceCtx.deviceId,
      hasScreenshotBefore: !!beforeCaptures.screenshotBefore,
      hasScreenshotAfter: false,
      hasHierarchyBefore: !!beforeCaptures.hierarchyBefore,
      hasHierarchyAfter: false,
    } as Parameters<typeof traceCtx.collector.addAssertionEvent>[0], actionIndex);

    if (caughtErr !== undefined) throw caughtErr;
  };

  /**
   * Poll a value matcher with one strict, non-waiting read per tick (PILOT-227):
   * a tick resolves once — throwing on an ambiguous match — instead of calling
   * the locator's auto-waiting reader, which would block a whole tick for the
   * locator timeout and ignore the assertion's own `timeout`.
   *
   * The element must exist in both polarities, as in Playwright (PILOT-1198):
   * a tick that matched nothing, or whose read failed (a transport hiccup,
   * retried), answers `negated`, the one value that never settles the poll —
   * so `.not.toHaveText("x")` on a missing element fails instead of passing.
   * A strict violation is an error, not a "keep polling" state.
   */
  const pollValue = async (
    timeout: number,
    valueJs: string,
    test: (value: unknown) => boolean,
  ): Promise<{ result: boolean; last: "found" | "missing" | Error }> => {
    let last: "found" | "missing" | Error = "missing";
    const result = await poll(
      async () => {
        try {
          const tick = await locator._handle._valueTickLocator(locator, valueJs);
          if (!tick.found) {
            last = "missing";
            return negated;
          }
          last = "found";
          return test(tick.value);
        } catch (err) {
          if (isStrictModeViolation(err)) throw err;
          last = err instanceof Error ? err : new Error(String(err));
          return negated;
        }
      },
      timeout,
      negated,
    );
    return { result, last };
  };

  /** Fail a value matcher: `got` describes what the last found tick read. */
  const failValue = (expectation: string, last: "found" | "missing" | Error, got: string): never => {
    const reason = last === "missing"
      ? "but no element matched"
      : last instanceof Error
        ? `but the element could not be read (${last.message})`
        : `but got ${got}`;
    return fail(`Expected "${locator._selector}" ${negated ? 'not ' : ''}${expectation}, ${reason}`);
  };

  /** toBeHidden(), and toBeVisible({ visible: false }) with `via` naming it. */
  const expectHidden = async (timeout: number, via = ""): Promise<void> => {
    const result = await poll(
      // Absence check — non-strict, hidden means EVERY match is hidden.
      async () => (await locator._handle._assertionTickLocator(locator, false)).allHidden,
      timeout,
      negated,
    );
    if (result === negated) {
      fail(
        `Expected "${locator._selector}" ${negated ? 'not ' : ''}to be hidden in WebView${via}`,
      );
    }
  };

  return {
    get not(): WebViewAssertions {
      return createWebViewAssertions(locator, !negated);
    },

    async toBeVisible(options) {
      let expected: string | undefined;
      return traceAssertion('toBeVisible', async () => {
        const timeout = timeoutFor("toBeVisible", options, ["visible"]);
        // `visible: false` is toBeHidden(), `.not` included (Playwright).
        if (!visibleOption(options)) {
          expected = visibleFalseExpected(negated);
          return expectHidden(timeout, VISIBLE_FALSE_SUFFIX);
        }
        const result = await poll(
          // Negated form is an absence check — evaluate over all matches
          // (strict mode, PILOT-227). A strict violation propagates out of
          // the poll loop immediately.
          async () => (await locator._handle._assertionTickLocator(locator, !negated)).anyVisible,
          timeout,
          negated,
        );
        if (result === negated) {
          fail(
            `Expected "${locator._selector}" ${negated ? 'not ' : ''}to be visible in WebView`,
          );
        }
      }, () => expected);
    },

    async toBeHidden(options) {
      return traceAssertion('toBeHidden', () => expectHidden(timeoutFor("toBeHidden", options)));
    },

    async toExist(options) {
      return traceAssertion('toExist', async () => {
        const timeout = timeoutFor("toExist", options);
        const result = await poll(
          // Negated form is an absence check — evaluate over all matches
          // (strict mode, PILOT-227).
          async () => (await locator._handle._assertionTickLocator(locator, !negated)).exists,
          timeout,
          negated,
        );
        if (result === negated) {
          fail(
            `Expected "${locator._selector}" ${negated ? 'not ' : ''}to exist in WebView`,
          );
        }
      });
    },

    async toHaveText(expected, options) {
      return traceAssertion('toHaveText', async () => {
        assertWebViewTextExpected(expected, 'toHaveText');
        const timeout = timeoutFor("toHaveText", options);
        let lastText = '';
        const { result, last } = await pollValue(timeout, 'el.textContent', (value) => {
          lastText = (value as string) ?? '';
          return matchesExact(lastText, expected);
        });
        if (result === negated) {
          failValue(
            `to have text ${typeof expected === 'string' ? `"${expected}"` : String(expected)}`,
            last,
            `"${lastText}"`,
          );
        }
      });
    },

    async toContainText(expected, options) {
      return traceAssertion('toContainText', async () => {
        assertWebViewTextExpected(expected, 'toContainText');
        const timeout = timeoutFor("toContainText", options);
        let lastText = '';
        const { result, last } = await pollValue(timeout, 'el.textContent', (value) => {
          lastText = (value as string) ?? '';
          return matchesStringOrRegExp(lastText, expected);
        });
        if (result === negated) {
          failValue(`to contain text "${expected}"`, last, `"${lastText}"`);
        }
      });
    },

    async toHaveAttribute(name, value, options) {
      return traceAssertion('toHaveAttribute', async () => {
        const timeout = timeoutFor("toHaveAttribute", options);
        let lastValue: string | null = null;
        const { result, last } = await pollValue(timeout, `el.getAttribute(${JSON.stringify(name)})`, (v) => {
          lastValue = (v as string | null) ?? null;
          return lastValue === value;
        });
        if (result === negated) {
          failValue(`to have attribute "${name}" = "${value}"`, last, `"${lastValue}"`);
        }
      });
    },

    async toHaveValue(expected, options) {
      return traceAssertion('toHaveValue', async () => {
        const timeout = timeoutFor("toHaveValue", options);
        let lastValue = '';
        const { result, last } = await pollValue(timeout, 'el.value', (v) => {
          lastValue = (v as string) ?? '';
          return lastValue === expected;
        });
        if (result === negated) {
          failValue(`to have value "${expected}"`, last, `"${lastValue}"`);
        }
      });
    },
  };
}

// ─── Main expect function ───

function isElementHandle(value: unknown): value is ElementHandle {
  if (value instanceof ElementHandle) return true;
  return value != null && typeof value === 'object' && ELEMENT_HANDLE_BRAND in value;
}

function isWebViewLocator(value: unknown): value is WebViewLocator {
  if (value instanceof WebViewLocator) return true;
  return value != null && typeof value === 'object' && WEBVIEW_LOCATOR_BRAND in value;
}

/**
 * Assertions on a native locator. They auto-wait: each retries until it
 * passes or its timeout runs out (default: the device timeout).
 */
export function expect(handle: ElementHandle): TapsmithAssertions;
/** Assertions on a WebView locator. They auto-wait, as native ones do. */
export function expect(locator: WebViewLocator): WebViewAssertions;
/** Assertions on a plain value. They check once; `expect.poll()` retries. */
export function expect(value: unknown): GenericAssertions;
export function expect(value: unknown): TapsmithAssertions | WebViewAssertions | GenericAssertions {
  if (isElementHandle(value)) {
    return createAssertions(value, false);
  }
  if (isWebViewLocator(value)) {
    return createWebViewAssertions(value, false);
  }
  return createGenericAssertions(value, false, (msg) => {
    throw tagFailureKind(new Error(msg), 'assertion');
  });
}

/**
 * Soft assertions that record failures but don't stop test execution (PILOT-43).
 */
expect.soft = function soft(value: unknown): TapsmithAssertions | WebViewAssertions | GenericAssertions {
  if (isElementHandle(value)) {
    return createSoftLocatorAssertions(value, false);
  }
  if (isWebViewLocator(value)) {
    return createSoftWebViewAssertions(value, false);
  }
  return createSoftGenericAssertions(value, false);
} as {
  (value: ElementHandle): TapsmithAssertions;
  (value: WebViewLocator): WebViewAssertions;
  (value: unknown): GenericAssertions;
};

/**
 * Poll an async function until the assertion passes or times out (PILOT-44).
 */
expect.poll = function expectPoll(
  fn: () => unknown | Promise<unknown>,
  options?: PollOptions,
): GenericAssertions {
  return createPollAssertions(fn, options ?? {});
};

// Playwright `expect.*` APIs Tapsmith doesn't have yet — see not-supported.ts.
defineStandIns(expect, {
  configure: notSupportedYet(
    "expect.configure",
    "Pass { timeout } to an assertion, or set timeout in tapsmith.config.ts or with test.use({ timeout }).",
  ),
  extend: notSupportedYet("expect.extend"),
});
