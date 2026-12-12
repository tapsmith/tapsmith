import { id, see, tap, text, type } from "./helpers.js"

describe("R3", () => {
  it("tap a button the keyboard covers", async () => {
    await tap(id("open-r3"))
    await type(id("note"), "hello")
    // R3: dismiss the keyboard the tool's own way before tapping what it covers.
    await driver.hideKeyboard()
    await tap(id("submit"))
    await see(text("Submitted: hello"))
  })
})
