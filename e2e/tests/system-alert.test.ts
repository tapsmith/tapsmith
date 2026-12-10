/**
 * `device.systemAlert()` (PILOT-1379): the system's alert over the app, by
 * locator. On iOS a permission prompt is SpringBoard's, which the app's own
 * locators cannot see; on Android it is the permission controller's dialog.
 * The same line answers it on both.
 */
import { describe, expect, test } from "../fixtures.js"

const PKG = "dev.tapsmith.testapp"

describe("device.systemAlert()", () => {
  // clearAppData reinstalls the app on a simulator, which takes a while on a busy runner.
  test.use({ timeout: 120_000 })

  test("answers the notification permission prompt by its button's name", async ({ device, permissionsScreen }) => {
    // Clearing the app's data resets its permissions, so the system asks again.
    await device.clearAppData(PKG)
    await device.launchApp(PKG)
    await permissionsScreen.open()
    await permissionsScreen.requestNotificationsButton.tap()

    const alert = device.systemAlert()
    // The alert's own text, which no locator of the app can see on iOS.
    await expect(alert.getByText(/send you notifications/i)).toBeVisible()
    const allow = alert.getByRole("button", { name: "Allow", exact: true })
    await allow.tap()

    await expect(allow).toBeHidden()
    await expect(permissionsScreen.notificationStatus).toHaveText("granted")
  })

  test("matches nothing when no system alert is up, and leaves the app's locators alone", async ({ device, permissionsScreen }) => {
    await permissionsScreen.open()
    const alert = device.systemAlert()
    expect(await alert.getByRole("button").count()).toBe(0)
    expect(await alert.getByText("Permissions").isVisible()).toBe(false)
    // The app's own button is not the system's.
    await expect(alert.getByRole("button", { name: "Request notification permission" })).toBeHidden()
    await expect(permissionsScreen.requestNotificationsButton).toBeVisible()
  })
})
