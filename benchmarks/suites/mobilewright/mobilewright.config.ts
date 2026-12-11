// The harness (../../run.mjs) sets BENCH_PLATFORM and BENCH_DEVICE, installs and resets the app,
// and runs one file per invocation: `npx mobilewright test tests/<scenario>.test.ts`.
import { execFileSync } from "node:child_process"
import { defineConfig } from "mobilewright"

const platform = process.env.BENCH_PLATFORM === "ios" ? "ios" : "android"

// Mobilewright names an Android emulator by its AVD name, not by its adb serial.
function deviceId(device: string | undefined) {
  if (!device || platform !== "android" || !/^emulator-\d+$/.test(device)) return device
  const out = execFileSync("adb", ["-s", device, "emu", "avd", "name"], { encoding: "utf8" })
  return out.split(/\r?\n/)[0].trim()
}
const id = deviceId(process.env.BENCH_DEVICE)

export default defineConfig({
  platform,
  bundleId: "dev.tapsmith.bench",
  ...(id ? { deviceId: id } : {}),
  testDir: "tests",
  // The Detox and WebdriverIO suites allow 300 s per test too: S4 under load outlasts the 30 s default.
  timeout: 300_000,
  workers: 1,
  retries: 0,
})
