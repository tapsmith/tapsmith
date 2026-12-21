import { expect, test } from "@mobilewright/test"

test("S5 tab switches and push/pop", async ({ screen }) => {
  await screen.getByTestId("open-s5").tap()
  for (const tab of ["Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta", "Gamma", "Alpha", "Beta"]) {
    await screen.getByTestId(`tab-${tab.toLowerCase()}`).tap()
    await expect(screen.getByText(`Tab: ${tab}`)).toBeVisible()
  }
  for (let n = 1; n <= 5; n++) {
    await screen.getByTestId(`push-level-${n}`).tap()
    await expect(screen.getByText(`Level ${n}`)).toBeVisible()
  }
  for (let n = 4; n >= 1; n--) {
    await screen.getByTestId("back").tap()
    await expect(screen.getByText(`Level ${n}`)).toBeVisible()
  }
  await screen.getByTestId("back").tap()
  await expect(screen.getByText("Tab: Beta")).toBeVisible()
})
