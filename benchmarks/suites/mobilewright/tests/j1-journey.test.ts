import { expect, test } from "@mobilewright/test"

test("J1 shop journey", async ({ screen }) => {
  const id = (testId: string) => screen.getByTestId(testId)
  await id("open-j1").tap()

  // Sign in.
  await id("email").fill("alex@example.com")
  await id("password").fill("correct-horse", { mask: true })
  await id("sign-in").tap()
  await expect(screen.getByText("Hi, Alex")).toBeVisible()

  // Search, open a product, pick options.
  // fill() doesn't move focus, so ENTER would go to the sign-in screen's field underneath:
  // tap the field first, as a user of the tool would.
  await id("search").tap()
  await id("search").fill("sneaker")
  await screen.pressButton("ENTER")
  await expect(screen.getByText("6 products")).toBeVisible()
  await id("product-city-sneaker").tap()
  await id("size-M").tap()
  await id("colour-Blue").tap()
  await id("qty-plus").tap()
  await expect(screen.getByText("Qty 2")).toBeVisible()
  await id("qty-plus").tap()
  await expect(screen.getByText("Qty 3")).toBeVisible()
  await id("add-to-basket").tap()
  await expect(screen.getByText("Basket (3)")).toBeVisible()

  // Basket and checkout.
  await id("go-to-basket").tap()
  await expect(screen.getByText("Size M · Blue · Qty 3")).toBeVisible()
  await expect(screen.getByText("Total £267")).toBeVisible()
  await id("checkout").tap()
  await id("name").fill("Alex Smith")
  await id("address").fill("1 High Street")
  await id("postcode").fill("AB1 2CD")
  await id("place-order").tap()
  await expect(screen.getByText("Order confirmed")).toBeVisible()
  await expect(screen.getByText("Order #1001")).toBeVisible()
})
