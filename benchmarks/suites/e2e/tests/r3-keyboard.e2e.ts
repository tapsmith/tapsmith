import { test } from "@e2e-dev/mobile"
import { expect } from "e2e"

test("R3 tap a button the keyboard covers", async ({ app, screen }) => {
  await app.open()
  await screen.getByTestId("open-r3").tap()
  await screen.getByTestId("note").fill("hello")
  await screen.getByTestId("submit").tap()
  await expect(screen.getByText("Submitted: hello")).toBeVisible()
})
