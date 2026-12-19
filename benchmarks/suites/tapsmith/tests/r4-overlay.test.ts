import { expect, test } from "tapsmith"

test("R4 tap past a loading overlay", async ({ device }) => {
  await device.getByTestId("open-r4").tap()
  await device.getByTestId("continue").tap()
  await expect(device.getByText("Continued")).toBeVisible()
})
