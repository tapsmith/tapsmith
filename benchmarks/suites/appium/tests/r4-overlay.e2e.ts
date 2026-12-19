import { id, see, tap, text } from "./helpers.js"

describe("R4", () => {
  it("tap past a loading overlay", async () => {
    await tap(id("open-r4"))
    await tap(id("continue"))
    await see(text("Continued"))
  })
})
