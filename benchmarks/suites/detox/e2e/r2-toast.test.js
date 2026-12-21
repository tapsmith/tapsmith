describe("R2", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("assert a short-lived toast", async () => {
    await element(by.id("open-r2")).tap()
    await element(by.id("save")).tap()
    await expect(element(by.text("Saved"))).toBeVisible()
  })
})
