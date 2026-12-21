describe("J1", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true })
  })

  it("shop journey", async () => {
    const id = (testId) => element(by.id(testId))
    const text = (value) => element(by.text(value))
    await id("open-j1").tap()

    // Sign in.
    await id("email").typeText("alex@example.com")
    await id("password").typeText("correct-horse")
    await id("sign-in").tap()
    await expect(text("Hi, Alex")).toBeVisible()

    // Search, open a product, pick options.
    await id("search").typeText("sneaker")
    await id("search").tapReturnKey()
    await expect(text("6 products")).toBeVisible()
    await id("product-city-sneaker").tap()
    await id("size-M").tap()
    await id("colour-Blue").tap()
    await id("qty-plus").tap()
    await expect(text("Qty 2")).toBeVisible()
    await id("qty-plus").tap()
    await expect(text("Qty 3")).toBeVisible()
    await id("add-to-basket").tap()
    await expect(text("Basket (3)")).toBeVisible()

    // Basket and checkout.
    await id("go-to-basket").tap()
    await expect(text("Size M · Blue · Qty 3")).toBeVisible()
    await expect(text("Total £267")).toBeVisible()
    await id("checkout").tap()
    await id("name").typeText("Alex Smith")
    await id("address").typeText("1 High Street")
    await id("postcode").typeText("AB1 2CD")
    await id("place-order").tap()
    await expect(text("Order confirmed")).toBeVisible()
    await expect(text("Order #1001")).toBeVisible()
  })
})
