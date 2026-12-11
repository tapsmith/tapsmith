describe("R5", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("enter a PIN on an animated keypad", async () => {
    await element(by.id("open-r5")).tap()
    for (const key of "1234") await element(by.id(`key-${key}`)).tap()
    await expect(element(by.text("Confirm your PIN"))).toBeVisible()
    for (const key of "1234") await element(by.id(`key-${key}`)).tap()
    await expect(element(by.text("PIN set"))).toBeVisible()
  })
})
