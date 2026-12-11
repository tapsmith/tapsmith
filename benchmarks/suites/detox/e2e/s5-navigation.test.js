describe("S5", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("tab switches and push/pop", async () => {
    await element(by.id("open-s5")).tap()
    for (const tab of ["Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta"]) {
      await element(by.id(`tab-${tab.toLowerCase()}`)).tap()
      await expect(element(by.text(`Tab: ${tab}`))).toBeVisible()
    }
    for (let n = 1; n <= 5; n++) {
      await element(by.id(`push-level-${n}`)).tap()
      await expect(element(by.text(`Level ${n}`))).toBeVisible()
    }
    for (let n = 4; n >= 1; n--) {
      await element(by.id("back")).tap()
      await expect(element(by.text(`Level ${n}`))).toBeVisible()
    }
    await element(by.id("back")).tap()
    await expect(element(by.text("Tab: Beta"))).toBeVisible()
  })
})
