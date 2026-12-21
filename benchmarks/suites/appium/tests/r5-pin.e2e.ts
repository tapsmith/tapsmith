import { id, see, tap, text } from "./helpers.js"

describe("R5", () => {
  it("enter a PIN on an animated keypad", async () => {
    await tap(id("open-r5"))
    for (const key of "1234") await tap(id(`key-${key}`))
    await see(text("Confirm your PIN"))
    for (const key of "1234") await tap(id(`key-${key}`))
    await see(text("PIN set"))
  })
})
