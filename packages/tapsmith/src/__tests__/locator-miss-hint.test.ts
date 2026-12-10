/**
 * PILOT-849: a locator miss lists the locators that do match the same words
 * on screen (asked of the device agent), and points at UI mode's picker and
 * the MCP tapsmith_test_locator tool.
 */
import { describe, it, expect as vitestExpect, vi } from "vitest";
import { expect as tapsmithExpect } from "../expect.js";
import { Device } from "../device.js";
import { ANDROID_HEADER_TITLE_HINT, LOCATOR_PICKER_HINT, nearMissHint, nearMissProbes, systemAlertApostropheNote, watchForDevScreens } from "../locator-miss-hint.js";
import { _contentDesc, _hint, _label, _role, _text, _textContains, _testId, formatSelector, withParent } from "../selectors.js";
import type { ElementHandle } from "../element-handle.js";
import type { ElementInfo, EvaluateSelectorsResponse, GetSystemAlertResponse, TapsmithGrpcClient } from "../grpc-client.js";
import type { Selector } from "../selectors.js";

function element(id: string, text: string, top = 0): ElementInfo {
  return {
    elementId: id, className: "android.widget.TextView", text, contentDescription: "", resourceId: "",
    enabled: true, visible: true, clickable: false, focusable: false, scrollable: false, hint: "",
    checked: false, selected: false, focused: false, role: "text", viewportRatio: 1,
    bounds: { left: 0, top, right: 300, bottom: top + 50 },
  } as ElementInfo;
}

/** A client whose finds miss, and whose evaluateSelectors answers per probe from `answer`. */
function missingClient(answer?: (s: Selector) => ElementInfo[]) {
  const evaluateSelectors = vi.fn(async (selectors: Selector[]): Promise<EvaluateSelectorsResponse> => ({
    requestId: "e",
    results: selectors.map((s) => ({ elements: answer ? answer(s) : [], errorMessage: "" })),
    errorMessage: "",
  }));
  const client = {
    findElement: vi.fn(async () => ({ requestId: "1", found: false, errorMessage: "" })),
    findElements: vi.fn(async () => ({ requestId: "1", elements: [] as ElementInfo[], errorMessage: "" })),
    evaluateSelectors,
  } as unknown as TapsmithGrpcClient;
  return { client, evaluateSelectors };
}

