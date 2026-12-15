import { describe, expect, openScreen, test } from "./fixtures.js"

// PILOT-1653: a tap to focus a field that already holds a value wider than
// the field (or several lines) puts the caret where the tap lands, mid-text,
// and type() used to insert the text there. type() appends: the caret is
// moved to the end of the value first, and the field must end up holding its
// value followed by the typed text. Each case runs with no typing delay and
// with one, since the two paths type and read back differently.
const email = "someone.with.a.long.address+tag@example-domain.co.uk"
const card = "4000123456789010400012345678901040001234567890"
const notes = "line one is here\nline two is a bit longer than one\nline three ends it all now"

for (const delay of [0, 10]) {
  describe(`Native: type() appends to a field that starts with a long value (delay ${delay})`, () => {
    test("SwiftUI TextField", async ({ device, prefilled }) => {
      await openScreen(device, "prefilled")
      await expect(prefilled.emailIs(email)).toBeVisible()
      await prefilled.email.type("XYZ", { delay })
      await expect(prefilled.emailIs(`${email}XYZ`)).toBeVisible()
      await expect(prefilled.email).toHaveValue(`${email}XYZ`)
    })

    test("SwiftUI TextField on the number pad", async ({ device, prefilled }) => {
      await openScreen(device, "prefilled")
      await prefilled.card.type("987", { delay })
      await expect(prefilled.cardIs(`${card}987`)).toBeVisible()
    })

    test("SwiftUI TextEditor of several lines", async ({ device, prefilled }) => {
      await openScreen(device, "prefilled")
      await prefilled.notes.type(" and more", { delay })
      await expect(prefilled.notesAre(`${notes} and more`)).toBeVisible()
    })

    test("UIKit UITextField", async ({ device, uikitPrefilled }) => {
      await openScreen(device, "uikitprefilled")
      await expect(uikitPrefilled.emailIs(email)).toBeVisible()
      await uikitPrefilled.email.type("XYZ", { delay })
      await expect(uikitPrefilled.emailIs(`${email}XYZ`)).toBeVisible()
      await expect(uikitPrefilled.email).toHaveValue(`${email}XYZ`)
    })

    test("UIKit UITextField on the number pad", async ({ device, uikitPrefilled }) => {
      await openScreen(device, "uikitprefilled")
      await uikitPrefilled.card.type("987", { delay })
      await expect(uikitPrefilled.cardIs(`${card}987`)).toBeVisible()
    })

    test("UIKit UITextView of several lines", async ({ device, uikitPrefilled }) => {
      await openScreen(device, "uikitprefilled")
      await uikitPrefilled.notes.type(" and more", { delay })
      await expect(uikitPrefilled.notesAre(`${notes} and more`)).toBeVisible()
    })

    test("typing into the field again keeps appending", async ({ device, prefilled }) => {
      await openScreen(device, "prefilled")
      await prefilled.email.type("A", { delay })
      await prefilled.card.type("1", { delay })
      await prefilled.email.type("B", { delay })
      await expect(prefilled.emailIs(`${email}AB`)).toBeVisible()
      await expect(prefilled.cardIs(`${card}1`)).toBeVisible()
    })
  })
}
