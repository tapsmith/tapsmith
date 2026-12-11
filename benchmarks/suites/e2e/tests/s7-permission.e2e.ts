import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("S7 accept a permission dialog", async ({ app, device, screen }) => {
  await app.open()
  await screen.getByTestId("open-s7").tap()
  await screen.getByTestId("request-location").tap()
  await device.alert("accept")
  await expect(screen.getByText("Location: granted")).toBeVisible()
})
