describe("S4", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("scroll to row 420", async () => {
    await element(by.id("open-s4")).tap()
    await waitFor(element(by.id("row-420")))
      .toBeVisible()
      .whileElement(by.id("long-list"))
      .scroll(400, "down")
    await element(by.id("row-420")).tap()
    await expect(element(by.text("Selected: Row 420"))).toBeVisible()
  })
})
