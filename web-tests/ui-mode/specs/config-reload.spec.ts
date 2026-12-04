// Config hot-reload: what the page shows when the server reloads the config.
//
// The server reloads `tapsmith.config.*` when it is saved, and reports the
// outcome two ways: a short notice saying what the reload affected, and a
// `config-status` that stays on screen until the next save changes it — a save
// that failed to load (the session keeps its config) or changes that need UI
// mode restarted.

import { test, expect } from "../fixtures.js"
import { idleSeed, singleFileTree } from "../messages/scenarios.js"
import type { ServerMessage } from "../../protocol.js"

const CONFIG = "/project/tapsmith.config.ts"

const failed: ServerMessage = {
  type: "config-status",
  error: { message: "Failed to load config file /project/tapsmith.config.ts:3:9: Expected \"}\" but found \";\"", filePath: CONFIG },
  restartRequired: [],
}

const clean: ServerMessage = { type: "config-status", restartRequired: [] }

test.describe("Config reload", () => {
  test("shows a save that did not load, with the file and the error, until a save loads", async ({ app, runControls }) => {
    const ui = app
    ui.send(failed)
    await expect(runControls.configStatus).toHaveRole("alert")
    await expect(runControls.configStatus).toContainText(CONFIG)
    await expect(runControls.configStatus).toContainText("keeps running on the config it had")
    await expect(runControls.configStatus).toContainText("Expected \"}\" but found \";\"")

    // Not dismissed by a click: it describes the config, not an event.
    await runControls.configStatus.click()
    await expect(runControls.configStatus).toBeVisible()

    ui.send(clean, { type: "notice", message: "Config reloaded: run settings apply from the next run." })
    await expect(runControls.configStatus).toHaveCount(0)
    await expect(runControls.notification).toHaveText("Config reloaded: run settings apply from the next run.")
  })

  test("names the changes that need UI mode restarted", async ({ app, runControls }) => {
    const ui = app
    ui.send({ type: "config-status", restartRequired: ["workers", "projects.ios"] })
    await expect(runControls.configStatus).toHaveRole("status")
    await expect(runControls.configStatus).toContainText(
      "The config has changes that need a restart. Restart UI mode to apply: workers, projects.ios.",
    )
  })

  test("keeps the config banner while a run notice comes and goes", async ({ app, runControls }) => {
    const ui = app
    ui.send(failed, { type: "notice", message: "The config changed: it applies when this run finishes." })
    await expect(runControls.notification).toHaveText("The config changed: it applies when this run finishes.")
    await expect(runControls.configStatus).toBeVisible()
  })

  test("shows the status the server pushes on connect", async ({ ui, runControls }) => {
    ui.seed([...idleSeed(singleFileTree()), failed])
    await ui.open()
    await expect(runControls.configStatus).toContainText(CONFIG)
  })

  test("pushes only the person's own choice on reconnect, so the config's defaults stay the config's", async ({ ui, runControls }) => {
    ui.seed([
      ...idleSeed(singleFileTree()),
      { type: "workers-info", workers: [{ workerId: 0, deviceSerial: "emulator-5554", displayName: "Pixel_7", platform: "android" }] },
      { type: "preferences", preferences: { prepareBetweenRuns: true, prepareDelayMs: 2_000 } },
    ])
    await ui.open()
    await runControls.workerChip("Pixel_7").click({ button: "right" })
    await runControls.workerMenu(0).getByRole("menuitemcheckbox", { name: /Prepare device between runs/ }).click()
    await ui.waitForMessage("set-preferences")
    ui.clearReceived()

    ui.drop()
    await expect.poll(() => ui.connections, { timeout: 5000 }).toBe(2)
    const replayed = await ui.waitForMessage("set-preferences")
    expect(replayed.preferences).toEqual({ prepareBetweenRuns: false })
  })
})
