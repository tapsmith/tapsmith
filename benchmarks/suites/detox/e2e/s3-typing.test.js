const TEXT = "The quick brown fox jumps over the lazy dog 1234567"

describe("S3", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("type 50 characters", async () => {
    await element(by.id("open-s3")).tap()
    await element(by.id("text-input")).typeText(TEXT)
    await expect(element(by.text(`You typed: ${TEXT}`))).toBeVisible()
  })
})
