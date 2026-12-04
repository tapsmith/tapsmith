import { describe, expect, openScreen, test } from "./fixtures.js"

// A SwiftUI compact DatePicker shows its date on a button labelled "Date
// Picker", its caption a separate text (PILOT-1590). It is found by its
// caption with getByLabel, as Playwright finds an input by its label; the
// date is its value, and the text getByText and allTextContents() read.
describe("Native: date pickers", () => {
  test("a date picker is found by its caption and holds its date", async ({ device, pickers }) => {
    await openScreen(device, "pickers")
    await expect(pickers.datePicker("Due")).toBeVisible()
    await expect(pickers.datePicker("Due")).toHaveValue("15 Jan 2027")
    await expect(pickers.datePicker("Due")).toHaveAccessibleName("Due")
    await expect(pickers.datePicker("Reminder")).toHaveValue("09:30, 15 Jan 2027")
    await expect(pickers.datePicker("Start")).toHaveValue("2 Mar 2027")
  })

  test("the date it shows is text, as allTextContents() reads it", async ({ device, pickers }) => {
    await openScreen(device, "pickers")
    await expect(pickers.datePicker("Due")).toBeVisible()
    expect(await device.getByRole("button").allTextContents()).toContain("15 Jan 2027")
    // "Due"'s button, and the date part of "Reminder"'s.
    await expect(pickers.shownDate("15 Jan 2027")).toHaveCount(2)
    await expect(pickers.shownDate("2 Mar 2027")).toHaveCount(2)
    // A date and time picker's text is its parts, each a button of its own.
    await expect(device.getByText("09:30", { exact: true })).toHaveCount(1)
    // A row's text holds the date its picker shows: "Due"'s and "Reminder"'s.
    await expect(pickers.row("15 Jan 2027")).toHaveCount(2)
    await expect(pickers.row("Due")).toContainText("15 Jan 2027")
  })

  test("a hidden caption labels its picker but is no text", async ({ device, pickers }) => {
    await openScreen(device, "pickers")
    await expect(pickers.datePicker("Hidden caption")).toHaveValue("2 Mar 2027")
    await expect(device.getByText("Hidden caption")).toHaveCount(0)
    // A caption on screen is text, and only its own picker's label.
    await expect(device.getByText("Start", { exact: true })).toHaveCount(1)
    await expect(device.getByLabel("Start")).toHaveCount(1)
  })

  test("picking a date updates the picker's value", async ({ device, pickers }) => {
    await openScreen(device, "pickers")
    await pickers.datePicker("Due").tap()
    await pickers.day("Wednesday 20 January").tap()
    // The open calendar is modal: the screen under it is out of reach until
    // a tap outside it, below it here, closes it.
    const outside = await pickers.dismissRegion.boundingBox()
    expect(outside).not.toBeNull()
    await device.tapXY(outside!.x + outside!.width / 2, outside!.y + outside!.height * 0.85)
    await expect(pickers.day("Wednesday 20 January")).toBeHidden()
    await expect(pickers.datePicker("Due")).toHaveValue("20 Jan 2027")
    await expect(pickers.chosen("20 January 2027, Vanilla")).toBeVisible()
    await expect(pickers.shownDate("20 Jan 2027")).toBeVisible()
  })

  test("a menu picker is a button named by its caption and its choice", async ({ device, pickers }) => {
    await openScreen(device, "pickers")
    await expect(pickers.menu("Flavour")).toHaveAccessibleName("Flavour, Vanilla")
    await expect(pickers.menu("Vanilla")).toHaveCount(1)
  })
})
