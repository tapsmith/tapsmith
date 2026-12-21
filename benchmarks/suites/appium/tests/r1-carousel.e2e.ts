import { id, see, tap, text } from "./helpers.js"

describe("R1", () => {
  it("taps next to an auto-paging carousel", async () => {
    await tap(id("open-r1"))
    for (let i = 1; i <= 5; i++) {
      await tap(id("carousel-add"))
      await see(text(`Added ${i}`))
    }
  })
})