const err = (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
const codes = (s: Selector) => nearMissProbes(s).map((p) => formatSelector(p.selector));

describe("nearMissProbes()", () => {
  it("checks a named role's words under the other getters, then the role alone", () => {
    vitestExpect(codes(_role("button", { name: "Sign in" }))).toEqual([
      'getByText("Sign in")', 'getByLabel("Sign in")', 'getByPlaceholder("Sign in")', 'getByDescription("Sign in")',
      'getByRole("tab", { name: "Sign in" })', 'getByRole("button")',
    ]);
  });

  it("loosens an exact or state-filtered role name first", () => {
    vitestExpect(codes(_role("button", { name: "Sign in", exact: true }))[0]).toBe('getByRole("button", { name: "Sign in" })');
    vitestExpect(codes(_role("checkbox", { name: "Terms", checked: true }))[0]).toBe('getByRole("checkbox", { name: "Terms" })');
  });

  it("checks an exact text as a substring first, and each word getter under the others", () => {
    vitestExpect(codes(_text("Welcome"))).toEqual([
      'getByText("Welcome")', 'getByRole("textfield", { name: "Welcome", exact: true })', 'getByRole("textfield")', 'getByRole("searchfield")', 'getByLabel("Welcome")', 'getByPlaceholder("Welcome")', 'getByDescription("Welcome")',
      'getByRole("tab", { name: "Welcome" })',
    ]);
    vitestExpect(codes(_hint("Email"))).toEqual(['getByText("Email")', 'getByLabel("Email")', 'getByDescription("Email")']);
    vitestExpect(codes(_label("Email"))).toEqual([
      'getByText("Email")', 'getByPlaceholder("Email")', 'getByDescription("Email")', 'getByRole("tab", { name: "Email" })',
    ]);
    vitestExpect(codes(_contentDesc("Close"))).toEqual([
      'getByText("Close")', 'getByLabel("Close")', 'getByPlaceholder("Close")', 'getByRole("tab", { name: "Close" })',
    ]);
    vitestExpect(codes(_textContains("Hi"))).toEqual([
      'getByRole("textfield", { name: "Hi", exact: true })', 'getByRole("textfield")', 'getByRole("searchfield")', 'getByLabel("Hi")', 'getByPlaceholder("Hi")', 'getByDescription("Hi")', 'getByRole("tab", { name: "Hi" })',
    ]);
  });

  it("also checks words ending in punctuation without it, as text and description (PILOT-880)", () => {
    // On iOS a React Native link labelled "Forgot password" hides its "Forgot password?" text.
    vitestExpect(codes(_textContains("Forgot password?"))).toEqual([
      'getByRole("textfield", { name: "Forgot password?", exact: true })', 'getByRole("textfield")', 'getByRole("searchfield")', 'getByLabel("Forgot password?")', 'getByPlaceholder("Forgot password?")', 'getByDescription("Forgot password?")',
      'getByText("Forgot password")', 'getByDescription("Forgot password")', 'getByRole("tab", { name: "Forgot password?" })',
    ]);
    vitestExpect(codes(_text("Done!")).slice(-3, -1)).toEqual(['getByText("Done")', 'getByDescription("Done")']);
    vitestExpect(codes(_textContains("Forgot password? ")).slice(-3, -1)).toEqual([
      'getByText("Forgot password")', 'getByDescription("Forgot password")',
    ]);
    vitestExpect(codes(_role("link", { name: "Help?" })).slice(-4)).toEqual([
      'getByText("Help")', 'getByDescription("Help")', 'getByRole("tab", { name: "Help?" })', 'getByRole("link")',
    ]);
    // Punctuation alone, or none, adds nothing.
    vitestExpect(codes(_textContains("?"))).toEqual([
      'getByRole("textfield", { name: "?", exact: true })', 'getByRole("textfield")', 'getByRole("searchfield")', 'getByLabel("?")', 'getByPlaceholder("?")', 'getByDescription("?")', 'getByRole("tab", { name: "?" })',
    ]);
    vitestExpect(codes(_textContains("Hi")).length).toBe(7);
  });

  it("checks a text's words as a text field's typed value, which getByText doesn't read (PILOT-1404)", () => {
    const field = 'getByRole("textfield", { name: "old@value.com", exact: true })';
    vitestExpect(codes(_text("old@value.com"))).toContain(field);
    vitestExpect(codes(_textContains("old@value.com"))).toContain(field);
    // Not for the getters that never read a field's text.
    for (const s of [_label("old@value.com"), _hint("old@value.com"), _contentDesc("old@value.com"), _role("button", { name: "old@value.com" })]) {
      vitestExpect(codes(s).join()).not.toContain('getByRole("textfield"');
    }
  });

  it("checks a text's words as an iOS text field's typed value, by each text input role (PILOT-1417)", () => {
    for (const s of [_text("Alpha"), _textContains("Alpha")]) {
      vitestExpect(codes(s)).toEqual(vitestExpect.arrayContaining(['getByRole("textfield")', 'getByRole("searchfield")']));
    }
    for (const s of [_label("Alpha"), _hint("Alpha"), _contentDesc("Alpha"), _role("button", { name: "Alpha" })]) {
      vitestExpect(codes(s).join()).not.toContain('getByRole("searchfield"');
    }
  });

  it("checks the words as a tab's name for a description, a text, a label or another role's name", () => {
    // A Flutter NavigationRail destination: its description is "Contact\nTab 2 of 3", and it is a tab named "Contact".
    vitestExpect(codes(_contentDesc("Contact")).at(-1)).toBe('getByRole("tab", { name: "Contact" })');
    vitestExpect(codes(_text("Contact")).at(-1)).toBe('getByRole("tab", { name: "Contact" })');
    vitestExpect(codes(_textContains("Contact")).at(-1)).toBe('getByRole("tab", { name: "Contact" })');
    vitestExpect(codes(_label("Contact")).at(-1)).toBe('getByRole("tab", { name: "Contact" })');
    vitestExpect(codes(_role("button", { name: "Contact" })).slice(-2)).toEqual([
      'getByRole("tab", { name: "Contact" })', 'getByRole("button")',
    ]);
    // Not for a tab query, nor for a placeholder, which only a text field has.
    vitestExpect(codes(_role("tab", { name: "Contact" })).join()).not.toContain('getByRole("tab", { name');
    vitestExpect(codes(_hint("Email")).join()).not.toContain("getByRole");
  });

  it("checks nothing for a scoped selector, an id, or a RegExp text, and only the role for a RegExp name", () => {
    vitestExpect(codes(withParent(_text("Row"), _role("list")))).toEqual([]);
    vitestExpect(codes(_testId("submit"))).toEqual([]);
    vitestExpect(codes(_textContains(/sign/i))).toEqual([]);
    vitestExpect(codes(_role("button", { name: /sign/i }))).toEqual(['getByRole("button")']);
    // An unnamed role has nothing to loosen and no words to check.
    vitestExpect(codes(_role("button"))).toEqual([]);
  });
});

describe("a not-found error lists the near misses the agent finds", () => {
  it("in an action, in place of the off-screen hint and with the picker last", async () => {
    // The words are on screen under another locator, so scrolling is not the fix.
    const { client } = missingClient((s) => (s.kind.type === "textContains" ? [element("t", "Sign in")] : []));
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(d.getByRole("button", { name: "Sign in" }).tap());
    vitestExpect(message).toBe(
      'Element getByRole("button", { name: "Sign in" }) was not found after waiting 50ms. ' +
        'Nothing matches it, but on screen now this locator matches: getByText("Sign in") (1 element). ' +
        LOCATOR_PICKER_HINT,
    );
  });

  describe("the off-screen hint of an action", () => {
    const offScreen = "It may be off-screen in a scrollable list: tap() does not scroll, so scroll it into view first with " +
      'await locator.scrollIntoView() (scrollIntoView({ direction: "up" }) for one above the screen), then tap() it. ';
    const tapError = (client: TapsmithGrpcClient, locate: (d: Device) => ElementHandle) =>
      err(locate(new Device(client, { platform: "android", timeout: 50 })).tap());

    it("is kept when nothing near matches", async () => {
      const { client } = missingClient(() => []);
      vitestExpect(await tapError(client, (d) => d.getByText("Delete", { exact: true }))).toBe(
        'Element getByText("Delete", { exact: true }) was not found after waiting 50ms. ' + offScreen + LOCATOR_PICKER_HINT,
      );
    });

    it("is kept when a hit only contains the words: the one asked for may be below the fold", async () => {
      const { client } = missingClient((s) => (s.kind.type === "textContains" ? [element("h", "Delete all")] : []));
      vitestExpect(await tapError(client, (d) => d.getByText("Delete", { exact: true }))).toBe(
        'Element getByText("Delete", { exact: true }) was not found after waiting 50ms. ' +
          'Nothing matches it, but on screen now this locator matches: getByText("Delete") (1 element). ' +
          offScreen + LOCATOR_PICKER_HINT,
      );
    });

    it("is dropped when a hit shows the words in another case, as Android draws a dialog button", async () => {
      const { client } = missingClient((s) => (s.kind.type === "textContains" ? [element("b", "YES,  DELETE")] : []));
      vitestExpect(await tapError(client, (d) => d.getByText("Yes, delete", { exact: true }))).toBe(
        'Element getByText("Yes, delete", { exact: true }) was not found after waiting 50ms. ' +
          'Nothing matches it, but on screen now this locator matches: getByText("Yes, delete") (1 element). ' +
          LOCATOR_PICKER_HINT,
      );
    });

    it("is dropped when a hit's description is the words, without trailing punctuation too", async () => {
      const hit = { ...element("d", ""), contentDescription: "Forgot password" };
      const { client } = missingClient((s) => (s.kind.type === "contentDesc" ? [hit] : []));
      vitestExpect(await tapError(client, (d) => d.getByText("Forgot password?"))).not.toContain("off-screen");
    });

    it("is dropped when a hit's placeholder is the words", async () => {
      const hit = { ...element("f", ""), hint: "Email" };
      const { client } = missingClient((s) => (s.kind.type === "hint" ? [hit] : []));
      vitestExpect(await tapError(client, (d) => d.getByText("Email"))).not.toContain("off-screen");
    });

    it("is dropped when a hit is a Flutter tab labelled with the words", async () => {
      const hit = { ...element("t", ""), contentDescription: "Contact\nTab 2 of 3" };
      const { client } = missingClient((s) => (s.kind.type === "role" && s.kind.value.role === "tab" ? [hit] : []));
      vitestExpect(await tapError(client, (d) => d.getByText("Contact"))).not.toContain("off-screen");
    });

    it("is kept when the words are only a text field's typed value: the result may be below the fold", async () => {
      // Android answers getByPlaceholder() with a field whose text is the words, so two probes return it.
      const field = { ...element("f", "Apollo 11"), className: "android.widget.EditText", role: "textfield", hint: "Search" };
      const { client } = missingClient((s) =>
        s.kind.type === "hint" || (s.kind.type === "role" && s.kind.value.role === "textfield") ? [field] : []);
      vitestExpect(await tapError(client, (d) => d.getByText("Apollo 11", { exact: true }))).toContain(offScreen);
      vitestExpect(await tapError(client, (d) => d.getByRole("button", { name: "Apollo 11" }))).toContain(offScreen);
      const iosField = { ...field, className: "XCUIElementTypeTextField" };
      const ios = missingClient((s) => (s.kind.type === "role" && s.kind.value.role === "textfield" ? [iosField] : []));
      vitestExpect(await tapError(ios.client, (d) => d.getByText("Apollo 11", { exact: true }))).toContain(offScreen);
    });

    it("is kept when the words are only on an off-screen element, which scrolling would bring up", async () => {
      // Both agents can list an element scrolled out of view, as not visible.
      const offScreenHit = { ...element("t", "Delete"), visible: false };
      const hits = (found: ElementInfo[]) =>
        missingClient((s) => (s.kind.type === "textContains" ? found : [])).client;
      const locate = (d: Device) => d.getByRole("button", { name: "Delete" });
      vitestExpect(await tapError(hits([offScreenHit]), locate)).toContain(offScreen);
      vitestExpect(await tapError(hits([offScreenHit, element("v", "DELETE")]), locate)).not.toContain("off-screen");
    });

    it("is kept when only the role matches, under other names", async () => {
      const { client } = missingClient((s) =>
        s.kind.type === "role" && s.kind.value.role === "button" ? [element("a", "Log in")] : []);
      vitestExpect(await tapError(client, (d) => d.getByRole("button", { name: "Sign in" }))).toBe(
        'Element getByRole("button", { name: "Sign in" }) was not found after waiting 50ms. ' +
          'getByRole("button") matches 1 element on screen now, none named "Sign in". ' + offScreen + LOCATOR_PICKER_HINT,
      );
    });
  });

  it("lists up to three, with their counts, in recommendation order", async () => {
    const { client } = missingClient((s) => {
      if (s.kind.type === "role") return [];
      return s.kind.type === "label" ? [element("a", "x"), element("b", "x", 100)] : [element("c", "x")];
    });
    const d = new Device(client, { platform: "ios", timeout: 50 });
    const message = await err(tapsmithExpect(d.getByRole("button", { name: "Go" })).toBeVisible({ timeout: 50 }));
    vitestExpect(message).toContain(
      'to be visible, but it was not. Nothing matches it, but on screen now these locators match: ' +
        'getByText("Go") (1 element), getByLabel("Go") (2 elements), getByPlaceholder("Go") (1 element). ' +
        LOCATOR_PICKER_HINT,
    );
  });

  it("says the role exists under other names when only the role matches", async () => {
    const { client } = missingClient((s) =>
      s.kind.type === "role" && s.kind.value.role === "button" ? [element("a", "Log in"), element("b", "Help", 100)] : []);
    const d = new Device(client, { platform: "android", timeout: 50 });
    vitestExpect(await err(d.getByRole("button", { name: "Sign in" }).find())).toBe(
      'Element getByRole("button", { name: "Sign in" }) was not found after waiting 50ms. ' +
        'getByRole("button") matches 2 elements on screen now, none named "Sign in". ' + LOCATOR_PICKER_HINT,
    );
  });

  it("in toExist, toHaveCount and waitFor failures", async () => {
    const { client } = missingClient((s) => (s.kind.type === "label" ? [element("l", "Email")] : []));
    const d = new Device(client, { platform: "ios", timeout: 50 });
    const near = 'Nothing matches it, but on screen now this locator matches: getByLabel("Email") (1 element).';
    vitestExpect(await err(tapsmithExpect(d.getByPlaceholder("Email")).toExist({ timeout: 50 }))).toContain(near);
    vitestExpect(await err(tapsmithExpect(d.getByPlaceholder("Email")).toHaveCount(1, { timeout: 50 }))).toContain(near);
    vitestExpect(await err(d.getByPlaceholder("Email").waitFor({ timeout: 50 }))).toContain(near);
  });

  it("names the description that fits a label without the text's \"?\" (PILOT-880)", async () => {
    const { client } = missingClient((s) =>
      (s.kind.type === "contentDesc" || s.kind.type === "textContains") && s.kind.value === "Forgot password"
        ? [element("l", "Forgot password")]
        : []);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Forgot password?", { exact: true }).tap())).toContain(
      'Nothing matches it, but on screen now these locators match: ' +
        'getByText("Forgot password") (1 element), getByDescription("Forgot password") (1 element).',
    );
  });

  it("names an iOS text field holding the words by its own name, and points at toHaveValue() (PILOT-1417)", async () => {
    const field = (id: string, cls: string, text: string, extra: Partial<ElementInfo> = {}): ElementInfo =>
      ({ ...element(id, text), className: cls, role: "textfield", ...extra });
    const { client } = missingClient((s) => {
      if (s.kind.type !== "role" || s.kind.value.name) return [];
      if (s.kind.value.role === "searchfield") return [field("s", "XCUIElementTypeSearchField", "Alpha", { hint: "Search items..." })];
      // Another field, holding another value, and an Android field that a role name already covers.
      return [field("o", "XCUIElementTypeTextField", "Beta", { contentDescription: "Email" }), field("a", "android.widget.EditText", "Alpha")];
    });
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Alpha", { exact: true }).find())).toBe(
      'Element getByText("Alpha", { exact: true }) was not found after waiting 50ms. ' +
        'Nothing matches it, but on screen now this locator matches: ' +
        'getByRole("searchfield", { name: "Search items...", exact: true }) (1 element with the value "Alpha"). ' +
        "A text field's typed value is not text to getByText(): assert it with toHaveValue(). " + LOCATOR_PICKER_HINT,
    );
  });

  it("points at toHaveValue() only for a field holding the words, not one named by them", async () => {
    // An empty field labelled "Email": getByRole's name matches the label.
    const named = { ...element("f", ""), className: "android.widget.EditText", role: "textfield", contentDescription: "Email" };
    const { client } = missingClient((s) =>
      s.kind.type === "role" && s.kind.value.role === "textfield" && s.kind.value.name === "Email" ? [named] : []);
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(d.getByText("Email").find());
    vitestExpect(message).toContain('this locator matches: getByRole("textfield", { name: "Email", exact: true }) (1 element).');
    vitestExpect(message).not.toContain("toHaveValue");
    // The same field holding the words is told to assert its value.
    const typed = { ...named, contentDescription: "", text: "Email" };
    const holding = missingClient((s) =>
      s.kind.type === "role" && s.kind.value.role === "textfield" && s.kind.value.name === "Email" ? [typed] : []);
    vitestExpect(await err(new Device(holding.client, { platform: "android", timeout: 50 }).getByText("Email").find()))
      .toContain("assert it with toHaveValue().");
  });

  it("lists an unnamed iOS field by its role alone, and compares the value whitespace-normalized", async () => {
    const { client } = missingClient((s) =>
      s.kind.type === "role" && !s.kind.value.name && s.kind.value.role === "textfield"
        ? [{ ...element("f", "Apollo\u00a011"), className: "XCUIElementTypeTextField", role: "textfield" }]
        : []);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Apollo 11").find())).toContain(
      'this locator matches: getByRole("textfield") (1 element with the value "Apollo 11").',
    );
  });

  it("doesn't count a read-only iOS text view holding the words as a field", async () => {
    const { client } = missingClient((s) =>
      s.kind.type === "role" && !s.kind.value.name && s.kind.value.role === "textfield"
        ? [{ ...element("v", "Terms"), className: "XCUIElementTypeTextView", role: "" }]
        : []);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Terms", { exact: true }).find())).not.toContain('getByRole("textfield")');
  });

  it("only the picker when nothing near matches", async () => {
    const { client } = missingClient();
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Nope", { exact: true }).find())).toBe(
      `Element getByText("Nope", { exact: true }) was not found after waiting 50ms. ${LOCATOR_PICKER_HINT}`,
    );
  });

  it("does not ask for a modified or scoped locator, but still points at the picker", async () => {
    const { client, evaluateSelectors } = missingClient(() => [element("x", "Row")]);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    for (const handle of [d.getByText("Row").first(), d.getByRole("list").getByText("Row"), d.getByText("Row").filter({ hasText: "R" })]) {
      vitestExpect(await err(handle.find())).toContain(LOCATOR_PICKER_HINT);
    }
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });

  it("says nothing more after a positional miss: the locator did match", async () => {
    const rows = [element("a", "Row 1"), element("b", "Row 2", 100)];
    const { client, evaluateSelectors } = missingClient();
    (client.findElements as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ requestId: "1", elements: rows, errorMessage: "" }));
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(d.getByText("Row").nth(5).find());
    vitestExpect(message).not.toContain(LOCATOR_PICKER_HINT);
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });

  it("says nothing more after an out-of-range nth() in assertions and waitFor either", async () => {
    const rows = [element("a", "Row 1"), element("b", "Row 2", 100)];
    const { client, evaluateSelectors } = missingClient();
    (client.findElements as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ requestId: "1", elements: rows, errorMessage: "" }));
    const d = new Device(client, { platform: "android", timeout: 50 });
    const row = () => d.getByText("Row").nth(5);
    // One at a time: each is started only when it is awaited, so none rejects unobserved.
    for (const failure of [
      () => tapsmithExpect(row()).toBeVisible({ timeout: 50 }),
      () => tapsmithExpect(row()).toExist({ timeout: 50 }),
      () => tapsmithExpect(row()).toHaveCount(1, { timeout: 50 }),
      () => row().waitFor({ timeout: 50 }),
    ]) {
      const message = await err(failure());
      vitestExpect(message).not.toBe("");
      vitestExpect(message).not.toContain(LOCATOR_PICKER_HINT);
    }
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });

  it("keeps a no-wait read to one read: no near-miss check, the picker only", async () => {
    const { client, evaluateSelectors } = missingClient(() => [element("x", "Allow")]);
    // A device timeout of 0 is the explicit no-wait mode (an action's
    // { timeout: 0 } is refused).
    const d = new Device(client, { platform: "ios", timeout: 0 });
    vitestExpect(await err(d.getByText("Allow", { exact: true }).find())).toBe(
      `Element not found: getByText("Allow", { exact: true }). ${LOCATOR_PICKER_HINT}`,
    );
    vitestExpect(await err(tapsmithExpect(d.getByText("Allow", { exact: true })).toBeVisible({ timeout: 0 })))
      .toContain(`but it was not. ${LOCATOR_PICKER_HINT}`);
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });

  it("checks for near misses no longer than the locator waited", async () => {
    const never = vi.fn(() => new Promise<EvaluateSelectorsResponse>(() => {}));
    const client = {
      findElement: vi.fn(async () => ({ requestId: "1", found: false, errorMessage: "" })),
      findElements: vi.fn(async () => ({ requestId: "1", elements: [] as ElementInfo[], errorMessage: "" })),
      evaluateSelectors: never,
    } as unknown as TapsmithGrpcClient;
    const d = new Device(client, { platform: "android", timeout: 50 });
    const started = Date.now();
    vitestExpect(await err(d.getByText("Gone").waitFor({ timeout: 50 }))).toContain(LOCATOR_PICKER_HINT);
    vitestExpect(never).toHaveBeenCalledTimes(1);
    // 50 ms of waiting, then at most 50 ms of checking — far below the 2 s cap.
    vitestExpect(Date.now() - started).toBeLessThan(1000);
  });

  it("not for a negated assertion that fails", async () => {
    const { client, evaluateSelectors } = missingClient();
    (client.findElements as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ requestId: "1", elements: [element("a", "Hi")], errorMessage: "" }));
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(tapsmithExpect(d.getByText("Hi")).not.toBeVisible({ timeout: 50 }));
    vitestExpect(message).not.toContain(LOCATOR_PICKER_HINT);
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });
});

