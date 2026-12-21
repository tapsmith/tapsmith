import { expect, test } from "tapsmith"

test("S2 20 taps", async ({ device }) => {
  await device.getByTestId("open-s2").tap()
  const increment = device.getByTestId("increment")
  for (let i = 0; i < 20; i++) await increment.tap()
  await expect(device.getByText("Count: 20")).toBeVisible()
})
