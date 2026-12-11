import { id, see, tap, text, type } from "./helpers.js"

describe("R3", () => {
  it("tap a button the keyboard covers", async () => {
    await tap(id("open-r3"))
    await type(id("note"), "hello")
    await tap(id("submit"))
    await see(text("Submitted: hello"))
  })
})
