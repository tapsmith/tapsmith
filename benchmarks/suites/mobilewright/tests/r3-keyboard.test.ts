import { expect, test } from "@mobilewright/test"

test("R3 tap a button the keyboard covers", async ({ screen }) => {
  await screen.getByTestId("open-r3").tap()
  await screen.getByTestId("note").fill("hello")
  await screen.getByTestId("submit").tap()
  await expect(screen.getByText("Submitted: hello")).toBeVisible()
})
