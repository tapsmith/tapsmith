// Selectors and actions written the way Appium tests usually are: the platform's own selector
// for a testID (a UiSelector resource id on Android, the accessibility identifier on iOS),
// waitForDisplayed() before every action, click() and setValue().
import { $, browser } from "@wdio/globals"

export const id = (testId: string) =>
  browser.isAndroid ? $(`android=new UiSelector().resourceId("${testId}")`) : $(`~${testId}`)

// The element showing exactly this text. On iOS the app element and React Native's containers
// carry the same label, and a text can be listed twice: take the first text or button, as
// Appium tests usually do (WebdriverIO's strict mode would refuse several matches).
export const text = (value: string) =>
  browser.isAndroid
    ? $(`android=new UiSelector().text("${value}")`)
    : $(`-ios predicate string:(label == "${value}" OR value == "${value}") AND type IN {'XCUIElementTypeStaticText', 'XCUIElementTypeButton'}`, {
        strict: false,
      })

export async function tap(el: ChainablePromiseElement) {
  await el.waitForDisplayed()
  await el.click()
}

export async function see(el: ChainablePromiseElement) {
  await el.waitForDisplayed()
}

export async function type(el: ChainablePromiseElement, value: string) {
  await el.waitForDisplayed()
  await el.setValue(value)
}

// Scrolls a virtualised list until the element is displayed, the way each driver documents it: on
// Android, UiAutomator's UiScrollable (rows exist only once they're near the screen, so it scrolls
// and searches as it goes); on iOS, the XCUITest driver's `mobile: scroll`, one screen at a time,
// because XCTest can only scroll to an element that already exists. Up to 100 scrolls, the limit
// every suite uses for S4.
export async function scrollTo(testId: string) {
  if (browser.isAndroid) {
    await $(
      `android=new UiScrollable(new UiSelector().scrollable(true)).setMaxSearchSwipes(100).scrollIntoView(new UiSelector().resourceId("${testId}"))`,
    ).waitForDisplayed()
    return
  }
  const el = $(`~${testId}`)
  for (let i = 0; i < 100 && !(await el.isDisplayed()); i++) {
    await browser.execute("mobile: scroll", { direction: "down" })
  }
  await el.waitForDisplayed()
}

export async function pressEnter() {
  if (browser.isAndroid) await browser.pressKeyCode(66)
  else await browser.keys(["\n"])
}

type ChainablePromiseElement = ReturnType<typeof $>
