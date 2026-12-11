import { expect, test } from "@mobilewright/test"

test("S6 wait for slow content", async ({ screen }) => {
  await screen.getByTestId("open-s6").tap()
  await screen.getByTestId("load").tap()
  await expect(screen.getByText("Loaded 42 items")).toBeVisible()
})
