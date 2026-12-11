import { id, scrollTo, see, tap, text } from "./helpers.js"

describe("S4", () => {
  it("scroll to row 420", async () => {
    await tap(id("open-s4"))
    await scrollTo(id("row-420"))
    await tap(id("row-420"))
    await see(text("Selected: Row 420"))
  })
})
