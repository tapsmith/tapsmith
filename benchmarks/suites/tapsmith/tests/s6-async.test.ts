import { expect, test } from "tapsmith"

test("S6 wait for slow content", async ({ device }) => {
  await device.getByTestId("open-s6").tap()
  await device.getByTestId("load").tap()
  await expect(device.getByText("Loaded 42 items")).toBeVisible()
})
