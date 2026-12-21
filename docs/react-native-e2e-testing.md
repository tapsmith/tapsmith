# Testing React Native and Expo Apps

This walkthrough takes a React Native or Expo app from no end-to-end tests to a suite that runs on iOS and Android in CI. Each step is short and links the guide with the details, so you can stop at any point with something that works.

End-to-end (E2E) tests drive the real app on an emulator, simulator or phone, the way a user would: they tap, type and check what is on screen. Unit and component tests (Jest with React Native Testing Library, say) check your components in Node, without a device. You want both: the E2E suite catches what only shows up in the running app, such as navigation, native modules, permissions, the keyboard and the real network.

Tapsmith drives the app from outside, through the platform's accessibility tree, so nothing changes in your native projects and it works the same with Expo, bare React Native, Hermes and the New Architecture.

## 1. Build the app you will test

Tapsmith tests a build of your app, not your source code, and not Expo Go. Pick one of two builds:

- A **Release build** bundles your JavaScript and runs on its own. Use it in CI.
- A **Debug or development build** loads JavaScript from Metro, so you keep fast refresh while you write tests. Metro must be running during the run.

For an Expo project, the quickest Release build is one command per platform:

```bash
npx expo run:android --variant release
npx expo run:ios --configuration Release
```

The iOS command leaves the app in Xcode's DerivedData folder, a path on your machine only. For a build CI can make the same way, run `npx expo prebuild` and then the `xcodebuild … -derivedDataPath build` command from [Build the app under test](getting-started.md#react-native-and-expo).

A bare React Native project builds with Gradle and `xcodebuild`. [Build the app under test](getting-started.md#react-native-and-expo) has the commands for both kinds of project and both build types, and [React Native and Expo](react-native.md) covers EAS builds, build variants, over-the-air updates and why Expo Go can't be tested.

## 2. Install Tapsmith

At the root of the app's project:

```bash
npm install -D tapsmith
npx tapsmith init
```

`tapsmith init` recognises a React Native or Expo project, finds the builds you made, asks which emulator or simulator to use and writes `tapsmith.config.ts` and an example test. Then prove the setup works before writing tests:

```bash
npx tapsmith doctor
npx tapsmith verify
```

[Getting started](getting-started.md) has the prerequisites (Node.js, the Android SDK, Xcode for iOS) and what each command does.

## 3. Make screens easy to find

Tests find elements the way a screen reader does: by role, label and text. Most React Native components already expose those. Where one doesn't, give it an accessibility role and label. That helps users of assistive technology too:

```tsx
<Pressable accessibilityRole="button" onPress={addToCart}>
  <Text>Add to cart</Text>
</Pressable>

<TextInput accessibilityLabel="Email" value={email} onChangeText={setEmail} />
```

Keep `testID` for elements with no text a user would recognise, such as a badge with a count:

```tsx
<Text testID="cart-count">{items.length}</Text>
```

To find a locator without guessing, open [UI mode](ui-mode.md) (`npx tapsmith test --ui`) and pick the element on the live device mirror. [Locators](locators.md) explains which locator to choose and how roles map to iOS and Android.

## 4. Write the first test

Create `tests/cart.tapsmith.ts`:

```typescript
import { test, expect } from "tapsmith";

test("adds a product to the cart", async ({ device }) => {
  await device.getByRole("button", { name: "Add to cart" }).tap();
  await expect(device.getByTestId("cart-count")).toHaveText("1");
});
```

Rebuild the app first if you added accessibility props or a `testID` in step 3 after building it in step 1: Tapsmith tests the installed build, and a Release build only picks up your changes when you build it again. A Debug build loads JavaScript changes from Metro without a rebuild ([After you change the app](getting-started.md#after-you-change-the-app)). Then run it with `npx tapsmith test`. There are no sleeps and no waits: each action waits for its element, a tap also waits until the element is enabled and not covered by the keyboard or a sheet, and each `expect()` retries until it passes. The app is reset before the file runs, so the cart starts empty; tests added to the same file share the app after that, until you reset before each test (step 5). [Writing tests](writing-tests.md) covers test structure, screen objects and fixtures.

If you've used Playwright for the web, this API will look familiar: [Playwright for mobile apps](playwright-for-mobile.md) maps one to the other.

## 5. Start each test from a clean app

Tapsmith resets the app before each test file by default: it clears the app's data and relaunches it, which takes a few seconds. React Native apps can do much better with the optional `@tapsmith/react-native` package. Mounted around your root navigator, it resets the app in-process, in about a second, by clearing the stores you list (AsyncStorage, MMKV) and remounting your screens. That makes a fresh app for every test affordable:

```typescript
test.use({ appResetScope: "test" });
```

[Warm app reset](warm-reset.md) shows how to add the hooks to an Expo Router or React Navigation app, and how to turn them on in a Release build made for tests.

To skip the sign-in screen, sign in once in a setup project, save the app's state, and restore it in every test that needs a signed-in user: see [Authentication patterns](writing-tests.md#authentication-patterns).

## 6. Control the network

Tests that depend on a live backend fail when the backend has a bad day. Mock the requests a test depends on with `device.route()`, registered before the screen that sends them opens:

```typescript
test("shows an empty state when there are no orders", async ({ device }) => {
  await device.route("**/api/orders", (route) => route.fulfill({ json: [] }));
  await device.getByRole("button", { name: "Orders" }).tap();
  await expect(device.getByText("No orders yet")).toBeVisible();
});
```

The same API can change a real response, fail a request or wait for one. No mock server is needed. On an Android emulator, use a Google APIs or AOSP system image rather than a Google Play one, or HTTPS requests can't be routed ([Android emulator image requirements](network.md#android-emulator-image-requirements)). [Network interception](network.md) has the details, including how to mock a request the app sends as it launches.

## 7. Debug a failure

Turn on tracing and every failed test leaves a trace: each action with a screenshot, the view hierarchy and the network calls around it.

```bash
npx tapsmith test --trace retain-on-failure
npx tapsmith show-trace tapsmith-results/traces/<trace>.zip
```

[Trace viewer](trace-viewer.md) explains what's in a trace, and [Debugging](debugging.md) lists the usual causes of failing and flaky mobile tests. For writing and fixing tests interactively, [UI mode](ui-mode.md) and [watch mode](watch-mode.md) keep the device and app running between runs.

## 8. Run it in CI

Android tests run on Linux runners with an emulator, and iOS tests on macOS runners with a simulator. Use a Release build there, so the run doesn't need Metro. Split a long suite with `--workers` and `--shard`, then merge the reports. [CI setup](ci-setup.md) has complete GitHub Actions workflows for both platforms, and [Parallel execution](parallel-and-sharding.md) covers workers and sharding.

## Where to go next

- [React Native and Expo](react-native.md): supported versions, build variants, Hermes, over-the-air updates and Metro.
- [Locators](locators.md) and [Writing tests](writing-tests.md): habits that keep a suite reliable.
- [AI coding agents](agents.md): let Claude Code, Codex or Cursor write and fix tests through the MCP server.
- Already have tests in another tool? See the [Detox](migrating-from-detox.md), [Maestro](migrating-from-maestro.md) and [Appium](migrating-from-appium.md) migration guides, or compare Tapsmith with [Detox](https://tapsmith.dev/compare/tapsmith-vs-detox/), [Maestro](https://tapsmith.dev/compare/tapsmith-vs-maestro/) and [Appium](https://tapsmith.dev/compare/tapsmith-vs-appium/).
