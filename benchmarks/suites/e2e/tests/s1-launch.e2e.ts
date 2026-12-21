import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("S1 launch to first assertion", async ({ app, screen }) => {
  await app.open()
  await expect(screen.getByText("Tapsmith Bench")).toBeVisible()
})
