// Section headers in the action list: lifecycle groups (BEFORE ALL, BEFORE
// EACH, TEST BODY, …) and the runner's APP RESET fixture section. Groups are
// flat headers, so the runner emits the reset as a sibling section *before*
// the hooks group; the panel hides sections that have nothing to show.

import { test, expect } from "../fixtures.js"
import { actionEvent, assertionEvent } from "../trace-builder.js"
import { solidPng } from "../../png.js"
import type { ActionTraceEvent, GroupTraceEvent } from "../../trace-types.js"

const BASE = 1_700_000_000_000
const group = (type: "group-start" | "group-end", name: string, at: number): GroupTraceEvent =>
  ({ type, name, actionIndex: 0, timestamp: BASE + at })

/** The wall-clock fields the recorder adds to an action, which the list's durations come from. */
const timed = (event: ActionTraceEvent, at: number): ActionTraceEvent =>
  ({ ...event, startTime: BASE + at, endTime: BASE + at + event.duration, wallDuration: event.duration })

/** A per-file trace as the runner records it: reset → beforeAll hook → test. */
const FILE_TRACE = {
  events: [
    group("group-start", "App reset", 0),
    actionEvent({ actionIndex: 0, action: "resetApp" }),
    group("group-end", "App reset", 10),
    group("group-start", "beforeAll Hooks", 20),
    actionEvent({ actionIndex: 1, action: "openDeepLink" }),
    assertionEvent({ actionIndex: 2, assertion: "toBeVisible" }),
    group("group-end", "beforeAll Hooks", 30),
    group("group-start", "beforeEach Hooks", 40),
    group("group-end", "beforeEach Hooks", 41),
    group("group-start", "Test", 50),
    assertionEvent({ actionIndex: 3, assertion: "toHaveText" }),
    group("group-end", "Test", 60),
  ],
}

test.describe("Action list sections", () => {
  test("shows the app reset as its own section ahead of the hooks it precedes", async ({ viewer, actions }) => {
    await viewer.open(FILE_TRACE)

    await expect(actions.groups).toHaveText(["APP RESET", "BEFORE ALL", "TEST BODY"])
    // The hook's own actions sit under BEFORE ALL, not under the reset.
    const rows = actions.list.locator('[data-testid="action-group"], [data-testid="action-item"]')
    await expect(rows).toHaveText([
      /APP RESET/, /resetApp/,
      /BEFORE ALL/, /openDeepLink/, /toBeVisible/,
      /TEST BODY/, /toHaveText/,
    ])
  })

  test("hides a section that has nothing in it", async ({ viewer, actions }) => {
    await viewer.open(FILE_TRACE)
    // beforeEach Hooks is present in the trace but empty.
    await expect(actions.groups.filter({ hasText: "BEFORE EACH" })).toHaveCount(0)
  })

  test("hides a section whose every row the filter removes", async ({ viewer, actions, page }) => {
    await viewer.open(FILE_TRACE)

    await page.getByLabel("Filter actions").fill("toHaveText")
    await expect(actions.items).toHaveText([/toHaveText/])
    await expect(actions.groups).toHaveText(["TEST BODY"])

    await page.getByLabel("Filter actions").fill("")
    await expect(actions.groups).toHaveText(["APP RESET", "BEFORE ALL", "TEST BODY"])
  })

  test("keeps a section whose reset was satisfied by preparation (summary row only)", async ({ viewer, actions }) => {
    await viewer.open({
      events: [
        group("group-start", "App reset", 0),
        actionEvent({ actionIndex: 0, action: "appReset" }),
        group("group-end", "App reset", 10),
        group("group-start", "Test", 20),
        assertionEvent({ actionIndex: 1, assertion: "toBeVisible" }),
        group("group-end", "Test", 30),
      ],
    })
    await expect(actions.groups).toHaveText(["APP RESET", "TEST BODY"])
  })

  // The runner's `appState` restore records its two steps without screenshots:
  // the app is stopped between them. The step after the reset has the first one.
  test("shows an appState restore's steps, timed, without screenshots", async ({ viewer, actions, screenshotPanel }) => {
    await viewer.open({
      events: [
        group("group-start", "App reset", 0),
        timed(actionEvent({ actionIndex: 0, action: "restoreAppState", category: "device", duration: 1300 }), 0),
        timed(actionEvent({ actionIndex: 1, action: "restartApp", category: "device", duration: 2100 }), 1300),
        group("group-end", "App reset", 10),
        group("group-start", "Test", 20),
        assertionEvent({ actionIndex: 2, assertion: "toBeVisible", screenshots: { before: true } }),
        group("group-end", "Test", 30),
      ],
      screenshots: { "screenshots/action-002-before.png": solidPng(270, 600) },
    })
    await expect(actions.groups).toHaveText(["APP RESET", "TEST BODY"])
    await expect(actions.item("restoreAppState")).toContainText("1300ms")
    await expect(actions.item("restartApp")).toContainText("2100ms")

    // Nothing depicts the stopped app …
    await actions.item("restoreAppState").click()
    await expect(screenshotPanel.emptyState).toBeVisible()
    await expect(screenshotPanel.image).toHaveCount(0)
    // … and the relaunch shows the screen the test starts on.
    await actions.item("restartApp").click()
    await expect(screenshotPanel.image).toBeVisible()
  })

  // A later test's trace replays the file's setup, but starts on the screen the
  // test before it left.
  test("a replayed restore does not show the screen another test left", async ({ viewer, actions, screenshotPanel }) => {
    await viewer.open({
      events: [
        group("group-start", "App reset", 0),
        timed(actionEvent({ actionIndex: 0, action: "restoreAppState", category: "device", duration: 1300 }), 0),
        timed(actionEvent({ actionIndex: 1, action: "restartApp", category: "device", duration: 2100 }), 1300),
        { ...group("group-end", "App reset", 10), actionIndex: 2, otherTestsFollow: true },
        assertionEvent({ actionIndex: 2, assertion: "toBeVisible", screenshots: { before: true } }),
      ],
      screenshots: { "screenshots/action-002-before.png": solidPng(270, 600) },
    })
    await actions.item("restartApp").click()
    await expect(screenshotPanel.emptyState).toBeVisible()
    await expect(screenshotPanel.image).toHaveCount(0)
    await actions.item("toBeVisible").click()
    await expect(screenshotPanel.image).toBeVisible()
  })

  test("shows the error of an appState restore that failed", async ({ viewer, actions, detailTabs, screenshotPanel }) => {
    const error = "tar extract failed: not a gzip file"
    await viewer.open({
      metadata: { testStatus: "failed" },
      events: [
        group("group-start", "App reset", 0),
        actionEvent({ actionIndex: 0, action: "restoreAppState", category: "device", success: false, error }),
        group("group-end", "App reset", 10),
      ],
    })
    await actions.item("restoreAppState").click()
    await expect(screenshotPanel.emptyState).toBeVisible()
    await detailTabs.select("Errors")
    await expect(detailTabs.errorEntries).toContainText([error])
  })
})
