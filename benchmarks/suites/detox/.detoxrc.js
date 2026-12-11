/**
 * Detox runs the app's instrumented release build (../../app/build.sh <platform> detox), the
 * only tool that gets a build of its own. The harness (../../run.mjs) sets BENCH_DEVICE, resets
 * the app, and runs one test per invocation:
 *   npx detox test -c <ios|android> e2e/<scenario>.test.js
 */
const device = process.env.BENCH_DEVICE
module.exports = {
  testRunner: { args: { $0: "jest", config: "e2e/jest.config.js" }, jest: { setupTimeout: 120000 } },
  apps: {
    ios: { type: "ios.app", binaryPath: "../../app/build/ios-detox/TapsmithBench.app" },
    android: {
      type: "android.apk",
      binaryPath: "../../app/build/android-detox/app-release.apk",
      testBinaryPath: "../../app/build/android-detox/app-release-androidTest.apk",
    },
  },
  devices: {
    simulator: { type: "ios.simulator", device: device ? { id: device } : { type: "iPhone 17" } },
    emulator: { type: "android.attached", device: { adbName: device || ".*" } },
  },
  configurations: {
    ios: { device: "simulator", app: "ios" },
    android: { device: "emulator", app: "android" },
  },
}
