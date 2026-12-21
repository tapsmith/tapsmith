import { expect, test } from "@mobilewright/test"

test("S2 20 taps", async ({ screen }) => {
  await screen.getByTestId("open-s2").tap()
  for (let i = 0; i < 20; i++) await screen.getByTestId("increment").tap()
  await expect(screen.getByText("Count: 20")).toBeVisible()
})
