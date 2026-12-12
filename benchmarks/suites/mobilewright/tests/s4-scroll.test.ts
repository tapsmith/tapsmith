import { expect, test } from "@mobilewright/test"

test("S4 scroll to row 420", async ({ screen }) => {
  await screen.getByTestId("open-s4").tap()
  const row = screen.getByTestId("row-420")
  // The default 10 swipes run out before row 420, and on iOS its swipes travel unevenly, so it gets 100.
  await row.scrollIntoViewIfNeeded({ maxSwipes: 100 })
  await row.tap()
  await expect(screen.getByText("Selected: Row 420")).toBeVisible()
})
