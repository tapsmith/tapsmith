import { id, see, tap, text, type } from "./helpers.js"

const TEXT = "The quick brown fox jumps over the lazy dog 1234567"

describe("S3", () => {
  it("type 50 characters", async () => {
    await tap(id("open-s3"))
    await type(id("text-input"), TEXT)
    await see(text(`You typed: ${TEXT}`))
  })
})
