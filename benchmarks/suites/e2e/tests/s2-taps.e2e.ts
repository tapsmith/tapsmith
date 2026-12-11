import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("S2 20 taps", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-s2").tap()
  for (let i = 0; i < 20; i++) await screen.getByTestId("increment").tap()
  await expect(screen.getByText("Count: 20")).toBeVisible()
})
