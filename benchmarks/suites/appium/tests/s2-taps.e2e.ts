import { id, see, tap, text } from "./helpers.js"

describe("S2", () => {
  it("20 taps", async () => {
    await tap(id("open-s2"))
    for (let i = 0; i < 20; i++) await tap(id("increment"))
    await see(text("Count: 20"))
  })
})
