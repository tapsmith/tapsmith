describe("S1", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("launch to first assertion", async () => {
    await expect(element(by.text("Tapsmith Bench"))).toBeVisible()
  })
})
