// WebdriverIO's test runner with Appium (UiAutomator2 on Android, XCUITest on iOS), started by
// @wdio/appium-service as most WebdriverIO projects do. The harness (../../run.mjs) sets
// BENCH_PLATFORM and BENCH_DEVICE, resets the app, and runs one spec per invocation
// (`npx wdio run wdio.conf.ts --spec tests/<scenario>.e2e.ts`), or several for the suite run.
import path from "node:path"

const ios = process.env.BENCH_PLATFORM === "ios"
const device = process.env.BENCH_DEVICE
const APP_ID = "dev.tapsmith.bench"
// The drivers `npm run setup` installed into this folder.
process.env.APPIUM_HOME ??= path.resolve(".appium")

export const config: WebdriverIO.Config = {
  runner: "local",
  specs: ["./tests/**/*.e2e.ts"],
  maxInstances: 1,
  logLevel: "error",
  waitforTimeout: 30000,
  connectionRetryCount: 1,
  // The first session on a simulator builds WebDriverAgent, which takes minutes.
  connectionRetryTimeout: 600000,
  framework: "mocha",
  mochaOpts: { ui: "bdd", timeout: 400000 },
  reporters: ["spec"],
  // The service knows Appium is up only from its info-level "listener started" line, so Appium's
  // log level must stay at info or below: at "error" the service waits out appiumStartTimeout.
  services: [["appium", { command: "appium", appiumStartTimeout: 300000, args: { relaxedSecurity: true, logLevel: "info" } }]],
  capabilities: [
    ios
      ? {
          platformName: "iOS",
          "appium:automationName": "XCUITest",
          "appium:app": path.resolve("../../app/build/ios/TapsmithBench.app"),
          "appium:bundleId": APP_ID,
          "appium:noReset": true,
          // A new session per spec file: start the app afresh for each, as a suite of files needs.
          "appium:forceAppLaunch": true,
          ...(device ? { "appium:udid": device } : {}),
        }
      : {
          platformName: "Android",
          "appium:automationName": "UiAutomator2",
          "appium:app": path.resolve("../../app/build/android/app-release.apk"),
          "appium:appPackage": APP_ID,
          "appium:appActivity": ".MainActivity",
          "appium:noReset": true,
          // A new session per spec file: start the app afresh for each, as a suite of files needs.
          "appium:forceAppLaunch": true,
          ...(device ? { "appium:udid": device } : {}),
        },
  ],
}
