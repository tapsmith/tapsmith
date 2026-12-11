/**
 * `device.systemAlert()` (PILOT-1379): the system's alert over the app, by
 * locator. On iOS a permission prompt is SpringBoard's, which the app's own
 * locators cannot see; on Android it is the permission controller's dialog.
 * The same line answers it on both.
 *
 * On iOS, resetting the permission needs the simulator's UDID on the host
 * (`TAPSMITH_IOS_UDID`, set by the iOS E2E workflow), so that test is skipped
 * without it.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "../fixtures.js"

const PKG = "dev.tapsmith.testapp"
const UDID = process.env.TAPSMITH_IOS_UDID

/**
 * Makes the simulator ask about notifications again. iOS keeps the answer
 * until the app is uninstalled: clearing the app's data resets only the
 * privacy permissions `simctl privacy` covers, which notifications are not.
 * So reinstall the installed build, copied out first.
 */
function reinstallOnSimulator(udid: string): void {
  const xcrun = (...args: string[]) =>
    execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 60_000 }).trim()
  const dir = mkdtempSync(join(tmpdir(), "tapsmith-system-alert-"))
  try {
    const installed = xcrun("get_app_container", udid, PKG, "app")
    const copy = join(dir, "App.app")
    execFileSync("cp", ["-R", installed, copy], { timeout: 60_000 })
    xcrun("uninstall", udid, PKG)
    xcrun("install", udid, copy)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("device.systemAlert()", () => {
  // Reinstalling the app takes a while on a busy runner.
  test.use({ timeout: 120_000 })

  test("answers the notification permission prompt by its button's name", async ({ device, permissionsScreen }) => {
    // Reset the app's notification permission, so the system asks again on every attempt.
    if (device.platform === "ios") {
      test.skip(!UDID, "needs TAPSMITH_IOS_UDID to reset the notification permission from the host")
      await device.terminateApp(PKG)
      // The simulator this worker drives: parallel workers each have their own,
      // and the parent's TAPSMITH_IOS_UDID names only one of them.
      const assigned = (device as unknown as { _deviceSerial?: string })._deviceSerial
      reinstallOnSimulator(assigned ?? (UDID as string))
    } else {
      // pm clear resets Android's runtime permission grants.
      await device.clearAppData(PKG)
    }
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

  test("answers an alert tapped the moment it comes up, while it is still animating in", async ({ device, permissionsScreen }) => {
    // PILOT-1635: SpringBoard ignores touches until its alert has finished
    // presenting, and the alert's buttons are in the tree, at their final
    // place, from the start. A tap made straight away was dropped, and tap()
    // still reported success.
    test.skip(device.platform !== "ios", "SpringBoard's alert presentation is iOS's")
    // A clear resets the app's privacy permissions, so iOS asks about location again.
    await device.clearAppData(PKG)
    await device.launchApp(PKG)
    await permissionsScreen.open()
    await permissionsScreen.requestLocationButton.tap()

    // No wait for the alert to settle: the tap is the next command.
    await device.systemAlert().getByRole("button", { name: "Allow While Using App", exact: true }).tap()

    await expect(permissionsScreen.locationStatus).toHaveText("granted")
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
