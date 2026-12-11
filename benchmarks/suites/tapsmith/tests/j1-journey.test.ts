import { expect, test } from "tapsmith"

test("J1 shop journey", async ({ device }) => {
  const id = (testId: string) => device.getByTestId(testId)
  await id("open-j1").tap()

  // Sign in.
  await id("email").type("alex@example.com")
  await id("password").type("correct-horse")
  await id("sign-in").tap()
  await expect(device.getByText("Hi, Alex")).toBeVisible()

  // Search, open a product, pick options.
  await id("search").type("sneaker")
  await device.pressKey("ENTER")
  await expect(device.getByText("6 products")).toBeVisible()
  await id("product-city-sneaker").tap()
  await id("size-M").tap()
  await id("colour-Blue").tap()
  await id("qty-plus").tap()
  await expect(device.getByText("Qty 2")).toBeVisible()
  await id("qty-plus").tap()
  await expect(device.getByText("Qty 3")).toBeVisible()
  await id("add-to-basket").tap()
  await expect(device.getByText("Basket (3)")).toBeVisible()

  // Basket and checkout.
  await id("go-to-basket").tap()
  await expect(device.getByText("Size M · Blue · Qty 3")).toBeVisible()
  await expect(device.getByText("Total £267")).toBeVisible()
  await id("checkout").tap()
  await id("name").type("Alex Smith")
  await id("address").type("1 High Street")
  await id("postcode").type("AB1 2CD")
  await id("place-order").tap()
  await expect(device.getByText("Order confirmed")).toBeVisible()
  await expect(device.getByText("Order #1001")).toBeVisible()
})
