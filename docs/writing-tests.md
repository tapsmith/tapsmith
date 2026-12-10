# Writing Tests

This guide covers the patterns and practices for writing reliable, maintainable Tapsmith tests. If you are new to Tapsmith, start with [Getting Started](getting-started.md) first, then return here.

## Test structure

A Tapsmith test file imports from `tapsmith` and uses the `test()` function to define tests. Each test receives fixtures -- most commonly `device`, which is your handle to the mobile device under test.

```typescript
import { test, expect } from "tapsmith"

test("home screen shows welcome message", async ({ device }) => {
  await expect(device.getByText("Welcome")).toBeVisible()
})
```

Use `describe()` (or Playwright's spelling, `test.describe()`) to group related tests. Groups share hooks and make test output easier to scan:

```typescript
import { test, describe, expect, beforeAll } from "tapsmith"

describe("Login screen", () => {
  beforeAll(async ({ device }) => {
    await device.getByDescription("Login Form").tap()
  })

  test("shows email and password fields", async ({ device }) => {
    await expect(device.getByRole("textfield", { name: "Email" })).toBeVisible()
    await expect(device.getByRole("textfield", { name: "Password" })).toBeVisible()
  })

  test("sign in button starts disabled", async ({ device }) => {
    await expect(device.getByRole("button", { name: "Sign in" })).toBeDisabled()
  })
})
```

Tests in a file share the app: Tapsmith resets it once per file, so a test starts on the screen, keyboard and state the previous test left. A file whose tests each need a fresh app adds `test.use({ appResetScope: "test" })` ([Test isolation](#test-isolation)).

Every import you need comes from the `tapsmith` package: `test`, `describe`, `expect`, `beforeAll`, `afterAll`, `beforeEach`, `afterEach`, `flushSoftErrors`, `Device`, and the config utilities.

A file that fails to load — an import of a module that doesn't exist, or an error thrown at the top level or inside a `describe()` callback — runs none of its tests. It is reported as one failed result, `<file name> — failed to load`, with the error and a code frame pointing at the line. `tapsmith test` loads every file before it touches a device, so it reports such a file at once and runs nothing until it is fixed; UI mode and watch mode run the rest and pick the file up again once you fix it.

---

## Screen object pattern

The screen object pattern is the recommended way to abstract your locators. It is the mobile equivalent of Playwright's page object model. A screen class wraps the locators for a single screen of your app, keeping locators out of test logic and making changes to your UI a one-line fix.

### Defining a screen object

Create a file alongside your tests (or in a `screens/` directory):

```typescript
// screens/login.screen.ts
import { Device } from "tapsmith"

export class LoginScreen {
  constructor(private device: Device) {}

  get heading() { return this.device.getByText("Sign In", { exact: true }) }
  get emailField() { return this.device.getByRole("textfield", { name: "Email" }) }
  get passwordField() { return this.device.getByRole("textfield", { name: "Password" }) }
  get signInButton() { return this.device.getByRole("button", { name: "Sign in" }) }
  get forgotPasswordLink() { return this.device.getByDescription("Forgot password") }

  async login(email: string, password: string) {
    await this.emailField.clearAndType(email)
    await this.passwordField.clearAndType(password)
    // The keyboard is still up: tap() puts it away first on a React Native
    // ScrollView. Without one, hideKeyboard() first if it covers the button.
    await this.signInButton.tap()
  }
}
```

### Using screen objects in tests

```typescript
import { test, describe, expect, beforeAll } from "tapsmith"
import { LoginScreen } from "../screens/login.screen.js"

describe("Login screen", () => {
  beforeAll(async ({ device }) => {
    await device.getByDescription("Login Form").tap()
  })

  test("shows the sign in heading", async ({ device }) => {
    const login = new LoginScreen(device)
    await expect(login.heading).toBeVisible()
  })

  test("can type into email field", async ({ device }) => {
    const login = new LoginScreen(device)
    await login.emailField.type("test@example.com")
    await expect(login.emailField).toHaveValue("test@example.com")
  })

  test("successful login flow", async ({ device }) => {
    const login = new LoginScreen(device)
    await login.login("test@example.com", "password123")
    await expect(device.getByText("Login successful!")).toBeVisible()
  })
})
```

### Guidelines

- **One class per screen.** If a screen has clearly distinct sections (e.g. a header and a scrollable list), expose them as getter groups within the same class.
- **Use getters, not constructor assignments.** Getters like `get emailField()` create a fresh locator on every access, which is the correct behavior -- locators are lazy references that resolve at action time.
- **Encapsulate multi-step flows.** Wrap common sequences (login, add to cart, navigate to settings) as methods on the screen class. Tests read better when they describe intent (`login.login(email, password)`) rather than mechanism.
- **Keep assertions in tests, not screen objects.** Screen objects provide locators and actions. Tests decide what to assert.

---

## Test isolation

Tapsmith resets the app for you, but by default only **once per test file**, not before every test. The tests in a file share the app: the second test starts on whatever screen the first one left, with any state it created, such as a signed-in user. The exception is a failure: the test after a failed one starts from a fresh app ([A failure starts the rest of the file fresh](#a-failure-starts-the-rest-of-the-file-fresh)). This differs from Playwright, where every test gets a fresh browser context. When a test fails the way leftover state fails (an element "not found", "may be off-screen", "covered by the keyboard", or a `scrollIntoView` timeout) after an earlier test in its file ran, its result carries a warning that names this as a possible cause. A file whose tests each need a fresh app opts in with `test.use({ appResetScope: "test" })` ([Declaring the reset policy](#declaring-the-reset-policy) below).

So with the default, each test should bring the app to the state it needs itself (a deep link, say), rather than assume a fresh app or rely on where the previous test left off. A test that assumes a fresh app passes on its own and fails after another test that passed. A test that relies on the previous one fails whenever it runs without it: a `--grep` or a single test run from UI mode starts it from a reset app. With the default policy, each file does start from a reset app, as long as the config sets `package` (as `tapsmith init` does).

The reset is **declared**, not written by hand: it runs as fixture setup, appears in the trace in its own **APP RESET** section just before **BEFORE ALL** (per-file) or **BEFORE EACH** (per-test) — so the hook sections contain only your code — and its time counts toward the test's duration so slow isolation is visible rather than hidden.

### Declaring the reset policy

These options control it, at any level — config, `projects[].use`, or `test.use()`:

| Option | Values | Default |
|---|---|---|
| `appReset` | `'auto'` \| `'clear'` \| `'restart'` \| `'warm'` \| `'none'` | `'auto'` |
| `appResetScope` | `'auto'` \| `'file'` \| `'test'` | `'auto'` |
| `appResetRoute` | a path (`'/settings'`) or a full deep link (`'myapp:///settings'`) | the app's launch route |

| Mode | What happens | Typical cost |
|---|---|---|
| `clear` | Wipe app data and cold-launch — fully hermetic | 7–13 s on iOS simulators, 1–3 s on Android emulators |
| `restart` | Terminate and relaunch, keeping persisted data (AsyncStorage, databases) | 1–3 s |
| `warm` | In-app reset through detected [`@tapsmith/react-native`](warm-reset.md) hooks (or the legacy `resetAppDeepLink`); no process restart | about 1 s with the hooks (2–3 s for a Debug build on an Android emulator); a legacy `resetAppDeepLink` has no acknowledgement, so on Android it also waits for the screen to settle and costs about 3 s more |
| `none` | No reset — only verify the session is healthy | ~0 |

`'auto'` picks the fastest hermetic option the app supports: `warm` when in-app hooks are detected (or `resetAppDeepLink` is set), otherwise `clear`. A declared `warm` policy that cannot run warm (no hook, or the delivery fails) falls back to a **clear** — the policy's promise is state-clearing, and a restart would keep persisted data. Only the explicit [`device.resetApp()`](api-reference.md#deviceresetappoptions-promiseappresetresult) API keeps the gentler warm → restart → clear ladder. The scope is per-file — one reset at file entry (and at a nested `describe` that declares a different policy). Even a warm reset costs about a second (2–3 s for a Debug build on an Android emulator), so resetting before every test roughly doubles a suite that navigates per test anyway; scopes that genuinely need it opt in with `appResetScope: "test"` (each of those resets is warm when the app mounts the hooks). With no configuration at all you get a clean app once per file, and nothing to write.

```typescript
// tapsmith.config.ts — restart between files instead of wiping data
export default defineConfig({
  apk: "./app-debug.apk",
  package: "com.example.myapp",
  appReset: "restart",
})
```

```typescript
// a spec that needs a truly fresh app before every test
test.use({ appReset: "clear", appResetScope: "test" })

test("first launch shows onboarding", async ({ device }) => { /* … */ })
test("skipping onboarding lands on home", async ({ device }) => { /* … */ })
```

### Starting on a screen

When every test in a scope starts on the same screen, declare it with `appResetRoute` instead of opening it from a `beforeEach`. With [`@tapsmith/react-native`](warm-reset.md), the warm reset's own deep link carries the route, so the app is reset and on the screen in one delivery rather than two:

```typescript
describe("settings", () => {
  test.use({ appResetScope: "test", appResetRoute: "/settings" })

  test("dark mode starts off", async ({ device }) => { /* already on /settings */ })
})
```

A path is resolved against the URL prefix the hooks publish (the `urlPrefix`/`scheme` you gave `<TapsmithTestHooks />`). An app without the hooks gives the full deep link instead (`appResetRoute: "myapp:///settings"`); a path there fails the reset with a message saying so. Whenever the reset itself cannot land on the route — a `clear`, `restart` or restored `appState`, a warm reset that fell back, or a device that was already prepared — Tapsmith opens the route as a deep link right after it, so the test starts on the screen either way. A warm reset that lands on the screen the previous test left open starts it fresh only when the hooks wrap your navigator, which remounts it; with the hooks mounted beside the navigator, that screen keeps its React state (counters, form fields, scroll offset); see [What a warm reset does not clear](warm-reset.md#what-a-warm-reset-does-not-clear). In the trace's **APP RESET** section, a warm reset that landed on the route says so (`warm reset via @tapsmith/react-native (epoch 4→5) → /settings`); any other reset is followed by an `openDeepLink` row for the route. The route is opened where the reset runs: with the default file scope that is once per file, so pair it with `appResetScope: "test"` when every test must start on the screen. `appResetRoute` has no effect with `appReset: "none"`, since no reset runs to land anywhere.

```typescript
// tests that deliberately share state across the file
describe("multi-step wizard", () => {
  test.use({ appReset: "none" })
  // …
})
```

A `beforeEach` that only calls `device.restartApp()` or `device.clearAppData()` + `device.launchApp()` is the same thing written by hand — the `tapsmith/prefer-app-reset-option` lint rule points you at the option instead. The manual methods remain available for resets in the *middle* of a test.

### Restoring saved state with `test.use()`

For tests that need a specific starting state (e.g. logged-in), restore a previously saved snapshot. A restore replaces the reset for that scope — Tapsmith restores the archive and relaunches, and never wipes app data first (on Android that would destroy the keystore keys the saved credentials depend on):

```typescript
describe("authenticated tests", () => {
  test.use({ appState: "./tapsmith-results/auth-state.tar.gz" })

  test("profile screen is accessible", async ({ device }) => {
    await device.openDeepLink("myapp:///profile")
    await expect(device.getByText("Profile")).toBeVisible()
  })
})
```

Every reset in the scope restores the archive, not just the first one: with `appResetScope: "test"`, that is a restore and a cold relaunch before every test. An app that mounts [`@tapsmith/react-native`](warm-reset.md) does not change that on its own — a plain warm reset would clear the restored data. Give its hooks `track` and `onReload`, and resets after the first become warm whenever the previous test wrote nothing, keeping the restored data instead of restoring it again ([Keeping restored app state between tests](warm-reset.md#keeping-restored-app-state-between-tests)). The trace's **APP RESET** row says which happened and why.

To opt out of restored state in a nested scope, pass an empty string — it means "clear":

```typescript
describe("without auth", () => {
  test.use({ appState: "" })

  test("profile redirects to login", async ({ device }) => {
    await device.openDeepLink("myapp:///profile")
    await expect(device.getByText("Sign In")).toBeVisible()
  })
})
```

### Retries start from a fresh app

With `retries` set, a failed test is retried from the state its first attempt started from, not from the screen the failure left behind. Playwright gets this by retrying in a fresh worker; Tapsmith does the same with the app:

- **Per-file scope (the default).** Before the retry, Tapsmith runs the `afterAll` hooks of every `describe` around the test (innermost first), then each scope's reset again (a real reset, never one satisfied by the startup launch; under the `warm` policy it is cold-launched on iOS simulators, except for `expo-dev-client` builds) and its `beforeAll` hooks (outermost first). A `beforeAll` that opens a screen with `device.openDeepLink()` therefore runs again before the retry. If the reset or a `beforeAll` hook fails, that attempt fails with its error, and the next test runs the reset and `beforeAll` hooks again before it starts. An `afterAll` failure is logged, as it is at the end of a scope.
- **Per-test scope.** The test's own reset runs before every attempt. Under the `warm` policy, a retry's reset is cold-launched on iOS simulators, except for `expo-dev-client` builds, and delivered warm on Android and physical iPhones. Under the `clear` and `restart` policies a retry relaunches the app on every platform.
- **Exceptions.** A test whose own scope has `appReset: "none"`, and a test in a [serial group](api-reference.md#testdescribeserialname-fn--testdescribeserialonlyname-fn), retry in place, without a reset or a replay of the setup in their trace. A serial group's later tests depend on the state its earlier tests built, which a reset would wipe.

A retry's trace shows only what ran before that attempt: under per-file scope, the **APP RESET** and **BEFORE ALL** sections it just ran; under per-test scope, its own reset. A retry in place shows neither, since nothing ran. Worker-scoped fixtures are set up once per file and are not set up again for a retry. [UI mode](ui-mode.md#each-test-runs-once) never retries a failed test.

### A failure starts the rest of the file fresh

When a test fails for the last time (after any retries), the test after it does not start on the screen the failure left. Playwright discards its worker after a failure and runs the rest of the file in a new one; Tapsmith does the same with the app, so one failure does not turn into a run of unrelated ones:

- **The next test in the same `describe`** starts the way a retry does ([above](#retries-start-from-a-fresh-app)): the `afterAll` hooks of every enclosing `describe` run (innermost first), then each scope's reset (under the `warm` policy, cold-launched on iOS simulators, except for `expo-dev-client` builds) and its `beforeAll` hooks (outermost first). Its trace shows those `afterAll` hooks in an **AFTER ALL** section, then that reset and those `beforeAll` hooks in its **APP RESET** and **BEFORE ALL** sections. The tests after it replay that setup (without the teardown) rather than the one the file started with.
- **A `describe` that starts after the failure** gets the same fresh start from the scopes around it before its own reset and `beforeAll` hooks run, so they never run on the failed test's screen.
- **A failing `beforeAll`** fails its scope's tests as before, and what runs after that scope starts fresh too.

A test that passes, or passes on a retry, leaves nothing to redo, and a failure in a file's last test costs nothing extra (the next file starts from its own reset). The same exceptions as for retries apply: a scope with `appReset: "none"` runs on as it is, a per-test scope already resets before each test, and inside a serial group the tests after a failure are skipped. After one of those, the fresh start happens before the next test or `describe` that is not an exception. Worker-scoped fixtures are not set up again.

### Manual resets inside a test

- `device.resetApp()` — the same ladder the runner uses (warm hook → restart → clear); returns what actually ran. See [API reference](api-reference.md#deviceresetappoptions-promiseappresetresult).
- `device.restartApp()` — restart, keep persisted data.
- `device.clearAppData(pkg)` then `device.launchApp(pkg)` — full wipe. `device.launchApp(pkg, { clearData: true })` wipes the app's data too, but on an iOS simulator it keeps the keychain and the app's privacy permissions.
- `device.openDeepLink(resetLink)` — trigger your app's own reset hook.

### Choosing the right approach

| Scenario | Method |
|---|---|
| Tests are independent, app has little persistent state | `appReset: "restart"` |
| Tests modify persistent storage | default (`clear`), or `appResetScope: "test"` for per-test hermeticity |
| App exposes a reset hook | `resetAppDeepLink` (→ `warm`) — see [Configuration](configuration.md#warm-app-reset) |
| Many tests need the same complex starting state | Setup project with `saveAppState()` + `test.use({ appState })` |
| One specific scope needs different state | `test.use({ appState: "" })` or `test.use({ appState: "other.tar.gz" })` |
| Tests intentionally build on each other | `test.use({ appReset: "none" })` in that scope |

---

## Authentication patterns

Most real apps require authentication. Re-running a login flow before every test is slow and fragile. Instead, use a setup project that authenticates once and saves the app state, then dependent projects that restore it.

### Step 1: Create a setup test

```typescript
// tests/auth.setup.ts
import path from "node:path"
import { test, expect } from "tapsmith"
import { LoginScreen } from "../screens/login.screen.js"

test("authenticate and save app state", async ({ device, projectName }) => {
  const suffix = projectName ? `-${projectName.replace(/[^a-zA-Z0-9]/g, "-")}` : ""
  const statePath = path.join(process.cwd(), "tapsmith-results", `auth-state${suffix}.tar.gz`)

  await device.getByDescription("Login Form").tap()

  const login = new LoginScreen(device)
  await login.login("test@example.com", "password123")
  await expect(device.getByText("Login successful!")).toBeVisible()

  await device.saveAppState("com.example.myapp", statePath)
})
```

### Step 2: Configure projects with dependencies

```typescript
// tapsmith.config.ts
import { defineConfig } from "tapsmith"

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  package: "com.example.myapp",
  timeout: 10_000,
  projects: [
    {
      name: "setup",
      testMatch: ["**/auth.setup.ts"],
      use: { timeout: 30_000 },
    },
    {
      name: "default",
      testMatch: ["**/*.tapsmith.ts"],
      testIgnore: ["**/auth-gate.tapsmith.ts"],
    },
    {
      name: "authenticated",
      dependencies: ["setup"],
      use: { appState: "./tapsmith-results/auth-state-setup.tar.gz" },
      testMatch: ["**/auth-gate.tapsmith.ts"],
    },
  ],
})
```

The `dependencies` array ensures the setup project runs to completion before any authenticated tests begin. The `appState` path in `use` tells the runner to restore that state archive before each test file in the project.

### Multi-platform authentication

When running on both Android and iOS, each platform needs its own auth state file. Use `projectName` to generate unique paths:

```typescript
// tapsmith.config.ts
export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  projects: [
    { name: "android:auth-setup", testMatch: ["**/auth.setup.ts"], use: { platform: "android", /* ... */ } },
    { name: "ios:auth-setup",     testMatch: ["**/auth.setup.ts"], use: { platform: "ios", /* ... */ } },
    {
      name: "android:authenticated",
      dependencies: ["android:auth-setup"],
      use: { platform: "android", appState: "./tapsmith-results/auth-state-android-auth-setup.tar.gz" },
      testMatch: ["**/auth-gate.tapsmith.ts"],
    },
    {
      name: "ios:authenticated",
      dependencies: ["ios:auth-setup"],
      use: { platform: "ios", appState: "./tapsmith-results/auth-state-ios-auth-setup.tar.gz" },
      testMatch: ["**/auth-gate.tapsmith.ts"],
    },
  ],
})
```

> **Android + Keystore-backed auth (e.g. Firebase):** restoring saved app state works on the **same device** that saved it, but an archive is **not portable across devices**. Many auth SDKs (including the Firebase Android SDK behind `@react-native-firebase/auth`) encrypt their session token with an Android Keystore key that stays on the saving device and isn't captured in the archive — so restoring it on a different device or CI runner results in an unauthenticated state. The setup-project pattern above already handles this: `dependencies` re-runs `auth.setup` on each device, minting fresh state where the tests run. Don't commit an Android auth archive and restore it elsewhere; let the setup project regenerate it (or use API-driven auth such as custom-token sign-in). See [`saveAppState`](api-reference.md#devicesaveappstatepackagename-string-path-string-promisevoid) for details.

---

## Locator best practices

Locators determine how your tests find UI elements. The right locator makes tests resilient to refactors. The wrong one makes them break whenever a developer moves a button.

To get a locator that matches, pick the element in UI mode or ask your coding agent over MCP instead of guessing: see [Finding locators](locators.md#finding-locators).

### Priority hierarchy

Use the most accessible locator that uniquely identifies the element:

| Priority | Method | When to use |
|---|---|---|
| 1 (preferred) | `getByRole()` | Buttons, text fields, checkboxes, switches, headings |
| 2 (preferred) | `getByText()` | Static text, labels, headings without a role |
| 3 (preferred) | `getByDescription()` | Elements with explicit accessibility descriptions |
| 4 (acceptable) | `getByPlaceholder()` | Text inputs without a visible label |
| 5 (escape hatch) | `getByTestId()` | When no user-visible attribute works |
| 6 (discouraged) | `locator({ id })`, `locator({ className })` | Platform-specific locators |
| 7 (last resort) | `locator({ xpath })` | Android-only, extremely fragile |

```typescript
// Good -- uses accessible role + name
device.getByRole("button", { name: "Submit" })

// Good -- matches visible text
device.getByText("Welcome back")

// Acceptable -- no better alternative for this input
device.getByPlaceholder("Search products")

// Escape hatch -- element has no accessible attributes
device.getByTestId("animated-loader")

// Avoid -- breaks if layout changes
device.locator({ xpath: "//android.widget.Button[2]" })
```

### Role filtering options

`getByRole()` supports state filters that make locators both precise and readable:

```typescript
device.getByRole("switch", { name: "Dark Mode", checked: true })
device.getByRole("button", { name: "Submit", disabled: true })
device.getByRole("tab", { name: "Settings", selected: true })
device.getByRole("button", { name: "Details", expanded: true })
```

`getByRole("tab")` matches the tab items, not the tab bar that holds them (that is `getByRole("tablist")`). A tab bar whose items publish no accessibility role needs `getByText()` or `getByDescription()` instead — the [locators guide](locators.md#getbyrolerole--name-) says what each platform exposes.

### Cross-platform considerations

On iOS, when a component has an explicit `accessibilityLabel`, child text elements are hidden from the accessibility tree. The parent becomes a single accessible element. On Android, child text remains individually queryable.

```tsx
// React Native component
<Pressable accessibilityLabel="Login Form" accessibilityRole="button">
  <Text>Login Form</Text>
  <Text>Enter your credentials</Text>  {/* hidden on iOS */}
</Pressable>
```

Write cross-platform tests by targeting the parent:

```typescript
// Works on both platforms
await device.getByRole("button", { name: "Login Form" }).tap()
await device.getByDescription("Login Form").tap()

// Android-only -- child text is hidden on iOS
await device.getByText("Enter your credentials").tap()
```

For elements that must be individually addressable on both platforms, use `getByTestId()`.

### ESLint plugin

Tapsmith ships an ESLint plugin that warns when tests use low-priority locators. Add it to your ESLint config to enforce accessible locator usage across your team. The [Locators Guide](locators.md#eslint-plugin) has the setup, which also reports a missing `await`.

### Scoping with `.locator()`

Narrow a search to elements inside a specific element using chained `getBy*` calls (an element is inside when its centre lies within the parent's bounds; see [Chaining and Scoping](locators.md#chaining-and-scoping)):

```typescript
const form = device.getByTestId("login-form") // a plain View with testID="login-form"
const emailField = form.getByRole("textfield", { name: "Email" })
await emailField.type("user@example.com")
```

---

## Waiting strategies

Tapsmith auto-waits in most situations. Understanding when it waits and when it does not helps you write tests that neither flake nor waste time.

### Auto-wait in assertions

Assertion methods like `toBeVisible()`, `toHaveText()`, and `toBeEnabled()` automatically poll until the condition is met or the timeout expires. You do not need to add explicit waits before assertions:

```typescript
// Correct -- toBeVisible() polls automatically (up to the `timeout` from your config, 30 s by default)
await expect(device.getByText("Welcome")).toBeVisible()

// Unnecessary -- do not add manual waits before auto-waiting assertions
await device.waitForIdle()  // remove this
await expect(device.getByText("Welcome")).toBeVisible()
```

Override the assertion timeout when an element takes longer than usual to appear:

```typescript
await expect(device.getByText("Data loaded")).toBeVisible({ timeout: 15_000 })
```

### Auto-wait in actions

Actions like `tap()`, `type()`, and `longPress()` wait for the element to exist before executing. If the element is not found within the action timeout (default 30s, configurable), the action throws.

### Explicit `waitFor()` for state transitions

When you need to wait for a specific state before proceeding (not just asserting), use `waitFor()`:

```typescript
// Wait for a loading indicator to disappear before continuing
await device.getByText("Loading...").waitFor({ state: "hidden", timeout: 10_000 })

// Wait for an element to appear
await device.getByText("Ready").waitFor({ state: "visible" })

// Wait for an element to be added to the hierarchy (may not be visible)
await device.getByTestId("offscreen-data").waitFor({ state: "attached" })

// Wait for an element to be removed from the hierarchy entirely
await device.getByTestId("splash-screen").waitFor({ state: "detached" })
```

The four states:

| State | Meaning |
|---|---|
| `visible` | Element exists and is visible on screen (default) |
| `hidden` | Element either does not exist or exists but is not visible |
| `attached` | Element exists in the hierarchy, regardless of visibility |
| `detached` | Element does not exist in the hierarchy at all |

### `waitForIdle()`

Waits for the device UI to reach a stable state (no animations, no pending layout). Useful after complex transitions:

```typescript
await device.swipe("up")
await device.waitForIdle()
```

### Network-dependent flows

For flows that depend on network responses, use `waitForRequest()` or `waitForResponse()` instead of arbitrary timeouts. Start waiting before the action that sends the request (see [Network prerequisites](network.md#prerequisites) for when the network proxy starts):

```typescript
// Wait for a specific API call to complete
const responsePromise = device.waitForResponse("**/api/users")
await device.getByRole("button", { name: "Load Users" }).tap()
const response = await responsePromise
```

If the tap fails, the test ends before it awaits `responsePromise`, and the waiter ends with the test. More generally, a promise a test never awaits that rejects while the test runs (an unhandled rejection) fails that test, and the rest of the run carries on.

---

## Testing push notifications

[`device.sendPush()`](api-reference.md#devicesendpushpackagename-string-notification-pushnotification-promisevoid) makes a push arrive without a backend, on iOS simulators and Android emulators. Grant the permission the app needs first, then send and assert what the app does with it. On iOS, a data-only push (no `title` or `body`) also needs the `remote-notification` entry in the app's `UIBackgroundModes`:

```typescript
import { test, expect } from "tapsmith";

test.beforeEach(async ({ device }) => {
  if (device.platform === "android") {
    // Android 13+ asks before an app may post notifications. Older versions
    // have no such permission, and granting it fails there: leave this out
    // if you test on Android 12 or older.
    await device.grantPermission("com.example.myapp", "android.permission.POST_NOTIFICATIONS");
  }
});

test("a push in the foreground updates the order", async ({ device }) => {
  await device.getByRole("tab", { name: "Orders" }).tap();
  await device.sendPush({ title: "Order shipped", body: "Arrives Friday", data: { orderId: "42" } });
  await expect(device.getByText("Order 42: shipped")).toBeVisible();
});

test("tapping the notification opens the order", async ({ device }) => {
  await device.sendToBackground();
  await device.sendPush({ title: "Order shipped", body: "Arrives Friday", data: { orderId: "42" } });
  await device.openNotifications();
  await device.notifications().getByText("Order shipped").tap();
  await expect(device.getByText("Order 42")).toBeVisible();
});
```

A few things to know:

- **Permission.** iOS shows a push only to an app with notification permission. Provisional authorization (`allowProvisional` in expo-notifications, `.provisional` in `UNUserNotificationCenter`) is granted without an alert, so an app that asks for it needs no prompt handling. Otherwise answer the system alert in the test.
- **Data.** `data` values are strings, as FCM requires. On iOS they become keys beside `aps`. If your app reads data the way Expo's push service sends it (under `body`), send that shape with `ios: { body: { ... } }`.
- **Android needs FCM and root.** The message goes to the app's Firebase receiver the way Google Play services delivers it, which needs a Google APIs (not Google Play) emulator image.
- **Physical iPhones** can only receive real pushes from Apple's push service, so `sendPush()` throws there.
- **Banners and the list.** [`device.notifications()`](api-reference.md#devicenotifications-locatorscope) finds a notification on screen, as a banner or in the list `device.openNotifications()` opens (Notification Center on iOS, the shade on Android). An iOS banner goes away after about 5 seconds, and Android shows a heads-up banner only for a channel of high importance, so the list is the sure place to look. A banner needs full notification permission on iOS: provisional authorization delivers to Notification Center quietly.

## Organizing large test suites

### File naming conventions

Tapsmith finds test files with `testMatch`. A config from `tapsmith init` sets it to `**/*.tapsmith.ts`, a suffix Jest and Vitest don't run, so the app's unit-test suite and Tapsmith don't pick up each other's files, as long as Tapsmith tests stay out of `__tests__` folders, where Jest runs every file ([more](getting-started.md#tapsmith-tests-and-your-unit-tests)). Without `testMatch`, Tapsmith runs `**/*.test.ts`, `**/*.spec.ts` and `**/*.tapsmith.ts` files. Use one convention consistently:

```
tests/
  login.tapsmith.ts
  checkout.tapsmith.ts
  settings.tapsmith.ts
  device-management.android.tapsmith.ts    # platform-specific tests
```

### Folder structure

For large projects, organize by feature or screen:

```
e2e/
  screens/
    login.screen.ts
    checkout.screen.ts
    settings.screen.ts
  tests/
    login.tapsmith.ts
    checkout.tapsmith.ts
    settings.tapsmith.ts
  utils/
    test-data.ts
  tapsmith.config.ts
```

### Filtering with `testMatch` and `testIgnore`

Control which tests run in each project:

```typescript
export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  projects: [
    {
      name: "smoke",
      testMatch: ["**/smoke-*.tapsmith.ts"],
    },
    {
      name: "full",
      testMatch: ["**/*.tapsmith.ts"],
      testIgnore: ["**/smoke-*.tapsmith.ts"],
    },
  ],
})
```

### Tag-style filtering with `--grep`

Tag your test names with markers and filter on the command line:

```typescript
test("@smoke login flow works", async ({ device }) => { /* ... */ })
test("@regression edge case in checkout", async ({ device }) => { /* ... */ })
```

```bash
# Run only smoke tests
npx tapsmith test --grep "@smoke"

# Run everything except regression tests
npx tapsmith test --grep-invert "@regression"
```

You can also configure `grep` and `grepInvert` in the config file or per-project:

```typescript
export default defineConfig({
  projects: [
    {
      name: "smoke",
      grep: /@smoke/,
    },
    {
      name: "full",
      grepInvert: /@smoke/,
    },
  ],
})
```

### Platform-specific tests

Use file naming conventions combined with `testIgnore` to exclude platform-specific tests:

```typescript
export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  projects: [
    {
      name: "ios",
      use: { platform: "ios" },
      testIgnore: ["**/*.android.tapsmith.ts"],
    },
    {
      name: "android",
      use: { platform: "android" },
    },
  ],
})
```

Or use the `platform` fixture inside tests:

```typescript
test("android notification shade", async ({ device, platform }) => {
  if (platform !== "android") return
  await device.openNotifications()
  // ...
})
```

---

## Hooks

Hooks run setup and teardown code around your tests. They are registered inside `describe()` blocks and apply to all tests within that block.

Each hook gets a time budget equal to the test timeout. A hook that never finishes (for example, one waiting on a promise that never settles) fails with an error that names it instead of hanging the run. See [hook timeouts](api-reference.md#hook-timeouts).

### `beforeEach` / `afterEach`

Run before and after every test in the enclosing `describe`. Use these to bring each test to its starting screen, or to undo what a test changed outside the app. Resetting the app itself is the `appResetScope` option's job ([Test isolation](#test-isolation)), not a hook's:

```typescript
describe("Checkout", () => {
  test.use({ appResetScope: "test" })  // a fresh app before every test

  beforeEach(async ({ device }) => {
    await device.getByDescription("Cart").tap()
  })

  afterEach(async ({ device }) => {
    // Device settings outlive an app reset: put back what a test changed
    await device.setOrientation("portrait")
  })

  test("shows empty cart message", async ({ device }) => {
    await expect(device.getByText("Your cart is empty")).toBeVisible()
  })
})
```

### `beforeAll` / `afterAll`

Run once before all tests in the enclosing `describe` and once after all tests complete. Use these for expensive one-time setup:

```typescript
describe("Settings screen", () => {
  beforeAll(async ({ device }) => {
    // Navigate to settings once -- all tests in this block start here
    await device.getByDescription("Settings").tap()
  })

  test("shows account section", async ({ device }) => {
    await expect(device.getByText("Account")).toBeVisible()
  })

  test("shows notification preferences", async ({ device }) => {
    await expect(device.getByText("Notifications")).toBeVisible()
  })
})
```

### Hooks receive fixtures

All hooks receive the same `{ device }` fixture that tests do. `beforeAll` and `afterAll` also receive `device`, which is the same device instance used for the worker's lifetime:

```typescript
beforeAll(async ({ device }) => {
  await device.setOrientation("portrait")  // device-level, so it lasts
})

beforeEach(async ({ device }) => {
  await device.openDeepLink("myapp://login")  // each test's starting screen
})
```

Hooks can also be defined without fixtures for setup that does not involve the device:

```typescript
beforeAll(() => {
  console.log("Starting test suite")
})
```

### Nesting and inheritance

Hooks cascade through nested `describe` blocks. Inner hooks run after outer hooks:

```typescript
describe("App", () => {
  beforeEach(async ({ device }) => {
    await device.getByDescription("Home").tap()  // runs first
  })

  describe("Login", () => {
    beforeEach(async ({ device }) => {
      await device.getByDescription("Login Form").tap()  // runs second
    })

    test("shows sign in form", async ({ device }) => {
      // Home was tapped first, then Login Form
      await expect(device.getByText("Sign In")).toBeVisible()
    })
  })
})
```

### When to use which

| Hook | Scope | Use for |
|---|---|---|
| `beforeAll` | Once per `describe` | Navigating to a screen, one-time setup |
| `afterAll` | Once per `describe` | Cleaning up shared resources |
| `beforeEach` | Before every test | Bringing each test to its starting point (reset the app with `appResetScope: "test"`, and land on a screen with `appResetRoute`, instead) |
| `afterEach` | After every test | Cleaning up test-specific side effects |

**Caution:** `beforeAll` runs once, so all tests in that block share whatever state it creates. If one test modifies the screen, subsequent tests see that modification. When in doubt, use `beforeEach`.

---

## Custom fixtures with `test.extend()`

Custom fixtures let you define reusable setup/teardown logic that tests can request by name. They follow the same `use()` callback pattern as Playwright.

### Defining a fixture

Fixtures are ideal for reusable test data setup/teardown, navigation helpers, or any per-test context that isn't authentication (for auth, use the [app state pattern](#authentication-patterns) instead).

```typescript
// fixtures.ts
import { test as base } from "tapsmith"

// A fixture that seeds a product via the API and cleans it up afterward
const test = base.extend<{ productId: string }>({
  productId: async ({ request }, use) => {
    // Setup: create test data via API
    const res = await request.post("https://api.example.com/products", {
      data: { name: "Test Widget", price: 9.99 },
    })
    const { id } = await res.json() as { id: string }

    // Hand the value to the test
    await use(id)

    // Teardown: clean up after the test (runs even on failure)
    await request.delete(`https://api.example.com/products/${id}`)
  },
})

export { test }
```

### Using a custom fixture

```typescript
import { test } from "./fixtures.js"
import { expect } from "tapsmith"

test("product appears in catalog", async ({ device, productId }) => {
  await device.getByText("Refresh").tap()
  await expect(device.getByText("Test Widget")).toBeVisible()
})
```

### Test-scoped vs worker-scoped fixtures

By default, fixtures are **test-scoped** -- they set up and tear down for each test. For expensive setup that should persist across all the tests in a file, use **worker scope**:

```typescript
const test = base.extend<{ dbConnection: DatabaseClient }>({
  dbConnection: [async ({}, use) => {
    const db = await connectToTestDatabase()
    await use(db)
    await db.close()
  }, { scope: "worker" }],
})
```

Tapsmith sets up a worker-scoped fixture once per test file, not once per worker as Playwright does: the tests and hooks in that file share it, and it is torn down when the file finishes. The next file the worker runs sets it up again.

### The `use()` callback pattern

The `use()` function is the boundary between setup and teardown:

```typescript
myFixture: async ({ device }, use) => {
  // Everything before use() is SETUP
  const data = await seedTestData()

  await use(data)  // <-- test runs here

  // Everything after use() is TEARDOWN (always runs, even on failure)
  await cleanupTestData(data)
},
```

---

## Soft assertions

Regular assertions stop the test immediately on failure. Soft assertions record the failure but let the test continue, so you can check multiple things and see all failures at once.

### Using `expect.soft()`

```typescript
import { test, expect } from "tapsmith"

test("dashboard shows all sections", async ({ device }) => {
  await expect.soft(device.getByText("Revenue")).toBeVisible()
  await expect.soft(device.getByText("Users")).toBeVisible()
  await expect.soft(device.getByText("Orders")).toBeVisible()
  await expect.soft(device.getByText("Inventory")).toBeVisible()
})
```

When the test ends, the runner fails it if any soft assertion failed, and the failure lists every one, as in Playwright. There is nothing to flush or check yourself. Await each soft assertion like a regular one, so it has finished before the test ends.

To look at the failures part-way through a test, for example to log them, call `flushSoftErrors()`. It returns the failures recorded since its previous call and does not clear them, so the test still fails.

### When to use soft assertions

- **Layout verification tests** where you want to check the visibility of many elements at once and see which ones are missing.
- **Data validation** where multiple fields should have specific values.
- **Smoke tests** where you want a single test to check many screens and report all failures.

### When not to use soft assertions

Do not use soft assertions when later steps depend on earlier ones. If tapping a button is a prerequisite for checking the next screen, a regular assertion is correct -- there is no point continuing if the tap target does not exist.

---

## API testing with the `request` fixture

The `request` fixture provides an HTTP client for making API calls during tests. Use it to seed test data, verify backend state, or fetch authentication tokens.

### Basic usage

```typescript
import { test, expect } from "tapsmith"

test("GET request returns data", async ({ request }) => {
  const response = await request.get("https://api.example.com/users/1")
  expect(response.ok).toBe(true)
  expect(response.status).toBe(200)

  const body = (await response.json()) as { id: number; name: string }
  expect(body.id).toBe(1)
})
```

### Available methods

The `request` fixture supports all standard HTTP methods:

```typescript
await request.get(url, options?)
await request.post(url, options?)
await request.put(url, options?)
await request.patch(url, options?)
await request.delete(url, options?)
await request.head(url, options?)
```

### Sending data

```typescript
// JSON body (most common)
await request.post("https://api.example.com/posts", {
  data: { title: "Test Post", body: "Created by Tapsmith" },
})

// Form-encoded body
await request.post("https://api.example.com/login", {
  form: { username: "admin", password: "secret" },
})

// Custom headers
await request.get("https://api.example.com/protected", {
  headers: { Authorization: "Bearer token123" },
})

// Query parameters
await request.get("https://api.example.com/search", {
  params: { q: "tapsmith", limit: "10" },
})
```

### Combining device and API interactions

The most powerful pattern is using `request` alongside `device` to seed backend state and then verify it in the UI:

```typescript
test("user created via API appears in app", async ({ device, request }) => {
  // Seed data via API
  const res = await request.post("https://api.example.com/users", {
    data: { name: "Jane Doe", email: "jane@example.com" },
  })
  expect(res.status).toBe(201)

  // Refresh the app and verify the user appears
  await device.getByRole("button", { name: "Refresh" }).tap()
  await expect(device.getByText("Jane Doe")).toBeVisible()
})
```

### Configuring a base URL

Set `baseURL` in your config to avoid repeating the full URL in every call:

```typescript
// tapsmith.config.ts
export default defineConfig({
  baseURL: "https://api.example.com",
})
```

```typescript
// In tests, use relative URLs
const res = await request.get("/users/1")
```

You can also set `extraHTTPHeaders` in config for headers that apply to all requests (e.g. API keys).

---

## Parallel test considerations

Tapsmith supports parallel execution across multiple workers, where each worker runs on its own device or emulator. This speeds up large test suites dramatically, but requires tests to be written with isolation in mind.

### Tests must be independent

Each worker runs a subset of test files. Tests must not depend on:
- Shared mutable backend state (e.g. a single test user that two workers modify concurrently)
- Execution order (files are distributed to workers in no guaranteed order)
- Device state left by a previous test file

### Use unique test data

When parallel workers hit the same backend, use unique identifiers to avoid collisions:

```typescript
test("create and verify user", async ({ device, request }) => {
  const uniqueEmail = `test-${Date.now()}@example.com`
  await request.post("/api/users", {
    data: { email: uniqueEmail, name: "Test User" },
  })
  // ...
})
```

### App state isolation

Each worker gets its own device, so device-level state (app data, clipboard, orientation) is naturally isolated. No extra work is needed for on-device isolation.

Backend isolation is your responsibility. If your test creates a resource via API, clean it up in teardown or use unique identifiers so parallel runs do not interfere.

### Configuration

```typescript
export default defineConfig({
  workers: 4,                   // 4 parallel workers
  avd: "Pixel_6",              // each worker gets its own emulator instance
  launchEmulators: true,        // auto-launch emulators to fill worker count
})
```

Per-project worker counts are also supported:

```typescript
export default defineConfig({
  projects: [
    { name: "android", workers: 2, use: { platform: "android", avd: "Pixel_6" } },
    { name: "ios",     workers: 1, use: { platform: "ios", simulator: "iPhone 16" } },
  ],
})
```

---

## Further reading

- [Locators Guide](locators.md) -- deep dive into locator types and cross-platform behavior
- [API Reference](api-reference.md) -- complete reference for all public APIs
- [Configuration](configuration.md) -- all config options, reporters, trace modes, and video recording
