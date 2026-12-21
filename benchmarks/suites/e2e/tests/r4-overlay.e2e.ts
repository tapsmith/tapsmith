import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("R4 tap past a loading overlay", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-r4").tap()
  await screen.getByTestId("continue").tap()
  await expect(screen.getByText("Continued")).toBeVisible()
})
