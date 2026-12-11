import { expect, test } from "tapsmith"

test("S4 scroll to row 420", async ({ device }) => {
  await device.getByTestId("open-s4").tap()
  const row = device.getByTestId("row-420")
  await row.scrollIntoView({ maxScrolls: 50 })
  await row.tap()
  await expect(device.getByText("Selected: Row 420")).toBeVisible()
})
