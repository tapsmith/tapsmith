import { expect, test } from "@mobilewright/test"

test("S1 launch to first assertion", async ({ screen }) => {
  await expect(screen.getByText("Tapsmith Bench")).toBeVisible()
})
