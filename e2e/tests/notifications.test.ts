/**
 * `device.notifications()` and `device.openNotifications()` (PILOT-1632): a
 * notification the app is sent (`device.sendPush()`) is found by its text,
 * as a banner and in the notification list, and tapping it opens the screen
 * its data names. On iOS the banner and Notification Center are
 * SpringBoard's, which the app's own locators cannot see; on Android a
 * heads-up notification is System UI's, which they do not match.
 */
import { describe, expect, test } from "../fixtures.js"

const PKG = "dev.tapsmith.testapp"

describe("device.notifications()", () => {
  test.beforeEach(async ({ device, platform, permissionsScreen, notificationsScreen }) => {
    if (platform === "android") {
      // Android 13+ asks before an app may post notifications.
      await device.grantPermission(PKG, "android.permission.POST_NOTIFICATIONS")
    } else {
      // A banner needs full (not provisional) permission. The system asks
      // once per install, a moment after the request: answer it if it
      // comes, until the app reads the permission as granted.
      await permissionsScreen.open()
      await permissionsScreen.requestNotificationsButton.tap()
      const allow = device.systemAlert().getByRole("button", { name: "Allow", exact: true })
      const granted = permissionsScreen.notificationStatus.filter({ hasText: /^granted$/ })
      await expect.poll(async () => {
        if (await allow.isVisible()) await allow.tap()
        return granted.isVisible()
      }, { timeout: 15_000 }).toBe(true)
    }
    await notificationsScreen.open()
    await notificationsScreen.clearDeliveredButton.tap()
  })

  test("taps a banner by its text, and the app opens the screen it names", async ({ device, togglesScreen }) => {
    await device.sendPush({
      title: "New message from Ada",
      body: "See you at 6",
      data: { url: "/toggles" },
      // A channel of high importance, so Android shows it as a heads-up notification.
      android: { channelId: "alerts" },
    })

    // A banner does not stay long (on Android a few seconds): tap it as soon as it shows.
    const banner = device.notifications().getByText("New message from Ada")
    await expect(banner).toBeVisible()
    // The app shows the same title itself: its own locators match its text, never the banner's.
    await expect(device.getByText("New message from Ada")).toHaveCount(1)
    await banner.tap()
    await expect(togglesScreen.headerTitle).toBeVisible()
  })

  test("finds a notification in the notification list once its banner has gone", async ({ device, platform, togglesScreen }) => {
    await device.sendToBackground()
    await device.sendPush({ title: "Order shipped", body: "Arrives Friday", data: { url: "/toggles" } })

    const notification = device.notifications().getByText("Order shipped")
    if (platform === "ios") {
      // iOS shows a banner over the home screen for about 5 s, then only
      // Notification Center has it. (Android posts this one, on no channel
      // of high importance, to the shade only.)
      await expect(notification).toBeVisible()
      await expect(notification).toBeHidden({ timeout: 15_000 })
    }

    await device.openNotifications()
    await expect(notification).toBeVisible()
    await notification.tap()
    await expect(togglesScreen.headerTitle).toBeVisible()
  })

  test("matches nothing when no notification is on screen, and closes the list it opened", async ({ device, notificationsScreen }) => {
    const notifications = device.notifications()
    expect(await notifications.getByText("Notifications").count()).toBe(0)
    expect(await notifications.getByText("Allow notifications").isVisible()).toBe(false)

    await device.openNotifications()
    await device.closeNotifications()
    await expect(notificationsScreen.heading).toBeVisible()
  })
})
