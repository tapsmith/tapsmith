import { expect, test } from "tapsmith"

test("R5 enter a PIN on an animated keypad", async ({ device }) => {
  await device.getByTestId("open-r5").tap()
  for (const key of "1234") await device.getByTestId(`key-${key}`).tap()
  await expect(device.getByText("Confirm your PIN")).toBeVisible()
  for (const key of "1234") await device.getByTestId(`key-${key}`).tap()
  await expect(device.getByText("PIN set")).toBeVisible()
})