describe("a heading miss on Android explains native header titles (PILOT-1549)", () => {
  // The title a React Navigation / expo-router native stack shows in its
  // Android Toolbar is a plain TextView, while iOS reports a navigation bar's
  // title as a heading: the same getByRole("heading") passes on iOS only.
  const textOnly = (s: Selector) => (s.kind.type === "textContains" ? [element("t", "Fruit details")] : []);

  it("says why, and that getByText() finds the title on both platforms", async () => {
    const { client } = missingClient(textOnly);
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(tapsmithExpect(d.getByRole("heading", { name: "Fruit details" })).toBeVisible({ timeout: 50 }));
    vitestExpect(message).toContain(
      'Nothing matches it, but on screen now this locator matches: getByText("Fruit details") (1 element). ' +
        ANDROID_HEADER_TITLE_HINT.trim() + " " + LOCATOR_PICKER_HINT,
    );
  });

  it("for React Native's \"header\" spelling too, in actions and waitFor", async () => {
    const { client } = missingClient(textOnly);
    const d = new Device(client, { platform: "android", timeout: 50 });
    vitestExpect(await err(d.getByRole("header", { name: "Fruit details", exact: true }).tap())).toContain(ANDROID_HEADER_TITLE_HINT.trim());
    vitestExpect(await err(d.getByRole("Heading", { name: "fruit details" }).waitFor({ timeout: 50 }))).toContain(ANDROID_HEADER_TITLE_HINT.trim());
  });

  it("when a tab elsewhere on screen has the title's name (a tab holding the stack)", async () => {
    // The tab bar's "Fruits" item and its label sit at the bottom; the
    // header's "Fruits" title is plain text at the top.
    const tabItem = { ...element("tab", "", 2000), role: "tab", contentDescription: "Fruits" };
    const tabLabel = element("tabLabel", "Fruits", 2000);
    const title = element("title", "Fruits", 0);
    const { client } = missingClient((s) => {
      if (s.kind.type === "textContains") return [title, tabLabel];
      return s.kind.type === "role" && s.kind.value.role === "tab" ? [tabItem] : [];
    });
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(tapsmithExpect(d.getByRole("heading", { name: "Fruits" })).toBeVisible({ timeout: 50 }));
    vitestExpect(message).toContain('getByRole("tab", { name: "Fruits" }) (1 element).');
    vitestExpect(message).toContain(ANDROID_HEADER_TITLE_HINT.trim());
  });

  it("not when the element is a heading the query missed by exact or a state filter", async () => {
    // The RN header is a <View accessibilityRole="header"> named by the Text
    // inside it: the loosened role query finds the View, and the
    // case-insensitive text probe finds the plain TextView within it.
    const header = { ...element("h", ""), role: "heading", bounds: { left: 0, top: 0, right: 400, bottom: 120 } };
    const text = { ...element("c", "Fruit details", 20), role: "text" };
    const { client } = missingClient((s) => {
      if (s.kind.type === "textContains") return [text];
      return s.kind.type === "role" && s.kind.value.role === "heading" && s.kind.value.name ? [header] : [];
    });
    const d = new Device(client, { platform: "android", timeout: 50 });
    for (const [locator, loosened] of [
      [d.getByRole("heading", { name: "fruit details", exact: true }), 'getByRole("heading", { name: "fruit details" }) (1 element)'],
      [d.getByRole("heading", { name: "Fruit details", selected: true }), 'getByRole("heading", { name: "Fruit details" }) (1 element)'],
    ] as const) {
      const message = await err(locator.find());
      vitestExpect(message).toContain(loosened);
      vitestExpect(message).not.toContain("native header");
    }
  });

  it("not on iOS, for another role, without a getByText() match, or for one that isn't on screen", async () => {
    const ios = missingClient(textOnly);
    vitestExpect(await err(new Device(ios.client, { platform: "ios", timeout: 50 }).getByRole("heading", { name: "Fruit details" }).find()))
      .not.toContain("native header");
    const android = () => new Device(missingClient(textOnly).client, { platform: "android", timeout: 50 });
    vitestExpect(await err(android().getByRole("button", { name: "Fruit details" }).find())).not.toContain("native header");
    const described = missingClient((s) => (s.kind.type === "contentDesc" ? [{ ...element("d", ""), contentDescription: "Fruit details" }] : []));
    vitestExpect(await err(new Device(described.client, { platform: "android", timeout: 50 }).getByRole("heading", { name: "Fruit details" }).find()))
      .not.toContain("native header");
    // A tab with the words is no header title either.
    const tab = missingClient((s) => (s.kind.type === "textContains" || (s.kind.type === "role" && s.kind.value.role === "tab")
      ? [element("t", "Fruit details")]
      : []));
    vitestExpect(await err(new Device(tab.client, { platform: "android", timeout: 50 }).getByRole("heading", { name: "Fruit details" }).find()))
      .not.toContain("native header");
    // Text that only contains the words, or a control that publishes a role, gets no header-title sentence.
    for (const hit of [element("t", "Open Fruit details"), { ...element("b", "Fruit details"), className: "android.widget.Button", role: "button" }]) {
      const other = missingClient((s) => (s.kind.type === "textContains" ? [hit] : []));
      vitestExpect(await err(new Device(other.client, { platform: "android", timeout: 50 }).getByRole("heading", { name: "Fruit details" }).tap()))
        .not.toContain("native header");
    }
    const hidden = missingClient((s) => (s.kind.type === "textContains" ? [{ ...element("t", "Fruit details"), visible: false }] : []));
    vitestExpect(await err(new Device(hidden.client, { platform: "android", timeout: 50 }).getByRole("heading", { name: "Fruit details" }).find()))
      .not.toContain("native header");
  });
});

