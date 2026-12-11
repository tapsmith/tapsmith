import { id, pressEnter, see, tap, text, type } from "./helpers.js"

describe("J1", () => {
  it("shop journey", async () => {
    await tap(id("open-j1"))

    // Sign in.
    await type(id("email"), "alex@example.com")
    await type(id("password"), "correct-horse")
    await tap(id("sign-in"))
    await see(text("Hi, Alex"))

    // Search, open a product, pick options.
    // setValue doesn't move focus, so Enter would go to the sign-in screen's field underneath:
    // tap the field first, as a user of the tool would.
    await tap(id("search"))
    await type(id("search"), "sneaker")
    await pressEnter()
    await see(text("6 products"))
    await tap(id("product-city-sneaker"))
    await tap(id("size-M"))
    await tap(id("colour-Blue"))
    await tap(id("qty-plus"))
    await see(text("Qty 2"))
    await tap(id("qty-plus"))
    await see(text("Qty 3"))
    await tap(id("add-to-basket"))
    await see(text("Basket (3)"))

    // Basket and checkout.
    await tap(id("go-to-basket"))
    await see(text("Size M · Blue · Qty 3"))
    await see(text("Total £267"))
    await tap(id("checkout"))
    await type(id("name"), "Alex Smith")
    await type(id("address"), "1 High Street")
    await type(id("postcode"), "AB1 2CD")
    await tap(id("place-order"))
    await see(text("Order confirmed"))
    await see(text("Order #1001"))
  })
})
