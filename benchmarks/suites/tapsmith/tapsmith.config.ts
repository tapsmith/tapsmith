// The harness (../../run.mjs) sets BENCH_PLATFORM and BENCH_DEVICE, resets the app, and runs one
// test file per invocation: `npx tapsmith test tests/<scenario>.test.ts`.
//
// TAPSMITH_BENCH_LOCAL_STACK=<path to a Tapsmith checkout> benchmarks an unreleased build: the
// daemon and agents that checkout built (cargo build --release, the agent's assembleDebug and
// assembleDebugAndroidTest, and the iOS agent's build-for-testing into ios-agent/.build-sim).
// Link node_modules/tapsmith to its packages/tapsmith too.
import { readdirSync } from "node:fs"
import path from "node:path"
import { defineConfig } from "tapsmith"

const platform = process.env.BENCH_PLATFORM === "ios" ? "ios" : "android"
const device = process.env.BENCH_DEVICE
const local = process.env.TAPSMITH_BENCH_LOCAL_STACK

function localStack(root: string) {
  const xctestrun = () => {
    const products = path.join(root, "ios-agent/.build-sim/Build/Products")
    const file = readdirSync(products).find((f) => /-arm64\.xctestrun$/.test(f))
    if (!file) throw new Error(`no arm64 .xctestrun in ${products}`)
    return path.join(products, file)
  }
  return {
    daemonBin: path.join(root, "packages/tapsmith-core/target/release/tapsmith-core"),
    ...(platform === "android"
      ? {
          agentApk: path.join(root, "agent/app/build/outputs/apk/debug/app-debug.apk"),
          agentTestApk: path.join(root, "agent/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"),
        }
      : { iosXctestrun: xctestrun() }),
  }
}

export default defineConfig({
  platform,
  package: "dev.tapsmith.bench",
  ...(local ? localStack(path.resolve(local)) : {}),
  ...(platform === "android"
    ? { apk: "../../app/build/android/app-release.apk", ...(device ? { device } : {}) }
    : { app: "../../app/build/ios/TapsmithBench.app", ...(device ? { simulator: device } : {}) }),
  testMatch: ["tests/**/*.test.ts"],
  workers: 1,
  retries: 0,
  screenshot: "never",
})
