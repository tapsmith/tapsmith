describe("R1", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("taps next to an auto-paging carousel", async () => {
    await element(by.id("open-r1")).tap()
    for (let i = 1; i <= 5; i++) {
      await element(by.id("carousel-add")).tap()
      await expect(element(by.text(`Added ${i}`))).toBeVisible()
    }
  })
})
