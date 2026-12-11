import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("R1 taps next to an auto-paging carousel", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-r1").tap()
  for (let i = 1; i <= 5; i++) {
    await screen.getByTestId("carousel-add").tap()
    await expect(screen.getByText(`Added ${i}`)).toBeVisible()
  }
})
