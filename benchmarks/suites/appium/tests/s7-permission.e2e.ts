import { browser } from "@wdio/globals"
import { id, see, tap, text } from "./helpers.js"

describe("S7", () => {
  it("accept a permission dialog", async () => {
    await tap(id("open-s7"))
    await tap(id("request-location"))
    if (browser.isAndroid) {
      await tap(browser.$('android=new UiSelector().resourceId("com.android.permissioncontroller:id/permission_allow_foreground_only_button")'))
    } else {
      // The system alert is SpringBoard's; XCUITest's alert commands answer it.
      await browser.waitUntil(async () => (await browser.execute("mobile: alert", { action: "getButtons" }) as string[]).length > 0)
      await browser.execute("mobile: alert", { action: "accept", buttonLabel: "Allow While Using App" })
    }
    await see(text("Location: granted"))
  })
})
