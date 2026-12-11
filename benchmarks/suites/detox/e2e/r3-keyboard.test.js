describe("R3", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("tap a button the keyboard covers", async () => {
    await element(by.id("open-r3")).tap()
    await element(by.id("note")).typeText("hello")
    await element(by.id("submit")).tap()
    await expect(element(by.text("Submitted: hello"))).toBeVisible()
  })
})
