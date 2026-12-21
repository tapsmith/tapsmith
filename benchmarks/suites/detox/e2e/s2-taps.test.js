describe("S2", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("20 taps", async () => {
    await element(by.id("open-s2")).tap()
    for (let i = 0; i < 20; i++) await element(by.id("increment")).tap()
    await expect(element(by.text("Count: 20"))).toBeVisible()
  })
})
