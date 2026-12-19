describe("R4", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("tap past a loading overlay", async () => {
    await element(by.id("open-r4")).tap()
    await element(by.id("continue")).tap()
    await expect(element(by.text("Continued"))).toBeVisible()
  })
})
