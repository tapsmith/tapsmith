# Playwright for Mobile Apps

Playwright tests web pages in browsers. Its [experimental Android support](https://playwright.dev/docs/api/class-android) automates Chrome for Android and Android WebView, and its [`AndroidDevice`](https://playwright.dev/docs/api/class-androiddevice) class can tap, fill and swipe native widgets by selector, but native screens get no locators or web-first assertions. Tapsmith brings Playwright's way of testing to native apps. It has the same test runner shape, the same locators and auto-waiting, the same web-first assertions, network routes, a trace viewer and UI mode, all running against real emulators, simulators and phones.

This page is for people who already know Playwright. It maps each Playwright concept to its Tapsmith equivalent and lists what works differently on a phone. If you haven't installed Tapsmith yet, start with [Getting started](getting-started.md).

## A test side by side

A Playwright test for a sign-in form:

```typescript
import { test, expect } from "@playwright/test";

test("signs in", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("correct-horse");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Welcome, Ada")).toBeVisible();
});
```

The same test for a native app:

```typescript
import { test, expect } from "tapsmith";

test("signs in", async ({ device }) => {
  await device.getByLabel("Email").type("ada@example.com");
  await device.getByLabel("Password").type("correct-horse");
  await device.getByRole("button", { name: "Sign in" }).tap();
  await expect(device.getByText("Welcome, Ada")).toBeVisible();
});
```

The differences are the ones a phone makes: the fixture is `device` rather than `page`, you `tap()` rather than `click()`, and there is no `goto()`, because Tapsmith installs and launches the app for you (or opens a screen with [`device.openDeepLink()`](api-reference.md#deviceopendeeplinkuri-string-options-opendeeplinkoptions-promisevoid)).

## Concept map

| Playwright | Tapsmith | Notes |
|---|---|---|
| `playwright.config.ts`, `defineConfig()` | `tapsmith.config.ts`, `defineConfig()` | `npx tapsmith init` writes one for you. [Configuration](configuration.md) |
| `page` fixture | `device` fixture | One device per worker. Tests that need two phones get a `devices` fixture ([Multi-device tests](multi-device.md)) |
| `test`, `test.describe`, hooks, `test.use()` | Same names | [Test runner API](api-reference.md#test-runner) |
| `test.extend()` fixtures | Same, test- and worker-scoped | [Custom fixtures](writing-tests.md#custom-fixtures-with-testextend) |
| Projects with `dependencies` | Same | Also how you target several devices: one project per device ([Projects](configuration.md#projects-with-per-device-targeting)) |
| `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, `getByTestId` | Same names | Matched against the accessibility tree instead of the DOM. [Locators](locators.md) |
| `locator.filter()`, `and()`, `or()`, `first()`, `last()`, `nth()` | Same | |
| `click()`, `dblclick()`, `fill()` | `tap()`, `doubleTap()`, `clearAndType()` | Calling the Playwright name throws an error that names the Tapsmith method |
| `textContent()`, `innerText()` | `getText()` | |
| Mouse and touchscreen APIs | `swipe()`, `scroll()`, `scrollIntoView()`, `longPress()`, `dragTo()`, `pinchIn()`, `pinchOut()` | [ElementHandle actions](api-reference.md#actions) |
| Actionability checks before an action | Same idea: an action waits for its element to be visible, and a tap also waits for it to be enabled and not covered (by the keyboard, a sheet or another view) | [Waiting strategies](writing-tests.md#waiting-strategies) |
| Web-first assertions: `toBeVisible()`, `toHaveText()`, `toHaveCount()`, … | Same, retried until they pass or time out | [Assertions](api-reference.md#assertions) |
| `expect.soft()`, `expect.poll()` | Same | |
| `page.route()`, `route.fulfill()`, `continue()`, `abort()`, `fetch()` | `device.route()` with the same `Route` methods | Works on the app's own HTTP and HTTPS traffic; Android emulators need a Google APIs or AOSP image for HTTPS ([requirements](network.md#android-emulator-image-requirements)). [Network interception](network.md) |
| `page.waitForRequest()`, `waitForResponse()` | `device.waitForRequest()`, `waitForResponse()` | |
| `request` fixture | `request` fixture | Call your backend from a test to seed data. [API testing](writing-tests.md#api-testing-with-the-request-fixture) |
| `storageState` | `device.saveAppState()` and `test.use({ appState })` | Sign in once in a setup project, restore the app's data before each test file, or each test with `appResetScope: "test"`. [Authentication patterns](writing-tests.md#authentication-patterns) |
| Frames | `device.webview()` | Switches into a WebView, where CSS selectors work. [WebView testing](webview.md) |
| `trace: 'retain-on-failure'`, `show-trace` | Same modes, `npx tapsmith show-trace` | Each action has a screenshot, the view hierarchy and the network calls. [Trace viewer](trace-viewer.md) |
| UI mode (`--ui`), the locator picker | `npx tapsmith test --ui`, with a live device mirror and a locator picker | [UI mode](ui-mode.md) |
| `--workers`, `--shard`, `merge-reports` | Same flags and command | Each worker drives its own emulator or simulator. [Parallel execution](parallel-and-sharding.md) |
| `--grep`, `--last-failed`, `--project`, `--list` | Same | [CLI](api-reference.md#cli) |
| Reporters (`list`, `line`, `dot`, `json`, `html`, `junit`, `github`, `blob`) | Same names, `show-report` for the HTML report | [Reporters](api-reference.md#reporters) |
| Playwright MCP | `npx tapsmith mcp-server` | An agent sees the live screen, checks locators and runs tests. [MCP server](mcp-server.md) |

## What works differently on a phone

**Tests in a file share the app.** Playwright gives every test a fresh browser context. Starting a native app from nothing takes seconds, not milliseconds, so Tapsmith resets the app once per test file by default and the tests in a file run in order against the same app. Add `test.use({ appResetScope: "test" })` to a file whose tests each need a fresh app. React Native apps that mount the warm reset hooks reset in-process in about a second ([Warm app reset](warm-reset.md)). [Test isolation](writing-tests.md#test-isolation) has the details.

**Locators read the accessibility tree.** There is no DOM, so there are no CSS selectors for native screens, and XPath (`locator({ xpath })`) is an Android-only last resort ([Locators](locators.md#priority-4--xpath-discouraged-android-only)). The `getBy*` locators match the roles, labels and text that iOS and Android expose to assistive technologies, so they also check that your app is accessible. Inside a WebView, CSS selectors work as usual.

**Workers are devices.** A worker in Playwright is a process with a browser; in Tapsmith it also holds a device. `workers: 4` means four emulators or simulators, which Tapsmith can launch for you, and each project can target its own device or platform.

**Some test runner APIs aren't there yet.** `test.step()`, `test.fixme()`, `test.fail()`, `test.slow()`, `test.info()`, `expect.extend()` and a few others throw a clear error, most of them naming an alternative, such as `device.tracing.group()` for `test.step()`. [Playwright APIs not supported yet](api-reference.md#playwright-apis-not-supported-yet) has the list.

**There is no browser to configure.** There are no viewports, user agents or browser channels. The device is the emulator, simulator or phone the project names, and the app is the build you point the config at.

## Where to go next

- [Getting started](getting-started.md): install Tapsmith, build your app and run a first test.
- [Locators](locators.md): which locator to use for each kind of element on iOS and Android.
- [Writing tests](writing-tests.md): screen objects, test isolation and fixtures.
- [Testing React Native and Expo apps](react-native-e2e-testing.md): a walkthrough for React Native teams.
- How Tapsmith compares with the mobile tools: [Maestro](https://tapsmith.dev/compare/tapsmith-vs-maestro/), [Detox](https://tapsmith.dev/compare/tapsmith-vs-detox/) and [Appium](https://tapsmith.dev/compare/tapsmith-vs-appium/).
