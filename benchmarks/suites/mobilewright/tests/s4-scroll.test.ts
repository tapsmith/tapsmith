import { expect, test } from "@mobilewright/test"

test("S4 scroll to row 420", async ({ screen }) => {
  await screen.getByTestId("open-s4").tap()
  const row = screen.getByTestId("row-420")
  // The default 10 swipes run out before row 420. Every suite allows its tool 100 scrolls, or 360 s
  // where the limit is a time.
  await row.scrollIntoViewIfNeeded({ maxSwipes: 100 })
  await row.tap()
  await expect(screen.getByText("Selected: Row 420")).toBeVisible()
})
