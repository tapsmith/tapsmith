import { expect, test } from "tapsmith"

test("S7 accept a permission dialog", async ({ device }) => {
  await device.getByTestId("open-s7").tap()
  await device.getByTestId("request-location").tap()
  // "Allow While Using App" on iOS, "While using the app" on Android.
  await device.systemAlert().getByRole("button", { name: "while using" }).tap()
  await expect(device.getByText("Location: granted")).toBeVisible()
})
