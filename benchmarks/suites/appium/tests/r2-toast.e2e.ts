import { id, see, tap, text } from "./helpers.js"

describe("R2", () => {
  it("assert a short-lived toast", async () => {
    await tap(id("open-r2"))
    await tap(id("save"))
    await see(text("Saved"))
  })
})
