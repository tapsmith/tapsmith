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

// Swipes up until the element is displayed: rows of a virtualised list exist only once
// they're near the screen. Up to 50 swipes, the limit the other suites use for S4.
export async function scrollTo(el: ChainablePromiseElement) {
  const { width, height } = await browser.getWindowSize()
  for (let i = 0; i < 50 && !(await el.isDisplayed()); i++) {
    await browser
      .action("pointer", { parameters: { pointerType: "touch" } })
      .move({ x: Math.round(width / 2), y: Math.round(height * 0.75) })
      .down()
      .move({ x: Math.round(width / 2), y: Math.round(height * 0.35), duration: 300 })
      .up()
      .perform()
  }
  await el.waitForDisplayed()
}

export async function pressEnter() {
  if (browser.isAndroid) await browser.pressKeyCode(66)
  else await browser.keys(["\n"])
}

type ChainablePromiseElement = ReturnType<typeof $>
