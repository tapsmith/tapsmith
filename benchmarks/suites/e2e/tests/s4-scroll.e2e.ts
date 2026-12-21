import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("S4 scroll to row 420", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-s4").tap()
  const row = screen.getByTestId("row-420")
  // The default 30 s runs out before row 420. Every suite allows its tool 100 scrolls, or 360 s
  // where the limit is a time.
  await screen.getByTestId("long-list").scrollUntilVisible(row, { timeout: 360_000 })
  await row.tap()
  await expect(screen.getByText("Selected: Row 420")).toBeVisible()
})
