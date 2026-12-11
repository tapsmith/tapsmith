import { expect, test } from "@mobilewright/test"

test("S7 accept a permission dialog", async ({ screen }) => {
  await screen.getByTestId("open-s7").tap()
  const dialog = screen.waitForEvent("dialog")
  await screen.getByTestId("request-location").tap()
  await (await dialog).accept()
  await expect(screen.getByText("Location: granted")).toBeVisible()
})
