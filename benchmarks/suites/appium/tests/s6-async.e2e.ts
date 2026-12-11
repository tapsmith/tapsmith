import { id, see, tap, text } from "./helpers.js"

describe("S6", () => {
  it("wait for slow content", async () => {
    await tap(id("open-s6"))
    await tap(id("load"))
    await see(text("Loaded 42 items"))
  })
})
