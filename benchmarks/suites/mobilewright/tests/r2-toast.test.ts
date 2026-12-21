import { expect, test } from "@mobilewright/test"

test("R2 assert a short-lived toast", async ({ screen }) => {
  await screen.getByTestId("open-r2").tap()
  await screen.getByTestId("save").tap()
  await expect(screen.getByText("Saved")).toBeVisible()
})
