import { expect, test } from "tapsmith"

test("R3 tap a button the keyboard covers", async ({ device }) => {
  await device.getByTestId("open-r3").tap()
  await device.getByTestId("note").type("hello")
  await device.getByTestId("submit").tap()
  await expect(device.getByText("Submitted: hello")).toBeVisible()
})
