import { expect, test } from "tapsmith"

test("S1 launch to first assertion", async ({ device }) => {
  await expect(device.getByText("Tapsmith Bench")).toBeVisible()
})
