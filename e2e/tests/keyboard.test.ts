import { describe, expect, test } from "../fixtures.js"
import { openScreen } from "../utils/app-reset.js"
import { expectSoftwareKeyboardShown } from "../utils/software-keyboard.js"

// PILOT-363: on a screen without a scroll view, iOS hideKeyboard() used to
// report success with the keyboard still up — and its dismiss drags, aimed
// at the screen centre, pressed whatever control sat there. It must dismiss
// the keyboard the ways a user would that do nothing else, and fail loudly
// when none works. Android dismisses with BACK whatever the screen, so there
// every case below just dismisses.
//
// Every target on the screen counts its own taps and submits, so a test can
// tell what hideKeyboard() touched, not just whether it resolved.

// What the screen's "keyboard-counts" line reads after the given taps and submits.
const counts = (c: { centre?: number; plainSubmits?: number; goSubmits?: number; background?: number }) =>
  `centre=${c.centre ?? 0} plainSubmits=${c.plainSubmits ?? 0} goSubmits=${c.goSubmits ?? 0} background=${c.background ?? 0}`

describe("hideKeyboard() on a screen without a scroll view", () => {
  test.use({ appResetScope: "test", appResetRoute: "/keyboard" })

  test.beforeEach(async ({ device, keyboardScreen }) => {
    await expect(keyboardScreen.counts).toBeVisible()
  })

  // The message an action failed with ("" if it succeeded).
  const failureOf = (action: Promise<unknown>) =>
    action.then(
      () => "",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    )

  test("dismisses a single-line field's keyboard without touching anything else", async ({ device, platform, keyboardScreen }) => {
    await keyboardScreen.openKeyboard("plain")
    await expectSoftwareKeyboardShown(device)

    await device.hideKeyboard()

    // Nothing was pressed: iOS used to drag at the screen centre, pressing
    // "Centre action". Now it taps a blank spot (nothing happens here) and
    // then puts the keyboard away with the field's "return" key, which also
    // submits the field.
    await expect(keyboardScreen.counts).toHaveText(counts({ plainSubmits: platform === "ios" ? 1 : 0 }))
    await expect.poll(() => device.isKeyboardShown()).toBe(false)
    await expect(keyboardScreen.plainInput).toHaveValue("a")
    // The keyboard really is gone: the button it covered takes a tap.
    await keyboardScreen.centreAction.tap()
    await expect(keyboardScreen.counts).toHaveText(counts({ centre: 1, plainSubmits: platform === "ios" ? 1 : 0 }))
  })

  test("fails instead of pressing an action return key when nothing else dismisses the keyboard", async ({ device, platform, keyboardScreen }) => {
    await keyboardScreen.openKeyboard("go")

    const failure = await failureOf(device.hideKeyboard())

    if (platform === "ios") {
      expect(failure).toMatch(/keyboard is still shown/i)
      expect(failure).toMatch(/return key is "go"/i)
      expect(failure).toContain('device.pressKey("enter")')
      await expectSoftwareKeyboardShown(device)
    } else {
      expect(failure).toBe("")
      await expect.poll(() => device.isKeyboardShown()).toBe(false)
    }
    // "go" was not pressed, and nothing else was touched.
    await expect(keyboardScreen.goInput).toHaveValue("a")
    await expect(keyboardScreen.counts).toHaveText(counts({}))
  })

  test("never presses return in a multi-line field", async ({ device, platform, keyboardScreen }) => {
    await keyboardScreen.openKeyboard("multiline")

    const failure = await failureOf(device.hideKeyboard())

    if (platform === "ios") {
      expect(failure).toMatch(/keyboard is still shown/i)
      expect(failure).toMatch(/multi-line/i)
      await expectSoftwareKeyboardShown(device)
    } else {
      expect(failure).toBe("")
      await expect.poll(() => device.isKeyboardShown()).toBe(false)
    }
    // No new line typed.
    await expect(keyboardScreen.multilineInput).toHaveValue("a")
    await expect(keyboardScreen.counts).toHaveText(counts({}))
  })

  test("taps a blank spot when the screen dismisses the keyboard on a background tap", async ({ device, platform, keyboardScreen }) => {
    await keyboardScreen.dismissOnBackgroundTapButton.tap()
    await keyboardScreen.openKeyboard("go")

    await device.hideKeyboard()

    await expect.poll(() => device.isKeyboardShown()).toBe(false)
    await expect(keyboardScreen.goInput).toHaveValue("a")
    // iOS dismissed it with one tap on the backdrop; "go" was not pressed.
    await expect(keyboardScreen.counts).toHaveText(counts({ background: platform === "ios" ? 1 : 0 }))
  })

  test("in a scroll view, dismisses without submitting the field or touching a control", async ({ device, platform, keyboardScreen }) => {
    await keyboardScreen.putInScrollViewButton.tap()
    await keyboardScreen.openKeyboard("plain")
    await expect(keyboardScreen.drags).toHaveText("drags=0")

    await device.hideKeyboard()

    // iOS put it away by dragging the scroll view (a tap would not begin a
    // drag), not with the return key, and "Centre action" in the middle of
    // the scroll view was not pressed.
    if (platform === "ios") await expect(keyboardScreen.drags).not.toHaveText("drags=0")
    await expect(keyboardScreen.counts).toHaveText(counts({}))
    await expect.poll(() => device.isKeyboardShown()).toBe(false)
    await expect(keyboardScreen.plainInput).toHaveValue("a")
  })

  // PILOT-1177: a full-screen background image (React Native's
  // ImageBackground) sits behind the whole form. iOS counted it as something
  // a touch must not land on, so it blocked every blank spot and drag start,
  // and hideKeyboard() failed. Here the field's return key is "go", which
  // must not be pressed either: only a tap or drag beside the field works.
  test("dismisses the keyboard on a form drawn over a background image", async ({ device, keyboardScreen }) => {
    await openScreen(device, "/keyboard?background=1")
    await expect(keyboardScreen.counts).toBeVisible()
    await keyboardScreen.openKeyboard("go")
    await expectSoftwareKeyboardShown(device)

    await device.hideKeyboard()

    await expect.poll(() => device.isKeyboardShown()).toBe(false)
    // "go" was not pressed, and nothing else was touched.
    await expect(keyboardScreen.goInput).toHaveValue("a")
    await expect(keyboardScreen.counts).toHaveText(counts({}))
  })
})

// PILOT-527: type() sets the field's text, which makes the Android keyboard
// restart its input session, and Gboard drops a key event that reaches it
// meanwhile. pressKey("enter") straight after type() reported success and
// never submitted the field. It must submit, every time.
describe('pressKey("enter") straight after type()', () => {
  test.use({ appResetScope: "test", appResetRoute: "/keyboard" })

  test.beforeEach(async ({ keyboardScreen }) => {
    await expect(keyboardScreen.counts).toBeVisible()
  })

  test("submits a field with an action return key, round after round", async ({ device, keyboardScreen }) => {
    // The "go" field keeps its focus and keyboard after submitting, so each
    // round types into a field whose keyboard is already up.
    for (const round of [1, 2, 3]) {
      await keyboardScreen.goInput.type(`s${round}`)
      await device.pressKey("enter")
      await expect(keyboardScreen.counts).toHaveText(counts({ goSubmits: round }))
    }
  })

  test("submits a plain single-line field", async ({ device, keyboardScreen }) => {
    await keyboardScreen.plainInput.type("sneaker")
    await device.pressKey("enter")
    await expect(keyboardScreen.counts).toHaveText(counts({ plainSubmits: 1 }))
    await expect(keyboardScreen.plainInput).toHaveValue("sneaker")
  })
})
