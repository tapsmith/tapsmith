describe("S6", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("wait for slow content", async () => {
    await element(by.id("open-s6")).tap()
    await element(by.id("load")).tap()
    // A 2 s timer is longer than Detox's synchronization tracks, so wait for it explicitly.
    await waitFor(element(by.text("Loaded 42 items")))
      .toBeVisible()
      .withTimeout(10000)
  })
})
