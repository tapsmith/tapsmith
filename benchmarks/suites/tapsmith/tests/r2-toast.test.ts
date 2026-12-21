import { expect, test } from "tapsmith"

test("R2 assert a short-lived toast", async ({ device }) => {
  await device.getByTestId("open-r2").tap()
  await device.getByTestId("save").tap()
  await expect(device.getByText("Saved")).toBeVisible()
})
