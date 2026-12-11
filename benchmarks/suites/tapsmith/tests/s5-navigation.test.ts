import { expect, test } from "tapsmith"

test("S5 tab switches and push/pop", async ({ device }) => {
  await device.getByTestId("open-s5").tap()
  const tabs = ["beta", "gamma", "alpha", "beta", "gamma", "alpha", "beta", "gamma", "alpha", "beta"]
  for (const tab of tabs) {
    await device.getByTestId(`tab-${tab}`).tap()
    await expect(device.getByText(`Tab: ${tab[0].toUpperCase()}${tab.slice(1)}`)).toBeVisible()
  }
  for (let n = 1; n <= 5; n++) {
    await device.getByTestId(`push-level-${n}`).tap()
    await expect(device.getByText(`Level ${n}`, { exact: true })).toBeVisible()
  }
  for (let n = 4; n >= 0; n--) {
    await device.getByTestId("back").tap()
    if (n > 0) await expect(device.getByText(`Level ${n}`, { exact: true })).toBeVisible()
  }
  await expect(device.getByText("Tab: Beta")).toBeVisible()
})
