import { describe, expect, test } from "../fixtures.js"
import { openScreen } from "../utils/app-reset.js"

// PILOT-979: a loading overlay (a plain view holding a spinner) is a cover,
// though it is not a control — a tap used to land on it and report success.
// The target and the overlay each count their own taps.

describe("Covers", () => {
  test.use({ appResetScope: "test" })

  test.beforeEach(async ({ device, coversScreen }) => {
    await openScreen(device, "/covers")
    await expect(coversScreen.counts).toBeVisible()
  })

  const failureOf = (action: Promise<unknown>) =>
    action.then(
      () => "",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    )

  const counts = (c: { behindLoading?: number; loadingOverlay?: number }) =>
    `behindLoading=${c.behindLoading ?? 0} loadingOverlay=${c.loadingOverlay ?? 0}`

  describe("a loading overlay", () => {
    test("tap() waits for a loading overlay to go away, then taps the target", async ({ coversScreen }) => {
      await coversScreen.loadBrieflyButton.tap()
      await expect(coversScreen.loadingOverlay).toBeVisible()

      await coversScreen.behindLoading.tap()

      await expect(coversScreen.counts).toHaveText(counts({ behindLoading: 1 }))
    })

    test("tap() under a loading overlay that stays fails naming it, without tapping the overlay", async ({ coversScreen }) => {
      await coversScreen.keepLoadingButton.tap()
      await expect(coversScreen.loadingOverlay).toBeVisible()

      expect(await failureOf(coversScreen.behindLoading.tap({ timeout: 1_500 }))).toMatch(/covered by a loading overlay/i)

      await expect(coversScreen.counts).toHaveText(counts({}))
    })

    test("type() into a field under a loading overlay waits for it to go away", async ({ coversScreen }) => {
      await coversScreen.loadBrieflyButton.tap()
      await expect(coversScreen.loadingOverlay).toBeVisible()

      await coversScreen.fieldBehindLoading.type("hello")

      await expect(coversScreen.fieldBehindLoading).toHaveValue("hello")
      await expect(coversScreen.counts).toHaveText(counts({}))
    })

    test("focus() on a field under a loading overlay that stays fails naming it, without tapping the overlay", async ({ coversScreen }) => {
      await coversScreen.keepLoadingButton.tap()
      await expect(coversScreen.loadingOverlay).toBeVisible()

      expect(await failureOf(coversScreen.fieldBehindLoading.focus({ timeout: 1_500 }))).toMatch(/covered by a loading overlay/i)

      await expect(coversScreen.counts).toHaveText(counts({}))
    })
  })

  // PILOT-1630: the overlay starts above the keys, so iOS lists it before
  // them (top to bottom, not drawing order). Each key tap used to land on it.
  describe("a loading overlay listed before the keypad", () => {
    test("tap() on each key waits for the overlay to go away", async ({ coversScreen }) => {
      await coversScreen.loadKeypadButton.tap()
      await expect(coversScreen.keypadOverlay).toBeVisible()

      for (const k of "123") await coversScreen.key(k).tap()

      await expect(coversScreen.typed).toHaveText("typed=123")
      await expect(coversScreen.counts).toHaveText(counts({}))
    })

    test("tap() on a key under the overlay that stays fails naming it, without tapping the overlay", async ({ coversScreen }) => {
      await coversScreen.keepKeypadLoadingButton.tap()
      await expect(coversScreen.keypadOverlay).toBeVisible()

      expect(await failureOf(coversScreen.key("1").tap({ timeout: 1_500 }))).toMatch(/covered by a loading overlay/i)

      await expect(coversScreen.typed).toHaveText("typed=")
      await expect(coversScreen.counts).toHaveText(counts({}))
    })
  })
})