describe("a not-found error names a system alert covering the app (iOS)", () => {
  const OPEN_IN = {
    requestId: "a", present: true, title: "Open in “priya-app”?", buttons: ["Cancel", "Open"],
  } as GetSystemAlertResponse;
  const COVERING = 'A system alert is covering the app: "Open in “priya-app”?" (buttons: Cancel, Open). ' +
    "Locators only see the app under test, so nothing behind the alert can be found, tapped or typed into " +
    "until it is closed: answer it with " +
    'device.systemAlert().getByRole("button", { name: "Cancel", exact: true }).tap(), or close it on the device.';

  function alertClient(alert: () => Promise<GetSystemAlertResponse>) {
    const { client, evaluateSelectors } = missingClient();
    const getSystemAlert = vi.fn(alert);
    (client as unknown as { getSystemAlert: typeof getSystemAlert }).getSystemAlert = getSystemAlert;
    return { client, evaluateSelectors, getSystemAlert };
  }

  it("first, before the near misses and the picker", async () => {
    const { client } = alertClient(async () => OPEN_IN);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Sign in", { exact: true }).find())).toBe(
      `Element getByText("Sign in", { exact: true }) was not found after waiting 50ms. ${COVERING} ${LOCATOR_PICKER_HINT}`,
    );
  });

  it("in assertions and for a modified locator too: the alert does not depend on the locator", async () => {
    const { client } = alertClient(async () => OPEN_IN);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(tapsmithExpect(d.getByText("Go")).toBeVisible({ timeout: 50 }))).toContain(COVERING);
    vitestExpect(await err(d.getByText("Row").first().find())).toContain(COVERING);
  });

  it("says nothing when no alert is up, or the device cannot say (an older agent)", async () => {
    for (const alert of [
      async () => ({ requestId: "a", present: false, title: "", buttons: [] }),
      async () => { throw new Error("12 UNIMPLEMENTED"); },
    ]) {
      const { client } = alertClient(alert);
      const d = new Device(client, { platform: "ios", timeout: 50 });
      vitestExpect(await err(d.getByText("Nope", { exact: true }).find())).toBe(
        `Element getByText("Nope", { exact: true }) was not found after waiting 50ms. ${LOCATOR_PICKER_HINT}`,
      );
    }
  });

  it("drops the off-screen hint, which would point the wrong way", async () => {
    const { client } = alertClient(async () => OPEN_IN);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    const message = await err(d.getByText("Sign in", { exact: true }).tap());
    vitestExpect(message).toContain(COVERING);
    vitestExpect(message).not.toContain("off-screen");
  });

  it("names an untitled alert, and one without buttons", async () => {
    const { client } = alertClient(async () => ({ requestId: "a", present: true, title: "", buttons: [] }));
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.getByText("Go").find())).toContain(
      "A system alert is covering the app: an untitled alert (no buttons).",
    );
  });

  it("gives the near-miss check its own window: the device answers one agent call at a time", async () => {
    // The daemon and the agent serialise agent calls, so two sent at once
    // share one window only on paper. Model that: each call waits for the last.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(ms: number, value: T) => {
      const next = queue.then(() => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms)));
      queue = next;
      return next;
    };
    const client = {
      findElement: vi.fn(async () => ({ requestId: "1", found: false, errorMessage: "" })),
      findElements: vi.fn(async () => ({ requestId: "1", elements: [] as ElementInfo[], errorMessage: "" })),
      getSystemAlert: vi.fn(() => serial(300, { requestId: "a", present: false, title: "", buttons: [] })),
      evaluateSelectors: vi.fn((selectors: Selector[]) => serial(300, {
        requestId: "e",
        errorMessage: "",
        results: selectors.map((s) => ({ elements: s.kind.type === "textContains" ? [element("t", "Sign in")] : [], errorMessage: "" })),
      })),
    } as unknown as TapsmithGrpcClient;
    const d = new Device(client, { platform: "ios", timeout: 500 });
    vitestExpect(await err(d.getByRole("button", { name: "Sign in" }).find())).toContain(
      'Nothing matches it, but on screen now this locator matches: getByText("Sign in") (1 element).',
    );
  });

  it("does not ask an Android device, a no-wait read, or past the locator's wait", async () => {
    const android = alertClient(async () => OPEN_IN);
    await err(new Device(android.client, { platform: "android", timeout: 50 }).getByText("Go").find());
    vitestExpect(android.getSystemAlert).not.toHaveBeenCalled();

    const noWait = alertClient(async () => OPEN_IN);
    await err(new Device(noWait.client, { platform: "ios", timeout: 0 }).getByText("Go").find());
    vitestExpect(noWait.getSystemAlert).not.toHaveBeenCalled();

    const hung = alertClient(() => new Promise<GetSystemAlertResponse>(() => {}));
    const started = Date.now();
    vitestExpect(await err(new Device(hung.client, { platform: "ios", timeout: 50 }).getByText("Go").find()))
      .toContain(LOCATOR_PICKER_HINT);
    vitestExpect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("a not-found error names React Native's red screen standing in for the app (PILOT-1547)", () => {
  const PKG = "com.anonymous.myapp";
  const RED = `<hierarchy><node package="${PKG}" text='Unable to load script.&#10;&#10;Make sure you&apos;re running Metro or that your bundle &apos;index.android.bundle&apos; is packaged correctly for release.' /><node package="${PKG}" text="loadJSBundleFromAssets" /></hierarchy>`;
  const COMPILE_ERROR = `<hierarchy><node package="${PKG}" text="There was a problem loading the project." /></hierarchy>`;
  const APP = `<hierarchy><node package="${PKG}" text="Welcome" /></hierarchy>`;

  /** A client whose hierarchy reads answer `xml()`, in a session whose build loads from Metro unless `loadsFromMetro` is false. */
  function screenClient(xml: () => Promise<string>, loadsFromMetro = true) {
    const { client, evaluateSelectors } = missingClient();
    const getUiHierarchy = vi.fn(async () => ({ requestId: "h", hierarchyXml: await xml(), errorMessage: "" }));
    (client as unknown as { getUiHierarchy: typeof getUiHierarchy }).getUiHierarchy = getUiHierarchy;
    watchForDevScreens(client, () => loadsFromMetro);
    return { client, evaluateSelectors, getUiHierarchy };
  }

  it("instead of suggesting a scroll, for a tap and in an assertion, on both platforms", async () => {
    for (const platform of ["android", "ios"] as const) {
      const { client, evaluateSelectors } = screenClient(async () => RED);
      const d = new Device(client, { platform, timeout: 50 });
      const message = await err(d.getByRole("tab", { name: "Fruits" }).tap());
      vitestExpect(message).toMatch(/^Element getByRole\("tab", \{ name: "Fruits" \}\) was not found after waiting 50ms\. The app is on React Native's red "Unable to load script" screen/);
      vitestExpect(message).toContain("could not load its JavaScript from Metro");
      vitestExpect(message).toContain("npx expo start");
      vitestExpect(message).not.toContain("off-screen");
      vitestExpect(message).not.toContain(LOCATOR_PICKER_HINT);
      // The screen is the cause, whatever the locator: no near misses to look for.
      vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
      vitestExpect(await err(tapsmithExpect(d.getByText("Banana")).toBeVisible({ timeout: 50 }))).toContain("Unable to load script");
    }
  });

  it("costs a build that carries its JavaScript, a native app, or a client outside a session no read", async () => {
    const release = screenClient(async () => RED, false);
    vitestExpect(await err(new Device(release.client, { platform: "android", timeout: 50 }).getByText("Go").find()))
      .toContain(LOCATOR_PICKER_HINT);
    vitestExpect(release.getUiHierarchy).not.toHaveBeenCalled();
    const { client } = missingClient();
    const getUiHierarchy = vi.fn(async () => ({ requestId: "h", hierarchyXml: RED, errorMessage: "" }));
    (client as unknown as { getUiHierarchy: typeof getUiHierarchy }).getUiHierarchy = getUiHierarchy;
    await err(new Device(client, { platform: "android", timeout: 50 }).getByText("Go").find());
    vitestExpect(getUiHierarchy).not.toHaveBeenCalled();
  });

  it("names a load error the same way", async () => {
    const { client } = screenClient(async () => COMPILE_ERROR);
    const d = new Device(client, { platform: "android", timeout: 50 });
    const message = await err(d.getByText("Go").find());
    vitestExpect(message).toContain("The app is showing a load error instead of its own screens");
    vitestExpect(message).toContain("Metro terminal");
  });

  it("says nothing more when the app is drawn, the read fails, hangs, or the read is a no-wait one", async () => {
    for (const xml of [async () => APP, async () => { throw new Error("agent disconnected"); }]) {
      const { client } = screenClient(xml);
      const d = new Device(client, { platform: "android", timeout: 50 });
      vitestExpect(await err(d.getByText("Nope", { exact: true }).find())).toBe(
        `Element getByText("Nope", { exact: true }) was not found after waiting 50ms. ${LOCATOR_PICKER_HINT}`,
      );
    }
    const hung = screenClient(() => new Promise<string>(() => {}));
    const started = Date.now();
    vitestExpect(await err(new Device(hung.client, { platform: "android", timeout: 50 }).getByText("Go").find()))
      .toContain(LOCATOR_PICKER_HINT);
    vitestExpect(Date.now() - started).toBeLessThan(1000);

    const noWait = screenClient(async () => RED);
    await err(new Device(noWait.client, { platform: "android", timeout: 0 }).getByText("Go").find());
    vitestExpect(noWait.getUiHierarchy).not.toHaveBeenCalled();
  });
});

describe("nearMissHint() never gets in the way of the error", () => {
  const sel = _role("button", { name: "Go" });

  it("is empty when the client cannot ask, the agent errors, or the RPC rejects", async () => {
    vitestExpect(await nearMissHint({}, sel)).toBe("");
    vitestExpect(await nearMissHint({
      evaluateSelectors: async () => ({ requestId: "e", results: [], errorMessage: "agent too old" }),
    }, sel)).toBe("");
    vitestExpect(await nearMissHint({ evaluateSelectors: async () => { throw new Error("UNIMPLEMENTED"); } }, sel)).toBe("");
  });

  it("gives up at its budget, and at once on an aborted signal", async () => {
    const never = { evaluateSelectors: () => new Promise<EvaluateSelectorsResponse>(() => {}) };
    const started = Date.now();
    vitestExpect(await nearMissHint(never, sel, undefined, 20)).toBe("");
    vitestExpect(Date.now() - started).toBeLessThan(1000);
    const aborted = AbortSignal.abort();
    vitestExpect(await nearMissHint(never, sel, aborted)).toBe("");
    const controller = new AbortController();
    const pending = nearMissHint(never, sel, controller.signal);
    controller.abort();
    vitestExpect(await pending).toBe("");
  });

  it("counts a duplicated same-target node once, as strict mode does", async () => {
    const dup = [element("a", "Go"), element("b", "Go")];
    const hint = await nearMissHint({
      evaluateSelectors: async (s: Selector[]) => ({
        requestId: "e", errorMessage: "",
        results: s.map((x) => ({ elements: x.kind.type === "textContains" ? dup : [], errorMessage: "" })),
      }),
    }, sel);
    vitestExpect(hint).toContain('getByText("Go") (1 element)');
  });
});

describe("a not-found error from device.systemAlert() (PILOT-1379)", () => {
  const NOTIFS = {
    requestId: "a", present: true, title: "“Example” Would Like to Send You Notifications", buttons: ["Don’t Allow", "Allow"],
  } as GetSystemAlertResponse;

  function scopedClient(alert: () => Promise<GetSystemAlertResponse>) {
    const { client, evaluateSelectors } = missingClient();
    const getSystemAlert = vi.fn(alert);
    (client as unknown as { getSystemAlert: typeof getSystemAlert }).getSystemAlert = getSystemAlert;
    return { client, evaluateSelectors, getSystemAlert };
  }

  it("names the alert that is up and its buttons, not the app's near misses", async () => {
    const { client, evaluateSelectors } = scopedClient(async () => NOTIFS);
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.systemAlert().getByRole("button", { name: "OK", exact: true }).tap())).toBe(
      'Element systemAlert().getByRole("button", { name: "OK", exact: true }) was not found after waiting 50ms. '
        + 'The system alert up now is "“Example” Would Like to Send You Notifications" (buttons: Don’t Allow, Allow).',
    );
    // Probes would search the app, not the alert.
    vitestExpect(evaluateSelectors).not.toHaveBeenCalled();
  });

  it("says when no alert is up", async () => {
    const { client } = scopedClient(async () => ({ requestId: "a", present: false, title: "", buttons: [] }));
    const d = new Device(client, { platform: "ios", timeout: 50 });
    vitestExpect(await err(d.systemAlert().getByText("Allow").find())).toBe(
      'Element systemAlert().getByText("Allow") was not found after waiting 50ms. '
        + "No system alert is up: device.systemAlert() searches only an alert the system shows over the app, such as a permission prompt.",
    );
  });

  it("on Android, says what the scope searches", async () => {
    const { client, getSystemAlert } = scopedClient(async () => NOTIFS);
    const d = new Device(client, { platform: "android", timeout: 50 });
    vitestExpect(await err(d.systemAlert().getByText("Allow").find())).toBe(
      'Element systemAlert().getByText("Allow") was not found after waiting 50ms. '
        + "device.systemAlert() searches only a dialog of another app or of the system over the app, such as a permission dialog, and none matched.",
    );
    vitestExpect(getSystemAlert).not.toHaveBeenCalled();
  });
});

describe("systemAlertApostropheNote", () => {
  it("points out the system's \u2019 when the locator holds a straight apostrophe", () => {
    const note = systemAlertApostropheNote(_role("button", { name: "Don't Allow", exact: true }));
    vitestExpect(note).toContain("\u2019");
    vitestExpect(note).toContain("/^don.t allow$/i");
  });

  it("says nothing when the locator has no straight apostrophe", () => {
    vitestExpect(systemAlertApostropheNote(_role("button", { name: "Don\u2019t Allow", exact: true }))).toBe("");
    vitestExpect(systemAlertApostropheNote(_text("Allow"))).toBe("");
  });

  it("ignores a RegExp's source, which already decides which apostrophes it takes", () => {
    const re = /^don['\u2019]t allow$/i;
    const nameRegex = { source: re.source, flags: re.flags, pattern: re.source, ignoreCase: true };
    vitestExpect(systemAlertApostropheNote(_role("button", { name: "", nameRegex } as never))).toBe("");
  });
});
