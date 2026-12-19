import { expect, test } from "@mobilewright/test"

test("R4 tap past a loading overlay", async ({ screen }) => {
  await screen.getByTestId("open-r4").tap()
  await screen.getByTestId("continue").tap()
  await expect(screen.getByText("Continued")).toBeVisible()
})
