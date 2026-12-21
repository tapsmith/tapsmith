import { expect, test } from "tapsmith"

test("R1 taps next to an auto-paging carousel", async ({ device }) => {
  await device.getByTestId("open-r1").tap()
  const add = device.getByTestId("carousel-add")
  for (let i = 1; i <= 5; i++) {
    await add.tap()
    await expect(device.getByText(`Added ${i}`)).toBeVisible()
  }
})
