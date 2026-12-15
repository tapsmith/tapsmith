import { describe, expect, test } from "../fixtures.js"
import { openScreen } from "../utils/app-reset.js"

// PILOT-1012: with a typing delay, iOS type() sends the first key alone, the
// rest as one burst of key events, and reads the field back — typing it again
// a key at a time when keys came out short or out of order. Each call passes
// the delay itself, so the checked path runs whatever the config sets.
const delay = 10

describe("type() with a typing delay checks what arrived (iOS)", () => {
  test.use({ appResetScope: "test" })

  test.beforeEach(async ({ device, typingScreen }) => {
    await openScreen(device, "/typing")
    await expect(typingScreen.slowValue).toHaveText("slow=")
  })

  test("a controlled field that falls behind the keys still ends up with the text", async ({ typingScreen }) => {
    await typingScreen.slowInput.type("sneaker", { delay })
    await expect(typingScreen.slowValue).toHaveText("slow=sneaker")
    await expect(typingScreen.slowInput).toHaveValue("sneaker")
  })

  test("a longer text with repeated letters and spaces", async ({ typingScreen }) => {
    const text = "the quick brown fox jumps over the lazy dog"
    await typingScreen.slowInput.type(text, { delay })
    await expect(typingScreen.slowValue).toHaveText(`slow=${text}`)
  })

  test("typing again appends to what the field holds", async ({ typingScreen }) => {
    await typingScreen.slowInput.type("abc", { delay })
    await typingScreen.slowInput.type("def", { delay })
    await expect(typingScreen.slowValue).toHaveText("slow=abcdef")
  })

  test("clearAndType() replaces the text", async ({ typingScreen }) => {
    await typingScreen.slowInput.type("seed text", { delay })
    await typingScreen.slowInput.clearAndType("new text", { delay })
    await expect(typingScreen.slowValue).toHaveText("slow=new text")
  })

  test("characters off the plain keyboard arrive", async ({ typingScreen }) => {
    await typingScreen.slowInput.type("café 😀", { delay })
    await expect(typingScreen.slowValue).toHaveText("slow=café 😀")
  })

  test("a secure field gets every character", async ({ typingScreen }) => {
    await typingScreen.secureInput.type("password123", { delay })
    await expect(typingScreen.secureLength).toHaveText("secure=11")
  })

  test("a code field that moves the focus on gets one digit per box", async ({ typingScreen }) => {
    await typingScreen.firstCodeBox.type("1234", { delay })
    await expect(typingScreen.codeValue).toHaveText("code=1234")
  })

  test("typing into a field that selects its text on focus replaces the text, as for a user", async ({ typingScreen }) => {
    await expect(typingScreen.selectValue).toHaveText("select=old")
    await typingScreen.selectInput.type("new", { delay })
    await expect(typingScreen.selectValue).toHaveText("select=new")
  })

  test("a code field whose app moves the focus on late still gets one digit per box", async ({ typingScreen }) => {
    await typingScreen.firstSlowCodeBox.type("1234", { delay })
    await expect(typingScreen.slowCodeValue).toHaveText("slowcode=1234")
  })

  test("a delay over a second keeps every key that far apart", async ({ typingScreen }) => {
    const started = Date.now()
    await typingScreen.slowInput.type("abc", { delay: 1500 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(3000)
    await expect(typingScreen.slowValue).toHaveText("slow=abc")
  })

  test("a code field that moves the focus on keeps the delay between digits", async ({ typingScreen }) => {
    const started = Date.now()
    await typingScreen.firstCodeBox.type("1234", { delay: 1500 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500)
    await expect(typingScreen.codeValue).toHaveText("code=1234")
  })

  test("a code field whose app moves the focus on later than the first key shows keeps one digit per box with a long delay", async ({ typingScreen }) => {
    await typingScreen.firstSlowCodeBox.type("1234", { delay: 1500 })
    await expect(typingScreen.slowCodeValue).toHaveText("slowcode=1234")
  })

  for (const held of ["ab", "a"]) {
    test(`typing into a secure field holding ${held.length} character(s) that iOS empties as it takes focus again fails instead of reporting success`, async ({ typingScreen }) => {
      await typingScreen.secureInput.type(held, { delay })
      await expect(typingScreen.secureLength).toHaveText(`secure=${held.length}`)
      await typingScreen.slowInput.tap()
      let error: unknown
      try {
        await typingScreen.secureInput.type("xyz", { delay, timeout: 5000 })
      } catch (e) {
        error = e
      }
      expect(String(error)).toContain("use clearAndType() to replace its text")
    })
  }
})

// PILOT-1281: with no typing delay (the default), type() used to send the text
// unchecked, and an iPad field just focused lost the second key while its
// keyboard came up ("test@example.com" came out "tst@example.com") with the
// action reporting success. The field is now read back once, and lost keys make
// it empty the field and type the text again, checked (keys out of order too,
// since PILOT-1545); anything else the field shows (a mask, a
// filter, a replaced selection, a field the app removed) is left as it is, as
// before. Each call passes `delay: 0`, so this runs whatever the config's
// typingDelay is.
describe("type() with no typing delay types lost keys again (iOS)", () => {
  test.use({ appResetScope: "test" })

  test.beforeEach(async ({ device, typingScreen }) => {
    await openScreen(device, "/typing")
    await expect(typingScreen.lossyValue).toHaveText("lossy=")
  })

  test("a field that drops the second key still ends up with the text", async ({ typingScreen }) => {
    await typingScreen.lossyInput.type("test@example.com", { delay: 0 })
    await expect(typingScreen.lossyValue).toHaveText("lossy=test@example.com")
    // The field did drop a key: the text is there because it was typed again.
    await expect(typingScreen.lossyDrops).toHaveText("drops=1")
    await expect(typingScreen.lossyInput).toHaveValue("test@example.com")
  })

  test("clearAndType() into a field that drops the second key still ends up with the text", async ({ typingScreen }) => {
    await typingScreen.lossyInput.clearAndType("smoke@test.com", { delay: 0 })
    await expect(typingScreen.lossyValue).toHaveText("lossy=smoke@test.com")
    await expect(typingScreen.lossyDrops).toHaveText("drops=1")
  })

  test("a secure field gets every character", async ({ typingScreen }) => {
    await typingScreen.secureInput.type("password123", { delay: 0 })
    await expect(typingScreen.secureLength).toHaveText("secure=11")
  })

  test("typing into a field that selects its text on focus replaces the text, as for a user", async ({ typingScreen }) => {
    await expect(typingScreen.selectValue).toHaveText("select=old")
    await typingScreen.selectInput.type("new", { delay: 0 })
    await expect(typingScreen.selectValue).toHaveText("select=new")
  })

  test("a field that formats what is typed keeps its formatting, as before", async ({ typingScreen }) => {
    await typingScreen.formattedInput.type("123456", { delay: 0 })
    await expect(typingScreen.formattedValue).toHaveText("fmt=123-456")
  })

  test("a field that drops what it does not take keeps what it took, as before", async ({ typingScreen }) => {
    // The field keeps six digits: the seventh is left out.
    await typingScreen.formattedInput.type("1234567", { delay: 0 })
    await expect(typingScreen.formattedValue).toHaveText("fmt=123-456")
  })

  test("a field that filters out a typed character keeps what it took", async ({ typingScreen }) => {
    // The "a" is filtered out: the field reads one key short, is emptied and
    // typed again, and is then left with what it takes.
    await typingScreen.formattedInput.type("12a3", { delay: 0 })
    await expect(typingScreen.formattedValue).toHaveText("fmt=123")
  })

  test("a field the app removes once it is full still counts as typed", async ({ typingScreen }) => {
    await typingScreen.vanishingInput.type("abcd", { delay: 0 })
    await expect(typingScreen.vanishingValue).toHaveText("vanish=abcd")
    await expect(typingScreen.vanishingInput).toBeHidden()
  })

  // PILOT-1641: with no delay the keys after the first go as a burst of key
  // events, as a typing delay sends them, not a key every 67 ms.
  test("a controlled field that falls behind a burst of keys still ends up with the text", async ({ typingScreen }) => {
    const text = "the quick brown fox jumps over the lazy dog"
    await typingScreen.slowInput.type(text, { delay: 0 })
    await expect(typingScreen.slowValue).toHaveText(`slow=${text}`)
    await expect(typingScreen.slowInput).toHaveValue(text)
  })

  test("a controlled field that falls far behind a long burst ends up with the text", async ({ typingScreen }) => {
    // About 4 s of change handlers (40 ms a key) to catch up on once the keys are in.
    const text = "pack my box with five dozen liquor jugs and the quick brown fox jumps over the lazy dog again"
    await typingScreen.slowInput.type(text, { delay: 0 })
    await expect(typingScreen.slowValue).toHaveText(`slow=${text}`)
    await expect(typingScreen.slowInput).toHaveValue(text)
  })

  test("characters off the plain keyboard arrive", async ({ typingScreen }) => {
    await typingScreen.slowInput.type("café 😀", { delay: 0 })
    await expect(typingScreen.slowValue).toHaveText("slow=café 😀")
  })

  test("a code field that moves the focus on gets one digit per box", async ({ typingScreen }) => {
    await typingScreen.firstCodeBox.type("1234", { delay: 0 })
    await expect(typingScreen.codeValue).toHaveText("code=1234")
  })

  test("a code field whose app moves the focus on late still gets one digit per box", async ({ typingScreen }) => {
    // The focus moves on half a second after each digit, after the burst:
    // the field shows one digit, and the text is typed again following the focus.
    await typingScreen.firstSlowCodeBox.type("1234", { delay: 0 })
    await expect(typingScreen.slowCodeValue).toHaveText("slowcode=1234")
  })
})

// PILOT-1545: with no typing delay, a React Native name field re-rendering on
// its first characters came out "EE Char 17960401111122" for
// "E2E Char 1796040111112" and type() reported success; when the read-back
// did catch it, the repair could not empty the field ("E" was left) and
// failed. Keys out of order are now typed again and read back,
// and typing's repairs and clear() empty a field a round at a time until it
// holds empty.
describe("type() and clear() empty a field reliably and type it again (iOS)", () => {
  test.use({ appResetScope: "test" })

  test.beforeEach(async ({ device, typingScreen }) => {
    await openScreen(device, "/typing-repair")
    await expect(typingScreen.scramblingValue).toHaveText("scramble=")
  })

  const name = "E2E Char 1796040111112"

  test("with no delay, a field that scrambles the first keys still ends up with the text", async ({ typingScreen }) => {
    await typingScreen.scramblingInput.type(name, { delay: 0 })
    await expect(typingScreen.scramblingValue).toHaveText(`scramble=${name}`)
    // The field did scramble: the text is there because it was typed again.
    await expect(typingScreen.scramblingCount).toHaveText("scrambles=1")
    await expect(typingScreen.scramblingInput).toHaveValue(name)
  })

  test("with a typing delay, a field that scrambles the first keys still ends up with the text", async ({ typingScreen }) => {
    await typingScreen.scramblingInput.type(name, { delay: 10 })
    await expect(typingScreen.scramblingValue).toHaveText(`scramble=${name}`)
    await expect(typingScreen.scramblingCount).toHaveText("scrambles=1")
  })

  test("clearAndType() into a field that puts its text back after it is emptied ends up with the new text", async ({ typingScreen }) => {
    await typingScreen.echoingInput.type("seed text", { delay: 0 })
    await expect(typingScreen.echoingValue).toHaveText("echo=seed text")
    await typingScreen.echoingInput.clearAndType("new text", { delay: 0 })
    await expect(typingScreen.echoingValue).toHaveText("echo=new text")
    // The field did put its text back: it was emptied again.
    await expect(typingScreen.echoingCount).toHaveText("echoes=1")
  })

  test("with no delay, a text longer than one burst arrives whole and in order", async ({ typingScreen }) => {
    // PILOT-1641: more keys than one burst carries go as several bursts.
    const text = Array.from({ length: 30 }, (_, i) => `word${String(i).padStart(2, "0")} `).join("").trimEnd()
    expect(text.length).toBeGreaterThan(200)
    await typingScreen.plainInput.type(text, { delay: 0 })
    await expect(typingScreen.plainValue).toHaveText(`plain=${text}`)
  })

  test("clear() empties a long value of two words", async ({ typingScreen }) => {
    const value = "abcdefghijklmnopqrstuvwxyz abcdefghij"
    await typingScreen.plainInput.type(value, { delay: 0 })
    await expect(typingScreen.plainValue).toHaveText(`plain=${value}`)
    await typingScreen.plainInput.clear()
    await expect(typingScreen.plainValue).toHaveText("plain=")
    await expect(typingScreen.plainInput).toHaveValue("")
  })
})

// PILOT-1653: a tap to focus a field that already holds a value wider than
// the field (or several lines) puts the caret where the tap lands, mid-text,
// and type() used to insert the text there ("…@example-xdomain.co.uk"). The
// caret is now moved to the end first, and the read-back checks the field
// holds its value followed by the typed text. With no delay and with one:
// the two paths type and read back differently.
describe("type() appends to a field that already holds a long value (iOS)", () => {
  test.use({ appResetScope: "test" })

  const prefilled = "someone.with.a.long.address+tag@example-domain.co.uk"
  const notes = "line one is here|line two is a bit longer than one|line three ends it all now"
  const digits = "4000123456789010400012345678901040001234567890"

  test.beforeEach(async ({ device, typingScreen }) => {
    await openScreen(device, "/typing-prefilled")
    await expect(typingScreen.prefilledValue).toHaveText(`prefilled=${prefilled}`)
  })

  for (const delay of [0, 10]) {
    test(`a single-line field, typing delay ${delay}`, async ({ typingScreen }) => {
      await typingScreen.prefilledInput.type("XYZ", { delay })
      await expect(typingScreen.prefilledValue).toHaveText(`prefilled=${prefilled}XYZ`)
      await expect(typingScreen.prefilledInput).toHaveValue(`${prefilled}XYZ`)
    })

    test(`a multi-line field, typing delay ${delay}`, async ({ typingScreen }) => {
      await typingScreen.prefilledNotes.type(" and more", { delay })
      await expect(typingScreen.prefilledNotesValue).toHaveText(`notes=${notes} and more`)
    })

    test(`a number-pad field, typing delay ${delay}`, async ({ typingScreen }) => {
      await typingScreen.prefilledDigits.type("987", { delay })
      await expect(typingScreen.prefilledDigitsValue).toHaveText(`digits=${digits}987`)
    })
  }

  // The whole value is selected as the field takes the focus, so typing
  // replaces it, as for a user. The first key replaces "1" with "1", which
  // reads the same as a key lost: with no delay it is typed as before, not
  // repaired into "112". (With a delay the paced check fails instead, saying
  // the two cannot be told apart.)
  test("a field that selects the one character it holds as it takes the focus, no typing delay", async ({ typingScreen }) => {
    await expect(typingScreen.quantityValue).toHaveText("quantity=1")
    await typingScreen.quantityInput.type("12", { delay: 0 })
    await expect(typingScreen.quantityValue).toHaveText("quantity=12")
  })
})
