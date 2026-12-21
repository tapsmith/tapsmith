import { see, text } from "./helpers.js"

describe("S1", () => {
  it("launch to first assertion", async () => {
    await see(text("Tapsmith Bench"))
  })
})
