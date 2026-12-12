import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("R3 tap a button the keyboard covers", async ({ app, screen, device }) => {
  await app.open()
  await screen.getByTestId("open-r3").tap()
  await screen.getByTestId("note").fill("hello")
  // R3: dismiss the keyboard the tool's own way before tapping what it covers.
  await device.dismissKeyboard()
  await screen.getByTestId("submit").tap()
  await expect(screen.getByText("Submitted: hello")).toBeVisible()
})
