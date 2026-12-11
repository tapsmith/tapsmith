import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("R2 assert a short-lived toast", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-r2").tap()
  await screen.getByTestId("save").tap()
  await expect(screen.getByText("Saved")).toBeVisible()
})
