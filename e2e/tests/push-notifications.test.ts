/**
 * `device.sendPush()` (PILOT-1631): the test app receives a push the way it
 * would from APNs / FCM — through expo-notifications, with no backend — and
 * shows it. iOS simulators get it through `simctl push`; Android gets the FCM
 * message broadcast to the app's Firebase receiver.
 */
import { describe, expect, test } from "../fixtures.js"

const PKG = "dev.tapsmith.testapp"

describe("device.sendPush()", () => {
  test.beforeEach(async ({ device, platform, notificationsScreen }) => {
    // Android 13+ asks before an app may post notifications; iOS grants the
    // app's provisional request without an alert.
    if (platform === "android") await device.grantPermission(PKG, "android.permission.POST_NOTIFICATIONS")
    await notificationsScreen.open()
    await notificationsScreen.allowButton.tap()
    // iOS: provisional, or granted when an earlier file on this simulator
    // answered the full permission prompt (iOS keeps the answer until the
    // app is reinstalled).
    await expect(notificationsScreen.permission).toHaveText(platform === "android" ? "granted" : /^(provisional|granted)$/)
    await notificationsScreen.clearDeliveredButton.tap()
  })

  test("reaches the app's handler while it is in front, with its data", async ({ device, notificationsScreen }) => {
    await device.sendPush({
      title: "Order shipped",
      body: "Arrives Friday",
      data: { orderId: "42", source: "e2e" },
    })

    await expect(notificationsScreen.receivedCount).toHaveText("Received 1")
    await expect(notificationsScreen.lastTitle).toHaveText("Order shipped")
    await expect(notificationsScreen.lastBody).toHaveText("Arrives Friday")
    await expect(notificationsScreen.lastData).toHaveText("orderId=42, source=e2e")
  })

  test("posts a notification while the app is in the background", async ({ device, notificationsScreen }) => {
    await device.sendToBackground()
    await expect.poll(() => device.getAppState(PKG)).toBe("background")
    await device.sendPush({ title: "While you were away", body: "Background delivery" })
    await device.bringToForeground(PKG)
    // On iOS, bringing the app back relaunches it.
    await notificationsScreen.open()

    // The system holds the notification the push posted.
    await expect.poll(async () => {
      await notificationsScreen.listDeliveredButton.tap()
      return notificationsScreen.delivered.getText()
    }, { timeout: 15_000 }).toContain("While you were away")
  })

  test("refuses an app that is not installed", async ({ device }) => {
    const message = await device.sendPush("dev.tapsmith.not.installed", { title: "Nobody home" })
      .then(() => "", (e: Error) => e.message)
    expect(message).toContain("dev.tapsmith.not.installed: it is not installed")
  })
})
