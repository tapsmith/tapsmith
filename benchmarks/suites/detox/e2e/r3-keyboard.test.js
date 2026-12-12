describe("R3", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("tap a button the keyboard covers", async () => {
    await element(by.id("open-r3")).tap()
    await element(by.id("note")).typeText("hello")
    // R3: dismiss the keyboard the tool's own way before tapping what it covers. Detox has no hide-keyboard call; Return closes a single-line field's keyboard.
    await element(by.id("note")).tapReturnKey()
    await element(by.id("submit")).tap()
    await expect(element(by.text("Submitted: hello"))).toBeVisible()
  })
})
