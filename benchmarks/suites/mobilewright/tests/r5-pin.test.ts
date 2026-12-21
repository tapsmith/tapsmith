import { expect, test } from "@mobilewright/test"

test("R5 enter a PIN on an animated keypad", async ({ screen }) => {
  await screen.getByTestId("open-r5").tap()
  for (const key of "1234") await screen.getByTestId(`key-${key}`).tap()
  await expect(screen.getByText("Confirm your PIN")).toBeVisible()
  for (const key of "1234") await screen.getByTestId(`key-${key}`).tap()
  await expect(screen.getByText("PIN set")).toBeVisible()
})
