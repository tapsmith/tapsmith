// e2e (by TesterArmy) with its mobile engine. Only deterministic steps are used (locators,
// actions and `expect`): no `agent` steps, so no model is configured or called.
// The harness (../../run.mjs) sets BENCH_PLATFORM and BENCH_DEVICE, installs and resets the app,
// and runs one file per invocation: `npx e2e run tests/<scenario>.e2e.ts`.
import { mobile } from "@e2e-dev/mobile"
import type { E2EConfig } from "e2e"

const platform = process.env.BENCH_PLATFORM === "ios" ? "ios" : "android"

export default {
  targets: [
    {
      name: platform,
      engine: mobile({ platform, device: process.env.BENCH_DEVICE }),
      app: { bundleId: "dev.tapsmith.bench" },
    },
  ],
  // No retries, like every other suite: a run that needs a second attempt counts as a failure.
  retries: 0,
  workers: 1,
} satisfies E2EConfig
