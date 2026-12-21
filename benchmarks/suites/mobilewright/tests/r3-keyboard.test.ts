import { expect, test } from "@mobilewright/test"

test("R3 tap a button the keyboard covers", async ({ screen }) => {
  await screen.getByTestId("open-r3").tap()
  await screen.getByTestId("note").fill("hello")
  // R3: dismiss the keyboard the tool's own way before tapping what it covers.
  await screen.keyboard.hide()
  await screen.getByTestId("submit").tap()
  await expect(screen.getByText("Submitted: hello")).toBeVisible()
})
