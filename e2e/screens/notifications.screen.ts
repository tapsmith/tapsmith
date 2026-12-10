import { Device, expect } from "tapsmith"

/** The test app's notifications screen: the receiving end of `device.sendPush()`. */
export class NotificationsScreen {
  constructor(private device: Device) {}

  get heading() { return this.device.getByRole("header", { name: "Notifications" }).first() }
  /** Asks for notification permission: provisional on iOS (no alert), Android's runtime dialog unless already granted. */
  get allowButton() { return this.device.getByRole("button", { name: "Allow notifications" }) }
  /** The permission the app last read ("unknown", "granted", "provisional"…). */
  get permission() { return this.device.getByTestId("notification-permission") }
  /** "Received N": how many pushes the app's foreground listener has seen. */
  get receivedCount() { return this.device.getByTestId("push-count") }
  /** The last foreground push's title, body and data (`key=value, …`). */
  get lastTitle() { return this.device.getByTestId("push-title") }
  get lastBody() { return this.device.getByTestId("push-body") }
  get lastData() { return this.device.getByTestId("push-data") }
  /** Lists the notifications the system holds for the app into `delivered`. */
  get listDeliveredButton() { return this.device.getByRole("button", { name: "List delivered notifications" }) }
  get clearDeliveredButton() { return this.device.getByRole("button", { name: "Clear delivered notifications" }) }
  /** The titles of the notifications the system holds for the app, "(none)" when there are none. */
  get delivered() { return this.device.getByTestId("delivered-notifications") }

  async open() {
    await this.device.openDeepLink("tapsmithtest:///notifications")
    await expect(this.heading).toBeVisible()
  }
}
