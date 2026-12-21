import { expect, test } from "tapsmith"

test("R3 tap a button the keyboard covers", async ({ device }) => {
  await device.getByTestId("open-r3").tap()
  await device.getByTestId("note").type("hello")
  // R3: dismiss the keyboard the tool's own way before tapping what it covers.
  await device.hideKeyboard()
  await device.getByTestId("submit").tap()
  await expect(device.getByText("Submitted: hello")).toBeVisible()
})
