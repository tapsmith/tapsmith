import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("S6 wait for slow content", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-s6").tap()
  await screen.getByTestId("load").tap()
  await expect(screen.getByText("Loaded 42 items")).toBeVisible()
})
