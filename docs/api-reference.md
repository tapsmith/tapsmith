# API Reference

Complete reference for all public APIs in the `tapsmith` package.

## Locators

Locators identify UI elements on the device. They are exposed as Playwright-style `getBy*` methods on `Device` and `ElementHandle`. Each method returns an `ElementHandle` — a lazy reference that resolves when an action or assertion runs against it.

See the [Locators Guide](locators.md) for a deeper discussion of when to use each one.

### `device.getByText(text: string | RegExp, options?: { exact?: boolean }): ElementHandle`

Locate an element by its visible text. **Case-insensitive substring match by default**, like Playwright, so `getByText("get started")` finds a button rendered as `GET STARTED`. Pass `{ exact: true }` for a case-sensitive, whole-text match, or a regular expression to test the text with.

```typescript
device.getByText("Welcome")                          // substring, any case
device.getByText("Sign In", { exact: true })         // exact
device.getByText(/^welcome to\sexpo$/i)              // RegExp
```

Whitespace is normalized on both sides before comparing a string, exact or not, as in Playwright: runs of whitespace — including non-breaking spaces (`&nbsp;`, U+00A0), other Unicode spaces and line breaks — collapse to one space, and leading and trailing whitespace is ignored. So `getByText("Welcome to Expo", { exact: true })` matches text rendered as `Welcome to&nbsp;Expo` or split over two lines. The same applies to `getByRole`'s `name` and to `getByLabel`.

Without `exact`, a string `getByText` also ignores case, as `getByRole`'s `name` does. Case is folded with Unicode case mappings that don't depend on the device's locale, so `getByText("login")` finds `LOGIN` on a Turkish device too. A few special characters (such as `ß`) may fold differently per platform. The software keyboard's keys never match, so `getByText("Delete")` does not find the keyboard's `delete` key ([what locators never match](locators.md#what-locators-never-match)). `{ exact: true }`, `getByLabel`, `getByPlaceholder` and `getByDescription` are case-sensitive.

On Android, an exact match compares the text as it is drawn, which may be in capitals: React Native's `<Button>`, and `Alert.alert` and other dialog buttons and Material buttons, depending on the app's theme. (React Native's `textTransform: "uppercase"` text is in capitals on both platforms.) Android reports the capitalized text, so `getByText("Yes, delete", { exact: true })` does not find a dialog button drawn as `YES, DELETE`. Use `getByText("Yes, delete")` or `getByRole("button", { name: "Yes, delete" })` without `exact`, or, where the whole text must match, a RegExp that ignores case: `getByText(/^yes, delete$/i)`.

A text field's typed value is not text, as an `<input>`'s value is not in Playwright: after `type("Apollo 11")` into a search field, `getByText("Apollo 11")` waits for the result showing that text instead of matching the field (nor does `filter({ hasText })` read a field's value). This holds for every text input: on iOS a text, secure or search field and a text view that can be edited (a read-only text view, such as terms copy, is text). Find a field with `getByRole("textfield", { name })` (`"searchfield"` for an iOS search field), `getByLabel()`, `getByPlaceholder()` or `getByTestId()`, and check what it holds with `toHaveValue()`. On Android 8.0 (API 26) and later, an empty field still shows its placeholder as its text, so `getByText("Search…")` finds an empty field with that placeholder, and a value typed to equal the placeholder reads as the placeholder. On iOS that holds only for a field that reports its placeholder as its value while empty; a React Native field reports no value, so its placeholder is not text. Prefer `getByPlaceholder()` for an empty field. A container's text (`filter({ hasText })`, `toHaveText()` on a row) still includes a field inside it. On iOS a field's accessibility label is still text (below).

On iOS, `getByText` returns the innermost element holding the text, as Playwright does: an element whose descendant also matches is left out, so `getByText("Dark Mode")` finds the label of a SwiftUI `Toggle` row, not the row and its label, and a list row or an alert gives way to the text inside it. Since an iOS element has an accessibility label and value rather than text content, `getByText` reads:

- **the label (and title)**, except on a switch, slider, stepper or date picker, whose label is only its accessible name: find those with `getByLabel()` or `getByRole("switch", { name })`. SwiftUI draws a `Toggle`'s or `Stepper`'s label as separate text, which `getByText` finds.
- **a checkbox's or radio button's label unless a match beside it (on the same line) shows text it holds**, React Native's included (a generic view described as one: see [`getByRole`](#devicegetbyrolerole-role-options-elementhandle)). React Native hides a checkbox's own texts inside it, so a radio whose text is only inside it is still found by that text. But a text on screen as another element is that element's: a task row with `<Pressable accessibilityRole="checkbox" accessibilityLabel="Toggle Buy oat milk" />` beside `<Text>Buy oat milk</Text>` gives `getByText("Buy oat milk")` the text alone, as on Android, whose `getByText` never reads a checkbox's description. Find the checkbox with `getByLabel("Toggle Buy oat milk")` or `getByRole("checkbox", { name })`.
- **not an image's label**: it is the image's alt text, as Android's content description is, so a caption under an image labelled with the same words is one match. Find the image with `getByRole("image", { name })`. A container's text (`filter({ hasText })`, `toHaveText()`) still includes it, as on Android. A button's label stays text, even an icon button's, since iOS can't tell the two apart.
- **the value only of text, a picker wheel's selected row and the date a compact date picker shows** (a SwiftUI `DatePicker` draws it on a button labelled "Date Picker" whose value is the date, so `getByText("15 Jan 2027")` finds that button, as `allTextContents()` reads it), and of an empty text input the placeholder it reports as its value. A field's typed text is not text (above). A switch's `0`/`1`, a slider's or stepper's value, a button's value and React Native's `accessibilityValue` are not text either, so `getByText("1")` doesn't match a switch that is on.
- **a label without the part it repeats from its container**: a SwiftUI `Stepper`'s buttons are labelled `"Quantity: 1, Increment"`, and `getByText("Quantity: 1", { exact: true })` finds only the stepper's text.
- **with `exact`, one part of a label joined with `", "`**, as a React Native touchable merges its children's texts into its label, but not a part its table or collection row (cell) shows as a text of its own. In edit mode UIKit labels a row's Remove and Reorder controls with the row's texts (`"Remove A, 981 195, Alpha (a@example.com)"`), so `getByText("Alpha (a@example.com)", { exact: true })` finds the row's text alone. Find a control with `getByRole("button", { name })`. Without `exact`, a substring of the control's label still matches.
- **text, not a label that resembles it**: a React Native touchable with `accessibilityLabel="Forgot password"` hides the `"Forgot password?"` text inside it, so iOS shows only the label and `getByText("Forgot password?")` finds nothing there, with or without `exact` ([child text inside labeled containers](locators.md#child-text-inside-labeled-containers)). Find it with `getByDescription("Forgot password")`. Every character of the query is literal: `?`, `*`, `\` and `[` match only themselves.

#### Regular expressions

`getByText`, `getByLabel` and `getByRole`'s `name` accept a `RegExp`, as in Playwright. It is matched on the device with JavaScript's semantics, so it behaves the way it would in a browser:

- **`\s` is JavaScript's whitespace**, including non-breaking and other Unicode spaces: `/Welcome to\sExpo/` matches `Welcome to&nbsp;Expo`. A literal space in the pattern matches only a space. `\d`, `\w` and `\b` are ASCII, as in JavaScript.
- **The text is tested as it is**, the way Playwright tests an element's text: `getByText` and `getByLabel` don't normalize whitespace first, so `^` and `$` anchor the whole text, and a line break needs `\s` or the `m` flag (`/^Line two$/m`). A `getByRole` name is whitespace-normalized first, as Playwright normalizes accessible names.
- **Flags:** `i`, `m`, `s` and `u` work as in JavaScript; `g` and `d` are accepted and have no effect. `y` and `v` throw a `TypeError` when the locator is built.
- `{ exact: true }` is ignored with a RegExp, as in Playwright.
- A lookbehind must have a bounded length (no `*`, `+`, `{n,}` or backreference inside `(?<=…)`/`(?<!…)`) — the device regex engines can't run an unbounded one, so it throws a `TypeError`.
- On iOS, a control that merges its children's text into one label joined by `", "` is tested as that whole label.
- A few corners follow the device engine rather than JavaScript: `.` and quantifiers count whole characters (code points) even without the `u` flag, so `/^.$/` matches one emoji; a backreference to a group that didn't take part in the match fails instead of matching empty; and `i` also folds a few special characters (such as `ſ` and the Kelvin sign `K`) that JavaScript keeps distinct.

```typescript
device.getByText(/\d+ items? in cart/)
device.getByRole("button", { name: /^save( draft)?$/i })
device.getByLabel(/e-?mail/i)
```

Any other value (a number, `null`, …) throws a `TypeError`.

> Because the default is a case-insensitive substring match, `getByText("Sign in")` also matches longer or differently-cased text like `"Sign in to continue"` or a `"SIGN IN"` heading. When that happens, acting on the locator throws a [strict mode](#strict-mode) violation — add `{ exact: true }` or use `getByRole(role, { name, exact: true })` to pin a single element.

### `device.getByRole(role: Role, options?): ElementHandle`

Locate an element by its accessibility role, optionally filtered by accessible name or state.

`role` is typed as [`Role`](api-reference.md#role-swipedirection-and-devicekey), so your editor autocompletes the native role names and their aliases. Any other string still compiles; at run time an unknown role throws at once with the supported list, and matching is case-insensitive.

```typescript
device.getByRole("button", { name: "Submit" })
device.getByRole("button", { name: "sign in" })                 // also matches "SIGN IN", "Sign in now"
device.getByRole("button", { name: "Sign In", exact: true })    // only "Sign In"
device.getByRole("textfield", { name: "Email" })
device.getByRole("checkbox")
device.getByRole("switch", { name: "Dark Mode", checked: true })
device.getByRole("button", { name: "Submit", disabled: true })
device.getByRole("tab", { name: "Settings", selected: true })
device.getByRole("button", { name: "Details", expanded: true })
```

**Options:**

| Option | Type | Description |
|--------|------|-------------|
| `name` | `string \| RegExp` | Filter by accessible name. **Case-insensitive substring match by default**, like Playwright; whitespace is normalized like `getByText`. A [RegExp](#regular-expressions) is tested against the whitespace-normalized name |
| `exact` | `boolean` | Match a string `name` case-sensitively and as the whole string (whitespace still normalized). Ignored without `name`, and for a RegExp |
| `checked` | `boolean` | Filter by checked state (checkbox, switch, radio) |
| `disabled` | `boolean` | Filter by disabled state |
| `selected` | `boolean` | Filter by selected state (tab, option) |
| `expanded` | `boolean` | Filter by expanded state (accordion, dropdown) |

`role` is one of the [supported roles](locators.md#getbyrolerole--name-) (case-insensitive; `header`, `slider`, `search` and `radio` are aliases for `heading`, `seekbar`, `searchfield` and `radiobutton`). Any other role throws when the locator is built, listing the supported roles — and, for a Playwright ARIA role with a native counterpart, naming it (`textbox` → `textfield`, `alertdialog` and `dialog` → `alert`):

```
Unknown role "row". Supported: alert, button, checkbox, combobox, heading, image, link, list, listitem, menu, menubar, menuitem, progressbar, radiobutton, radiogroup, scrollbar, scrollview, searchfield, seekbar, spinbutton, spinner, summary, switch, tab, tablist, text, textfield, timer, toolbar (aliases: header → heading, slider → seekbar, search → searchfield, radio → radiobutton). For an element with no supported role, use getByText(), getByTestId() or getByDescription().
```

The accessible name is the element's content description / accessibility label, its text, or — on Android — the joined text of its descendants. On Android a switch or checkbox with none of those, inside a clickable row that TalkBack reads as one (an androidx `SwitchPreferenceCompat`), is named by the row: its description, or its title and summary ([Settings rows](locators.md#settings-rows)). A Flutter navigation destination, described as `"Contact\nTab 2 of 3"`, is a `tab`, and `getByRole("tab", { name: "Contact", exact: true })` finds it by its label alone ([Flutter](locators.md#flutter)). A text field with none of those (and, on iOS, no title) is named by its placeholder, as in Playwright: SwiftUI's `TextField("Title", text: $title)` has an empty accessibility label, so `getByRole("textfield", { name: "Title" })` finds it by its placeholder, and an Android `EditText` keeps its hint as its name after text is typed into it. A field with a label or title is named by it alone. Because the default is a case-insensitive substring match, a name can match more than one element (`{ name: "Show overlay" }` also matches *Show overlay briefly*); acting on such a locator throws a [strict mode](#strict-mode) violation — add `exact: true`. The case-insensitive default also covers platform casing differences, such as React Native's `<Button title="Sign In">`, which Android renders as `SIGN IN`. With `exact: true` a name read from text is compared [as it is drawn](#devicegetbytexttext-string--regexp-options--exact-boolean--elementhandle), so `{ name: "Sign In", exact: true }` does not find that button; a content description is compared as the app wrote it.

### `device.getByDescription(text: string): ElementHandle`

Locate an element by its accessibility description (Android `contentDescription`, iOS `accessibilityLabel`).

```typescript
device.getByDescription("Close menu")
device.getByDescription("Profile photo")
```

### `device.getByPlaceholder(text: string): ElementHandle`

Locate an input by its placeholder / hint text.

```typescript
device.getByPlaceholder("Enter your email")
device.getByPlaceholder("Search")
```

### `device.getByTestId(testId: string): ElementHandle`

Locate an element by its dedicated test identifier.

```typescript
device.getByTestId("submit-button")
```

On Android the value is compared with the element's whole resource ID, which is what a React Native `testID` becomes. A native view's package-qualified ID (`com.myapp:id/submit`) is addressed with `device.locator({ id: "com.myapp:id/submit" })` instead. A Jetpack Compose `Modifier.testTag()` becomes a resource ID only where the app sets `Modifier.semantics { testTagsAsResourceId = true }` on it or an ancestor (once on the root of `setContent` covers the screen); a `getByTestId()` that finds nothing on Android says so in its error. See [Jetpack Compose](locators.md#jetpack-compose).

### `device.getByLabel(text: string | RegExp): ElementHandle`

Locate an input element by its associated label text. Finds form controls (text fields, checkboxes, switches, etc.) whose accessible name matches the label.

- **Android**: matches inputs (text fields, checkboxes, switches, radio buttons, seek bars and spinners) whose `contentDescription` equals the text, inputs linked via `labelFor`/`labeledBy`, a Jetpack Compose text field whose `label` is the text (the label is a child of the field), or a switch or checkbox with no name of its own in a clickable row whose title is the text (an androidx `SwitchPreferenceCompat`: see [Settings rows](locators.md#settings-rows)).
- **iOS**: matches input elements (text fields, text views, switches and toggles, sliders, steppers, pickers, date pickers, checkboxes and radio buttons, but not search fields) whose `accessibilityLabel` or title equals the text. React Native's checkbox and radio (`accessibilityRole="checkbox"` or `"radio"`), which iOS shows as a generic view described by its value (`"checkbox, unchecked"`), are inputs too, as Android's `CheckBox` and `RadioButton` are. While a React Native multi-line `TextInput` is empty, iOS reads its placeholder after its label (`"Notes Notes"` for `accessibilityLabel="Notes"` and `placeholder="Notes"`); when the placeholder repeats the label, `getByLabel("Notes")` still finds it, and for another placeholder use `getByRole("textfield", { name: "Notes" })`, whose substring match finds it either way. A switch in a UIKit settings row, which UIKit labels with the row's texts joined by ", " (`"Wi-Fi, Join known networks"`), is also labelled by the row's title (`"Wi-Fi"`), but not by its subtitle ([Settings rows](locators.md#settings-rows)). A SwiftUI `DatePicker("Due", selection:)` has no label of its own and shows its caption as a text beside it, so it is labelled by that caption (`getByLabel("Due")`), as Playwright's `getByLabel` finds an `<input>` by its `<label>`; with `.labelsHidden()` the caption is its own label ([Date pickers](locators.md#date-pickers)).

The comparison normalizes whitespace like `getByText`. A [RegExp](#regular-expressions) is tested against the label text instead.

```typescript
device.getByLabel("Email")           // finds the email text field
device.getByLabel(/^e-?mail$/i)      // RegExp
device.getByLabel("Dark Mode")       // finds the Dark Mode switch
device.getByLabel("Volume")          // finds the Volume slider
device.getByLabel("Due")             // finds the SwiftUI DatePicker captioned "Due" (iOS)
```

### `device.locator(options: LocatorOptions): ElementHandle`

Escape hatch for native, non-accessible queries. Exactly one of `id`, `xpath`, or `className` must be set.

```typescript
device.locator({ id: "com.myapp:id/email_input" })
device.locator({ className: "com.myapp.widget.ColorPicker" })
// XPath is Android-only. Always include a comment explaining why.
device.locator({ xpath: "//android.widget.Button[@text='OK']" })
```

**LocatorOptions:**

| Option | Type | Description |
|---|---|---|
| `id` | `string` | Native resource id. On Android, the bare `R.id` name (`"email_input"`) matches that id under any package, so it works whatever `applicationIdSuffix` the build adds; a package-qualified id (`"com.myapp.debug:id/email_input"`, with the installed app's package) matches only itself. On iOS, the whole `accessibilityIdentifier`. |
| `xpath` | `string` | XPath expression. Android-only, and for use on its own. `and()`/`or()` refuse an xpath operand with an error (its text and bounds come from a different agent read and could never match the other side). Narrowing (`filter()`, `first()`/`nth()`) and chaining it off another locator still query, but actions through such an xpath locator fail at the agent — it cannot act on an xpath match by id. |
| `className` | `string` | Native widget class name. |

> The `getBy*` methods and `locator()` are also available on every `ElementHandle`. Calling them on a parent locator scopes the search to the elements inside it. See [ElementHandle Scoping](#scoping).

> **iOS wrapper suppression.** When traversing the iOS accessibility tree, Tapsmith drops a matching `XCUIElementTypeOther` container if a descendant *also* matches the same locator and shares the wrapper's `accessibilityIdentifier` (or, when the wrapper's identifier is empty, its `accessibilityLabel`). This collapses the redundant wrappers React Native (and SwiftUI in some configurations) emit around interactive elements, so a `getByText("Submit")` resolves to the actual control rather than the surrounding container. The visible text of the wrapper and descendant is *not* compared — identifier/label match alone is enough. If your native iOS app deliberately exposes an `.other` container with the same identifier as a child you also want addressable, the outer wrapper will be silently suppressed in favour of the child — give the wrapper a unique `accessibilityIdentifier` (or use `device.locator({ id: ... })`) to address it directly.

### `device.systemAlert(): LocatorScope`

Locators for the system's alert over the app, such as a permission prompt. The same call answers one on iOS and Android:

```typescript
await device.getByRole("button", { name: "Enable notifications" }).tap();
await device.systemAlert().getByRole("button", { name: "Allow", exact: true }).tap();
```

What it searches:

- **iOS** (simulator and physical device): the alert SpringBoard shows over the app, such as a permission prompt ("“My App” Would Like to Send You Notifications") or an "Open in “My App”?" confirmation. The app's own locators cannot see these alerts, so `device.getByRole("button", { name: "Allow" })` does not find their buttons.
- **Android**: the windows of other packages on screen, such as the permission controller's runtime permission dialog or a system error dialog (and another app's screen, if one is in front). System UI's windows (the notification shade, the status and navigation bars), the keyboard and the app's own windows are left out. Without a `package` in the config, Tapsmith can't tell the app's windows from others, so only the system's own dialogs are searched: the permission dialog and the system's crash and not-responding dialogs. On Android, the device's own locators find these dialogs too.

The app's own alerts are not system alerts: a React Native `Alert.alert()`, a `UIAlertController` or an `AlertDialog` belongs to the app, and the device's locators find it.

A `LocatorScope` has the device's getters: `getByText()`, `getByRole()`, `getByDescription()`, `getByPlaceholder()`, `getByTestId()`, `getByLabel()` and `locator()` (without `xpath`). They build ordinary `ElementHandle`s, so modifiers (`first()`, `filter()`), chained getters, readers and assertions work, and auto-wait as usual:

```typescript
const alert = device.systemAlert();
await expect(alert.getByText(/send you notifications/i)).toBeVisible(); // waits for the alert
if (await alert.getByRole("button", { name: "Allow", exact: true }).isVisible()) {
  // a prompt is up now (on a re-run, the permission may already be granted)
}
```

A role name is a case-insensitive substring by default, so `{ name: "Allow" }` also matches "Don’t Allow" and fails strict mode: pass `exact: true`. Labels are the system's own, in the device's language.

On iOS, a system alert's elements can be found, read and tapped. Other actions on them (typing, `longPress()`, `doubleTap()`, `scroll()`, `scrollIntoView()`, `dragTo()`, element screenshots) fail with an error saying so. iOS ignores touches on an alert that is still animating in, so `tap()` waits for the alert to finish appearing, then checks that the alert responded: it closed, or its title or button labels changed (as when a toggle button relabels itself). It waits for that until the action's timeout, but for about 2 s after the tap at least, so a tap the alert does not take can fail a few seconds after a short timeout. It fails instead of reporting success if the alert does not respond. It does not tap again, as a second press would undo a toggle's first. A toggle that shows its state only as a value, not in its label, reads as unchanged. When an action misses an app element because a system alert covers the app, its error names the alert and the `device.systemAlert()` call that answers it. A `device.systemAlert()` locator that matches nothing says which alert is up (iOS), or that none is.

Tapsmith answers an alert still up when a test ends, and before each app reset (see [Debugging](debugging.md#a-system-alert-is-covering-the-app-ios)). An alert raised during a test is the test's to answer.

### `device.notifications(): LocatorScope`

Locators for the system's notifications: a banner on screen now, and the notification list once [`device.openNotifications()`](api-reference.md#deviceopennotifications-promisevoid) has opened it. The same call finds and taps a notification on iOS and Android:

```typescript
await device.sendPush({ title: "New message from Ada", data: { url: "/chat/ada" } });
const banner = device.notifications().getByText("New message from Ada");
await expect(banner).toBeVisible(); // waits for the banner
await banner.tap();                 // opens the app, as a user's tap does
await expect(device.getByRole("heading", { name: "Ada" })).toBeVisible();
```

What it searches:

- **iOS** (simulator and physical device): SpringBoard's notification banner, and Notification Center while it is open (on a locked device, the lock screen's notifications). The app's own locators cannot see either.
- **Android**: System UI's heads-up notification, and the notification shade while it is pulled down (with the quick settings at its top). The app's own locators do not match a heads-up notification, so a banner that repeats text the app shows never makes an app locator ambiguous. They do match the shade once it is pulled down.

It has the same getters as [`device.systemAlert()`](#devicesystemalert-locatorscope), and they auto-wait the same way. When no banner is up and the list is closed, its locators match nothing: `count()` is 0 and `isVisible()` is false.

Banners don't stay:

- An **iOS** banner goes away after about 5 seconds. Tap it straight after waiting for it. To find a notification whose banner has gone, open Notification Center:

  ```typescript
  await device.openNotifications();
  await device.notifications().getByText("Order shipped").tap();
  ```

- On **Android**, a notification pops up as a heads-up notification only when its channel is of high importance (and the app may post it: Android 13+ needs the `POST_NOTIFICATIONS` permission). Other notifications go straight to the shade: open it with `device.openNotifications()`. With `device.sendPush()`, pass `android: { channelId }` to post on a channel the app created with high importance.

Notifications from one app can be grouped into a stack: tapping a stack expands it instead of opening the app. A notification's text is matched as shown: on iOS its title and body are separate texts, so `getByText()` matches either.

On iOS, `tap()` on a notification in Notification Center swipes it to the right, which opens it: Notification Center takes a plain tap on a notification only as a hint to swipe it. A banner is tapped. If a test ends with the notification list still open (Notification Center on iOS; on Android the pulled-down shade or quick settings), Tapsmith closes it before the next test. On iOS, a notification's elements can be found, read and tapped. Other actions on them (typing, `longPress()`, `doubleTap()`, swipes, `scroll()`, `scrollIntoView()`, `dragTo()`, element screenshots) fail with an error saying so. A trace step that acted on a notification shows its nodes in the step's hierarchy, after the app's.

### Strict mode

Like Playwright, Tapsmith locators are **strict**: a locator used for an action, single-element query, or assertion must resolve to exactly one element. When it resolves to more than one, the operation throws a `StrictModeViolationError` immediately (it does not keep auto-waiting) listing every match with a suggested unambiguous locator. The device agent checks each suggestion before it is listed: a match is listed with the first one that resolves to that element alone, or with none when nothing does (if the agent doesn't answer within two seconds, the suggestions are listed unchecked):

```
strict mode violation: getByText("Sign in") resolved to 2 elements:
    1) text "Sign in to continue to DreamSpinner" [44,210][436,260] aka device.getByText("Sign in to continue to DreamSpinner", { exact: true })
    2) button "Sign in" [44,640][436,712] aka device.getByRole("button", { name: "Sign in", exact: true })
Hint: use { exact: true }, getByRole(role, { name, exact: true }), getByTestId(), or .first()/.nth()/.last() to target a single element.
```

The hint leaves out `{ exact: true }` when the locator already has it.

This is the safety net for the substring default of `getByText` — without it, an ambiguous locator would silently act on the first match in document order, which is rarely the element you meant.

| Operation | Strict? |
|---|---|
| Actions (`tap`, `type`, `scroll`, `dragTo`, `setChecked`, …) | Yes |
| Single-element queries (`find`, `getText`, `isVisible`, `isHidden`, `boundingBox`, `scrollIntoView`, …) | Yes |
| `waitFor({ state: "visible" \| "attached" })` | Yes |
| Positive assertions (`toBeVisible`, `toHaveText`, `toBeChecked`, …) | Yes |
| `waitFor({ state: "hidden" \| "detached" })` | No — absence is evaluated over all matches |
| `toBeHidden`, `not.toBeVisible`, `not.toExist` | No — absence is evaluated over all matches |
| `count()`, `all()`, `allTextContents()`, `exists()`, `toHaveCount` | No — inherently multi-element |
| Locators narrowed with `.first()` / `.last()` / `.nth(n)` | Exempt — they target one match by definition |

To handle a violation programmatically, import the error class or the cross-realm-safe guard:

```typescript
import { StrictModeViolationError, isStrictModeViolation } from "tapsmith";

try {
  await device.getByText("Delete").tap();
} catch (err) {
  if (isStrictModeViolation(err)) {
    console.log(err.elements.length); // the matched ElementInfo objects
  }
  throw err;
}
```

> **The keyboard, the system bars and the hooks marker never match.** The software keyboard, the iOS application element, Android's status and navigation bars and the `@tapsmith/react-native` hooks marker are never matched by a locator (Android XPath, which reads the raw dump, aside), so they never make one ambiguous. A notification shade, a permission dialog or another app's window does match. See [what locators never match](locators.md#what-locators-never-match).

> **Accessibility-tree duplicates don't count.** Some platforms expose the same visual element twice — iOS in particular renders a React Native `<Text testID="...">` as a parent `StaticText` carrying the attributes plus an inner child with identical text and pixel-identical bounds. Matches with identical text **and** identical bounds are collapsed to one element (the attribute-carrying first occurrence) before the strict check, since acting on either taps the same point. This collapsing also applies to `count()`, `all()`, and `.nth()` indexing, so positional chains stay consistent with what you see on screen. Distinct elements that merely share text at different positions still violate.

> **Transient duplicates:** if a screen briefly shows two elements matching the locator mid-transition, the violation throws at that moment (Playwright behaves the same way). Prefer locators that are unique at all times, or `.first()` when duplication is expected.

> **WebView locators too.** `webview.getBy*` and `webview.locator(css)` locators enforce the same rules: actions, single-element queries (`isVisible()`, `textContent()`, …), and positive assertions throw on an ambiguous match, while `count()`, `all()`, absence checks, and `.first()/.nth()/.last()` chains are exempt. Element descriptions in the violation message come from the DOM (tag, text, `id`, `data-testid`, `aria-label`), and suggestions use `webview.*` selectors. For WebView violations `err.elements` holds at most the first 10 matches as sampled descriptions — check `err.totalCount` for the full match count. The string-selector convenience methods (`webview.click(css)`, `webview.fill(css, …)`, …) predate locators and still act on the first match — prefer `webview.locator(css)` for strict behavior.

---

## Device

The `Device` class is the primary interface for interacting with a mobile device. Test functions receive a `device` instance through the test fixtures.

In addition to the locator methods above, `Device` provides device-level actions that don't target a specific element.

### `device.platform: "android" | "ios"`

Read-only property exposing the platform the device is running. Useful for branching on platform-specific behaviour in tests (e.g. native dialog labels or soft-keyboard handling).

```typescript
if (device.platform === "android") {
  await device.pressBack();
}
```

### `device.swipe(direction: SwipeDirection, options?: SwipeOptions): Promise<void>`

Perform a swipe gesture across the screen in the given direction: `"up"`, `"down"`, `"left"` or `"right"` (the way the finger moves, so `"up"` reveals what is below; case-insensitive). See [`SwipeDirection`](api-reference.md#role-swipedirection-and-devicekey).

On Android, `swipe()` (like `dragXY()`) returns once any scrolling it started has come to rest: it waits until no scroll along the swipe's axis has been reported for 300 ms, at most 3 s. A scroll view that is still flinging takes the next touch as "stop scrolling", so a `tap()` made straight after the swipe would otherwise be lost.

On iOS, `swipe()` first gives the app's UIKit animations (an alert being dismissed) up to a second to end, as a `tap()` does: iOS drops a touch made while an alert or sheet is still animating away, so a swipe straight after an alert's OK would otherwise do nothing. It swipes anyway if they have not ended by then, or if the app cannot report them. `dragXY()` waits for nothing, as `tapXY()` does.

```typescript
await device.swipe("up");
await device.swipe("left", { speed: 500, distance: 0.5 });
```

**SwipeOptions:**

| Option | Type | Description |
|---|---|---|
| `speed` | `number` | Swipe speed in pixels per second (default `2000`) |
| `distance` | `number` | Swipe distance as a fraction of screen size, 0-1 (default `0.6`) |
| `timeoutMs` | `number` | Override the device timeout for this swipe |

A swipe that is slow or short may not turn the page of a pager (a paging `FlatList`, `ViewPager` or `UIPageViewController`): the pager decides from the gesture's velocity and distance whether to settle on the next page or snap back, and its thresholds can differ between a debug and a release build. If a swipe does nothing in a pager, raise `speed` or `distance` (for example `{ distance: 0.6, speed: 3000 }`).

### `device.pressKey(key: DeviceKey): Promise<void>`

Press a device key by name, case-insensitive. The names are typed as [`DeviceKey`](api-reference.md#role-swipedirection-and-devicekey) for autocompletion; any other string still compiles, since Android also takes a numeric key code (`"66"`) and iOS a single character to type. A name the platform does not support throws.

```typescript
await device.pressKey("ENTER");
await device.pressKey("HOME");
await device.pressKey("VOLUME_UP");
```

`ENTER` in a focused single-line text field submits it the way the keyboard's Enter or action key does, so `await field.type("sneaker"); await device.pressKey("ENTER")` submits the field. On Android 11 (API 30) and later it runs the field's keyboard action directly rather than sending a key event: the keyboard restarts its input session after `type()` and drops a key event that arrives meanwhile. A multi-line field, a Jetpack Compose field, and Android 10 and earlier still get an Enter key event, so in a multi-line field Enter inserts a new line.

### Role, SwipeDirection and DeviceKey

The role, direction and key parameters are typed as unions of their known names, so your editor autocompletes them. Each parameter also takes any other string (it is typed `Role | (string & {})` and so on). `getByRole()` throws at once on an unknown role; `toHaveRole()` does not check the name, it compares it with the element's role; the agents reject an unknown direction or key when the action runs.

```typescript
import type { DeviceKey, Role, SwipeDirection } from "tapsmith";
```

| Type | Used by | Names |
|---|---|---|
| `Role` | `getByRole()`, `toHaveRole()` | The native roles in the [role table](locators.md#getbyrolerole--name-), plus the React Native aliases `header`, `slider`, `search` and `radio`. Also exported: `NativeRole`, the native roles alone. |
| `SwipeDirection` | `device.swipe()`, `scroll()`, `scrollIntoView({ direction })` | `"up"`, `"down"`, `"left"`, `"right"` |
| `DeviceKey` | `device.pressKey()` | `BACK`, `HOME`, `ENTER` / `RETURN`, `TAB`, `DELETE` / `BACKSPACE`, `FORWARD_DELETE`, `ESCAPE` / `ESC`, `MENU`, `SEARCH`, `VOLUME_UP`, `VOLUME_DOWN`, `POWER`, `CAMERA`, `DPAD_UP`, `DPAD_DOWN`, `DPAD_LEFT`, `DPAD_RIGHT`, `DPAD_CENTER`, `SPACE`, `RECENTS` / `APP_SWITCH` |

All names are case-insensitive. `scroll()` and `scrollIntoView()` take the way the view scrolls (`"down"` reveals what is below), while `device.swipe()` takes the way the finger moves (`"up"` reveals what is below). Every `DeviceKey` works on Android. iOS supports `HOME`, `ENTER` / `RETURN`, `TAB`, `DELETE` / `BACKSPACE`, `ESCAPE` / `ESC` (which submits, like `ENTER`), `SPACE` and `BACK`, and types any single character. iOS has no back key: `BACK` taps the navigation stack's own back button, and on a screen without one (a stack's first screen, a sheet, a dialog) it throws rather than tap another button in the bar.

### `device.pressBack(): Promise<void>`

Go back: the same as `device.pressKey("BACK")`. On Android it presses the back button. iOS has no back button, so it taps the navigation stack's own back button, and throws on a screen without one (a stack's first screen, a sheet, a dialog) or while an alert covers it.

On iOS, before each read of the screen, it waits for the app's UIKit animations to finish, as an element tap does: a touch made while an alert is still being dismissed or a screen is still being presented is dropped by iOS, so a BACK straight after tapping an alert's OK would otherwise do nothing. Each wait is best effort: it lasts at most 1 s (less near the action's timeout), and if the animations have not finished by then, or the app cannot report them, BACK reads the screen anyway. A screen with no back button, or a covered one, is read again for up to a second before BACK throws, so it can wait more than once.

```typescript
await device.pressBack();
```

### `device.tapXY(x: number, y: number): Promise<void>`

Tap at raw screen coordinates in logical points (Android pixels; iOS points). Prefer locator-based `tap()` in tests; use this for coordinate-driven interaction (e.g., device mirror gestures). On iOS what is at the point is unknown, so the touch is held 20 ms, one display frame: shorter than a control such as a switch is held through a locator, so tap controls through locators (see [Touch hold](api-reference.md#elementhandletapoptions-promisevoid)).

```typescript
await device.tapXY(120, 340);
```

### `device.longPressXY(x: number, y: number, options?: { duration?: number }): Promise<void>`

Long-press at raw screen coordinates in logical points. `options.duration` specifies the hold duration in milliseconds (default 1000). The press is held for that long, so a duration shorter than the app's own long-press delay (often around 500 ms) can register as a tap.

```typescript
await device.longPressXY(120, 340, { duration: 800 });
```

### `device.dragXY(from: { x: number; y: number }, to: { x: number; y: number }, options?: { duration?: number }): Promise<void>`

Drag/swipe from one point to another in logical points. `options.duration` specifies the drag duration in milliseconds (default 300).

```typescript
await device.dragXY({ x: 50, y: 200 }, { x: 50, y: 600 }, { duration: 400 });
```

> **Platform note:** on Android the drag takes `duration`, at least 25 ms (then waits for any scroll it started to come to rest, as `swipe()` does). On iOS, the drag is performed via a fixed-duration synthesized gesture, so `duration` currently has no effect on speed.

### `device.inputText(text: string): Promise<void>`

Type `text` into whatever element currently has focus (no locator). Useful for inserting text without first tapping a field.

```typescript
await device.inputText("hello world");
```

### `device.takeScreenshot(): Promise<ScreenshotResponse>`

Capture a screenshot of the current device screen. Returns an object with `success`, `data` (PNG bytes), and `errorMessage` fields. The image is upright, as the screen shows it: on a device turned to landscape it is wider than tall. On iOS, `orientation` says how the device was turned (`"portrait"`, `"landscapeLeft"`, `"landscapeRight"` or `"portraitUpsideDown"`); it is empty on Android.

```typescript
const screenshot = await device.takeScreenshot();
```

### `device.waitForIdle(timeoutMs?: number): Promise<void>`

Give the app's UI a moment to settle. On Android it waits for accessibility events to go quiet, up to `timeoutMs` (the configured default timeout if none is specified); on iOS it waits until two screenshots taken a couple of frames apart match, up to `timeoutMs` or a quarter of a second, whichever is shorter. It does not prove the screen is idle, so wait for what you need with an assertion.

```typescript
await device.waitForIdle();
await device.waitForIdle(5000);
```

### `device.installApk(apkPath: string): Promise<void>`

Install an APK from a path on the host onto the connected device. Android only.

```typescript
await device.installApk("./app-debug.apk");
```

### `device.listDevices(): Promise<ListDevicesResponse>`

List the devices the daemon can see. Resolves to `{ requestId, devices, unusableDevices }`, where each
entry is `{ serial, model, state, isEmulator, platform, osVersion }`.

- `devices` are the devices Tapsmith can target, Android and iOS. A device that was selected and has since
  gone away stays here with `state: 'Disconnected'`.
- `unusableDevices` are Android devices adb lists but cannot use (unauthorized, offline,
  `no permissions (…)`, …). Their `state` is adb's whole state string. Tapsmith never selects them, so
  they cannot be passed to `setDevice`; `tapsmith list-devices` shows how to fix each one. A serial can
  appear in both lists when two attached devices share it.

### `device.setDevice(serial: string): Promise<void>`

Target a specific device by its serial number.

Tapsmith's run paths claim a device before selecting it, and refuse a device that another running Tapsmith session holds
(see [Several sessions on one machine](parallel-and-sharding.md#several-sessions-on-one-machine)). `setDevice`
itself does not check claims: switching devices mid-test is up to the test.

```typescript
await device.setDevice("emulator-5554");
```

### `device.startAgent(targetPackage: string): Promise<void>`

Start the Tapsmith on-device agent for the given app package. The test runner does this for you; call it only when driving a `Device` outside the runner.

```typescript
await device.startAgent("com.myapp");
```

### `device.launchApp(packageName: string, options?: LaunchAppOptions): Promise<void>`

Launch an app by its package name (Android) or bundle ID (iOS). This is the mobile equivalent of `page.goto(url)`.

```typescript
await device.launchApp("com.example.myapp");
await device.launchApp("com.example.myapp", { activity: ".MainActivity" });
await device.launchApp("com.example.myapp", { clearData: true }); // fresh start
await device.launchApp("com.example.myapp", { waitForIdle: false }); // return immediately
```

**Options:**
- `activity?` — specific Activity to launch (e.g., `".settings.ProfileActivity"`). Android only
- `clearData?` — clear all app data before launching (default: `false`). On an iOS simulator this clears the data container and `UserDefaults` but, unlike [`clearAppData`](#deviceclearappdatapackagename-string-promisevoid), keeps the keychain and privacy permissions
- `waitForIdle?` — wait for the app to draw its first screen after launch (default: `true`), up to 10 seconds. The first screen is the first text or accessibility label the app shows (on iOS, also an image or a control). A screen without any (an image-only splash on Android, a canvas, a game) also counts once it has stayed unchanged for half a second, from a second after the launch. On iOS that includes an empty screen, which XCTest cannot tell from a custom-drawn one; on Android, an Activity that has drawn nothing yet keeps waiting. In a React Native app a still screen never ends the wait, only content does: while its JavaScript loads it can show a native splash image, or a bare screen, that is just as still. A system permission prompt over the app counts as drawn, and an app that draws nothing in that time is handed back as it is, without an error. On Android, if the Tapsmith agent on the device stops answering during the wait, the launch fails with the agent's error. Like `page.goto()` waiting for `load` rather than for the network to go quiet: a screen that keeps animating (a spinner, a looping splash) doesn't hold the launch. Assert on what the test needs next; actions and assertions wait for their own targets

For [an Expo development build](react-native.md#debug-and-dev-client-builds-with-metro), the launch also connects the app to Metro when it opens on the dev launcher or the dev menu, and throws if it cannot. `waitForIdle: false` skips this.

### `device.openDeepLink(uri: string, options?: OpenDeepLinkOptions): Promise<void>`

Navigate to a screen via deep link URI.

```typescript
await device.openDeepLink("myapp://settings/profile");
await device.openDeepLink("https://example.com/product/123"); // app links
await device.openDeepLink("myapp://__reset", { forceColdLaunch: true });
```

**Options:**
- `forceColdLaunch?` — on iOS simulators, skip the warm in-process delivery
  attempt and cold-relaunch the app with the URL (default: `false`). Use when
  the deep link must start from a fresh process, e.g. a state-clearing reset.
  No effect on Android or physical iOS, which always deliver warm.

Deep links are delivered to the running app without relaunching it (warm
delivery) whenever possible. On iOS simulators, if warm delivery does not
reach its destination within a bounded window, Tapsmith automatically falls
back to a cold relaunch with the URL.

[An Expo development build](react-native.md#debug-and-dev-client-builds-with-metro) that the
link starts opens on its dev launcher. Tapsmith then connects it to Metro and
delivers the link again, and throws if it cannot reach Metro.

On Android the link goes to the app under test (the config's `package`), not to
whichever app Android would pick. So an `https` link opens your app even when
its app links are not verified. That is usually the case for a debug build: the
site's `assetlinks.json` normally lists only the release certificate, and
Android opens an unverified link in the browser. If the app has no intent filter
that matches the link, `openDeepLink` throws without opening it, and the error
says what Android would have done instead, such as the app that would have taken
it (for example `com.android.chrome`).

### `device.currentPackage(): Promise<string>`

Returns the package name of the foreground app. On iOS it always returns the configured app's bundle ID, whichever app is in front.

```typescript
const pkg = await device.currentPackage(); // "com.example.myapp"
```

### `device.currentActivity(): Promise<string>` *(Android only)*

Returns the current activity name.

```typescript
const activity = await device.currentActivity(); // ".settings.ProfileActivity"
```

### `device.terminateApp(packageName?: string): Promise<void>`

Force-stop an app.

```typescript
await device.terminateApp("com.example.myapp");
```

### `device.getAppState(packageName?: string, options?): Promise<AppState>`

Check the state of an app: the config's `package` unless you name another. Returns `"not_installed"`, `"stopped"`, `"background"`, or `"foreground"`. It reads the state once and does not wait for one; wrap it in [`expect.poll()`](api-reference.md#expectpollfn---unknown--promiseunknown-options-polloptions-genericassertions) to wait. `timeout` bounds the query, and with no package it is the first argument (`getAppState({ timeout: 5000 })`). With no package named and none configured, it throws.

```typescript
const state = await device.getAppState();                    // the config's app
const other = await device.getAppState("com.example.other");
await expect.poll(() => device.getAppState()).toBe("foreground");
```

### `device.sendToBackground(): Promise<void>`

Press the home button to send the current app to the background.

```typescript
await device.sendToBackground();
```

### `device.bringToForeground(packageName: string): Promise<void>`

Bring the app back to the foreground. On Android this resumes a backgrounded app (or launches it if it is stopped). On iOS it relaunches the app, so in-memory state such as form input and the navigation stack is lost.

```typescript
await device.bringToForeground("com.example.myapp");
```

### `device.resetApp(options?): Promise<AppResetResult>`

Bring the app to a known state — the same reset the runner performs for the declared `appReset` policy, callable from inside a test. The daemon runs a ladder and reports which rung actually ran:

1. **warm** — in-app reset through the app's reset hook (`@tapsmith/react-native` marker, or `resetAppDeepLink`), process kept;
2. **restart** — terminate and relaunch, data kept;
3. **clear** — wipe app data and relaunch.

Note that on an app with no in-app reset hook, the default warm request falls back to **restart, which keeps app data** — pass `mode: "clear"` when you need an isolation-grade wipe.

Mid-test resets share the daemon's warm-window state with the runner's own resets and honour the same `appResetColdEvery` setting (default 10, `0` = off; a scope's `test.use({ appResetColdEvery })` applies to them too), so a warm `resetApp()` can come back as a cold relaunch with `reason: "cold relaunch: warm-window bound reached (…)"`.

```typescript
const result = await device.resetApp()                       // warm, falling back as needed
await device.resetApp({ mode: "clear", fallback: false })     // exactly a clear, or throw
await device.resetApp({ target: "/settings" })                 // warm reset landing on a route
```

| Option | Type | Default | Description |
|---|---|---|---|
| `mode` | `'warm' \| 'restart' \| 'clear'` | `'warm'` | How far to reset |
| `fallback` | `boolean` | `true` | Escalate warm → restart → clear when a rung fails |
| `target` | `string` | `'/'` | Route to land on after an in-app (warm) reset — it is the reset deep link's path. A `restart`/`clear` rung leaves the app at its launch route; check `targetReached` and navigate if needed. |

**`AppResetResult`**

| Field | Type | Description |
|---|---|---|
| `modeRequested` / `modeUsed` | `'warm' \| 'restart' \| 'clear'` | What was asked for and what actually ran |
| `fellBack` | `boolean` | A lower rung ran because a higher one failed |
| `coldLaunch` | `boolean` | The process was recreated — by a `restart`/`clear` rung, a cold-window relaunch, or a warm delivery that had to relaunch the app to land (the `reason` says which) |
| `reason` | `string?` | Why a fallback or cold relaunch happened, e.g. `"cold relaunch: warm-window bound reached (10 resets)"` |
| `durationMs` | `number` | Wall time of the whole ladder |
| `hooksDetected` | `boolean` | `@tapsmith/react-native` hooks were found in the app |
| `epochBefore` / `epochAfter` | `number?` | In-app reset counter (hooks only) |
| `targetReached` | `boolean` | The app ended on `target`: an in-app reset was acknowledged on that route. `false` after a `restart`/`clear` rung (the app is at its launch route), and when the target screen hid the hooks marker, so the reset was confirmed on `/` instead |
| `steps` | `{ name, durationMs, ok, detail? }[]` | Per-rung timings |

When the reset relaunches [an Expo development build](react-native.md#debug-and-dev-client-builds-with-metro), the app is connected to Metro before the call returns.

The call is recorded in the trace as a `resetApp` action whose detail line names the rung and reason. Throws when the ladder is exhausted (or `fallback: false` and the requested rung failed).

### `device.restartApp(packageName: string, options?: { waitForIdle?: boolean }): Promise<void>`

Force-stops and relaunches the app without clearing persistent storage. `packageName` can be left out to restart the config's `package` (`device.restartApp()`, or `device.restartApp({ waitForIdle: false })`). Resets all in-memory state (React component state, navigation stack) while preserving data on disk (AsyncStorage, SQLite, SharedPreferences).

Use it in the *middle* of a test, for example to check that state survives a restart. To restart before every test, declare `test.use({ appReset: "restart", appResetScope: "test" })` instead of a `beforeEach` that only restarts the app (the `tapsmith/prefer-app-reset-option` lint rule flags such a hook; see [Test isolation](writing-tests.md#test-isolation)):

```typescript
test("remembers the signed-in user across a restart", async ({ device }) => {
  await device.getByRole("textfield", { name: "Email" }).type("user@example.com")
  await device.getByRole("textfield", { name: "Password" }).type("password123")
  await device.getByRole("button", { name: "Sign In" }).tap()
  await expect(device.getByText("Welcome back")).toBeVisible()
  await device.restartApp("com.example.myapp")
  await expect(device.getByText("Welcome back")).toBeVisible()
})
```

**Options:**
- `waitForIdle?` — wait for the app to draw its first screen after relaunch (default: `true`), as [`launchApp`](#devicelaunchapppackagename-string-options-launchappoptions-promisevoid) does

As with [`launchApp`](#devicelaunchapppackagename-string-options-launchappoptions-promisevoid), an Expo development build is connected to Metro after the relaunch, unless `waitForIdle` is `false`.

### `device.clearAppData(packageName: string): Promise<void>`

Clear all app data and cache, providing test isolation similar to Playwright's fresh browser context.

```typescript
await device.clearAppData("com.example.myapp");
```

- **Android**: `pm clear` — wipes all persisted state, including the app's Android Keystore keys.
- **iOS simulator**: stops the app, then leaves it as a fresh install would find it. Its data container and its `UserDefaults` are cleared (the defaults through the simulator's `cfprefsd`, which caches them, so values the app wrote just before the clear don't come back), and every privacy permission it was granted (camera, photos, location, contacts…) is reset, so the app asks again. Notification permission is not a privacy permission and is kept. It also clears **the simulator's keychain**, so keychain-backed state (e.g. native Firebase Auth sessions, `expo-secure-store` items) doesn't survive a "full" clear. The simulator keychain is device-global, so this clears keychain items for *every* app on the simulator — fine for test-owned simulators. A keychain that holds no items beyond the two `securityd` creates with it (so nothing any app or system service has stored since the last clear) is left as it is. Any other keychain is emptied in place with `simctl keychain reset` (`securityd` keeps running); only if that reset fails are the keychain files deleted and `securityd` restarted. Set `TAPSMITH_NO_KEYCHAIN_STATE=1` to skip the keychain wipe.
- **iOS physical device**: uninstalls and reinstalls the app bundle (iOS deletes the app's keychain entries on uninstall).

### `device.saveAppState(packageName: string, path: string): Promise<void>`

Snapshot the app's persisted state and save it as a tar.gz archive on the host. The app is stopped before snapshotting to avoid data corruption.

- **Android**: archives the app's data directory (`/data/data/<package>/`) — SharedPreferences, databases, and internal files. Needs either adbd running as root (Google APIs and AOSP emulator images, which Tapsmith roots when a session starts) or a **debuggable build** of the app, which works on any device, Google Play emulator images and physical devices included, by reading the data through `run-as`. A release build on a device without root fails with an error that names the package and the device. With root, the archive also carries the app's granted runtime permissions (so a dismissed prompt stays dismissed) and its Android Keystore key entries, which only that same device can use; through `run-as` neither is captured, so the restored app may ask for those permissions again. A file already at `path` is replaced only once the new archive is complete, so a save that fails leaves it as it was. **Keystore-backed values** (`EncryptedSharedPreferences`, `expo-secure-store`, and many native auth SDKs) store only their *ciphertext* in the data directory; the decryption key lives in the Android Keystore, which is device-bound: the archive carries it only as the same-device key entries above (root only), never as a key another device can use. [`restoreAppState`](#devicerestoreappstatepackagename-string-path-string-promisevoid) preserves the Keystore (it clears the data directory in place rather than running `pm clear`, which would wipe the app's Keystore keys), so these values **do** round-trip across a save/restore on the **same device**. **Limitation — cross-device / CI:** an archive is not portable across devices. The Keystore key only exists on the device that saved the archive, so the restored ciphertext can't be decrypted on a different device or CI runner, leaving the app unauthenticated. This applies even to auth SDKs that look like plain SharedPreferences: the Firebase Android SDK (used by `@react-native-firebase/auth`) persists its session token encrypted with a Tink keyset wrapped by an Android Keystore key. For cross-device/CI, mint auth state per device (run the login flow as a setup project on each device) or use API-driven auth (e.g. custom-token sign-in).
- **iOS simulator**: archives the app's data container, with its `UserDefaults` as the app last wrote them (the simulator writes them to disk seconds late, so they are read from `cfprefsd`), **plus the simulator's keychain database** (as a reserved `.tapsmith-keychain` archive member), so keychain-backed auth state (e.g. native Firebase Auth, `expo-secure-store`) round-trips correctly. Set `TAPSMITH_NO_KEYCHAIN_STATE=1` to disable keychain capture. Best-effort across iOS runtimes: a save/restore on the *same* simulator is fully supported; restoring an archive captured on a different iOS version is not guaranteed.
- **iOS physical device**: archives the app's data container only. The keychain is not host-accessible on physical devices, so keychain-backed state (e.g. native auth SDK credentials) is **not** captured — a warning is logged. Prefer API-driven auth (e.g. custom-token sign-in) for test setup on physical devices.

```typescript
// Save authenticated state after login
await device.saveAppState("com.example.myapp", "./auth-state.tar.gz");
```

### `device.restoreAppState(packageName: string, path: string): Promise<void>`

Restore a previously saved app state archive. Clears the app's data, then extracts the archive.

- **Android**: clears the app's data directory **in place** (rather than `pm clear`) so the app's Android Keystore keys survive — this is what lets Keystore-backed values (e.g. native auth tokens) decrypt after a restore on the same device. Then extracts the archive, fixing file ownership and SELinux contexts when running as root (through `run-as`, the files are written as the app itself). Needs root or a debuggable build, as `saveAppState` does; a device and build that have neither fail before the app's data is touched. So does an archive that is damaged or incomplete, or that was saved from an app on an iOS simulator: the archive is read to its end first, and the error names it. With root, the restored files are given the uid the app has on this device, wherever the archive was saved. See [`saveAppState`](#devicesaveappstatepackagename-string-path-string-promisevoid) for the cross-device limitation.
- **iOS simulator**: clears and re-extracts the data container, and loads the archived `UserDefaults` into the simulator's `cfprefsd` so the app reads them rather than a cached copy; if the archive contains keychain state, the simulator's keychain is swapped to match and `securityd` is restarted so the change takes effect. When the keychain already holds exactly the archived items, it is left as it is and `securityd` keeps running. An archived keychain that holds no items is restored by clearing the simulator's keychain instead, as `clearAppData` does. The simulator keychain is device-global, so restoring swaps keychain state for every app on the simulator. An archive without keychain state (one saved by an older Tapsmith version) leaves the simulator's keychain as it is. Set `TAPSMITH_NO_KEYCHAIN_STATE=1` to skip the keychain swap.
- **iOS physical device**: reinstalls the app and pushes the archived container contents (keychain state is not restored — see `saveAppState`).

```typescript
// Restore state instead of logging in again
await device.restoreAppState("com.example.myapp", "./auth-state.tar.gz");
```

### `device.grantPermission(packageName: string, permission: string): Promise<void>`

Programmatically grant a permission. On Android, `permission` is a runtime permission name; on an iOS simulator, it is a service that `xcrun simctl privacy` accepts, such as `photos`, `location`, `contacts`, `calendar` or `microphone` (`xcrun simctl help privacy` lists them, and `camera` is accepted too; notifications are not). Some changes make iOS terminate the app if it is running. Not supported on physical iOS devices.

```typescript
await device.grantPermission("com.example.myapp", "android.permission.CAMERA");
await device.grantPermission("com.example.myapp", "android.permission.ACCESS_FINE_LOCATION");
await device.grantPermission("com.example.myapp", "photos"); // iOS simulator
```

### `device.revokePermission(packageName: string, permission: string): Promise<void>`

Revoke a previously granted permission. Takes the same `permission` values as `grantPermission()`, with the same platform support.

```typescript
await device.revokePermission("com.example.myapp", "android.permission.CAMERA");
```

### `device.sendPush(packageName?: string, notification: PushNotification): Promise<void>`

Deliver a push notification to an app (default: the config's `package`) the way the platform's push service would, with no backend, APNs or FCM project involved. While the app is in front, its push handler receives the push; in the background, the system posts the notification (if the app may post notifications). A push with neither `title` nor `body` is a background (data-only) push: `content-available` on iOS, an FCM data message on Android.

It resolves once the device has accepted the push. The app handles it asynchronously, so assert its effect with an auto-waiting `expect`.

```typescript
await device.sendPush({
  title: "Order shipped",
  body: "Arrives Friday",
  data: { orderId: "42" },
});
await expect(device.getByText("Order 42 shipped")).toBeVisible();

await device.sendPush({ data: { sync: "inbox" } }); // background push
await device.sendPush("com.example.other", { title: "Hi" }); // another app
```

| Field | Type | Description |
|---|---|---|
| `title` | `string` | The notification's title. |
| `body` | `string` | The notification's text. |
| `data` | `Record<string, string>` | The app's own data: FCM data keys on Android, keys beside `aps` in the APNs payload on iOS. Values are strings (`JSON.stringify` anything structured). FCM's reserved keys (`from`, `notification`, `message_type`, `collapse_key`, `google.*`, `gcm.*`) and `aps` are refused. |
| `ios` | `Record<string, unknown>` | Extra APNs payload, deep-merged over the one built from the fields above, e.g. `{ aps: { badge: 3, sound: "default" } }`. Expo's push service nests its data under `body`, so an app that reads `notification.request.content.data` from expo-notifications on iOS needs `ios: { body: { ... } }`. |
| `android` | `{ channelId?: string; extras?: Record<string, string> }` | `channelId` is the notification channel to post on. `extras` are raw FCM message fields, set last (e.g. `{ "gcm.n.image": "https://…" }`). |

How each platform delivers it:

- **iOS simulator:** `xcrun simctl push` with the APNs payload. The app needs notification permission to show a notification. Provisional authorization, which iOS grants without an alert, is enough. A background (data-only) push is delivered to the app only if it declares the `remote-notification` background mode (`UIBackgroundModes` in its Info.plist; notification permission does not supply it). **Not supported on physical iOS devices**: only Apple's push service can deliver a push to an iPhone, so it throws there. Have your backend send a real push to the device's token instead.
- **Android:** the FCM message is broadcast to the app's Firebase receiver, as Google Play services delivers it. Everything after the network runs for real: the Firebase SDK, the app's `onMessageReceived`, the notification the SDK posts for a background notification message, and its tap intent. Unlike a real FCM message, it also reaches an app stopped with `terminateApp()` (a force-stop), so a test can send a push to an app that is not running. The app must receive pushes through FCM (firebase-messaging, `@react-native-firebase/messaging`, expo-notifications…); one with no FCM receiver is refused with an error saying so. The receiver only accepts messages from Google Play services, so Tapsmith sends the broadcast as root. That works on emulators with a Google APIs or AOSP image, and not on Google Play images or production devices, where it throws an error naming the fix. On Android 13+ the app needs the `POST_NOTIFICATIONS` permission to post: `device.grantPermission(pkg, "android.permission.POST_NOTIFICATIONS")`. Older versions have no such permission and refuse to grant it.

An app that is not installed is refused on both platforms. See [Testing push notifications](writing-tests.md#testing-push-notifications) for a full send → assert flow.

### `device.setClipboard(text: string): Promise<void>`

Set the device clipboard content.

```typescript
await device.setClipboard("Hello, world!");
```

### `device.getClipboard(): Promise<string>`

Read the current device clipboard content.

```typescript
const text = await device.getClipboard();
```

### `device.setOrientation(orientation: Orientation): Promise<void>`

Set the device orientation. Accepts `"portrait"` or `"landscape"`, which name the screen's shape: `"portrait"` is taller than wide and `"landscape"` wider than tall, also on Android tablets whose screens are landscape when held the natural way. A turn made in a test, its `beforeEach` and `afterEach` hooks or its fixtures is undone after the test, whether it passed or failed, so the next test finds the device in the orientation the test found it in. A turn made in a `beforeAll` or `afterAll` hook is not undone.

On Android it resolves once the screen has turned, so the next action already sees the turned screen, and throws if the screen is still turning after 10 s. On iOS it waits up to 2 s for the app's window to turn, then resolves either way. When the app in front holds its own orientation, the screen does not turn and the call resolves without error.

```typescript
await device.setOrientation("landscape");
await device.setOrientation("portrait");
```

### `device.getOrientation(): Promise<Orientation>`

Get the current device orientation, named by the screen's shape as for `setOrientation()`.

```typescript
const orientation = await device.getOrientation(); // "portrait" | "landscape"
```

### `device.isKeyboardShown(): Promise<boolean>`

Check if the soft keyboard is currently visible. On iOS, the keyboard counts as shown only while part of it is on screen, which is the same check `hideKeyboard()` uses. A keyboard that is still sliding in gets a moment to arrive before the answer is `false`. When a hardware keyboard is connected to an iPhone simulator, iOS keeps the software keyboard off screen, so this returns `false` even while a text field has focus.

```typescript
if (await device.isKeyboardShown()) {
  await device.hideKeyboard();
}
```

### `device.hideKeyboard(): Promise<void>`

Hide the soft keyboard if it is visible. Resolves at once when no keyboard is shown, or when the app is not in the foreground. On iOS it throws if the app is in front but its screen cannot be read, since it cannot tell whether a keyboard is up.

```typescript
await device.hideKeyboard();
```

On Android this presses BACK, which normally dismisses the soft keyboard. A BACK that the keyboard doesn't answer goes on to the app and navigates back, so `hideKeyboard()` first checks that the keyboard and the app respond, and waits while they don't. If they still don't after about 15 s, it throws without pressing BACK.

iOS has no API that puts the keyboard away, so `hideKeyboard()` does what a user would. It tries these in order and stops as soon as the keyboard is gone:

1. **Drag the scroll view the focused field is in** a few points, if it shows above the keyboard. The drag only starts from a spot clear of the scroll view's controls. A scroll view beside the field (a list under a search bar) is not dragged, and neither is a web view.
2. **Tap the keyboard's own dismiss key**, where it has one (iPad).
3. **Tap a blank spot** beside the focused field, above the keyboard, where no control, text, or image is drawn. An image covering at least half the screen counts as the screen's background (React Native's `ImageBackground`, for example), so the spot can be on it. The spot is inside the field's own container, so a sheet's backdrop is not tapped. This works on screens that dismiss the keyboard when you tap outside the field.
4. **Press the return key**, but only in a single-line field whose return key reads "return" or "done". This also submits the field, as it would for a user (React Native's `onSubmitEditing` fires). An action key such as "go", "send", "search" or "next" is never pressed, and neither is return in a multi-line field, where it would type a new line.

If the keyboard is still up after all of them, `hideKeyboard()` throws instead of reporting success. The error lists what it tried and why each step failed. Dismiss the keyboard the way your screen allows: tap its own Done or close button, or call `device.pressKey("enter")` if submitting the field is fine.

### `device.wake(): Promise<void>`

Wake the device screen if it is off. On iOS it does nothing.

```typescript
await device.wake();
```

### `device.unlock(): Promise<void>`

Wake the screen and dismiss the lock screen. Works with non-secure lock screens (no PIN/pattern). Useful for CI and emulator setups. On Android the lock screen is only dismissed when it is actually showing, so calling this on an unlocked device never sends gestures to the foreground app. On iOS it does nothing.

```typescript
await device.unlock();
```

### `device.pressHome(): Promise<void>`

Press the home button. Convenience method equivalent to `device.pressKey("HOME")`.

```typescript
await device.pressHome();
```

### `device.openNotifications(): Promise<void>`

Open the notification list: pull down the notification shade on Android, or open Notification Center on iOS (a swipe down from the top-left corner of the screen, simulator and physical device). On iOS it first lets a banner at the top of the screen go (a banner takes the swipe, so this can add up to about 7 seconds, and more on a loaded machine), then waits for Notification Center to open, and does nothing when it is already open. On Android it returns once the shade is told to open, which can still be sliding down: find a notification in it with an auto-waiting locator of [`device.notifications()`](api-reference.md#devicenotifications-locatorscope) (an action or an `expect`), not a one-off `isVisible()` or `count()`. Tapping a notification opens its app and closes the list.

```typescript
await device.openNotifications();
await device.notifications().getByText("Order shipped").tap();
```

### `device.closeNotifications(): Promise<void>`

Close the notification list `openNotifications()` opened (on Android, also the quick settings panel), back to what was under it. Does nothing when it is not open. On iOS it waits for Notification Center to close; on Android it returns once the shade is told to close.

```typescript
await device.openNotifications();
await expect(device.notifications().getByText("Order shipped")).toBeVisible();
await device.closeNotifications();
```

### `device.openQuickSettings(): Promise<void>` *(Android only)*

Pull down the quick settings panel. On iOS it does nothing.

```typescript
await device.openQuickSettings();
```

### `device.pressRecentApps(): Promise<void>` *(Android only)*

Open the recent apps screen. Convenience method equivalent to `device.pressKey("APP_SWITCH")`.

```typescript
await device.pressRecentApps();
```

### `device.setColorScheme(scheme: ColorScheme): Promise<void>`

Set the system UI mode. Accepts `"dark"` or `"light"`. Supported on Android and on iOS simulators; on a physical iOS device it throws, since iOS offers no way to change the appearance from outside (set it in Settings → Display & Brightness before the run).

```typescript
await device.setColorScheme("dark");
await device.setColorScheme("light");
```

### `device.getColorScheme(): Promise<ColorScheme>`

Get the current system color scheme.

```typescript
const scheme = await device.getColorScheme(); // "dark" | "light"
```

### `device.close(): Promise<void>`

Close this device's connection to the daemon, stopping the network capture and the active WebView connection. A connection that `device.native()` already switched away from is not closed here: close it with `webview.close()` before `device.native()`, or leave it to the runner, which closes it at the end of the test file. The test runner calls `device.close()` for you.

---

### Network Interception

Tapsmith supports Playwright-style network interception. Route handlers let you mock, modify, or abort HTTP/HTTPS requests made by the app under test.

#### `device.route(url, handler, options?): Promise<void>`

Intercept network requests matching a URL pattern. Routes run on Tapsmith's network proxy, which needs no config: when the run's test files (or the local modules they import) call `route()`, `waitForRequest()`, `waitForResponse()` or `on('request' | 'response')`, the test runner starts it as each device session starts, before the app launches, and keeps it up for the rest of the session. A call it does not find in the files (one inside an npm package, say) starts it on demand, at the first such call a test or hook makes; a trace that records network starts it with each test. A route only sees requests made after it is registered, so register routes before the app sends the requests they mock — at the top of the test or in a `beforeEach`, before navigating. If the proxy cannot start, `route()` throws `Network capture disabled: …` with the reason. When a test's routes never fired and the capture shows why (HTTPS passed through uncaptured, or a proxy that started after the app had opened its connections), Tapsmith prints a warning naming the test; outside the test runner nothing starts the proxy, and the runner warns that the routes could not fire (see [Network prerequisites](network.md#prerequisites)). Route handlers only see traffic Tapsmith can decrypt; hosts that are configured for passthrough, or dynamically tunneled because an HTTP/2-capable client rejects the generated MITM certificate, cannot be matched. As in Playwright, routes never intercept WebSocket connections, and neither `waitForRequest()`, `waitForResponse()` nor `on('request' | 'response')` reports their handshakes: the proxy passes WebSockets through untouched and the trace shows each as one `ws://` or `wss://` row (see [WebSockets](network.md#websockets)).

See also: [`device.unroute()`](#deviceunrouteurl-handler-promisevoid), [`device.unrouteAll()`](#deviceunrouteall-promisevoid).

- `url`: `string | RegExp | ((url: URL) => boolean)` — URL pattern (glob), regex, or predicate
- `handler`: `(route: Route) => Promise<void> | void` — handler that decides how to handle the request
- `options.times?`: `number` — how many times to intercept (then auto-remove)

**Routes cannot intercept HTTPS on a device that doesn't trust Tapsmith's CA**: an Android emulator on a Google Play system image (no `adb root`; use a Google APIs image, `npx tapsmith create-avd` makes one), or an iOS simulator where installing the CA failed. `route()` still registers there, but a pattern that isn't an explicit `http://` URL adds a warning to the result of a failed test saying so (a passing test prints nothing), and when such a test fails with its routes unfired, the failure message names the cause too. See [Android emulator image requirements](network.md#android-emulator-image-requirements).

```ts
await device.route('**/api/posts*', async (route) => {
  await route.fulfill({ json: [{ id: 1, title: 'Mocked' }] })
})
```

A route lasts as long as the scope that registered it: one registered in a test, `beforeEach`, `afterEach` or a test fixture is removed when the test ends; one registered in `beforeAll` (or `afterAll`) stays for every test of its `describe` block, or of the file at the top level, and is removed when that block ends. See [Route lifetime](network.md#route-lifetime).

#### `device.unroute(url, handler?): Promise<void>`

Remove a previously registered route handler. If `handler` is omitted, all handlers for the pattern are removed.

#### `device.unrouteAll(): Promise<void>`

Remove all registered route handlers, including those registered in `beforeAll`.

#### `device.waitForRequest(urlOrPredicate, options?): Promise<TapsmithRequest>`

Wait for a network request matching the pattern. Needs the network proxy, which starts as it does for `device.route()`; start waiting before the action that sends the request. A WebSocket handshake never matches (see `device.route()`). Rejects at once with `Network capture disabled: …` when the proxy cannot start, and a timeout says when no capture was running or the proxy only started with the wait.

- `urlOrPredicate`: `string | RegExp | ((request: TapsmithRequest) => boolean)`
- `options.timeout?`: `number` — timeout in ms (default: device timeout)

#### `device.waitForResponse(urlOrPredicate, options?): Promise<NetworkResponseEventData>`

Wait for a network response matching the pattern. Needs the network proxy, as `device.route()` does, and reports a failed start, or a timeout that capture likely caused, as `device.waitForRequest()` does. A WebSocket handshake never matches.

Resolves with a `NetworkResponseEventData`: `method`, `url`, `status`, `headers`, `body` (`Buffer | null`) and `routeAction`. `body` is decoded, as Playwright's `response.body()` is: chunked framing is removed and a `gzip`, `deflate` or `br` `Content-Encoding` is decompressed, so `JSON.parse(resp.body!.toString())` works against a compressing server. `headers` stay as sent, so `content-encoding` and `transfer-encoding` describe the wire bytes, not `body`. A body in another coding (such as `zstd`) is left as received. The `postData` of a request from `device.waitForRequest()` or `device.on('request')` is decoded the same way.

A waiter belongs to the test that creates it. If the test ends first (say, a step before `await` fails), the waiter ends with it and can't time out later in another test. A waiter that times out while its test is still running, without being awaited, fails that test. Waiters created in a `beforeAll` hook last until the file ends.

#### `device.on(event, handler): void`

Subscribe to network events: `'request'` or `'response'`. Needs the network proxy, which starts as it does for `device.route()`. WebSocket handshakes do not emit either event. A listener lasts as long as a route registered in the same place would ([Route lifetime](network.md#route-lifetime)).

```ts
device.on('request', (req) => console.log(req.url))
device.on('response', (resp) => console.log(resp.status))
```

#### `device.off(event, handler): void`

Unsubscribe from network events.

### Route

The `Route` object is passed to route handlers. It provides methods to decide how to handle the intercepted request.

#### `route.request(): TapsmithRequest`

Returns the intercepted request.

#### `route.abort(errorCode?): Promise<void>`

Abort the request: the app sees it fail with a network error, as if the connection broke before the response arrived. `errorCode` (such as Playwright's `'connectionrefused'` or `'timedout'`) is accepted for compatibility, but every abort fails the same way whatever it says.

#### `route.continue(overrides?): Promise<void>`

Continue the request to the server with optional modifications.

- `overrides.url?`: `string` — override the request URL. Supports both same-origin path changes (e.g. `/v2/posts`) and cross-origin redirection (e.g. `https://staging.example.com/api/posts`). When the host differs, the `Host` header is automatically updated.
- `overrides.method?`: `string` — override the HTTP method
- `overrides.headers?`: `Record<string, string>` — override headers
- `overrides.postData?`: `string | Buffer` — override request body

#### `route.fulfill(options?): Promise<void>`

Return a mock response without contacting the server.

- `options.status?`: `number` — HTTP status code (default: 200)
- `options.headers?`: `Record<string, string>` — response headers
- `options.body?`: `string | Buffer` — response body
- `options.contentType?`: `string` — content-type header
- `options.json?`: `unknown` — convenience: JSON-serializes and sets content-type
- `options.path?`: `string` — read body from a file

#### `route.fetch(overrides?): Promise<FetchedAPIResponse>`

Fetch the actual response from the server. Returns a `FetchedAPIResponse` that you can inspect and modify before calling `route.fulfill()`.

- `overrides.url?`: `string` — override the URL to fetch from (supports cross-origin, same as `route.continue()`)
- `overrides.method?`: `string` — override the HTTP method
- `overrides.headers?`: `Record<string, string>` — override headers
- `overrides.postData?`: `string | Buffer` — override request body

```ts
await device.route('**/api/users/*', async (route) => {
  const response = await route.fetch()
  const data = response.json() as { name: string }
  data.name = 'Modified'
  await route.fulfill({ json: data })
})
```

### TapsmithRequest

Properties: `method`, `url`, `headers`, `postData`, `isHttps`.

### FetchedAPIResponse

Returned by `route.fetch()`. Properties: `status`, `headers`. Methods: `body()`, `text()`, `json()`.

---

## ElementHandle

An `ElementHandle` is a lazy reference to a UI element. It is returned by every `device.getBy*()` and `device.locator()` call, and supports chaining, queries, actions, and positional selection.

### Scoping

`ElementHandle` exposes the same `getBy*` methods and `locator()` as `Device`. Calling any of them on an existing handle scopes the search to the elements inside it, like Playwright's `locator.locator(...)`. "Inside" means on screen: the child's centre lies within the parent's bounds, and it is not a larger element around the parent (an ancestor, a backdrop behind a dialog). On iOS the parent itself matches when nothing inside it does: an accessible React Native container, such as a `Pressable`, is one element whose children are not exposed, so `card.getByText("Title")` can only match the card. Android exposes the children, so there the parent never matches. Elements scrolled out of the parent's bounds are not inside it. Bounds are used rather than the accessibility tree's parent/child links because the trees React Native produces often make a container's children its siblings (a modal's buttons are not children of its `testID` view). Bounds cannot see what is in front: an element drawn over the parent from elsewhere (a toast, a floating button) is inside it too, and so is content underneath a parent that is itself an overlay, such as a non-modal bottom sheet or menu over a screen with a same-named control. Narrow such a locator further (a name, `getByTestId()`). The one edge in front that scoping does see is a native iOS alert's: the alert's contents are in its scope and nothing behind it is, so `alert.getByRole("button")` finds the alert's own buttons even while a React Native app's views stay in the tree behind it, and an app container behind the alert does not hold the alert's buttons. `filter({ has })` and `filter({ hasNot })` draw the same line.

| Method | Description |
|---|---|
| `getByText(text, options?)` | Case-insensitive substring (default), exact or RegExp text match within the parent. |
| `getByRole(role, options?)` | Accessibility role within the parent. |
| `getByDescription(text)` | Accessibility description within the parent. |
| `getByPlaceholder(text)` | Placeholder / hint text within the parent. |
| `getByTestId(id)` | Test identifier within the parent. |
| `getByLabel(text)` | Input element by associated label text within the parent. |
| `locator(options)` | Native id / xpath / className within the parent. |

Scoping also works after a positional or filtering modifier (`.first()`, `.last()`, `.nth()`, `.filter()`, `.and()`, `.or()`), just like Playwright. The parent is resolved to its concrete element(s), which must report bounds. A positional parent (`.first()`/`.nth()`) scopes to its single selected element; a plain or filtering parent scopes to every match it resolves to (a child inside any of them is in scope).

```typescript
const list = device.getByTestId("cart-list"); // e.g. a FlatList with testID="cart-list"
const item = list.getByText("Item 3", { exact: true });
await item.tap();

// Tap a delete button inside a specific row
await device.getByTestId("row-5").getByRole("button", { name: "Delete" }).tap();

// Scope into a positional match — the submit button inside the first dialog
await device.getByTestId("dialog").first().getByRole("button", { name: "Submit" }).tap();
```

### Positional Selection

#### `elementHandle.first(): ElementHandle`

Return a new handle targeting the first match. The handle is lazy -- it does not resolve until an action or assertion is performed.

```typescript
await device.getByRole("listitem").first().tap();
```

#### `elementHandle.last(): ElementHandle`

Return a new handle targeting the last match.

```typescript
await device.getByRole("listitem").last().tap();
```

#### `elementHandle.nth(index: number): ElementHandle`

Return a new handle targeting the match at the given 0-based index. Negative indices count from the end. The index must be an integer — `nth(1.5)` throws.

Chaining a positional modifier onto an already-positional handle narrows that one element rather than re-indexing the original match set, as in Playwright (and as `WebViewLocator` does): `list.nth(2).first()` is `list.nth(2)`, while `list.first().nth(1)` matches nothing. A `filter()` chained after the index applies to that one element too — see [`all()`](#elementhandleall-promiseelementhandle).

```typescript
await device.getByRole("listitem").nth(2).tap();
await device.getByRole("listitem").nth(-1).tap(); // last item
```

### Filtering

#### `elementHandle.filter(criteria: FilterOptions): ElementHandle`

Narrow matches by additional criteria without changing the locator. Returns a new lazy handle.

```typescript
const premiumItems = device.getByRole("listitem").filter({ hasText: "Premium" });
const count = await premiumItems.count();
```

**FilterOptions:**

| Option | Type | Description |
|---|---|---|
| `hasText` | `string \| RegExp` | Keep elements whose text contains this string or matches this RegExp. An element with no text of its own, such as a list row, has its descendants' text, as for `toContainText`. A text field's typed value is not its text here, nor is an empty field's placeholder |
| `hasNotText` | `string \| RegExp` | Exclude elements whose text contains this string or matches this RegExp |
| `has` | `ElementHandle` | Keep elements that have a descendant matching this locator |
| `hasNot` | `ElementHandle` | Exclude elements that have a descendant matching this locator |

### Combining Locators

#### `elementHandle.and(other: ElementHandle): ElementHandle`

Return a handle matching elements that satisfy both this and the other handle's locator (intersection). AND binds tighter than OR.

```typescript
const submitButton = device.getByRole("button").and(device.getByDescription("Submit"));
await submitButton.tap();
```

#### `elementHandle.or(other: ElementHandle): ElementHandle`

Return a handle matching elements that satisfy either this or the other handle's locator (union).

```typescript
const acceptButton = device.getByText("OK", { exact: true }).or(device.getByText("Accept", { exact: true }));
await acceptButton.tap();
```

**How operands are matched.** Each operand is resolved with its own hierarchy read, and the on-device agents give an element a fresh internal id on every read, so the two reads are combined by the element's *visual identity* — its bounds and its text — rather than by id. `and()` keeps the left operand's matches whose bounds and text also appear in the right operand's; `or()` keeps every left match and adds the right operand's matches that the left did not already have; the union is then ordered by position on screen (top, then left — matches without usable geometry come last, in operand order), so `first()` on a union is the topmost match, as with Playwright's DOM-ordered `or()`. A positional modifier on an operand applies to that operand first: `a.first().and(b)` intersects the first `a` with `b`. An xpath locator is refused as an operand (`and()`/`or()` throw), since on Android its text and bounds come from a different agent read and could never match the other side. Two distinct elements that share both bounds and text (a pressable and the single text it wraps, with no padding) count as the same target, which is also how strict mode already treats them; acting on either taps the same point. An element with no usable geometry — scrolled fully out of view, which Android reports as a zero-size rectangle — has no cross-read identity: `and()` does not match it until it is on screen (`scrollIntoView()` keeps scrolling; `toBeVisible()` is false either way), and `or()` keeps each operand's copy of it, so a single-element use of an overlapping union (including `scrollIntoView()`) fails with a strict-mode violation while the shared element is fully off-screen — bring it on screen through one operand first, or use a single-selector locator for scrolling. If the screen moves — or a label's text changes — between the two reads, that `and()` tick simply misses; auto-waiting readers (`find()`, actions, `expect(...)`) retry it, while the one-shot readers `count()` and `exists()` report that tick as it was, and an absence assertion (`toHaveCount(0)`, `toBeHidden()`, `not.toBeVisible()`) accepts it as its answer; an `or()` whose operands *both* match the moving element can see it twice for that tick and raise a strict-mode violation on a single-element action, so wait for the transition to settle before acting through an overlapping union. Both operands must also resolve the *same* node (or same-frame nodes): a role query resolving a row container and a text query resolving a differently-framed inner label do not intersect, so prefer operand pairs that target the same element, as the built-in role/text queries do.

### Queries

#### `elementHandle.find(options?): Promise<ElementInfo>`

Resolve the handle to an `ElementInfo` object. Throws if the element is not found within the timeout: the device timeout, or the [per-call timeout](#per-call-timeout) (`find({ timeout: 2000 })`).

The `ElementInfo` object contains:

| Property | Type | Description |
|---|---|---|
| `elementId` | `string` | Internal element identifier |
| `className` | `string` | Native class name (Android `android.widget.Button`; on iOS the element type) |
| `text` | `string` | Visible text content |
| `contentDescription` | `string` | Accessibility description (Android `contentDescription`, iOS `accessibilityLabel`) |
| `resourceId` | `string` | Native id (Android resource ID, iOS `accessibilityIdentifier`) |
| `enabled` | `boolean` | Whether the element is enabled |
| `visible` | `boolean` | Whether the element is visible |
| `clickable` | `boolean` | Whether the element is clickable |
| `focusable` | `boolean` | Whether the element is focusable |
| `scrollable` | `boolean` | Whether the element is scrollable |
| `hint` | `string` | Input hint text |
| `checked` | `boolean` | Whether the element is checked |
| `selected` | `boolean` | Whether the element is selected |
| `focused` | `boolean` | Whether the element has input focus |
| `role` | `string` | Accessibility role (e.g. "button", "textfield") |
| `viewportRatio` | `number` | Fraction of element visible in viewport (0.0-1.0) |
| `inAlert` | `boolean \| undefined` | iOS: the element is a native alert or inside one. Always `false` on Android |
| `bounds` | `{ left: number; top: number; right: number; bottom: number } \| undefined` | Element bounding rectangle |

#### `elementHandle.exists(): Promise<boolean>`

Returns `true` if the element exists in the UI hierarchy **right now**, whether or not it is visible.

Like a Playwright presence check (Playwright has no `exists()`; `locator.count() > 0` is the idiom
there), this does **not** wait for the element to appear. It reads the current hierarchy and returns
`false` without waiting for it when nothing matches (two reads and a short idle wait, see below), so it
is safe to branch on presence. To wait for an element, use `expect(locator).toExist()` or `waitFor({ state: "attached" })`.
Both of those are strict (see below), so if the locator may match several elements, narrow it with
`.first()` first or wait on `expect(locator).toHaveCount(n)`.

```typescript
const exists = await device.getByText("Optional banner", { exact: true }).exists();

// Presence branch — answers at once, no timeout is spent on a missing element
const logOut = device.getByRole("button", { name: "Log out" });
if (await logOut.exists()) {
  await logOut.tap();
}
```

`exists()` is **exempt from strict mode**, like `count()` and `all()`: a locator that matches several
elements answers `true` rather than throwing. That is the difference from `isVisible()`, which is a
strict single-element query and also requires the match to be visible. An attached but off-screen or
invisible element exists.

The reliability contract is the same as `isVisible()`: a present element costs one hierarchy read; an
absent one costs two (the first empty read is confirmed after waiting for the UI to settle, at most
1.5 s); a stale mid-re-render snapshot is re-read; a momentary agent fault is retried for about two
seconds and then thrown (an agent command timeout, which means the agent is alive but slow, is retried
until the handle's timeout instead, like an action); and a user stop propagates instead of being reported as "doesn't exist".
Infrastructure problems are never reported as an answer. If every read is a stale snapshot (a screen
that never stops re-rendering, with no empty read to fall back on) the call re-reads for the handle's
timeout and then throws, pointing at `expect(locator).toExist()` / `.not.toExist()` and
`waitFor({ state: "attached" })`.

All of this holds for every handle shape, including `.filter()`, `.and()`, `.or()` and a `getBy*`
scoped to a modified parent: `x.filter({ hasText: "X" }).exists()` answers `true` when the filter
keeps several candidates, and a user stop, a transport failure or a persistent device fault is thrown
rather than reported as "doesn't exist".

#### `elementHandle.count(): Promise<number>`

Return the number of elements the locator matches. Every modifier applies — `filter()`, `and()`/`or()`, scoping and `first()`/`nth()`/`last()` — so `locator.first().count()` is 1 or 0, as in Playwright.

```typescript
const itemCount = await device.getByRole("listitem").count();
```

`count()` does not wait for an element: nothing matching is `0` at once. Like `isVisible()`, a read that
lands mid-re-render (a stale snapshot) is not treated as an answer but re-read until one lands between
frames, for up to the handle's timeout — so on a screen that never stops changing the call can take the
full timeout and then throws the stale error. A `timeout` of `0` in the config makes it a
single read. The same contract
applies to `all()` and `allTextContents()`.

#### `elementHandle.all(): Promise<ElementHandle[]>`

Return an array of `ElementHandle` instances, one for each element the locator matches. Useful for iterating over a list of elements. Every modifier applies, as for `count()`: `locator.first().all()` (or `.nth(i)`/`.last()`) yields the one handle that position names, or an empty array.

```typescript
// Read every row's text in one hierarchy read
const names = await device.getByRole("listitem").allTextContents();

// Iterate all() when each row needs its own action
for (const item of await device.getByRole("listitem").all()) {
  await item.tap(); // each handle is a live nth(i) locator — one read per call
}
```

Each returned handle is a plain `.nth(i)` locator, exactly as in Playwright: nothing is cached, so
every reader (`find()`, `getText()`, `isVisible()`, `isEnabled()`, `boundingBox()`, `exists()`,
`count()`, …), every action and every `expect()` on `items[i]` resolves live against the device.
A check and the action it guards therefore always describe the same element — whatever is at index
`i` when each of them runs:

```typescript
const rows = await device.getByRole("listitem").all();
await rows[0].tap(); // removes row 0; the list shifts up
if (await rows[1].isVisible()) {
  await rows[1].tap(); // taps the element now at index 1 — the same one isVisible() saw
}
```

The flip side is that once the list changes, `items[i]` names whatever is at index `i` *now*, not the
row it named when `all()` ran — including after `items[i].scrollIntoView()` on a virtualised list,
where the rendered window shifts under the index. To act on a particular row, prefer a locator that
names it (`getByText`, `filter({ hasText })`), or call `all()` again after the list changes.
Scoped children (`items[i].getByRole("button")`) resolve their parent the same live way.

Because a handle from `all()` is an ordinary positional locator, further modifiers compose in call
order, as in Playwright: `items[i].filter({ hasText: "Sold out" })` is row `i` if it matches and
nothing otherwise, `items[i].first()` is `items[i]` itself, `items[i].nth(1)` matches nothing, and
`items[i].and(x)` / `items[i].or(x)` use that row as an operand. The same rule applies to any
positional locator: `list.nth(1).filter(…)` means "row 1 if it matches", not "the second matching
row" — put the filter first (`list.filter(…).nth(1)`) for the latter. `list.first().all()` (or
`.nth(i)`/`.last()`) yields that one locator, or an empty array.

Each call on a handle from `all()` is one hierarchy read, so iterate `all()` when you need per-row
*actions*. For a batch *read*, use a single query instead: [`allTextContents()`](#elementhandlealltextcontents-promisestring)
for the texts, `count()` for the size, or an assertion such as `toHaveCount`. On an Android emulator a
hierarchy read costs roughly 0.7 s, so `for (const row of rows) await row.getText()` over ten rendered
rows takes about 7 s where `rows.allTextContents()` takes one read. Issuing the reads concurrently
(`Promise.all(rows.map((row) => row.getText()))`) does not help: the same dumps queue on one on-device
agent, and on a loaded emulator they surface as agent command timeouts and stale-snapshot retries
rather than as speed.

#### `elementHandle.allTextContents(): Promise<string[]>`

Return the text of every element the locator matches, in match order, from a single hierarchy read
(Playwright's `allTextContents()`). Every modifier applies, as for `count()` and `all()`, and like them
it does not wait and is exempt from strict mode: when nothing matches it resolves to `[]`.

```typescript
const names = await device.getByRole("listitem").allTextContents();
expect(names).toEqual(["Item 1", "Item 2", "Item 3"]);
```

### Waiting

#### `elementHandle.waitFor(options?): Promise<void>`

Wait until the element reaches the specified state. Polls the UI hierarchy until the condition is met or the timeout expires.

```typescript
// Wait for a loading spinner to disappear
await device.getByRole("progressbar").waitFor({ state: "hidden" });

// Wait for an element to appear (default state is 'visible')
await device.getByText("Welcome").waitFor();

// Wait for element to be removed from the hierarchy entirely
await device.getByText("Toast message").waitFor({ state: "detached" });

// Wait for element to exist (even if not visible, e.g. off-screen)
await device.getByTestId("lazy-section").waitFor({ state: "attached" });
```

**Options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `state` | `'visible' \| 'hidden' \| 'attached' \| 'detached'` | `'visible'` | Target state to wait for |
| `timeout` | `number` | Device timeout (30s) | Maximum time to wait in milliseconds. `0` (or any number under 1) checks once without waiting |

Unknown options and states throw a `TypeError`, as for [actions](#per-call-timeout).

**States:**

| State | Condition |
|-------|-----------|
| `visible` | Element exists in the hierarchy AND is visible |
| `hidden` | Element doesn't exist OR exists with `visible === false` |
| `attached` | Element exists in the hierarchy (regardless of visibility) |
| `detached` | Element does not exist in the hierarchy |

### Actions

#### Per-call timeout

Every action except `highlight()`, and every reader that waits for its element (`find()`, `getText()`, `inputValue()`, `isEnabled()`, `isChecked()`, `isEditable()`, `boundingBox()`), takes a `timeout` option in milliseconds, as Playwright's do (`scrollIntoView()`'s bounds only its wait for content that is still loading; its swipes are bounded by `maxScrolls`, and what follows here does not apply to it). The options type is exported as `TimeoutOptions` (`import type { TimeoutOptions } from "tapsmith"`). It bounds the whole call — the auto-wait for the element and the action itself — and overrides the device timeout (the config's `timeout`, 30 s by default) for that call only. It may be shorter or longer than the device timeout. As with the device timeout, an element found just before the timeout still gets up to a second for the action itself (and `setChecked()` up to a second to see its state change), so a call can end shortly after the timeout rather than give up on an element it has found. With tracing on, the screenshot and hierarchy captured before the action are not counted either, except by `setChecked()`, whose check that the state changed runs to the timeout counted from the start of the call.

```typescript
await device.getByRole("button", { name: "Submit" }).tap({ timeout: 5000 });
await device.getByPlaceholder("Email").type("user@example.com", { delay: 50, timeout: 10_000 });
const label = await device.getByTestId("status").getText({ timeout: 2000 });
```

The timeout must be a finite number of milliseconds, at least 1 (a value under 1 is refused as most likely meant in seconds). Unlike Playwright, `0` does not mean "no limit": it is refused, as is `Infinity`, so pass a long timeout instead.

Options are checked when the call is made, so a mistake fails at once rather than being ignored. Tests usually run without a type check, so TypeScript does not catch these. An unknown option (`tap({ timout: 5000 })`), an options argument that is not an object (`tap(5000)`) and an invalid timeout throw a `TypeError` naming the method and the options it accepts. A Playwright option with no Tapsmith equivalent, such as `force`, `trial` or `position`, gets a message saying so. Options set to `undefined` are ignored. `exists()`, `count()`, `all()` and `allTextContents()` take no arguments, since they read the screen as it is: given one (`exists({ timeout: 5000 })`), they throw rather than answer at once as if they had waited, and the message names the waiting form to use.

#### `elementHandle.tap(options?): Promise<void>`

Tap this element.

- `options.timeout?`: `number` — see [Per-call timeout](#per-call-timeout).

```typescript
await device.getByRole("button", { name: "Submit" }).tap();
await device.getByRole("button", { name: "Submit" }).tap({ timeout: 5000 });
```

**Covered elements.** Like a Playwright click, a tap auto-waits for the element to be enabled and then for nothing to be drawn over it. If something covers the point it would tap, the tap waits for the cover to go away. Covers include the software keyboard, a bar or window drawn over the element, another control painted on top of it (a button, link, text input, list cell, alert, sheet…), and a loading overlay (a view holding a spinner or progress bar, even a see-through one with no controls of its own). If the cover clears within the action timeout, the tap goes ahead. If it is still there at the timeout, the tap fails instead of tapping the cover: `Element is covered by the keyboard …`, `Element is covered by button "Overlay" …` or `Element is covered by a loading overlay (…) …`. When the keyboard or a bar covers only part of the element, the tap lands on the visible part. The system status bar counts as such a bar, since it takes every touch in its band: on a screen laid out edge to edge (no header, content not kept inside the safe area), an element only partly under the status bar is tapped below it. On iOS, one wholly under it fails with `Element is covered by the status bar …`; on Android it is left out of the accessibility tree, so the action fails as not found (as for an element wholly behind the keyboard, below). While the app hides the status bar, nothing is clipped. `doubleTap()`, `longPress()`, and the tap that `type()`, `clear()` and `focus()` use to focus a field follow the same rules. A field that already has focus is not tapped at all when the keyboard, or a control on the same screen, covers it (typically its own keyboard): typing reaches it anyway. A dialog or other window over the field is waited out like any other cover, since it takes the input. If the element goes away, or turns into a different element, while its cover is being waited out, the action does not tap whatever replaced it: it looks the locator up again and fails as not found if nothing matches. If the keyboard covers an element that is not in a scroll view, dismiss it first (`device.hideKeyboard()`, or submit the field). A view drawn over the element counts as a loading overlay when it holds a visible spinner or progress bar anywhere inside it, even if it lets touches through, so a container laid over the whole screen that shows a small spinner somewhere (a toast host, for example) can hold taps under it until the spinner goes. On Android, a control the accessibility tree splits in two is tapped as one: when the element is an empty view that takes no touches (a React Native `testID` on a plain `View` wrapped around a native menu or gesture view, as `react-native-context-menu-view` header buttons are built), and the tree lists the view that takes its touches beside it rather than inside it, in a container the element fills, the tap goes to that view instead of failing as covered by it. A plain view that is not a control and holds no spinner (for example an unlabeled backdrop) is not detected as a cover yet, with two exceptions. The first is a bar laid over the edge of the list the element is in. A checkout bar, mini player or tab bar the screen draws over the bottom (or top) of a scroll view, at least half the list's width and at most a third of its height, with a label, text or test ID in it, covers the rows under it, the way a toolbar does: `Element is covered by element "checkout-bar", a bar laid over its list, …`, with the advice to scroll the row out from under it first (`scrollIntoView()`). A row only partly under the bar is tapped on the part that shows. On Android this applies to React Native apps, where such a bar takes the touch even though nothing in it is clickable; in a native, Compose or Flutter app a view that takes no touches lets them through to the row. On iOS it applies when XCUITest reports the row not hittable. A named view of that shape that lets touches through (`pointerEvents="none"`, or a `"box-none"` wrapper with a test ID) counts as a bar too, since Tapsmith cannot tell it from one that takes them: scroll the row out from under it first. The second is an overlay laid over the screen: a plain view drawn over the element that has a label, text or test ID of its own and spans at least 90% of the window's width and half its height, such as the "Please wait" view a React Native app lays over a screen while it works, with no spinner and nothing clickable in it. The tap waits for it to go, and fails with `Element is covered by an overlay (element "overlay") …` if it stays. On Android this applies to React Native apps (where such a view takes the touch); on iOS it applies when XCUITest reports the element not hittable, or the element is a text field (XCUITest calls a React Native text field hittable under an overlay). Only a named, screen-wide view counts, so a `pointerEvents="none"` view laid over a single button, or the unnamed full-screen wrappers React Native and its libraries lay over every screen, still let the tap through. A named, screen-wide view that does let touches through (a `"box-none"` toast or portal host, or a `pointerEvents="none"` layer, given a test ID) counts as an overlay too, since Tapsmith cannot tell it from one that takes them: drop its test ID, or tap by coordinates (`device.tapXY(x, y)`). On iOS, which lists views top to bottom rather than in drawing order, an overlay that starts above the element (as a React Native overlay laid over a whole screen or form does) is listed before it. Such an overlay counts as a cover when XCUITest reports the element not hittable and the overlay holds nothing but texts, images and plain views, with its spinner or progress bar or, for a screen-wide overlay, a text in it or a label of its own, so a tap on a keypad under a see-through spinner overlay, or on a button under a screen-wide "Please wait" view, waits for the overlay to go. Not detected yet on iOS: such an overlay (listed before the element) that also holds a control (a Cancel button), or that lies over a text field XCUITest calls hittable; the tap can land on the overlay.

**Moving elements.** Like a Playwright click, a tap on iOS waits for the element to be stable before touching it, so a button in a menu, popover or action sheet that is still animating in is not tapped mid-animation (such a tap highlights the button without running its action). It waits for what the element shows on screen to stop changing, since iOS reports an animating element's final frame from the start. Before that, it waits for the app's UIKit animations to finish, because iOS drops touches while a screen or modal is being presented or dismissed: a tap on a button in a modal that is still fading in would do nothing. Each of these waits lasts up to a second: an element that keeps changing (a spinner inside a button) is tapped after that rather than failing. React Native's own animations (`Animated`, an `ActivityIndicator`) are not UIKit animations, so a screen that never stops animating doesn't hold taps up. `doubleTap()` and `longPress()` wait the same way. On Android, `tap()` touches the element its auto-wait found (the one strict mode and the enabled check passed), and waits for its position to hold still across two display frames: its bounds are read again at least 34 ms after the read that found it, and if they moved, the tap waits until two reads 50 ms apart agree, for up to a second. If that element has gone in the meantime (the app re-rendered it), the tap looks the locator up again.

**Touch hold.** A tap presses and lifts at once on Android, and within one display frame (10 ms) on iOS. React Native cancels a press when a scroll view beside the element moves while the finger is down (a carousel paging itself, a list still settling), so a longer press could report a tap the app never received. On iOS, UIKit controls that only register a touch that spans a display frame are held 50 ms, so the touch still spans one when it reaches the app late (as the first touch after a launch does): switches, checkboxes, sliders, steppers, segmented controls, pickers and other control types, and anything inside one of them (a segment, a stepper's increment button) or inside an alert or action sheet. A touch whose target is unknown is held 20 ms. Buttons, texts, cells, images, links, text inputs and plain views (which is what most React Native components are, including their checkboxes) are held 10 ms. `doubleTap()`, `setChecked()`, `selectOption()`, `device.tapXY()` and the MCP and UI-mode tap tools hold their touches the same way. On an iOS simulator, `tap()` (and so `setChecked()`) presses as a real touch through the simulator's input system, as `doubleTap()` and `longPress()` do, which is a few hundred milliseconds faster a tap than XCTest's touches; on a physical iPhone it goes through XCTest. Xcode 27's DeviceHub (which replaced Simulator.app, and which `expo run:ios` opens) takes over a simulator's touch input when it opens the simulator before that boot's first touch, and the simulator then drops the touches sent through its input system: Tapsmith checks for this before its first such touch in a session, and when it finds it uses XCTest's touches for the session instead and says so once in the daemon's log. Rebooting the simulator with its DeviceHub window closed gives the faster touches back. Such a touch reaches the app as it happens, so a scroll event could arrive inside even a 10 ms hold: there, a `tap()`, and each tap of a `doubleTap()`, that would be held 10 ms is pressed and lifted back to back instead, and a longer hold is kept.

**The keyboard.** A React Native `ScrollView` (or `FlatList`) with the default `keyboardShouldPersistTaps` spends the first touch after typing on closing the keyboard, and the button under the finger never gets it. So when the software keyboard is up and the element is in a React Native scroll view (a `ScrollView` on Android, a `.scrollView` on iOS; native lists, tables and web content don't count), `tap()` puts the keyboard away first, then taps the element where it has moved to. `doubleTap()` and `longPress()` do the same. A text input, or a control inside one such as its clear button, is tapped with the keyboard left up, so tapping the next field just moves the focus. An element outside a scroll view, such as a row of a native suggestion list, is tapped with the keyboard up too: if the keyboard covers it, the rules above apply. If the keyboard can't be put away, the tap goes ahead with the keyboard up.

- **Android** puts the keyboard away with BACK. The field keeps its focus.
- **iOS** puts it away by tapping a blank spot beside the field, as the user's own first tap would have. Where there is no blank spot, or the tap doesn't close the keyboard, the tap goes ahead with the keyboard up. It never presses the return key, since that would submit the field, and it gives up after about 2.5 seconds. The field loses its focus, as it would have after the swallowed tap. When it could not close the keyboard and the keyboard is gone after the tap, the tap passes with a warning: `This tap may only have closed the keyboard. If nothing happened, call device.hideKeyboard() first.` Tapsmith can't tell a swallowed tap from one whose own handler closed the keyboard, so it neither fails the tap nor repeats it. To see whether the keyboard goes, such a tap takes up to 1.5 seconds longer; a tap made after the keyboard was closed, or with none up, takes no longer. The warning is on the tap's step in the trace, in `tapsmith_tap`'s answer, and, if the test then fails, with the failure: in the reporter output and the result's `warnings`, the Errors tab, and the MCP results. A passing test prints nothing about it. iOS only does this once the test has typed into, focused or tapped a text input, so a keyboard the app opens by itself (`autoFocus`) is left alone until then.

The app's `keyboardShouldPersistTaps` can't be seen from outside it, so a scroll view set to `"handled"` or `"always"`, whose taps would have got through, gets the same treatment. A list that only shows while the keyboard is up or the field has focus (React Native suggestions) can close before its row is tapped: on iOS because the field loses focus, on Android if the list hides when the keyboard does. To tap such a row with the keyboard up, tap its coordinates: `const box = (await row.boundingBox())!; await device.tapXY(box.x + box.width / 2, box.y + box.height / 2);`. Before Android 11 (API 30), React Native may still swallow the tap while the field has focus, even with the keyboard gone; submit the field from the keyboard (`device.pressKey("enter")`) there instead.

**Off-screen elements.** Unlike a Playwright click, a tap does not scroll its element into view. This is by design, so taps behave the same on both platforms: Android's accessibility tree generally holds only on-screen elements, so a tap there cannot see a row that is scrolled away, let alone scroll to it. Scroll to the element first with [`scrollIntoView()`](#elementhandlescrollintoviewoptions--direction-swipedirection-maxscrolls-number-speed-number-timeout-number--promisevoid), then tap it:

```typescript
const row = device.getByText("Item 40", { exact: true });
await row.scrollIntoView(); // a row below the screen
await row.tap();

const first = device.getByText("Item 1", { exact: true });
await first.scrollIntoView({ direction: "up" }); // a row the list was scrolled past (iOS finds the way without the direction; Android needs it)
await first.tap();
```

An element that is off-screen auto-waits like any other, in case it scrolls or animates into view within the timeout. The same goes for a row its list clips or something covers (behind a header above the list, or just below the list behind a tab bar), which the device's agent refuses to touch. If it is still out of view at the timeout, the tap fails with advice to scroll first. For a clipped or covered row, the advice is `scrollIntoView()`, which scrolls such a row inside its list (below), or `scroll()` on the list for a cover it cannot see. iOS lists off-screen elements in its tree, so it can say for certain: `Element … is off-screen: it was found, but no part of it was on screen after waiting 30000ms. tap() does not scroll, so scroll it into view first with await locator.scrollIntoView({ direction: "up" }), then tap() it.` (the direction is the one `scrollIntoView()` needs). Android usually doesn't list an off-screen element at all, so it says it may be off-screen: `Element … was not found after waiting 30000ms. It may be off-screen in a scrollable list: tap() does not scroll, so scroll it into view first with …`. `doubleTap()`, `longPress()` and `setChecked()` behave the same; `setChecked()` does not wait for an off-screen element that is already in the requested state.

On Android, an element that is *entirely* behind the keyboard is hidden from the accessibility tree. An action on it fails as not found (after waiting out the timeout) rather than as covered, and assertions such as `toBeVisible()` and `toHaveValue()` cannot see it until the keyboard is gone.

#### `elementHandle.doubleTap(options?): Promise<void>`

Double-tap this element.

- `options.intervalMs?`: `number` — interval in milliseconds between the two taps. Overrides the global `doubleTapInterval` config for this call. Defaults to `100`. On an iOS simulator the two taps are sent as real touches about 120 ms apart and `intervalMs` is ignored, because a fixed gap stays inside the app's double-tap window however busy the machine is. Where that route is unavailable (a physical iOS device, a simulator where Tapsmith's touch helper cannot start, or one whose touch input DeviceHub holds, as described under `tap()`), the interval is used, raised to at least 250 ms on iOS 26 and later runtimes when the agent was built with an Xcode older than 27.
- `options.timeout?`: `number` — see [Per-call timeout](#per-call-timeout).

```typescript
await device.getByText("Zoom here", { exact: true }).doubleTap();

// Custom interval for specific timing needs
await device.getByText("Zoom here").doubleTap({ intervalMs: 150 });
```

#### `elementHandle.longPress(options?): Promise<void>`

Long press this element.

- `options`: `number | { duration?: number; timeout?: number }` — how long to hold, in milliseconds, either as a number or as `duration` (the agent's default when omitted), and the [per-call timeout](#per-call-timeout). The press is held for that long, so a duration shorter than the app's own long-press delay (often around 500 ms) can register as a tap. With the number form, the timeout goes in a second argument: `longPress(2000, { timeout: 5000 })`.

```typescript
await device.getByText("Item 1", { exact: true }).longPress(2000);
await device.getByText("Item 1", { exact: true }).longPress({ duration: 2000, timeout: 5000 });
```

#### `elementHandle.type(text: string, options?): Promise<void>`

Type text into this element. On iOS the text goes after what the element already holds. A tap that focuses a field holding a long value can put the caret in the middle of the text, so `type()` moves the caret to the end before typing. When the field reports where its caret is and the caret doesn't reach the end, `type()` fails and types nothing. A field that doesn't report its caret gets the move unchecked. A field that selects all its text as it takes focus normally still has that text replaced, as it would for a user typing. On Android, `type()` normally replaces the element's text with `text`.

- `options.delay?`: `number` — delay in milliseconds between keystrokes. Overrides the global `typingDelay` config for this call. Defaults to `0` (no delay). On iOS a delay above `0` also checks what arrived; with no delay, keys lost or out of order on the way into an empty field are typed again (see [`typingDelay` on iOS](configuration.md#typingdelay-on-ios)). iOS empties a secure (password) field that already holds text when it is typed into after taking focus. On iOS, `type()` with a delay then fails rather than leave the field holding something else. Appending to a secure field that still has focus works. Use `clearAndType()` to replace a password.
- `options.timeout?`: `number` — see [Per-call timeout](#per-call-timeout).

```typescript
await device.getByPlaceholder("Email").type("user@example.com");
await device.getByPlaceholder("OTP").type("123456", { delay: 50 });
```

> **Control characters.** `\n`, `\t`, and `\b` are dispatched as
> `KEYCODE_ENTER` / `KEYCODE_TAB` / `KEYCODE_DEL` key events on Android
> and the equivalent key events on iOS. Notably `\b` is **destructive**
> — `type("foo\bbar")` deletes the `o` and types `bar`, ending with
> `fobar`. CR (`\r`) is dropped (Android keyboards send `\n` for the
> Enter key). Other ASCII control codes below `0x20` are dropped with
> a one-shot warning log.

#### `elementHandle.clearAndType(text: string, options?): Promise<void>`

Clear existing text and type new text.

- `options.delay?`: `number` — delay in milliseconds between keystrokes. Same as `type()`.
- `options.timeout?`: `number` — see [Per-call timeout](#per-call-timeout).

```typescript
await device.locator({ id: "search_box" }).clearAndType("new query");
```

#### `elementHandle.clear(options?): Promise<void>`

Clear the text content of this element. Takes the [per-call timeout](#per-call-timeout) option.

```typescript
await device.locator({ id: "search_box" }).clear();
```

> **iOS very-long-field ceiling.** On iOS, `clear()` selects all and
> deletes; while anything is left, it moves the caret to the end and
> deletes what is left, a round at a time (at most 256 deletes a round),
> for as long as each round leaves fewer characters, up to 16 rounds and
> 15 seconds within the call's timeout. A field that cannot be emptied
> in that time (one that does not take select-all and holds more than
> about a thousand characters, or keeps putting its text back) throws
> `actionFailed` naming what is left,
> rather than reporting success. Android uses the native
> `UiObject2.clear()` API and isn't subject to this limit.

#### `elementHandle.scroll(direction: SwipeDirection, options?): Promise<void>`

Scroll this element in the given direction: the way the view scrolls, so `"down"` reveals what is below. [`scrollIntoView()`](#elementhandlescrollintoviewoptions--direction-swipedirection-maxscrolls-number-speed-number-timeout-number--promisevoid) takes its `direction` the same way; `device.swipe()` takes the way the finger moves, the opposite. Options: `distance` (below) and the [per-call timeout](#per-call-timeout).

```typescript
await device.getByTestId("product-list").scroll("down"); // a FlatList with testID="product-list"
```

On iOS, `scroll()` first gives the app's UIKit animations up to a second to end, as [`device.swipe()`](api-reference.md#deviceswipedirection-swipedirection-options-swipeoptions-promisevoid) does, so a scroll straight after an alert's OK is not dropped.

The device agents don't apply `distance` yet: each call scrolls by a fixed step of the element's size, whatever `distance` says. To reach a particular element, use [`scrollIntoView()`](#elementhandlescrollintoviewoptions--direction-swipedirection-maxscrolls-number-speed-number-timeout-number--promisevoid).

#### `elementHandle.scrollIntoView(options?: { direction?: SwipeDirection; maxScrolls?: number; speed?: number; timeout?: number }): Promise<void>`

Scroll the viewport until this element is visible on screen. Useful for reaching elements that are below the fold in a scrollable container.

Swipes, checking visibility between each attempt. Throws if the element is not visible after `maxScrolls` attempts, or sooner, as soon as a swipe changes nothing on screen: then the content has reached its end (or the swipe missed the list), and the error says `reached the end of the scrollable content without finding …`, with the direction to try instead. To tell, it reads the screen's hierarchy after a swipe, unless the device saw the list under the finger move (below); on the iOS simulator two scroll steps in a row that saw the list hold still also end it. On a screen whose content keeps changing by itself (a running timer, an animation), every swipe looks like progress, so there it swipes up to `maxScrolls` times. Only content that scrolls has an end. When a swipe changes nothing and the scrollable it ran in has no content to scroll that way — a spinner while a list loads, an empty list, a screen with no scrollable at all, or a chip bar, carousel or pager above a list still loading, swiped up and down — the content may still be loading, so it waits instead: for the element to show, or for the screen to change, and then it scrolls on. It waits up to `timeout` from the start of the call (the device timeout by default), then throws `… was not on screen after waiting …ms: the screen stopped changing after … scroll(s) …, and … so its content may still be loading`. Only the scrollable the swipe ran in counts. On Android it has content to scroll when Android marks it scrollable (which it does only while its content overflows it), unless it lies across the swipe: a `HorizontalScrollView`, a pager, or a list whose children spread over more columns than rows has none up and down. On iOS a scroll view, table or collection view has content to scroll when something in it reaches past its frame that way. A pager Android cannot tell apart from a list (a Compose `HorizontalPager` showing its one page) counts as a list, so over a list still loading inside one it still stops at once. Before calling it the end of a list that does scroll, it waits for the screen to settle, looks for the element once more, and reads the screen again; if the screen changed meanwhile (the list grew, a spinner gave way to rows), it looks for the element again before the next swipe. A list that already scrolls and is loading more rows at its end (a spinner below its last row) gets only that settle wait: wait for the next page before calling it, or call it again. Taps do not scroll for you (see [Off-screen elements](#elementhandletapoptions-promisevoid)), so call this first for an element that may be off-screen.

`direction` is the way the view scrolls, as [`scroll()`](#elementhandlescrolldirection-swipedirection-options-promisevoid) takes it: `"down"` reveals what is below and `"up"` what is above (each swipe moves the finger the opposite way). Without a `direction`, it scrolls the way the element lies, when the device reports where it is: `"up"` for an element above the screen, `"left"` for one to its left, and `"down"` otherwise. The position is re-read before every swipe, so a swipe that carries the element past the screen is followed by one back. iOS lists off-screen elements with their positions, so there a plain `scrollIntoView()` reaches a row above the screen, such as one the list was scrolled past. Android lists only the elements on screen, so there the position of an off-screen element is not known. Then, and on iOS for a row a lazy list has not created yet, it keeps the direction it last used, starting with `"down"`, which reveals what is below. So on Android, pass `{ direction: "up" }` for an element above the screen. A below-the-screen element and one to its right look the same without the screen's size, so both get `"down"`: pass `{ direction: "right" }` for one to the right. Every swipe runs inside the scroll container that holds the element, so it cannot start outside a dialog or bottom sheet (which would dismiss it), on a header above the list, or on the keyboard. Where the device reports the element's position (iOS), that is the element's nearest scrollable ancestor on screen. Where it does not (Android, or a row a lazy list has not created yet), it is the largest scrollable on screen, taken from the topmost window on Android, where a dialog or bottom sheet has a window of its own over the screen's. Only when nothing on screen scrolls does the swipe cross the middle of the screen, and the error then says so. Scrolling is still done with swipes, so in a bottom sheet that closes when dragged down, a swipe that reaches the top of the sheet's content can go on to drag the sheet, as a user's swipe would. Without the element's position, a horizontal list inside a vertical one is not the largest scrollable, so for an element in a horizontal list on Android, or one a lazy horizontal list has not created yet on iOS, [`scroll()`](#elementhandlescrolldirection-swipedirection-options-promisevoid) that list.

Each swipe is one call to the device, a *scroll step*: it drags most of the list (0.8 of it on Android; on iOS it starts a quarter in, clear of bars drawn over the list, and drags up to 0.73), waits for the list to stop changing, looks for the element, and says whether the list under the finger moved, so no further read is needed while the list keeps moving. On Android this is every vertical swipe of a locator without `filter()`, `and()`/`or()`, scoping or `first()`/`nth()`/`last()`: a quick drag that holds still at its end, so nothing flings, and inside a scroll container nothing under the finger is tapped. A step toward the end of the content then lifts the finger, so a list that snaps to pages or items snaps as it does after a slow drag that stops before the finger lifts; a step back toward the top cancels the touch instead, as a pull past the top of a list would start its pull-to-refresh when lifted (a snapping list is left where the finger stopped). The first step also makes the first check described below, and picks the scroll container itself. On the iOS simulator it is every swipe of such a locator inside a scroll container (sideways only inside the scrollable nearest the element in the screen's tree, as a slow sideways drag elsewhere can be taken for the swipe back to the previous screen): a drag through the simulator's touch input that holds still before it lifts, so nothing flings (until one such drag has moved a list in the session, a drag after which the list held still and the element is not on screen is made again as an ordinary swipe, so a drag the simulator dropped does not end the scroll there); while the element is still more than a list's height away, a step does not wait for the list to stop. Swipes that are not steps fling: sideways on Android a swipe flings, so a pager turns its page, and on a physical iPhone, for a modified locator on iOS, sideways on iOS when the scrollable holding the element is not known, or when nothing on screen scrolls, a swipe is a fling whose momentum `scrollIntoView()` watches, looking for the element while the list moves. Once the element is on screen, it waits until the element's position stops changing (a list that snaps to a page can still move after a drag). If the list carried the element off screen before it stopped, it scrolls back for it. If an edge of the scroll container cuts the element, it moves it inside, so a `tap()` that follows lands on it: when the element reaches past the edge, when it was seen whole and the edge now hides part of it, or when only a sliver of it shows. A row that stopped partly in view at the edge it came in from, and was never seen whole, is left as it is (the tap still lands on its visible part). These swipes are shorter and slower, so the list does not overshoot again, and they count toward `maxScrolls`. When `maxScrolls` runs out before the element is found, the error says so: raise it to let the call scroll further. When it runs out with the element on screen but cut, the call returns.

Before it calls an element in view, it also checks that the element lies inside the part of its scroll container where content shows, or scrolls it in, along the way that container scrolls (the nearest scrollable around it that can bring it in): one that reaches past the container's edge (on iOS a row just below a list, behind a tab bar, is on screen, but outside the list), or one under a bar the app draws over the container's top or bottom edge (a tab bar, toolbar or header that the content scrolls under, spanning at least half the container's width and at most a third of its height, with something named in it, in the list's own window; on iOS also a navigation bar or tab bar that UIKit draws over the content of its own screen). It scrolls the way the element lies, with the shorter, slower swipes above, until the element is inside; a swipe that cannot move it further (the end of the content) ends the call. This check reads the screen once more when the element is found; with `maxScrolls: 0`, or once `maxScrolls` is spent, it is skipped.

If the element is already in view (on screen and, as above, inside that part of its container), this is a no-op — it returns without scrolling, so calling `scrollIntoView()` before every `tap()` is safe even when the target is on screen (an unnecessary swipe could otherwise shift it under a pinned app bar). When the element isn't found on the first check, Tapsmith waits for the UI to settle and re-checks before the first swipe, so a briefly stale accessibility tree (e.g. right after navigation) doesn't trigger a spurious scroll. A handle from `all()` is a live `.nth(i)` locator, so on a virtualised list the scroll stops on whatever row is at index `i` in the scrolled window — see the [`all()`](#elementhandleall-promiseelementhandle) section.

The visibility check honours every modifier on the locator — `filter()`, `and()`/`or()`, scoping and `first()`/`nth()`/`last()` — so `device.getByRole("listitem").filter({ hasText: "Zebra" }).scrollIntoView()` swipes until *that* row is on screen rather than stopping at the first list item. Strict mode applies as for any single-element query: an ambiguous locator throws (before the first swipe, if it is ambiguous from the start) rather than scrolling toward an arbitrary match.

| Option | Default | Description |
|---|---|---|
| `direction` | from the element's position, else `"down"` | The way the view scrolls, as `scroll()` takes it: `"down"` reveals content below, `"up"` content above, `"left"` and `"right"` likewise. Case-insensitive; any other value throws. Given, it is used for every swipe that searches for the element, wherever the element is; a swipe back for an element the list carried past, or one that moves it inside its container, goes the way the element is. |
| `maxScrolls` | `10` (`5` when the platform is not known) | Maximum swipe attempts before throwing (fewer if the content reaches its end first), counting any swipe back for an element the list carried past. A drag moves the list only about as far as the finger, where a fling carried it further, so this allows as many drags as it takes to go as far |
| `speed` | `2000` | Swipe speed in pixels/second, for the swipes that are not scroll steps |
| `timeout` | the device timeout | How long, in milliseconds from the start of the call, it waits for content that has not loaded yet (above). The swipes themselves are bounded by `maxScrolls`, not by this. Must be a positive number of milliseconds, as for every action's `timeout` |

```typescript
// Scroll down until the "Settings" card is visible, then tap it
await device.getByDescription("Settings").scrollIntoView();
await device.getByDescription("Settings").tap();

// Back up to a row above the screen: iOS knows where it is; Android needs the direction
await device.getByText("Top Section", { exact: true }).scrollIntoView({ direction: "up" });
```

#### `elementHandle.dragTo(target: ElementHandle, options?): Promise<void>`

Drag this element to a target element. The [per-call timeout](#per-call-timeout) option is shared by the wait for both elements and the drag: each step gets what the earlier ones left of it. As for other actions, a step that starts with less than a second left still gets up to a second, so a call whose elements turn up late can end shortly after the timeout. Without the option, each element waits for its own locator's timeout.

```typescript
const source = device.getByText("Item 1", { exact: true });
const target = device.getByText("Drop Zone", { exact: true });
await source.dragTo(target);
```

#### `elementHandle.setChecked(checked: boolean, options?): Promise<void>`

Ensure a checkbox, switch, or radio button is in the desired state. Idempotent -- only taps if the current state differs from the desired state, and verifies the state changed after tapping. The [per-call timeout](#per-call-timeout) option bounds the whole call, the check that the state changed included. Like `tap()`, it does not scroll an off-screen element into view (see [Off-screen elements](#elementhandletapoptions-promisevoid)).

```typescript
await device.getByRole("switch", { name: "Dark Mode" }).setChecked(true);
await device.getByRole("checkbox", { name: "Remember me" }).setChecked(false);
```

#### `elementHandle.selectOption(option: string | { index: number }, options?): Promise<void>`

Select an option from a native spinner or dropdown. Abstracts the tap-spinner, wait-for-popup, tap-option pattern into a single action. Takes the [per-call timeout](#per-call-timeout) option.

```typescript
await device.getByRole("combobox").selectOption("Option 2");
await device.getByRole("combobox").selectOption({ index: 1 });
```

`option` is the option's text or `{ index }` (a non-negative integer). Anything else, including Playwright's `{ value }` and `{ label }` forms, throws a `TypeError`.

#### `elementHandle.focus(options?): Promise<void>`

Programmatically focus this element. For text fields, this shows the keyboard. Takes the [per-call timeout](#per-call-timeout) option.

```typescript
await device.getByRole("textfield", { name: "Email" }).focus();
```

#### `elementHandle.blur(options?): Promise<void>`

Remove focus from this element by tapping outside its bounds. Takes the [per-call timeout](#per-call-timeout) option.

```typescript
await device.getByRole("textfield", { name: "Email" }).blur();
```

#### `elementHandle.pinchIn(options?): Promise<void>`

Pinch in on (zoom out of) this element: two fingers on its diagonal close in on its centre. Options: `scale`, the fingers' end distance as a share of their start distance, between 0 and 1 exclusive (default `0.5`), and the [per-call timeout](#per-call-timeout). A `scale` outside that range throws before anything is sent to the device.

On iOS the fingers stay inside the part of the element that is on screen and not under the keyboard or a bar, and the call waits, like a tap, for any control drawn over the points where the fingers touch down to go away. It fails with an error, rather than reporting a pinch that did not happen, when that control stays, when the element is off screen, when its visible part is too small for two fingers, or when the device cannot synthesize the gesture. On Android the fingers move across the element's visible bounds, without a check for what is drawn over them.

On a very small element or with an extreme `scale`, the fingers stop short of the asked distance rather than touching (at least 40 pt apart on iOS, a tenth of the full span on Android). Android also always moves the fingers at least a tenth of the full span, so a `scale` within 0.1 of 1 pinches a little further than asked there.

```typescript
await device.getByText("Map", { exact: true }).pinchIn();
await device.getByText("Map", { exact: true }).pinchIn({ scale: 0.3 });
```

#### `elementHandle.pinchOut(options?): Promise<void>`

Pinch out on (zoom into) this element: two fingers spread apart from its centre along its diagonal. Options: `scale`, the fingers' end distance as a multiple of their start distance, above 1 (default `2`), and the [per-call timeout](#per-call-timeout). It behaves on each platform as [`pinchIn()`](#elementhandlepinchinoptions-promisevoid) does.

```typescript
await device.getByText("Map", { exact: true }).pinchOut();
await device.getByText("Map", { exact: true }).pinchOut({ scale: 3.0 });
```

#### `elementHandle.highlight(options?: { durationMs?: number }): Promise<void>`

Highlight this element for debugging. Validates that the element exists and is accessible.

```typescript
await device.getByRole("button", { name: "Submit" }).highlight();
```

#### `elementHandle.screenshot(options?): Promise<Buffer>`

Capture a screenshot cropped to this element's bounding box. Returns a `Buffer` containing PNG image data. Takes the [per-call timeout](#per-call-timeout) option.

```typescript
const png = await device.getByRole("image", { name: "Profile" }).screenshot();
```

### Info Accessors

#### `elementHandle.getText(options?): Promise<string>`

Get the visible text content of this element. Waits for the element like `find()`, for up to the [per-call timeout](#per-call-timeout) when one is given. To read the text of
every match in one hierarchy read, use [`allTextContents()`](#elementhandlealltextcontents-promisestring).

```typescript
const label = await device.locator({ id: "status_label" }).getText();
```

#### `elementHandle.isVisible(options?): Promise<boolean>`

Check whether this element is visible on screen **right now**.

Like Playwright's `locator.isVisible()`, this does **not** wait for the element to appear: it reads the
current state and returns `false` when no element matches, so it is safe to branch on presence. To
wait for an element to become visible, use `expect(locator).toBeVisible()` or `waitFor()`.

```typescript
const visible = await device.getByText("Error", { exact: true }).isVisible();

// Presence branch — answers at once, no timeout is spent on a missing element
if (!(await device.getByRole("button", { name: "Enable notifications" }).isVisible())) {
  return; // no button to tap on this screen — nothing to do here
}
```

Strict mode still applies: a locator that matches more than one element throws a
`StrictModeViolationError`. On a settled screen a present element costs one hierarchy read on the
device (it never polls for the element). An absent answer costs two: the accessibility tree can briefly
lag a just-rendered screen, so the first empty read is confirmed by waiting for the UI to settle (at
most 1.5 s) and reading once more, as `scrollIntoView()` does before its first swipe. If that re-read
only yields stale snapshots (a spinner keeps the tree churning), it is retried for a couple of seconds
and then the first empty read stands as the answer — an absent element never costs the whole timeout. Infrastructure
problems are never reported as a visibility answer: a momentary agent fault is retried for a short
window after it first appears (about two seconds, capped by the handle's timeout) and then thrown. An
agent command timeout is different: the agent is alive but slow (a CPU-starved CI emulator's hierarchy
dump), so it is retried until the handle's timeout, exactly as an action would be, and only then thrown.
A stale mid-re-render snapshot
just means the screen is busy, so — like `find()` and `waitFor()` — it is re-read until the handle's
timeout; if the hierarchy never settles (a screen that never stops animating) the call keeps re-reading
for the handle's timeout and then throws a descriptive error, pointing at `expect(locator).toBeVisible()` /
`.not.toBeVisible()` and `waitFor()`, rather than guessing an answer.

Because it reads the screen as it is at that instant, `expect(await x.isVisible()).toBe(true)` straight
after a navigation can see `false` while the new screen is still appearing. To wait for visibility, use
`await expect(x).toBeVisible()`; use `isVisible()`/`isHidden()` only to branch on the current state.

`isVisible()` and `isHidden()` take a `timeout` option, as Playwright's do, but it does not make them wait for the element (Playwright ignores the option altogether). It replaces the handle's timeout for the retries described above: re-reads of a screen caught mid-re-render, retries of a slow or faulty agent, and the settle wait before an absent answer, which is capped at the timeout — so a very short timeout can answer `false` before a lagging accessibility tree catches up.

Only `isVisible()`, `isHidden()` and `exists()` are non-waiting. `isEnabled()`, `isChecked()` and `isEditable()`
follow Playwright too: they wait for the element to be present and throw if it never appears, so a
negative answer always describes a real element.

#### `elementHandle.isHidden(options?): Promise<boolean>`

The opposite of `isVisible()`: `true` when the element is not visible **or** does not exist. Does not
wait for the element to appear or disappear. To wait for an element to go away, use
`expect(locator).not.toBeVisible()` or `waitFor({ state: "hidden" })`.

Like Playwright's `isHidden()`, this is a strict single-element query: a locator that matches more
than one element throws a `StrictModeViolationError`, whereas `not.toBeVisible()` and
`waitFor({ state: "hidden" })` evaluate absence over all matches. If the locator may match several
elements (say, two "Loading…" spinners), use those, or narrow with `.first()`/`.filter()`.

```typescript
// Presence branch: dismiss a banner only if one is showing
if (!(await device.getByRole("button", { name: "Dismiss" }).isHidden())) {
  await device.getByRole("button", { name: "Dismiss" }).tap();
}
```

Do not use `isHidden()` to wait for a spinner or animation to finish: an animating screen is exactly
what produces stale snapshots, so the probe would have to keep re-reading and, if the animation never
stops, throws. `await expect(device.getByText("Loading…")).not.toBeVisible()` is the tool for that.

#### `elementHandle.isEnabled(options?): Promise<boolean>`

Check whether this element is enabled (interactive). Waits for the element to be present (up to the
handle's timeout, or the [per-call timeout](#per-call-timeout) when one is given) and throws if it never appears.

```typescript
const enabled = await device.getByRole("button", { name: "Submit" }).isEnabled();
```

#### `elementHandle.isChecked(options?): Promise<boolean>`

Check whether this checkbox, switch, or radio button is in the checked state. Waits for the element to
be present (up to the handle's timeout, or the [per-call timeout](#per-call-timeout) when one is given) and throws if it never appears.

```typescript
const checked = await device.getByRole("switch", { name: "Notifications" }).isChecked();
```

#### `elementHandle.isEditable(options?): Promise<boolean>`

Check whether this element is an editable input field (text field role and enabled). Waits for the
element to be present (up to the handle's timeout, or the [per-call timeout](#per-call-timeout) when one is given) and throws if it never appears.

```typescript
const editable = await device.getByRole("textfield", { name: "Email" }).isEditable();
```

#### `elementHandle.inputValue(options?): Promise<string>`

Get the current value of an input field. On Android, this returns the element's text property. Waits
for the element to be present (up to the handle's timeout or the [per-call timeout](#per-call-timeout), on every handle shape including
`.first()`/`.nth()`/`.filter()`) and throws if it never appears.

```typescript
const value = await device.getByRole("textfield", { name: "Email" }).inputValue();
```

#### `elementHandle.boundingBox(options?): Promise<BoundingBox | null>`

Get the element's position and dimensions. Returns `null` if the element has no bounds. Waits for the
element to be present (up to the handle's timeout or the [per-call timeout](#per-call-timeout), on every handle shape including
`.first()`/`.nth()`/`.filter()`) and throws if it never appears.

```typescript
const box = await device.getByText("Header", { exact: true }).boundingBox();
// Returns: { x: number, y: number, width: number, height: number }
```

---

## Assertions

The `expect()` function creates assertions for an `ElementHandle` or a plain value. Locator assertions auto-wait by polling until the condition is met or the timeout expires. As in Playwright, an assertion reads the screen at once, then backs off: it reads again after 100, 250 and 500 ms, then once a second. If the device's agent stops answering (its process crashed or was stopped), an assertion, like an action, fails with an error that says so once its reads have found no agent for two seconds (a read that is still trying to connect finishes first), instead of waiting out its timeout ([The agent stopped answering](debugging.md#the-agent-stopped-answering)).

### `expect(elementHandle: ElementHandle): TapsmithAssertions`

Create an assertion object for the given element handle.

```typescript
await expect(device.getByText("Hello", { exact: true })).toBeVisible();
```

### `expect(value: unknown): GenericAssertions`

Create a generic assertion for a plain value (non-ElementHandle). These are synchronous and do not auto-wait.

```typescript
expect(5).toBe(5);
expect("hello").toContain("ell");
expect([1, 2, 3]).toHaveLength(3);
```

### `expect.soft(elementHandle: ElementHandle): TapsmithAssertions`

Create a soft assertion: a failure is recorded instead of thrown, and the test carries on. When the test ends, the runner fails it if any soft assertion failed, listing every failure, as Playwright does. You don't need to collect or check the failures yourself.

`expect.soft(value)` works the same for generic values. Await locator soft assertions as you would any other, so each one has finished (and its failure is recorded) before the test ends.

```typescript
await expect.soft(device.getByText("Header", { exact: true })).toBeVisible();
await expect.soft(device.getByText("Footer", { exact: true })).toBeVisible();
// The test continues even if these fail, and fails at its end if any did.
```

### `expect.poll(fn: () => unknown | Promise<unknown>, options?: PollOptions): GenericAssertions`

Poll an async function until the assertion passes or the timeout expires. Useful for waiting on values that change over time.

```typescript
await expect.poll(async () => {
  const el = await device.getByRole("listitem").count();
  return el;
}).toBe(5);

await expect.poll(() => fetchStatus(), { timeout: 10000 }).toBe("ready");
```

**PollOptions:**

| Option | Type | Default | Description |
|---|---|---|---|
| `timeout` | `number` | 5000 | How long to poll before failing |
| `intervals` | `number[]` | `[100, 250, 500, 1000]` | Milliseconds to wait between tries, in order; the last one repeats. The default is Playwright's. |

### `flushSoftErrors(): Error[]`

Return the soft assertion failures recorded since the previous call. Reading them does not clear them: the test still fails at its end when any soft assertion failed. Use it to inspect or log failures part-way through a test; you never need it to make a test fail.

```typescript
await expect.soft(device.getByText("Header", { exact: true })).toBeVisible();
const errors = flushSoftErrors();
if (errors.length > 0) {
  console.log(`${errors.length} soft assertion(s) failed so far`);
}
```

### `.not`

Negate the following assertion.

```typescript
await expect(device.getByText("Loading...", { exact: true })).not.toBeVisible();
```

### Locator Assertions

All locator assertions accept an optional `options` object:

| Option | Type | Default | Description |
|---|---|---|---|
| `timeout` | `number` | Element's timeout (default 30s) | How long to wait for the condition |
| `visible` | `boolean` | `true` | (toBeVisible only) `false` asserts the element is hidden, exactly like `toBeHidden()` |
| `ratio` | `number` | `0` | (toBeInViewport only) Minimum fraction of element visible in viewport |

An option the assertion does not support (a misspelling, or a Playwright option Tapsmith does not have yet, such as `toBeEnabled({ enabled: false })` or `toHaveText(text, { ignoreCase: true })`) throws a `TypeError` at once, naming the supported options, rather than being ignored — so the assertion never silently checks something other than what you wrote. So does an options argument that is not an object (`toBeVisible(5000)`).

**A locator that matches nothing.** As in Playwright, an assertion about the element's state or value needs the element to exist, with or without `.not`. `expect(locator).not.toBeChecked()` on a locator that matches nothing (say, a control that was renamed) waits out its timeout and fails with `Expected element … NOT to be checked, but no element matched`, rather than passing because a missing element is not checked. The same goes for `toBeEnabled`, `toBeDisabled`, `toBeEditable`, `toBeEmpty`, `toBeFocused`, `toBeInViewport` (without `.not`), `toHaveValue`, `toHaveAttribute`, `toHaveRole`, `toHaveAccessibleName`, `toHaveAccessibleDescription`, and the single-text forms of `toHaveText` and `toContainText`. The assertions about absence accept an empty match set as their answer: `toBeHidden()`, `.not.toBeVisible()`, `.not.toExist()`, `.not.toBeInViewport()`, `toHaveCount(0)`, and the array forms of `toHaveText` and `toContainText`.

#### `.toBeVisible(options?): Promise<void>`

Assert that the element is visible on screen. With `.not`, waits for the element to disappear.

```typescript
await expect(device.getByText("Welcome", { exact: true })).toBeVisible();
await expect(device.getByText("Spinner", { exact: true })).not.toBeVisible();

// Custom timeout
await expect(device.getByText("Welcome", { exact: true })).toBeVisible({ timeout: 10000 });

// One assertion for both states: `visible: false` asserts the element is hidden
await expect(device.getByText("Sign out", { exact: true })).toBeVisible({ visible: isLoggedIn });
```

With `{ visible: false }` the assertion is `toBeHidden()` in every respect, as in Playwright: it passes when the element is absent or every match is hidden, waits up to the timeout for that, and `.not.toBeVisible({ visible: false })` behaves like `.not.toBeHidden()`. `visible` must be a boolean.

#### `.toBeEnabled(options?): Promise<void>`

Assert that the element is enabled (interactive).

On iOS, a UIKit table row's built-in accessory indicator (its disclosure chevron or checkmark), which UIKit reports as a disabled button, is as enabled as its row: a tap on it selects the row. A button you put in a row yourself keeps its own state.

```typescript
await expect(device.getByRole("button", { name: "Submit" })).toBeEnabled();
await expect(device.getByRole("button", { name: "Submit" })).not.toBeEnabled();
```

#### `.toBeDisabled(options?): Promise<void>`

Assert that the element is disabled (not interactive). More expressive than `.not.toBeEnabled()`.

```typescript
await expect(device.getByRole("button", { name: "Submit" })).toBeDisabled();
```

#### `.toBeChecked(options?): Promise<void>`

Assert that a checkbox, switch, or radio button is in the checked state.

```typescript
await expect(device.getByRole("switch", { name: "Dark Mode" })).toBeChecked();
await expect(device.getByRole("checkbox")).not.toBeChecked();
```

#### `.toBeHidden(options?): Promise<void>`

Assert that the element is not visible on screen (either not in the hierarchy or has visibility=false). More expressive than `.not.toBeVisible()`.

```typescript
await expect(device.getByText("Loading...", { exact: true })).toBeHidden();
```

#### `.toBeEmpty(options?): Promise<void>`

Assert that the element has no text content or is an empty input field. The agents normalize text-input fields so a placeholder/hint is not reported as text — `toBeEmpty()` after `clear()` passes even when the placeholder is still drawn. A Jetpack Compose text field, which draws its `label` and `placeholder` as text inside the field, is empty until something is typed into it.

> **Android API < 26 limitation.** The precise placeholder-vs-value distinction uses `AccessibilityNodeInfo.isShowingHintText()` and `getHintText()`, both of which are only available from API 26 (Android 8.0). On API 24–25 we cannot tell whether a textfield is displaying its placeholder or a real typed value, so `toBeEmpty()` after `clear()` may incorrectly report the field as non-empty (it sees the placeholder text). Bump `minSdk` to 26 if your tests rely on this behavior. iOS is unaffected.

```typescript
await expect(device.getByRole("textfield", { name: "Search" })).toBeEmpty();
```

#### `.toBeFocused(options?): Promise<void>`

Assert that the element currently has accessibility/input focus.

```typescript
await device.getByRole("textfield", { name: "Email" }).tap();
await expect(device.getByRole("textfield", { name: "Email" })).toBeFocused();
```

#### `.toBeEditable(options?): Promise<void>`

Assert that the element is an editable input field (a text field that is enabled).

```typescript
await expect(device.getByRole("textfield", { name: "Name" })).toBeEditable();
await expect(device.getByRole("textfield", { name: "ID" })).not.toBeEditable(); // read-only
```

#### `.toBeInViewport(options?): Promise<void>`

Assert that the element is currently within the visible screen area. Different from `toBeVisible()` which checks the visibility property -- this checks if the element's bounds intersect with the screen bounds.

```typescript
await expect(device.getByText("Footer", { exact: true })).toBeInViewport();
await expect(device.getByText("Footer", { exact: true })).toBeInViewport({ ratio: 0.5 }); // at least 50% visible
```

#### `.toHaveText(expected: string | RegExp | Array<string | RegExp>, options?): Promise<void>`

Assert that the element's text equals the expected string exactly, or matches a regular expression.

With an array, the locator may match several elements (no strict-mode violation): it must match exactly as many elements as there are items, and each element's text must match its item, in order. `toHaveText([])` asserts that nothing matches.

```typescript
await expect(device.locator({ id: "counter" })).toHaveText("42");
await expect(device.getByTestId("status")).toHaveText(/^\d+ items$/);
await expect(device.getByRole("listitem")).toHaveText(["Apples", "Bananas", /^Cherries/]);
```

#### `.toContainText(expected: string | RegExp | Array<string | RegExp>, options?): Promise<void>`

Assert that the element's text contains the given substring or matches a regex. Unlike `toHaveText()` which requires an exact match, this allows partial matching.

With an array, the locator may match several elements: each item must match one of them, in order, and other elements may come between (`["Apples", "Cherries"]` passes for *Apples, Bananas, Cherries*).

A RegExp is tested afresh on every poll, so a `g` flag can't make it skip a match. Any expected value other than a string, a RegExp or an array of them throws a `TypeError` at once. The string forms compare the text as it is (no whitespace normalization).

When the matched element has no own text (e.g. a wrapping `View` around `<Text>` children, common in React Native), the agents aggregate descendant text/labels so the assertion sees the visible string. On iOS that applies to generic containers and to list rows (a UIKit `UITableViewCell`, whose text is a child label); a row's built-in accessory indicator (its disclosure chevron or checkmark) is not part of its text. A text field never takes its children's text: on Android a Jetpack Compose `TextField` draws its label and placeholder as children, which are its hint, not its text ([Jetpack Compose](locators.md#jetpack-compose)).

```typescript
await expect(device.getByTestId("status")).toContainText("Success");
await expect(device.getByTestId("status")).toContainText(/\d+ items/);
```

#### `.toHaveCount(count: number, options?): Promise<void>`

Assert that the locator resolves to exactly N elements. Every modifier on the locator applies — `filter()`, `and()`/`or()`, scoping and `first()`/`nth()`/`last()` — so it counts the same set `count()` returns, and a positional locator has a count of 1 or 0.

```typescript
await expect(device.getByRole("listitem")).toHaveCount(5);
await expect(device.getByText("Error", { exact: true })).toHaveCount(0);
```

#### `.toHaveAttribute(name: string, value: unknown, options?): Promise<void>`

Assert that the element has a specific property/attribute value. `name` is a field of the [`ElementInfo`](api-reference.md#elementhandlefindoptions-promiseelementinfo) the element resolves to, such as `className`, `resourceId`, `contentDescription`, `enabled`, `clickable`, `focusable`, `scrollable` or `selected`.

```typescript
await expect(device.getByText("Item", { exact: true })).toHaveAttribute("selected", true);
await expect(device.getByText("Item", { exact: true })).toHaveAttribute("className", "android.widget.TextView");
```

#### `.toHaveAccessibleName(name: string | RegExp, options?): Promise<void>`

Assert that the element has the given accessible name: its content description (iOS: accessibility label) if set; otherwise, for a text field, its placeholder (a field's text is its typed value, not its name), which for an Android Jetpack Compose field is all the text it draws, joined, as under [`toHaveAccessibleDescription`](#tohaveaccessibledescriptiondescription-string--regexp-options-promisevoid); otherwise its text. An iOS list row (`XCUIElementTypeCell`) is the exception: its text is joined from what it contains, so with no label of its own it has no name, as `getByRole("listitem", { name })` sees it. An Android switch or checkbox that `getByRole` names by its row ([Settings rows](locators.md#settings-rows)) has no name of its own here: assert it with `toHaveCount(1)` on `getByRole("switch", { name })` instead. A Flutter navigation destination's name here is its whole description, position included (`"Contact\nTab 2 of 3"`): match its label with a RegExp such as `/^Contact\b/`, or assert `toHaveCount(1)` on `getByRole("tab", { name: "Contact", exact: true })`.

```typescript
await expect(device.getByRole("button")).toHaveAccessibleName("Submit form");
await expect(device.getByRole("image")).toHaveAccessibleName(/Profile/);
```

#### `.toHaveAccessibleDescription(description: string | RegExp, options?): Promise<void>`

Assert that the element has the given accessible description. On Android, this maps to the `hint` property. A Jetpack Compose text field publishes no hint, so its hint is the text it draws inside itself, joined with spaces: its `label` and `placeholder`, and also any icon's `contentDescription`, `prefix`, `suffix` and `supportingText` (`"Email Required"` for a field with `supportingText = { Text("Required") }`), the same text `getByRole("textfield", { name, exact: true })` names it by. Match part of it with a RegExp (`toHaveAccessibleDescription(/Email/)`), or find the field with `getByLabel("Email")`, which matches the label alone.

```typescript
await expect(device.getByRole("image")).toHaveAccessibleDescription("Profile photo");
```

#### `.toHaveRole(role: Role, options?): Promise<void>`

Assert that the element has a specific accessibility role.

The role is derived from a framework-set role description first (React Native's `accessibilityRole`, the `isHeading` flag, the `UIAccessibilityTraitHeader` trait, etc.) and falls back to the platform's class/element-type mapping. `"header"` and `"heading"` are accepted as aliases on both platforms.

```typescript
await expect(device.getByText("Submit", { exact: true })).toHaveRole("button");
await expect(device.getByTestId("toggle")).toHaveRole("switch");
await expect(device.getByText("Section title", { exact: true })).toHaveRole("heading");
```

#### `.toHaveValue(value: string, options?): Promise<void>`

Assert that an input field contains a specific value.

```typescript
await device.getByRole("textfield", { name: "Email" }).type("test@example.com");
await expect(device.getByRole("textfield", { name: "Email" })).toHaveValue("test@example.com");
```

#### `.toExist(options?): Promise<void>`

Assert that the element exists in the UI hierarchy (regardless of visibility).

```typescript
await expect(device.getByTestId("hidden-input")).toExist();
await expect(device.getByText("Deleted item", { exact: true })).not.toExist();
```

### Generic Value Assertions

When `expect()` receives a non-ElementHandle value, it returns `GenericAssertions` with synchronous Jest-style matchers. All support `.not` for negation.

| Assertion | Description |
|---|---|
| `.toBe(expected)` | Strict equality using `Object.is` |
| `.toEqual(expected)` | Deep equality |
| `.toStrictEqual(expected)` | Deep equality with type checking |
| `.toBeTruthy()` | Value is truthy |
| `.toBeFalsy()` | Value is falsy |
| `.toBeDefined()` | Value is not `undefined` |
| `.toBeUndefined()` | Value is `undefined` |
| `.toBeNull()` | Value is `null` |
| `.toBeNaN()` | Value is `NaN` |
| `.toContain(expected)` | String/array contains item |
| `.toContainEqual(expected)` | Array contains item matching deep equality |
| `.toHaveLength(expected)` | Value has `.length` equal to expected |
| `.toHaveProperty(path, value?)` | Value has property at path, optionally with value |
| `.toMatch(expected)` | String matches regex or string pattern |
| `.toMatchObject(expected)` | Object matches subset of properties |
| `.toBeGreaterThan(expected)` | Number is greater than expected |
| `.toBeGreaterThanOrEqual(expected)` | Number is greater than or equal to expected |
| `.toBeLessThan(expected)` | Number is less than expected |
| `.toBeLessThanOrEqual(expected)` | Number is less than or equal to expected |
| `.toBeCloseTo(expected, numDigits?)` | Number is close to expected within precision |
| `.toBeInstanceOf(expected)` | Value is instance of class |
| `.toThrow(expected?)` | Function throws, optionally matching message |

```typescript
expect(result).toBe(42);
expect(items).toHaveLength(3);
expect(name).toMatch(/^[A-Z]/);
expect(config).toMatchObject({ debug: true });
expect(() => parse("bad")).toThrow("Invalid");
```

---

## Test Runner

Tapsmith includes a built-in test runner with an API inspired by Jest and Playwright.

### `test(name: string, fn: (fixtures: TestFixtures) => Promise<void>): void`

Register a test. The test function receives a `fixtures` object containing a `device` instance.

```typescript
test("user can log in", async ({ device }) => {
  await device.getByText("Sign In", { exact: true }).tap();
});
```

### `test.only(name, fn)`

Run only this test, and the other tests and describes marked with `.only`. As in Playwright, focus applies to the whole run:

- **Across files.** When any test file of a `tapsmith test` run holds a `.only`, the files that hold none don't run at all, with or without `--workers` and `--shard` (every shard decides from the whole suite, and a shard left with no focused file exits 0). The run prints a warning saying how many files it leaves out (a GitHub Actions annotation on GitHub), so a `.only` left in by mistake is visible in CI. A `.only` in a setup project (one another project lists in `dependencies`) focuses only its own file, and setup projects still run whole.
- **Within a file.** A `.only` inside a describe also leaves out the tests and describes beside that describe. The tests it leaves out are reported as skipped.

A `--grep` that matches only tests a `.only` leaves out fails the run with "No tests found", and so do `.only` marks that select no test at all (an empty `describe.only`). UI mode and watch mode (and the MCP server's runs) load one file at a time, so there each file applies only its own `.only`.

```typescript
test.only("focused test", async ({ device }) => {
  // Only this test will run
});
```

### `test.skip(name, fn)`

Declare a test that is reported as skipped and never runs.

```typescript
test.skip("broken test", async ({ device }) => {
  // This test will not run
});
```

### `test.skip()` / `test.skip(condition: boolean, description?: string)`

Skip conditionally, as in Playwright. Where you call it decides what is skipped:

- **In a describe block, or at the top of a file:** every test of that scope is skipped, nested describes included, and none of its hooks run. The call can come anywhere in the block.
- **Inside a test, a `beforeEach`/`afterEach` hook or a fixture:** the running test stops at that line and is reported as skipped. `afterEach` hooks still run. Called in `afterEach`, it marks a test that passed as skipped (a failed test stays failed).
- **In a `beforeAll` hook:** every test of that scope is skipped.

With no arguments it always skips. With a condition it skips only when the condition is truthy. The `description` says why. It is not shown in reports yet.

```typescript
describe("payments", () => {
  test.skip(!process.env.CI, "needs the CI payment sandbox");

  test("checkout succeeds", async ({ device }) => { /* ... */ });
});

test("share sheet", async ({ device, platform }) => {
  test.skip(platform === "android", "iOS share sheet only");
  // ...
});
```

A skipped test is not retried, and it does not stop a `describe.serial` group. A test that fails and is then skipped on a retry is reported as failed. A file skipped at the top level sets up none of its worker-scoped fixtures. `test.skip()` inside a worker-scoped fixture isn't supported yet: Tapsmith sets those up once for the whole file, so it throws an error saying so. Playwright's callback form, `test.skip(({ platform }) => …, description)`, isn't supported yet. Call `test.skip(condition)` inside the test instead, where the fixtures are available.

### `test.use(options: UseOptions): void`

Override configuration options for all tests in the current describe scope. Overrides cascade — inner describe blocks inherit and can further override outer ones.

This includes `timeout`: a nested describe that declares no `test.use({ timeout })` of its own keeps its parent's, for its device actions and assertions, its tests' safety timeout and its hooks' budgets alike. A nested `test.use({ timeout })` replaces the inherited value for that describe.

```typescript
describe("slow animations screen", () => {
  test.use({ timeout: 60000 })

  test("animation completes", async ({ device }) => {
    // runs with 60s timeout instead of the default
  })
})
```

Multiple calls in the same scope merge together:

```typescript
describe("custom config", () => {
  test.use({ timeout: 60000 })
  test.use({ screenshot: "always" })
  // equivalent to: test.use({ timeout: 60000, screenshot: "always" })
})
```

**`UseOptions`**

| Option       | Type                                        | Description                                  |
| ------------ | ------------------------------------------- | -------------------------------------------- |
| `timeout`    | `number`                                    | Action/assertion timeout (ms)                |
| `screenshot` | `'always' \| 'only-on-failure' \| 'never'` | Screenshot capture mode                      |
| `retries`    | `number`                                    | Retry count for failed tests. A retry starts from a reset app ([details](writing-tests.md#retries-start-from-a-fresh-app)). [UI mode](ui-mode.md#each-test-runs-once) never retries |
| `trace`      | `TraceMode \| Partial<TraceConfig>`         | Trace recording configuration. See [configuration.md](./configuration.md#traceconfig) for the full `TraceConfig` shape (includes `network`, `networkHttpPorts`, `networkHosts`, `networkIgnoreHosts`, `networkPassthroughHosts`, `screenshots`, etc.). |
| `video`      | `VideoMode \| Partial<VideoConfig>`         | Video recording configuration. See the [Video recording](#video-recording) section below. |
| `appState`   | `string`                                    | Path to saved app state archive to restore at each reset of the scope (cold, or warm while the app's hooks report no writes since the restore: see [Keeping restored app state between tests](warm-reset.md#keeping-restored-app-state-between-tests)); `""` means clear |
| `appReset`   | `'auto' \| 'clear' \| 'restart' \| 'warm' \| 'none'` | How the app is reset before tests in this scope. See [Test isolation](./writing-tests.md#test-isolation). |
| `appResetScope` | `'auto' \| 'file' \| 'test'`            | Reset once per file or before every test (`auto` resolves to per file; opt into per-test with `'test'`) |
| `appResetRoute` | `string`                                   | Screen the declared reset leaves the app on: a path (`'/settings'`) resolved against the hooks' URL prefix, or a full deep link. See [Starting on a screen](writing-tests.md#starting-on-a-screen). |
| `appResetColdEvery` | `number`                               | Cold-relaunch every N warm resets (default 10; 0 = off) |
| `baseURL`    | `string`                                    | Base URL for relative paths in the [`request` fixture](#api-request-fixture) |
| `extraHTTPHeaders` | `Record<string, string>`              | Headers the [`request` fixture](#api-request-fixture) sends with every request |

The following device-shaping fields may **only** be set on a project's
`use` block (not via `test.use()`), since the device is bound to the
worker before any test runs:

| Option            | Type                                  | Description                              |
| ----------------- | ------------------------------------- | ---------------------------------------- |
| `platform`        | `'android' \| 'ios'`                  | Target platform for this project         |
| `device`          | `string`                              | Explicit device serial / iOS UDID        |
| `devices`         | `number \| { name: string; device?: string }[]` | Drive several devices from one test (`devices: 2`, or named members, optionally pinned to a serial; at most 10). Tests receive them as the `devices` fixture. `test.use({ devices })` throws. See [Multi-device tests](./multi-device.md). |
| `avd`             | `string`                              | Android AVD name to launch               |
| `simulator`       | `string`                              | iOS simulator name or UDID               |
| `apk`             | `string`                              | Path to Android APK under test           |
| `app`             | `string`                              | Path to iOS .app bundle under test       |
| `package`         | `string`                              | Android package name / iOS bundle ID     |
| `activity`        | `string`                              | Optional Android launcher activity       |
| `agentApk`        | `string`                              | Override path to the Android agent APK   |
| `agentTestApk`    | `string`                              | Override path to the Android agent test APK |
| `iosXctestrun`    | `string`                              | Override path to the iOS .xctestrun file |
| `deviceStrategy`  | `'prefer-connected' \| 'avd-only'`    | Device selection strategy (Android)      |
| `launchEmulators` | `boolean`                             | Auto-launch emulators (Android)          |
| `resetAppDeepLink`| `string`                              | Warm-reset deep link (makes `appReset: 'auto'` → `warm`) |
| `resetAppWaitMs`  | `number`                              | Wait after the reset deep link           |
| `doubleTapInterval` | `number`                            | Milliseconds between the two taps of a double-tap (default 100) |

#### Reusable auth state

Mirrors Playwright's `storageState`:

```typescript
// Setup: authenticate once and save state
test("authenticate", async ({ device }) => {
  await device.launchApp("com.example.myapp");
  // ... perform login flow ...
  await device.saveAppState("com.example.myapp", "./auth-state.tar.gz");
});

// Tests: restore state instead of logging in
describe("authenticated tests", () => {
  test.use({ appState: "./auth-state.tar.gz" });

  test("shows profile", async ({ device }) => {
    // Already logged in — no login flow needed
  });
});
```

### `TestFixtures`

The fixtures object passed to every test function. Destructure the fields you need:

```typescript
test("example", async ({ device, devices, request, projectName, platform }) => {
  // device — the primary interface for interacting with the mobile device
  // devices — every device of the test's group (devices[0] === device)
  // request — HTTP client for API calls (seeding data, fetching tokens, etc.)
  // projectName — current project name (when using multi-project config), or undefined
  // platform — resolved platform: "android" or "ios"
});
```

| Fixture | Type | Description |
|---|---|---|
| `device` | `Device` | Primary interface for interacting with the mobile device. An alias for `devices[0]`. |
| `devices` | `Device[]` | Every device the test drives, in the order declared by the project's `use.devices` — one entry unless the project declares a device group. Destructure by position (`{ devices: [alice, bob] }`) to drive two app sessions from one test. See [Multi-device tests](./multi-device.md). |
| `request` | `APIRequestContext` | HTTP client for API calls. See [API Request Fixture](#api-request-fixture). |
| `projectName` | `string \| undefined` | Name of the current project (from `projects` config). `undefined` when no projects are configured. |
| `platform` | `'android' \| 'ios'` | Resolved target platform for the current worker. |

### `test.extend<T>(definitions): TestFn<Fixtures & T>`

Create a new test function with additional custom fixtures. Returns a new `TestFn` with the extended fixture types. Follows the same pattern as Playwright's `test.extend()`.

Each fixture definition is a function that receives all other fixtures and a `use` callback. The fixture sets up its value, passes it to `use()`, and optionally cleans up after `use()` resolves. **Fixture functions must destructure their first parameter** (e.g., `({ request }, use)`) so the framework can track dependencies for lazy resolution.

```typescript
import { test as base, expect } from "tapsmith";

// Define a custom fixture that seeds a todo item via the API before each test
const test = base.extend<{ todoId: string }>({
  todoId: async ({ request }, use) => {
    // Setup: create a todo item via the API
    const res = await request.post("https://api.example.com/todos", {
      data: { title: "Buy groceries", completed: false },
    });
    const { id } = await res.json() as { id: string };

    // Provide the fixture value to the test
    await use(id);

    // Teardown: clean up after the test (runs even if the test fails)
    await request.delete(`https://api.example.com/todos/${id}`);
  },
});

test("can mark todo as complete", async ({ device, todoId, request }) => {
  await device.getByText("Refresh").tap();
  await device.getByText("Buy groceries").tap();
  await expect(device.getByRole("checkbox")).toBeChecked();

  // Verify the change persisted via the API
  const res = await request.get(`https://api.example.com/todos/${todoId}`);
  const todo = await res.json() as { completed: boolean };
  expect(todo.completed).toBe(true);
});
```

> **For authentication**, prefer setup projects with `device.saveAppState()` and `test.use({ appState })` instead of custom fixtures. This mirrors Playwright's `storageState` pattern — authenticate once, save to a file, and restore across all tests. See the [auth state example](#reusable-auth-state) above and the [Authentication patterns](writing-tests.md#authentication-patterns) section in the Writing Tests guide.

**Fixture scopes:**

By default, fixtures have `test` scope (created and torn down for each test). Use a tuple to specify `worker` scope (created once per test file, shared by its hooks and tests; unlike Playwright, Tapsmith does not keep it for the rest of the worker process):

```typescript
const test = base.extend<{ apiToken: string }>({
  apiToken: [async ({ request }, use) => {
    const res = await request.post("https://api.example.com/auth/service-token", {
      data: { clientId: process.env.API_CLIENT_ID },
    });
    const { token } = await res.json() as { token: string };
    await use(token);
  }, { scope: "worker" }],
});
```

| Scope | Lifecycle | Use for |
|---|---|---|
| `test` (default) | Created before each test, torn down after | Per-test data (seeded records, temp files) |
| `worker` | Created once per test file, before its `beforeAll` hooks, and torn down when the file ends | Expensive setup (API tokens, database connections) |

Custom fixtures can depend on other custom fixtures — they're resolved in dependency order automatically.

**Lazy resolution:** Only fixtures that are destructured by the test function and its hooks are resolved. If a test destructures `{ device, todoId }`, only `todoId` (and its transitive dependencies) will be set up — other fixtures defined in `test.extend()` are skipped. This matches Playwright's behavior.

### `describe(name: string, fn: () => void): void` / `test.describe(name, fn)`

Group tests into a suite. `test.describe` is the same function as the `describe` export (Playwright's spelling), with every variant below; it is also available on a `test.extend()` result.

```typescript
test.describe("Login flow", () => {
  test("valid credentials", async ({ device }) => { /* ... */ });
  test("invalid credentials", async ({ device }) => { /* ... */ });
});
```

The title is required, and the callback is the second argument: Playwright's anonymous `test.describe(callback)` and `test.describe(title, details, callback)` forms throw an error saying they aren't supported yet.

The callback must register its tests synchronously. An `async` callback that throws, or that is still running after it returns (it awaited something), fails its file to load, because tests registered after an `await` would be lost.

### `describe.only(name, fn)` / `describe.skip(name, fn)`

Focus or skip an entire suite. Also available as `test.describe.only` and `test.describe.skip`.

A focused suite runs whole, unless tests or describes inside it are marked `.only` too: it then runs only those. Everything outside it that isn't focused is left out, as with [`test.only`](#testonlyname-fn).

### `test.describe.serial(name, fn)` / `test.describe.serial.only(name, fn)`

Declare a group of tests that depend on each other, as in Playwright: once a test in the group fails, every later test of the group is skipped (and reported as skipped), including the tests of nested describes. A nested describe that is skipped this way runs none of its hooks. The group's own `afterAll` hooks still run.

```typescript
test.describe.serial("checkout", () => {
  test("adds an item to the cart", async ({ device }) => { /* ... */ });
  test("pays", async ({ device }) => { /* skipped if the previous test failed */ });
});
```

A test that passes on a retry does not stop the group. Unlike Playwright, retries apply to each test where it failed rather than re-running the whole group from its first test, and a retry inside a serial group does not reset the app first, since that would wipe the state the group's earlier tests built (outside a serial group, a retry starts from a reset app; see [Retries start from a fresh app](writing-tests.md#retries-start-from-a-fresh-app)). Tests that sit directly in a describe run before its nested describes, so in a serial group a failure in a direct test also skips the nested describes declared above it.

### `test.describe.configure(options: DescribeConfigureOptions): void`

Configure the enclosing describe, or the whole file when called at the top level of a test file.

```typescript
test.describe.configure({ mode: "serial", retries: 1 });
```

| Option | Type | Description |
|---|---|---|
| `mode` | `'default' \| 'serial' \| 'parallel'` | `'serial'` makes the scope a serial group (see `test.describe.serial`); `'default'` turns that off for a describe declared with `test.describe.serial`. A serial group covers everything nested inside it, so a nested describe cannot leave its enclosing group with `'default'` or `'parallel'`. `'parallel'` is accepted for Playwright compatibility and runs the tests in order: Tapsmith runs the tests of a file one after another on one device, and runs files in parallel with `--workers`. |
| `retries` | `number` | Retry count for failed tests in the scope. Same as `test.use({ retries })`, so [UI mode](ui-mode.md#each-test-runs-once) ignores it too. |
| `timeout` | `number` | Same as `test.use({ timeout })`: the action and assertion timeout for the scope (ms), which also raises each test's safety timeout. |

Any other option throws.

### Playwright APIs not supported yet

These Playwright names exist so that a test which uses one fails with a clear error rather than `test.step is not a function`. They are not part of the TypeScript types, so the type checker reports them as missing. Playwright's `(title, details, callback)` call form is refused the same way, when the test file loads.

| API | Error suggests |
|---|---|
| `test.step()` | `device.tracing.group(name)` / `groupEnd()` to group actions in the trace |
| `test.fixme()` | `test.skip(title, fn)` |
| `test.fail()` | — |
| `test.slow()`, `test.setTimeout()` | `test.use({ timeout })` in the describe |
| `test.info()` | — |
| `test.describe.fixme()` | `test.describe.skip(title, fn)` |
| `test.describe.parallel()` | `test.describe()` (and `--workers` for parallel files) |
| The details object of `test()`, `test.only()`, `test.skip()` and `test.describe()` (`{ tag, annotation }`) | drop it: `test(title, fn)`. Put a tag in the title (`test('logs in @smoke', …)`) and select it with `--grep @smoke` |
| `expect.configure()` | `{ timeout }` on the assertion, or `timeout` in the config / `test.use()` |
| `expect.extend()` | — |
| `expect(fn).toPass()` | `expect.poll(fn)` |

Playwright locator methods that Tapsmith names differently throw an error naming the Tapsmith method: `.click()` → `.tap()`, `.dblclick()` → `.doubleTap()`, `.fill()` → `.clearAndType()`, `.textContent()` and `.innerText()` → `.getText()`.

### `beforeAll(fn: (fixtures) => void | Promise<void>): void`

Run a function once before all tests in the current suite. Receives builtin fixtures (`device`, `devices`, `projectName`, `platform`; not `request`), worker-scoped custom fixtures, and any test-scoped custom fixtures it destructures (see the note below).

```typescript
beforeAll(async ({ device }) => {
  // One-time setup for the suite
  await device.launchApp("com.example.myapp", { clearData: true });
});
```

### `afterAll(fn: (fixtures) => void | Promise<void>): void`

Run a function once after all tests in the current suite. Receives the same fixtures as `beforeAll`.

### `beforeEach(fn: (fixtures) => void | Promise<void>): void`

Run a function before each test in the current suite. Hooks are inherited by nested suites. Receives builtin fixtures (`device`, `devices`, `request`, `projectName`, `platform`).

```typescript
beforeEach(async ({ device }) => {
  await device.getByDescription("Settings").tap();
});
```

### `afterEach(fn: (fixtures) => void | Promise<void>): void`

Run a function after each test in the current suite. Runs even if the test fails. Receives the same fixtures as `beforeEach`.

#### Hook timeouts

Each hook call gets its own time budget, equal to the test timeout: 3× the config `timeout`, or a larger `test.use({ timeout })` of its scope. Time spent inside device actions that carry their own deadlines (app launches, deep links) does not count, as for a test body. A hook that is still running when its budget runs out fails with an error that names it, for example `"beforeEach" hook at login.test.ts:12 timed out after 90000ms`:

- `beforeAll`: every test of its scope fails with that error, as when the hook throws.
- `beforeEach`: the test fails. Its `afterEach` hooks still run.
- `afterEach`: the test fails, even if its body passed. If the test had already failed, the timeout is added to its error. The remaining `afterEach` hooks still run.
- `afterAll`: the error is printed, like an error thrown by an `afterAll` hook, and the run carries on.

Unlike Playwright, `beforeEach`/`afterEach` hooks do not share the test body's budget: slow setup such as signing in through the UI on a loaded machine does not eat into the time the test itself has. A hook that timed out is fenced off like a timed-out test body: device calls it starts after the timeout are refused.

### `test.beforeAll(fn)` / `test.afterAll(fn)` / `test.beforeEach(fn)` / `test.afterEach(fn)`

Hook methods on the extended test function. Use these instead of standalone hooks when you need custom fixtures in your hooks:

```typescript
const test = base.extend<{ authScreen: AuthScreen }>({
  authScreen: async ({ device }, use) => {
    await use(new AuthScreen(device))
  },
});

// Custom fixtures are available in test.beforeEach/afterEach
test.beforeEach(async ({ device, authScreen }) => {
  await device.openDeepLink("myapp:///login");
  await expect(authScreen.heading).toBeVisible();
});
```

> **Note:** Test-scoped custom fixtures work in `beforeAll`/`afterAll` as well as `beforeEach`/`afterEach`. As in Playwright, each `beforeAll`/`afterAll` hook gets its **own** test-fixture scope: the fixtures it destructures are set up just before the hook runs and torn down immediately after (even if the hook throws). They are therefore not shared with the tests in the suite — for a single instance shared by the hooks and tests of a file, declare the fixture with `{ scope: "worker" }` instead (Tapsmith sets worker-scoped fixtures up once per test file).

---

## API Request Fixture

The `request` fixture provides HTTP request methods for making API calls during tests. Useful for seeding test data, fetching auth tokens, or verifying backend state without going through the UI. Modeled after Playwright's `APIRequestContext`.

### Usage

The `request` fixture is built-in and available in every test alongside `device`:

```typescript
test("shows created item", async ({ device, request }) => {
  // Seed data via API
  await request.post("https://api.example.com/items", {
    data: { name: "Test Item", price: 9.99 },
    headers: { Authorization: "Bearer ..." },
  });

  // Verify it shows in the app
  await device.getByText("Refresh").tap();
  await expect(device.getByText("Test Item")).toBeVisible();
});
```

### `request.get(url, options?)`
### `request.post(url, options?)`
### `request.put(url, options?)`
### `request.patch(url, options?)`
### `request.delete(url, options?)`
### `request.head(url, options?)`

Send an HTTP request. Returns a `TapsmithAPIResponse`. **Does not throw on non-2xx responses** (matching Playwright's behavior) — check `.ok` or `.status` instead.

| Parameter | Type | Description |
|---|---|---|
| `url` | `string` | URL (absolute, or relative to `baseURL` if configured) |
| `options.data` | `unknown` | Request body. Objects are JSON-serialized automatically with `Content-Type: application/json`. |
| `options.headers` | `Record<string, string>` | Per-request headers (override `extraHTTPHeaders`). |
| `options.params` | `Record<string, string> \| URLSearchParams` | Query parameters appended to the URL. |
| `options.form` | `Record<string, string>` | Form-encoded body (sets `Content-Type: application/x-www-form-urlencoded`). |
| `options.timeout` | `number` | Per-request timeout in milliseconds. Without it a request has no timeout of its own. |

### `request.fetch(url, options?)`

Send a request with an explicit method via `options.method`. Defaults to `GET`.

### `TapsmithAPIResponse`

| Property / Method | Type | Description |
|---|---|---|
| `.status` | `number` | HTTP status code |
| `.statusText` | `string` | HTTP status text |
| `.ok` | `boolean` | `true` for 2xx status codes |
| `.url` | `string` | Final response URL |
| `.headers` | `Headers` | Response headers |
| `.json()` | `Promise<unknown>` | Parse body as JSON |
| `.text()` | `Promise<string>` | Body as UTF-8 string |
| `.body()` | `Promise<Buffer>` | Raw body buffer |
| `.dispose()` | `void` | Explicit cleanup |

The response body is eagerly buffered, so `.json()`, `.text()`, and `.body()` can each be called multiple times.

### Configuration

Set `baseURL` and `extraHTTPHeaders` in your config or via `test.use()`:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  baseURL: "https://api.example.com",
  extraHTTPHeaders: {
    Authorization: "Bearer my-token",
  },
});
```

With `baseURL` configured, relative paths are resolved against it:

```typescript
// Resolves to https://api.example.com/users/1
const res = await request.get("/users/1");
```

Per-request headers override `extraHTTPHeaders` when names collide.

### Trace Integration

When the test is being traced (for example with `--trace on`), each `request.*()` call:
- Appears as an action event in the trace viewer's actions panel
- Generates a network entry visible in the Network tab (alongside device network traffic)

This gives full visibility into test-level API calls alongside device interactions.

---

## Configuration

### `defineConfig(overrides?: Partial<TapsmithConfig>): TapsmithConfig`

Create a Tapsmith configuration by merging overrides with defaults. Used in `tapsmith.config.ts`. Throws an error with `code` `TAPSMITH_INVALID_CONFIG` listing every problem when an override is unknown, of the wrong type or outside its allowed values; `loadConfig` reports it with the config file's path.

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  timeout: 15_000,
});
```

See the [Configuration](configuration.md) guide for all options.

### `EmulatorLaunchOptions`

The type of the root config's `emulatorLaunchOptions`: how Tapsmith launches the Android
emulators it boots for `avd`. Mirrors Playwright's `launchOptions`.

| Field      | Type       | Default | Description |
| ---------- | ---------- | ------- | ----------- |
| `headless` | `boolean`  | `false` locally | `true` runs the emulator without a window (software GPU, cold boot). By default it opens a window, keeps the AVD's GPU setting (the host GPU by default) and quick-boots from the AVD's snapshot. Always headless in CI, over SSH, or on Linux with no display. |
| `args`     | `string[]` | `[]`    | Extra `emulator` arguments, after Tapsmith's own. `-avd`, `@name`, `-port`, `-ports` and `-read-only` are refused. |

See [How Tapsmith launches emulators](configuration.md#how-tapsmith-launches-emulators).

### `ReducedMotion`

The type of the root config's `reducedMotion`: `'reduce' | 'no-preference'`, as in Playwright.
`'reduce'` turns the Android animation scales off for the session, or makes UIKit animations ten
times faster on an iOS simulator, and restores the device's own values when it ends;
`'no-preference'` (the default) leaves them alone. Not applied on physical iOS devices. See
[`reducedMotion`](configuration.md#all-options).

### Projects

Projects group test files with shared options and dependency ordering, mirroring Playwright's project concept. Each project can target its own device by overriding device-shaping fields under `use:`. Setup projects run first; dependent projects run after their dependencies complete.

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  projects: [
    // Setup project: runs first
    { name: "setup", testMatch: ["**/auth.setup.ts"] },
    // Default tests: no dependencies, runs in parallel with setup
    { name: "default", testMatch: ["**/*.test.ts"] },
    // Authenticated tests: runs after setup, with restored app state
    {
      name: "authenticated",
      dependencies: ["setup"],
      use: { appState: "./tapsmith-results/auth-state.tar.gz" },
      testMatch: ["**/app-state.test.ts"],
    },
  ],
});
```

**Per-device targeting (Android + iOS):**

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  package: "com.example.app",
  projects: [
    {
      name: "Pixel 6",
      use: {
        platform: "android",
        avd: "Pixel_6_API_34",
        apk: "./android/app-debug.apk",
        launchEmulators: true,
      },
    },
    {
      name: "iPhone 16",
      use: {
        platform: "ios",
        simulator: "iPhone 16",
        app: "./ios/MyApp.app",
      },
    },
  ],
});
```

Each device target with tests gets at least one worker, so these two
projects run in parallel, one worker per device target, even with the
default `workers: 1` (see [Parallel Execution and Sharding](parallel-and-sharding.md)).
To run one of them alone, select it with `--project`. Both `--ui` and
`--watch` honor per-project devices and route file execution to the
correct device.

**`ProjectConfig`**

| Field | Type | Description |
|---|---|---|
| `name` | `string` | Unique project name |
| `testMatch` | `string[]` | Glob patterns for test files (inherits global if unset) |
| `testIgnore` | `string[]` | Glob patterns to exclude from test discovery |
| `dependencies` | `string[]` | Projects that must complete first |
| `use` | `UseOptions` | Per-project option overrides (applied under file-level `test.use()`). Includes the device-shaping fields documented above. |
| `workers` | `number` | Number of parallel workers (devices) for this project. When the global `workers` is unset, it is additive and does not consume from a global budget; when the global `workers` is set (in the config or with `--workers`), the total is fitted to it, though every device target with tests keeps at least one worker. When unset, the project shares the global budget proportionally to file count. |
| `grep` | `RegExp \| RegExp[]` | Per-project grep filter, intersected with the root `grep`. A test must match at least one pattern in this set AND at least one pattern in the root set (when either is configured). |
| `grepInvert` | `RegExp \| RegExp[]` | Per-project grep-invert filter, unioned with the root `grepInvert`. A test that matches any pattern in either set is left out of the run. |

### `loadConfig(dir?: string, configFile?: string, options?: { fresh?: boolean }): Promise<TapsmithConfig>`

With `configFile`, load that file (resolved against `dir`); a missing one rejects with `Config file not found: <path>`. Otherwise, load configuration from the first of `tapsmith.config.ts`, `tapsmith.config.js` and `tapsmith.config.mjs` that exists in `dir` (default: the working directory). Falls back to defaults only if none exists: when the file exists but cannot be imported, the promise rejects with `Failed to load config file <path>: <reason>`, the import error as its `cause`, rather than trying the next candidate. For a syntax error in the config the reason is located: `Failed to load config file <path>:<line>:<column>: <message>` (or `<path>: <file>:<line>:<column>: <message>` when the error is in a file the config imports). When the import failed because the config imports `tapsmith` and the project does not have it, the reason reads ``Tapsmith isn't installed in this project. Run `npm i -D tapsmith`.`` (the command follows the project's package manager; when the config's directory has no `package.json`, it creates one first, as in `npm init -y && npm i -D tapsmith`, and the reason names the parent directory, if any, that the bare install would change instead, to run it there if that directory is the project's root), and the error's `code` is `TAPSMITH_NOT_INSTALLED`. A config that loads but is invalid (no default export, an unknown key, a value of the wrong type or outside its allowed values, at the root, in a project or in a project's `use`) rejects with ``Invalid config file <path>: <problem>`` (one problem per line when there are several) and `code` `TAPSMITH_INVALID_CONFIG`. TypeScript configs load without a TypeScript loader in the calling process. With `fresh: true`, the config and the local files it imports are evaluated again instead of coming from Node's module cache (packages under `node_modules` are not re-run), so a long-lived process can reload a config that changed on disk; UI mode loads this way. It registers a module resolve hook in the calling process on first use, which stays registered. This is used internally by the CLI.

---

## Tracing

The `device.tracing` API provides programmatic control over trace recording.

### `device.tracing.start(options?)`

Start tracing. All subsequent device actions will be recorded.

```typescript
await device.tracing.start();
// or, with options:
// await device.tracing.start({ screenshots: true, snapshots: false });
```

**Options:**
| Option | Type | Default | Description |
|---|---|---|---|
| `screenshots` | `boolean` | `true` | Capture before/after screenshots |
| `snapshots` | `boolean` | `true` | Capture view hierarchy XML |
| `sources` | `boolean` | `true` | Include test source files |
| `title` | `string` | — | Custom title for the trace |

These are the only options. Network capture, device logs and daemon logs are set for the runner's own traces by the config's [`trace`](configuration.md#traceconfig) option (`network`, `deviceLogs`, `daemonLogs`). `start()` throws when tracing has already started, which includes a test the runner is already tracing (its `trace` mode records this attempt, and in UI mode, which traces every run, always): use one or the other.

### `device.tracing.stop(options?)`

Stop tracing and optionally write the trace archive.

```typescript
// Stop and save
await device.tracing.stop({ path: 'traces/my-test.zip' });

// Stop and discard
await device.tracing.stop();
```

Returns the path to the created zip file, or `undefined` if no path was specified.

The archive follows the versioned [trace archive format](trace-format.md). Local paths in it are relative to the project's `rootDir`, or to the working directory when `device.tracing` is used outside the test runner. The archive can be validated against the JSON Schema the package exports as `tapsmith/trace-format.schema.json`.

### `device.tracing.group(name)` / `device.tracing.groupEnd()`

Group actions in the trace viewer for better organization.

```typescript
device.tracing.group('Login flow');
await device.getByText('Username', { exact: true }).tap();
await device.getByText('Username', { exact: true }).type('admin');
await device.getByRole('button', { name: 'Sign In' }).tap();
device.tracing.groupEnd();
```

### `device.tracing.startChunk(options?)` / `device.tracing.stopChunk(options?)`

Start a new trace chunk. Useful for splitting long test runs into multiple trace files. `startChunk()` takes the same options as `start()`. End each chunk with `stopChunk({ path })` before starting the next: called while a chunk, or the runner's own trace of the test (as in every UI-mode run), is still recording, `startChunk()` throws, and that recording is lost.

```typescript
await device.tracing.startChunk();
// ... actions ...
await device.tracing.stopChunk({ path: 'traces/chunk-1.zip' });

await device.tracing.startChunk();
// ... more actions ...
await device.tracing.stopChunk({ path: 'traces/chunk-2.zip' });
```

---

## Reporters

Tapsmith includes a reporter system inspired by Playwright. Reporters receive lifecycle events during a test run and produce output in various formats.

### Configuration

Configure reporters in `tapsmith.config.ts`:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  // One reporter:              reporter: "list",
  // One reporter with options: reporter: ["json", { outputFile: "results.json" }],
  // Several reporters:
  reporter: ["list", ["json", { outputFile: "results.json" }]],
});
```

**Default:** When `reporter` is not set, Tapsmith uses the `list` reporter everywhere, including CI. Set `reporter: 'dot'` explicitly if you prefer the compact one-character-per-test output in CI. The `github` reporter is automatically added when running in GitHub Actions, and the `blob` reporter when the run is sharded (`--shard`).

### Built-in reporters

| Reporter | Description | Default |
| --- | --- | --- |
| `list` | Detailed per-test output with status, name, and duration | All runs |
| `line` | Concise single-line output, overwrites previous line | — |
| `dot` | Minimal output: one character per test (`·` passed, `F` failed, `○` skipped, `±` flaky, `×` failed and will be retried) | — |
| `json` | Structured JSON file with full test data | — |
| `junit` | JUnit XML for CI system ingestion | — |
| `html` | Self-contained interactive HTML report | — |
| `github` | GitHub Actions annotations on failures | Auto in GH Actions |
| `blob` | Serialized data for shard merging | Auto with `--shard` |

### Reporter options

**`json`**

| Option | Type | Default |
| --- | --- | --- |
| `outputFile` | `string` | `"tapsmith-results/results.json"` |

`TAPSMITH_JSON_OUTPUT_FILE`, when set, takes the place of `outputFile`. The file is written at the end of the
run, and its path is printed on stderr (`JSON report written to …`). Unlike Playwright's JSON reporter, which
prints to stdout when no file is configured, Tapsmith's always writes the file.

**`junit`**

| Option | Type | Default |
| --- | --- | --- |
| `outputFile` | `string` | `"tapsmith-results/results.xml"` |
| `includeProjectInTestName` | `boolean` | `true` when the config (or the report) has more than one project, otherwise `false` |

The path is printed on stderr when the file is written (`JUnit report written to …`). As in Playwright's JUnit
reporter, the report has one `<testsuite>` per test file and project:

- The suite's `name`, and each test case's `classname`, is the file's path relative to `rootDir`. The suite's
  `hostname` is the project.
- The test case's `name` is the test's full name, including its `describe` blocks. With several projects it starts
  with `[project] `, so the same test in two projects stays two tests. `includeProjectInTestName` sets this
  explicitly (Playwright's defaults to `false`).
- A `<failure>` has the first line of the error as its `message`, and the whole error, code snippet and stack frames
  from your code as its body.
- Screenshots, traces and videos are listed in `<system-out>` as `[[ATTACHMENT|path]]`, relative to the report.

`merge-reports --reporter junit` names suites and tests the same way.

**`html`**

| Option | Type | Default |
| --- | --- | --- |
| `outputFolder` | `string` | `"tapsmith-report"` |
| `open` | `"always" \| "never" \| "on-failure"` | `"on-failure"` |

The report is never opened when the `CI` environment variable is set, as in Playwright.

Each report replaces the one before it: the files of the previous report are removed from `outputFolder`. Other files
in the folder are kept, including those of reports written by versions of Tapsmith that kept no record of them.

The HTML report is a self-contained page with pass/fail summary, filtering, and per-test durations, with links to each failure's trace and video:

![HTML report with a pass/fail summary, filter chips, and per-test rows including trace and video links for a failed test](images/html-report.png)

**`blob`**

| Option | Type | Default |
| --- | --- | --- |
| `outputDir` | `string` | `"blob-report"` |

The blob reporter empties `outputDir` at the start of every run (before any device launch), as Playwright's does, so each
run leaves exactly one blob (plus its trace and video attachments) and an earlier run's results
can't be merged as though they were this run's. Point `outputDir` at a dedicated directory. If
`outputDir` is, or contains, the project root or the working directory, `tapsmith test` stops
with an error before launching any device. Clearing it would delete the project. A shard that gets no test files still writes an empty blob, so `merge-reports` can tell an
empty shard from a missing one. UI mode writes no blobs and leaves `outputDir` alone. Shards run
at the same time on one machine each need their own `outputDir`, or one run's clearing deletes
another's blob. Playwright behaves the same way.

### Custom reporters

Implement the `TapsmithReporter` interface:

```typescript
import type { TapsmithReporter, TapsmithConfig, FullResult, RunStartInfo, TestResult } from "tapsmith";

class MyReporter implements TapsmithReporter {
  onRunStart(config: TapsmithConfig, fileCount: number, info?: RunStartInfo) {
    // `tapsmith merge-reports` runs no tests, so it has no file count.
    if (!info?.merge) console.log(`Running ${fileCount} test files`);
  }

  onTestEnd(test: TestResult) {
    console.log(`${test.status}: ${test.fullName}`);
  }

  onRunEnd(result: FullResult) {
    console.log(`Done in ${result.duration}ms`);
  }
}

export default MyReporter;
```

Use by path in config:

```typescript
export default defineConfig({
  reporter: [["./my-reporter.ts", {}]],
});
```

A relative path is resolved against `rootDir`, as other paths in the config are, and so is a name such as
`reporters/custom.js` when a file of that name exists there. Any other name is imported as an installed package. The module's default export is a reporter class, constructed with the
reporter's options, or a reporter object. A reporter whose module or constructor throws stops the run with
that error (`tapsmith test` also prints its stack).

### `TapsmithReporter` interface

All types are importable from `"tapsmith"`:

```typescript
import type {
  TapsmithReporter,
  FullResult,
  TapsmithConfig,
  TestResult,
  SuiteResult,
  RunStartInfo,
  TestStartInfo,
} from "tapsmith";
```

```typescript
interface TapsmithReporter {
  onRunStart?(config: TapsmithConfig, fileCount: number, info?: RunStartInfo): void;
  onTestFileStart?(filePath: string): void;
  onTestStart?(fullName: string, filePath?: string, info?: TestStartInfo): void;
  onTestEnd?(test: TestResult): void;
  onTestFileEnd?(filePath: string, results: TestResult[]): void;
  onTestFileRetry?(filePath: string, discardedCount: number): void;
  onRunEnd?(result: FullResult): Promise<void> | void;
  onError?(error: Error): void;
}

interface RunStartInfo {
  // True when `tapsmith merge-reports` is replaying shards' blob reports:
  // no tests run, and `fileCount` is 0.
  merge?: boolean;
}

interface TestStartInfo {
  workerIndex?: number; // the worker running the test, set in parallel mode
  project?: string; // the test's project, when the config has projects
}
```

### `TestResult`

```typescript
interface TestResult {
  name: string;
  fullName: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number; // for the first test of a scope, includes the scope's setup (see setupMs)
  setupMs?: number; // scope setup (app reset, beforeAll hooks) counted in this first test's durationMs, as Playwright counts fixture setup
  error?: Error;
  firstAttemptError?: Error; // on a flaky (passed-on-retry) result: the first failed attempt's error
  failedAttemptArtifacts?: { screenshot?: boolean; trace?: boolean; video?: boolean }; // which linked artifacts came from the failed attempt
  screenshotPath?: string;
  tracePath?: string; // path to the trace archive (.zip) when tracing is enabled
  videoPath?: string; // path to the recorded MP4 when `video` is enabled and retained
  workerIndex?: number; // set in parallel mode — index of the worker that ran this test
  project?: string; // the project this test ran in, when the config has projects
  retry?: number; // zero-based attempt number this result was recorded on (omitted for a first-attempt pass)
  filePath?: string; // path to the test file this result belongs to
  warnings?: string[]; // things that did not fail the test but a reader should know, e.g. the app's own ANR dialog the preflight closed, or one Tapsmith waited out during the test, or a failed test's tap that may only have closed the keyboard
  fileLevelFailure?: boolean; // the result stands for a whole file that failed to load, not a test in it
}
```

A test file that fails to load — a missing module, an error thrown while it is
imported or inside a `describe()` callback — reports a single failed result in
place of its tests: `name` and `fullName` are `"<file name> — failed to load"` (e.g. `"login.test.ts — failed to load"`),
`fileLevelFailure` is `true`, `filePath` names the file, and `error` is the load
error. Its stack starts at the offending line for a missing import, or for a syntax error in the test
file or a TypeScript module it imports, so reporters show a code frame there. Node gives no location for
a syntax error in an imported JavaScript module, so that error is reported without one. None of the
file's tests run. `tapsmith test` (sequentially or with `--workers`) loads every file it is about to
run before it starts the daemon or touches a device, as Playwright does before it launches a browser:
when any file fails to load, it reports these results to every reporter, prints
`No tests ran: <n> test file(s) failed to load.`, and exits with code 1 without running any test. UI
mode, watch mode and the MCP server's `run_tests` keep running the other files, since they wait for
the edit that fixes the broken one.

The first test to run in a file (or in a `describe` with its own app reset or `beforeAll`
hooks) counts that setup in `durationMs`, and `setupMs` says how much of it was setup. The `list`
reporter shows it on the test's line, e.g. `(8.5s, incl. 8.0s setup)`.

When a `beforeEach` or `beforeAll` hook throws, the error reported for the test names the hook:
`"beforeEach" hook at login.test.ts:12 failed: <the hook's error>`.

For a **flaky** test (failed, then passed on retry) the final result links the
**first failed attempt's** trace, screenshot, and video — the failure is what
needs debugging, and shipping pipelines (blob reports, CI artifacts) only pack
linked files. The failed attempt's error is kept in `firstAttemptError`, and
console reporters print it in the flaky section of the run summary. When the
failed attempt has no artifact of a given kind (e.g. `trace: "on-first-retry"`
records nothing on the first attempt), the passing retry's artifact is linked
instead.

### `SuiteResult`

```typescript
interface SuiteResult {
  name: string;
  durationMs: number;
  tests: TestResult[];
  suites: SuiteResult[]; // nested describe() blocks
}
```

### `FullResult`

```typescript
interface FullResult {
  status: "passed" | "failed";
  duration: number; // total wall-clock time in milliseconds (including setup)
  setupDuration?: number; // time spent on device provisioning, APK install, agent startup
  tests: TestResult[]; // flattened list of all test results
  suites: SuiteResult[]; // hierarchical suite tree (one per test file)
}
```

When `setupDuration` is present, console reporters show a timing breakdown:

```
Summary: 12 passed | 45.2s (setup 30.1s, tests 15.1s)
```

---

## CLI

Every command takes only its own flags, and answers `--help` (or `-h`) by printing them without running:
`tapsmith test --help`, `tapsmith help test`. `tapsmith --help` lists the commands. A flag that belongs
to another command is refused (`tapsmith show-trace t.zip --force-install` is an error).

Value flags take their value either way — `--workers 4` or `--workers=4`, `-j 4` or `-j4` or `-j=4`. A value
flag followed by another flag is an error, not a value: `tapsmith test --device --workers 2` fails with
`option '-d, --device <serial>' argument missing`, instead of targeting a device called `--workers`. For a
value that really starts with `-`, use the `=` form: `--grep=-slow`.

A Playwright flag `tapsmith test` does not have (`--timeout`, `--output`, `--repeat-each`, …) is an unknown option,
and the error says what to do instead.

An empty value (`--device "$SERIAL"` with an empty variable) means the flag was not given for `--device`,
`--trace`, `--video`, `--grep`, `--grep-invert` and `--reporter`: the run falls back to automatic device
selection or the config's setting. An empty `-c` / `--config` is an error rather than a silent fallback to `tapsmith.config.*`, which
could run a different config than the one meant.

A usage error (unknown command or flag, missing or invalid value) prints one line naming the problem and the
command's `--help`, and exits with code 1. An unknown command suggests the nearest one
(`unknown command 'tset'` / `Did you mean test?`), even when `--help` is also given. Commands with a `--json`
mode (`init`, `verify`, `doctor`, `list-devices`, `telemetry`, `ios setup-device`) report usage errors under
`--json` as the [JSON error envelope](#json-output---json) on stdout, with `code` `BAD_ARGS`, or for `init`
`UNKNOWN_FLAG` / `MISSING_FLAG_VALUE` like its other errors. `mcp-server` keeps stdout for the protocol and
reports usage errors on stderr.

### JSON output (`--json`)

`init`, `verify`, `doctor`, `list-devices`, `telemetry` and `ios setup-device` take `--json`, for scripts and
AI agents. The shapes below are a contract for scripts to rely on: new keys may be added, but renaming or
removing one, or changing what it means, is a breaking change.

- **stdout holds exactly one JSON document**, and nothing else from Tapsmith: no banner, no progress, no
  ANSI codes. Two things are outside that promise: `--help` still prints help, and code in your config file
  that writes to stdout (a top-level `console.log`) still lands there, since `doctor`, `verify` and `telemetry`
  load the config. A command killed by a signal (Ctrl-C, a CI cancel) may print nothing. `verify` does not
  handle interrupts reliably yet: depending on which processes the signal reaches and when, an interrupted
  run reports `RUN_FAILED` (exit 1), exits 130 with no output, or runs to completion.
- **When the command could not do its job**, the document is the error envelope and the exit code is 1:

  ```json
  { "error": { "code": "DAEMON_NOT_FOUND", "message": "…", "fix": "…" } }
  ```

  `code` is a stable `SCREAMING_SNAKE` identifier (table below), `message` a description for a person (it can
  span lines: `verify`'s `RUN_FAILED` includes the end of the run's stderr), `fix` what to do about it, and
  `candidates` (init only) the choices that made it undecidable.
- **Otherwise** the document is the command's result, which never has a top-level `error` key — so
  `"error" in result` tells the two apart. A result can still mean failure: `doctor` with a failing check and
  `verify` with a failing test exit 1 and print their result with `"ok": false`.
- **Optional keys are left out** when they have no value, never set to `null` (except `telemetry`'s
  `configPath`, which is `null` when no config was loaded: none was found, or it failed to load, which
  `configConsulted: false` tells apart).

| Command | Error codes |
|---|---|
| every command above | `BAD_ARGS` (a usage error), `UNEXPECTED_ERROR` (a bug or an environment failure the command did not anticipate; `init` and `verify` included), `UNSUPPORTED_NODE` (Node.js is older than 22; nothing else runs) |
| `init` | `UNKNOWN_FLAG`, `MISSING_FLAG_VALUE`, `INVALID_PLATFORM`, `INVALID_DEVICE_TYPE`, `CONFLICTING_FLAGS` (`--device` with `--avd` or `--device-type`, or `--agents-md-only` with another setup flag), `DEVICE_NOT_FOUND` (`--device` names a serial `adb devices` doesn't list), `DEVICE_UNUSABLE` (adb lists it as unauthorized, offline, …: the fix for that state), `ADB_NOT_FOUND` (`--device` with no adb on PATH or in an Android SDK), `DEVICE_NEEDS_ANDROID` (`--device` in a setup without Android), `NO_PLATFORM`, `NO_APK`, `AMBIGUOUS_APK`, `NO_PACKAGE`, `NO_IOS_APP`, `AMBIGUOUS_IOS_APP`, `NO_BUNDLE_ID`, `IOS_REQUIRES_MACOS`, `IOS_PHYSICAL_INTERACTIVE_ONLY`, `CONFIG_EXISTS`, `AGENTS_MD_MARKERS` (`--agents-md-only`: the Tapsmith markers in `AGENTS.md` are stray or repeated), `WRITE_FAILED` (a file init writes cannot be written: names it and any files already written), `NON_INTERACTIVE_TTY` (no terminal and no `--yes`), `JSON_REQUIRES_YES` (`--json` in a terminal without `--yes` or a setup flag: the wizard has no JSON output) |
| `verify` | `YARN_PNP_UNSUPPORTED` (the project is a Yarn Plug'n'Play install, where Tapsmith can't run tests; the fix is `nodeLinker: node-modules`), `NO_CONFIG`, `CONFIG_ERROR`, `RUN_FAILED`, `PARSE_FAILED`, `NO_TESTS_RAN` (the run executed no test: the file has none, every one was skipped, or a `grep` / `grepInvert` filtered them all out; a flaky test that passed on retry counts as having run; also a `--project` selecting a project with no test files, which starts no run) |
| `doctor` | none of its own: a check that cannot run is reported in the result, usually as a `warn` (`Could not check …`) |
| `list-devices` | `DAEMON_NOT_FOUND`, `DAEMON_START_FAILED`, `LIST_DEVICES_FAILED` |
| `telemetry` | `TELEMETRY_WRITE_FAILED` (`enable` / `disable` could not write `~/.tapsmith/telemetry.json`) |
| `ios setup-device` | `UNSUPPORTED_PLATFORM` (not macOS) |

The results:

- **`init --yes --json`**: `{ configPath, filesCreated, warnings, nextSteps }` — the config file written, every
  file created (including `.gitignore` when init added entries to it, `tsconfig.json` when it wrote one, and in a pnpm project the `pnpm-workspace.yaml` it created or added `allowBuilds` entries to, relative to the directory init ran in, so `../../pnpm-workspace.yaml` from a workspace package), warnings (strings) and next steps (strings). When the project cannot resolve `tapsmith`, which the
  config and example test import, the first next step is the install command for its package manager (`--yes` never
  runs it) and a warning says so. Run by a coding agent, `nextSteps` puts that agent's plugin install, which asks the agent to tell
  the user to run it, and the docs page to read next right after it.
- **`init --agents-md-only --json`**: the same keys. `filesCreated` is `["AGENTS.md"]`, or empty when the section was already
  up to date, and `configPath` is the existing config, left out when the project has none.
- **`verify --json`**: `{ ok, passed, failed, skipped, duration, failures, testFile }` — counts, `duration` in
  milliseconds, `failures` as `{ fullName, project?, error, screenshotPath? }`, and the test file run, relative to the
  config's `rootDir`.
- **`doctor --json`**: `{ ok, checks, inventory }` — `ok` is false when any check has `status` `fail`;
  `checks` are health checks (below); `inventory` is `{ avds, simulators, connectedDevices }`: AVD names,
  simulators as `{ name, udid, state, runtime }` (`runtime` like `iOS 26.5`), and connected Android devices as `{ serial, state }`.
- **`ios setup-device --json`**: `{ ok, checks, devices, notConnected }` — `ok` is the same verdict as the exit code;
  `checks` are health checks (below), ending with `device-connected`, which fails when no device is connected or
  a connected device is unpaired or has Developer Mode off, so `ok` is false exactly when some check fails; `devices` are the
  physical devices `xcrun devicectl` can reach now, as `{ udid, name, osVersion, paired, developerMode, transport, fix? }`, where `osVersion`
  is empty when devicectl does not report it, `developerMode` is `enabled`, `disabled` or `unknown`,
  `transport` is `wired`, `localNetwork` or `unknown`, and `fix` is set on a device that is
  unpaired or has Developer Mode `disabled` (one line per problem). `developerMode` and `transport` pass through what devicectl reports, so treat a value not listed
  here as unknown. `notConnected` lists, as `{ udid, name }`, the devices devicectl only remembers (unplugged,
  out of Wi-Fi range, or paired with another Mac); they never affect `ok`, and `list-devices` leaves them out.
- **`list-devices --json`**: `{ devices }`, each `{ ready, platform, serial, name, osLabel, blockers, inUseBy }` —
  `platform` is `android`, `android-emu`, `ios-sim` or `ios-device`; `osLabel` is like `iOS 18.1` or empty
  when unknown; `blockers` are the fixes that would make it ready, empty when `ready`. `inUseBy` is the
  other running Tapsmith session that has claimed the device (see
  [Several sessions on one machine](parallel-and-sharding.md#several-sessions-on-one-machine)), as
  `{ command, pid, project, since, daemonAddress }`, or `null` when none has; `ready` does not take it into account.
  `command` is like `tapsmith test --ui` or `tapsmith mcp-server`, `pid` is that session's root process, `project` the
  directory it was started in, `since` the ISO time it claimed the device, and `daemonAddress` the daemon it drives the
  device through, or `null` when unknown.
- **`telemetry --json`** (every action): `{ enabled, reason?, debug, stateFile, anonymousId?, endpoint,
  configPath, configConsulted, docs }` — `reason` is `env`, `config` or `machine` when disabled; see
  [Telemetry](telemetry.md).

A health check is `{ id, status, label, detail?, fix? }`. `id` is stable — match on it, not on `label`, which
can hold values (`Node.js 22.12.0`) and whose wording may change. `status` is `pass`, `warn` (not blocking) or
`fail`. `detail` is extra context (a path, where something was found, device names), which `doctor`'s text
output prints dimmed after the label; `fix` says how to resolve a `warn` or `fail` and may span several lines. `doctor`'s ids include `node`, `node-arch`, `yarn-pnp`, `daemon`, `config`, `agents-md`, `config-load`, `config-platform`, `app-id`, `no-platform`, `adb`, `android-home`,
`android-devices`, `android-agent`, `app-apk`, `app-build`, `android-emulator`, `avd-images`, `xcode`, `simctl`, `simulator`, `ios-app`, `ios-sim-agent`, `ios-springboard-crashes`, `mitm-ca`,
`mitmproxy`, `network-extension` and `system-proxy`, each only where it applies; `ios setup-device`'s are
`xcode-clt`, `devicectl`, `iproxy`, `signing`, `sudo-ddi-mount`, `ios-agent-runner`, `profile-expiry` and
`device-connected`.

### `tapsmith test [files...]`

Run test files. If no files are specified, discovers tests using the `testMatch` patterns from your config.

```bash
npx tapsmith test
npx tapsmith test tests/login.tapsmith.ts tests/signup.tapsmith.ts
npx tapsmith test tests/auth                  # every test file under a directory
npx tapsmith test 'tests/auth/*.tapsmith.ts'  # a glob (quote it so the shell leaves it alone)
npx tapsmith test login checkout              # files whose path matches "login" or "checkout"
```

As in Playwright, each argument is one of:

- **a file** (relative to `rootDir` or the working directory, or absolute): run as named, even if `testMatch` would not discover it — except in a config with `projects`, where a file runs under the projects whose `testMatch` covers it, so one that no (selected) project covers is reported and not run;
- **a directory**: the test files under it;
- **a glob**: the test files it matches (a glob that matches none is read as the regular expression below instead, with a note saying so — `*`, `?`, `[]` and `{}` are regex syntax too);
- **anything else**: a case-insensitive regular expression matched against each test file's path relative to `rootDir` (`/pattern/flags` sets the flags; an invalid expression is matched as plain text).

Directories, globs and filters select from the files `testMatch` discovers, so they never pick up a helper module. With `projects`, a project that another project in the run depends on (a setup project) runs whole, as in Playwright, even when an argument also matched some of its files; an argument that selects only setup files, with nothing depending on them in the run, runs just those files. An argument that matches nothing prints a warning; if nothing is selected at all, the run fails with `No tests found` — before it starts the daemon or touches a device.

### `tapsmith test --device <serial>` / `tapsmith test -d <serial>`

Target a specific device by its ADB serial number (or simulator UDID). This is
mainly useful for single-device debugging or reproducing an issue on one known
device.

The flag takes precedence over the config: it replaces root `device`, every project's `use.device`, and the primary member's pin in a `devices` group (projects of the other platform keep their own pins). On Android, a serial adb does not list fails the run with a "not connected" error rather than running on the config's device. On iOS, a UDID that no simulator or device on this Mac knows is refused (when the Mac's simulator and device listings both answer) before any device work, and so is a serial whose platform no selected project targets.

```bash
npx tapsmith test --device emulator-5554
```

A pinned device hosts exactly one worker, in every mode — sequential, parallel,
watch and UI. `--device` combined with a `--workers N` the run cannot use is
refused: both are on the command line and ask for different runs. In a
single-platform config that is any N > 1 the run could otherwise use (more
than one file in a wave — `--device X --workers 2 one.tapsmith.ts` just runs on X);
in a config whose projects span
Android and iOS, `--device` (like a root `device` in the config) pins only the
projects of that device's platform, and the other platform's projects may use
the remaining workers — unless the device is pinned by several projects of its
platform (two apps, say), in which case the whole run uses one worker and runs
them one after another (UI and watch mode refuse that: they keep a worker per
target alive). Any other worker count — a `workers` value in the config,
or `--workers N` with a `device` pinned in the config or by `use.devices`
members — is capped to one for that device target, with a note saying so. For multi-worker
emulator runs, use config-based provisioning with `workers`, `launchEmulators`,
and `avd` instead.

### `tapsmith test --workers <n>` / `tapsmith test -j <n>`

Run tests in parallel across `n` devices. Each worker gets its own device/emulator and daemon instance. Tests are distributed via a work-stealing queue for natural load balancing.

```bash
npx tapsmith test --workers 4
npx tapsmith test -j 2
```

Overrides the `workers` config option. Requires enough connected devices or `launchEmulators: true` with an `avd` configured. In parallel mode, each test result includes a `workerIndex` field and console reporters show `[worker N]` tags.

### `tapsmith test --shard=x/y` / `tapsmith test --shard x/y`

Split the test suite deterministically across `y` machines, running only shard `x`. Each project's files are split on their own, by position in that project's sorted file list (`file_index % total === current - 1`), so every machine gets the same split whatever order the files are named in. A project another project depends on (a setup project) is not split: it runs whole on every shard that has files from one of its dependents, and is skipped on a shard that has none.

```bash
# In a CI matrix with 4 jobs:
npx tapsmith test --shard=1/4
npx tapsmith test --shard=2/4
npx tapsmith test --shard=3/4
npx tapsmith test --shard=4/4
```

When sharding is active, the `blob` reporter is automatically added so results can be merged later with `tapsmith merge-reports`.

### `tapsmith test --grep <pattern>` / `tapsmith test -g <pattern>`

Run only the tests whose fullName (`describe > test`) matches the given regular expression. Mirrors Playwright's `--grep`. The tests it filters out are left out of the run entirely: they are not listed, and not counted as skipped.

```bash
npx tapsmith test --grep checkout            # Only tests with "checkout" in their fullName
npx tapsmith test -g "^login > "             # Only tests inside the top-level "login" describe
npx tapsmith test --grep "@smoke|@critical"  # Run smoke + critical tests by tag-style suffixes
```

The pattern is compiled as a JavaScript `RegExp`. Combine with `--grep-invert` to further narrow the selection.

If a `--grep` / `--grep-invert` filter selects zero tests (e.g. a typo'd pattern), the run fails with `No tests found` and lists the tests there are, rather than reporting a green "0 tests" success. Like Playwright, Tapsmith reads the test names first, so this happens before it starts the daemon or touches a device (a file that fails to load is reported instead, as above). Watch and UI mode skip this check: an edit can add the test the pattern is waiting for. UI mode lists only the tests the filter selects, so a pattern that selects none leaves its test tree empty.

The same filter can be set in `tapsmith.config.ts`:

```ts
export default defineConfig({
  grep: /checkout/,                  // single pattern
})

// Or match any of several patterns:
export default defineConfig({
  grep: [/login/, /signup/],         // any pattern matches
})
```

Per-project filters are intersected with the root filter (a test must match both):

```ts
export default defineConfig({
  grep: /smoke/,
  projects: [
    { name: 'android', grep: /android/ }, // runs tests matching BOTH /smoke/ and /android/
  ],
})
```

### `tapsmith test --grep-invert <pattern>`

Leave out the tests whose fullName matches the given regular expression: like `--grep`'s non-matches, they are not listed or counted as skipped. Mirrors Playwright's `--grep-invert`.

```bash
npx tapsmith test --grep-invert slow          # Run everything except "slow" tests
npx tapsmith test -g checkout --grep-invert wip  # Checkout tests, excluding work-in-progress
```

Also configurable in `tapsmith.config.ts` as `grepInvert: RegExp | RegExp[]`, with per-project entries unioned with the root entry.

### `tapsmith test --retries <n>`

Retry each failed test up to `n` times; `0` turns retries off. As with Playwright's `--retries`, it overrides `retries` in the config and in every project's `use`, and a test file's own `retries` (`test.describe.configure()`, `test.use()`) overrides the flag.

```bash
npx tapsmith test --retries 2
```

### `tapsmith test --max-failures <n>` / `tapsmith test -x`

Stop the run once `n` tests have failed (a test that will be retried has not failed yet). `-x` is `--max-failures=1`, and `--max-failures=0` means no limit. Overrides `maxFailures` in the config.

```bash
npx tapsmith test -x                 # Stop at the first failure
npx tapsmith test --max-failures=10
```

The tests not started yet do not run: they are missing from the reports, and a `Testing stopped early after n maximum allowed failures.` line says so. `afterEach` and `afterAll` hooks still run. Two differences from Playwright: with several workers, a test that is already running on another one finishes first (Playwright interrupts it), so the run can end with more than `n` failures; and a failed `beforeAll` hook counts once for each test of its scope, since Tapsmith reports each of them as failed.

UI mode, watch mode and MCP runs ignore `maxFailures`; `--max-failures` and `-x` with `--ui` or `--watch` are refused.

### `tapsmith test --last-failed`

Run only the tests that failed in the last `tapsmith test` run of this project.

```bash
npx tapsmith test                # 3 of 200 tests fail
npx tapsmith test --last-failed  # runs those 3
```

As in Playwright, every run records what it failed in `<outputDir>/.last-run.json`, replacing the record of the run before it, so a `--grep` run or a `--last-failed` run narrows what the next one re-runs. [Clearing earlier output](configuration.md#output-of-earlier-runs) keeps the record. A run that is interrupted, or that a file which fails to load stops, leaves the record as it was.

- The other filters (files, `--grep`, `--project`) apply as well, and a [setup project](#projects) a failed test needs runs whole. If only a setup project's own tests failed, those run.
- With `--shard`, each shard re-runs the failures among its own files.
- A failure that stood for a whole file (its device could not start, say) re-runs the whole file.
- With no record, every test runs, with a note. If nothing failed in the last run, or the other filters leave none of the failures, the run fails with `No tests found` (a shard exits 0).

`--last-failed` cannot be combined with `--ui` or `--watch`.

### `tapsmith test --list`

Print the tests a run would run, without running them. No daemon or device is needed, and nothing in `outputDir` changes. The files, `--grep`, `--project`, `--shard` and `--last-failed` filters apply.

```bash
npx tapsmith test --list
# Listing tests:
#   [android] › tests/login.tapsmith.ts:5:3 › login > signs in
#   [android] › tests/login.tapsmith.ts:9:3 › login > rejects a wrong password
# Total: 2 tests in 1 file
```

Each line ends with the test's full name, as `--grep` matches it. As in Playwright, skipped tests are listed, and a `.only` does not narrow the list. A file that fails to load is reported, and the command exits 1. Unlike Playwright's, the listing is always plain text: no reporter runs, and `--list` with a `--reporter` other than `list`, `line` or `dot` is refused. It cannot be combined with `--ui` or `--watch` either.

### `tapsmith test --project <name>`

Run only the named [project](#projects) from your config. Repeat the flag to run
several. Mirrors Playwright's `--project`. Any [dependencies](#projects) of the
selected projects run automatically, so setup projects are never skipped.

```bash
npx tapsmith test --project android              # Only the "android" project (+ its deps)
npx tapsmith test --project android --project ios # Both platforms
```

The flag requires a `projects` array in your config. An unknown name fails the
run with the list of available projects. Combine with file arguments to further
narrow a project to specific test files:

```bash
npx tapsmith test --project android tests/login.tapsmith.ts
```

### `tapsmith test --watch` / `tapsmith test -w`

Watch test files for changes and re-run them automatically. The daemon, device, and agent are kept alive across re-runs, so a re-run pays only the app reset and the tests themselves, not a cold run's setup ([Watch mode](watch-mode.md) says what each reset costs).

```bash
npx tapsmith test --watch
npx tapsmith test -w tests/login.tapsmith.ts   # Watch a specific file
```

See [Watch Mode](watch-mode.md) for details.

### `tapsmith test --ui`

Open the interactive UI mode in the browser. Provides a web-based test runner with a test tree, click-to-run, live progress, and an MCP endpoint for AI agent integration.

```bash
npx tapsmith test --ui
npx tapsmith test --ui --ui-port 8080   # Use a specific port
```

See [UI Mode](ui-mode.md) for details. A `--ui-port` another process already holds fails the run (exit 1) before any device work starts.

### `tapsmith test --config <path>` / `tapsmith test -c <path>`

Use a specific config file instead of the default `tapsmith.config.ts`:

```bash
npx tapsmith test -c tapsmith.config.ci.ts
npx tapsmith test --config=./configs/ios.config.mjs
```

### `tapsmith test --force-install`

Reinstall the app under test (APK or `.app`) on every device the run sets up, even when the installed build already matches. Applies in every mode: the sequential run, each `--workers` worker, and the workers watch and UI mode start (a UI worker respawned mid-session does not reinstall). The Tapsmith agent is not reinstalled by this flag: its APKs are compared the same way and reinstalled unless the device's copy is known to match (one whose hash the device can't report is reinstalled), and [`TAPSMITH_FORCE_AGENT_INSTALL`](environment-variables.md) forces them to be reinstalled every time. Useful when the app's installed state has drifted outside Tapsmith — a rebuilt APK, or a rebuilt `.app` on a simulator, is already detected and reinstalled without it (on a simulator the whole installed bundle is compared with the built one, so a Debug rebuild that changes only `<App>.debug.dylib` is reinstalled too). On a physical iOS device an installed app is kept whatever its build, so pass this flag after rebuilding. Sessions that outlive one run — [UI mode](ui-mode.md#rebuilt-apps-are-reinstalled), [watch mode](watch-mode.md) and `tapsmith mcp-server` — repeat that check before each run on every device but a physical iPhone, and reinstall a build that changed since the session started (this needs `package` in the config, which names the app to compare: without it nothing is re-checked).

```bash
npx tapsmith test --force-install
```

Without this flag, Tapsmith skips the install step when the installed build matches the one you built (on a physical iOS device, when the app is installed at all). On iOS the installed app is found by its bundle ID, so without `package` set Tapsmith cannot see it and installs the app every run.

### `tapsmith test --reporter <names>`

Use these reporters for this run instead of the config's `reporter`, comma-separated as in Playwright: built-in ones
(`list`, `line`, `dot`, `json`, `junit`, `html`, `github` or `blob`), or the path or package name of a
custom reporter module (see Custom reporters, under Reporters). Repeating the flag adds to the list:
`--reporter list --reporter junit` is the same as `--reporter list,junit`. For reporter options, set
[`reporter`](configuration.md#reporterconfig) in the config.

```bash
npx tapsmith test --reporter dot
npx tapsmith test --reporter list,junit
npx tapsmith test --reporter json     # writes tapsmith-results/results.json
```

A name that is not a built-in reporter, a file or an installed package stops the run before any device is
launched, listing the built-in reporters (and the one a misspelling probably meant). The same check applies to
names in the config.

### `tapsmith init [options]`

Set up a project. With no options, in a terminal, it runs the interactive wizard, which detects your environment (ADB, Xcode, simulators, emulators), walks you through platform and app configuration, and writes the files below. The flags further down run it non-interactively instead.

**What it writes**

- **`tapsmith.config.ts`**, with `testMatch: ['**/*.tapsmith.ts']`. Jest and Vitest don't run that suffix by default (outside a `__tests__` folder, where Jest runs every file), so the project's own unit-test run doesn't pick up Tapsmith tests and Tapsmith doesn't pick up its unit tests. When the project already has Tapsmith tests named `*.test.ts` or `*.spec.ts` (from an older init, say), init warns that the new config won't run them.
- **An example test**, `tests/example.tapsmith.ts`. When the project has a Playwright config, init notes that the example sits beside Playwright's tests, and that neither runner picks up the other's files.
- **An `AGENTS.md` section** for coding agents. Its paths to the docs point at the Tapsmith the project resolves, so in a workspace that hoists it (`npm i -D tapsmith -w e2e`) they lead to the root's `node_modules/tapsmith/docs/`. That holds when Tapsmith is installed before init or by the wizard's install offer. If you install it yourself afterwards, run `npx tapsmith init --agents-md-only` to correct the section's `docs` paths; it leaves the config alone.
- **A minimal `tsconfig.json`**, when the project has no `tsconfig.json` or `jsconfig.json`. It includes `tapsmith.config.ts`, `tests/` and every `*.tapsmith.ts` file, which the [ESLint plugin](locators.md#eslint-plugin)'s type-aware rules need. One it cannot write is a warning.
- **`.gitignore` entries** for `tapsmith-results/` (traces, screenshots, JSON and JUnit results), `tapsmith-report/` (the HTML report) and `node_modules/` (which a native iOS or Android project's `.gitignore` lacks), creating the file if there is none and skipping any entry git already ignores. A `.gitignore` it cannot update is a warning, not an error.
- **`allowBuilds` entries in `pnpm-workspace.yaml`**, in a pnpm project: `esbuild: false` and `protobufjs: false`, so that pnpm 11 and later stop exiting 1 over those dependencies' build scripts, which Tapsmith doesn't need (see [Package manager notes](getting-started.md#pnpm-err_pnpm_ignored_builds)). It edits the `pnpm-workspace.yaml` pnpm reads for the project (in a monorepo, the workspace root's; otherwise the one beside the project's `package.json`), keeping its comments and settings, replaces the `set this to true or false` placeholders pnpm writes, and leaves alone a package the project has already set to `true` or `false` there (or `dangerouslyAllowAllBuilds: true`). It does this only for pnpm 11 and later, which fail the install: pnpm 10 just warns (and still reads its `onlyBuiltDependencies`-style lists, which an `allowBuilds` entry would override), and pnpm 9 rejects a new `pnpm-workspace.yaml` without `packages`. In the wizard this comes before the install offer, so that install exits 0. A file it cannot parse or write is a warning, not an error.

Before writing anything it checks it can write every file (and, before its setup questions or the iOS agent build, that it can write to the project directory). It writes the config last, replacing any existing one only once the new one is complete. A file it cannot write stops init with exit code 1 and `WRITE_FAILED`, naming the file and anything already written, in the wizard as with `--yes`. Ctrl-C or Esc at a wizard question stops it with "Setup cancelled." and exit code 130, before it has written anything (at the install offer, which comes after the files are written, the message says so and gives the install command).

**The wizard's questions**

- **Builds.** It offers the app builds it finds in the project: any Gradle module's `build/outputs/apk/`, and any `*-iphonesimulator/` or `*-iphoneos/` products folder, searched in `android/` and `ios/` in a React Native project and from the root in a native one. In a Flutter app (a `pubspec.yaml` with a `flutter:` section) it looks first where `flutter build` writes, `build/app/outputs/flutter-apk/` and `build/ios/iphonesimulator/` (or `build/ios/iphoneos/`). With no build of the kind asked for (simulator or device) in the project, it offers this project's builds in Xcode's default DerivedData, marked as this Mac's only. A typed path must exist.
- **Platform.** The question defaults to one that can run here (Android needs ADB; iOS needs Xcode and a simulator), narrowed by the project's layout as `--platform` infers it below, and hints the ones that can't (`ADB not found` when neither PATH nor an Android SDK has adb; an SDK's adb counts, since Tapsmith uses it). The one platform that has a build is the default even when its toolchain hint shows (an APK built, adb off PATH).
- **Skipping.** Every build, package and bundle ID question can be skipped: Enter at an empty one, or **Skip for now** where it offers a build or ID it found (a known ID is offered first, not typed in for you). With two platforms, one skipped entirely is left out of the config. Otherwise the config gets commented-out placeholders for what was skipped, and a next step names them. The same rule leaves out an iOS simulator or physical-device target set up with nothing beside one that is.
- **Android devices.** It offers each running emulator first, selected (one another Tapsmith session is using is left out), then another emulator, whose AVD list marks the running ones, physical devices, or both.
- **iOS simulators.** It offers every iOS simulator, with a booted one selected unless it has a custom name. Stock names such as `iPhone 16` come first, since a renamed simulator exists only on your Mac.
- **iOS physical devices.** It runs a code-signing preflight, offers to build the device agent, and asks for your device-signed (`iphoneos`) `.app`. Choosing simulators and physical devices writes two projects, `ios` and `ios-device`, so `--project ios-device` runs on the device alone ([Running simulator and device together](ios-physical-devices.md#running-simulator-and-device-together)).
- **Network capture.** Saying yes writes `trace: { mode: 'retain-on-failure' }` and lists the per-platform setup still to do. Mocking with [`device.route()`](network.md#prerequisites) needs no trace and no config either way, though it runs on the same proxy, so the platform setup still applies.
- **iOS simulator agent.** With no simulator agent build found, it offers to build one now (about 30 seconds).
- **Example test and `AGENTS.md`.** Each is optional. The example test checks only that the app from your config is in the foreground, so it passes whatever the app shows; add assertions on your app's first screen as your first real test.
- **Workers.** It does not ask about them; see [Parallel Execution](parallel-and-sharding.md) to add them.

The AVD and simulator defaults in the flag table below apply to the wizard's pre-selection too.

**Next steps and installing Tapsmith**

- The next steps start with `npx tapsmith verify` (after an install, when Tapsmith is not installed). Next steps and hints use the project's package manager to run Tapsmith (`pnpm exec tapsmith`, `yarn tapsmith` with Yarn 2 or later, `bunx tapsmith`, else `npx tapsmith`).
- They include the install of the Tapsmith plugin for the coding agent running `init` (Claude Code, Codex or Cursor, from its environment), and no other. `--yes` run by an agent lists it ahead of `verify`, unless that agent already has the plugin (Claude Code: `tapsmith@…` in its `plugins/installed_plugins.json`, under `CLAUDE_CONFIG_DIR` or `~/.claude`), when the step is left out; otherwise it comes after the test command. Run by a person, they list it for each agent whose project files (`.claude/`, `CLAUDE.md`, `.codex/`, `.cursor/`, `.cursorrules`) are in the project folder or a folder above it, up to the git root. Only when none is found does a command on PATH (`claude`, `codex`, `cursor`) count. With no agent found, `--yes` lists registering the MCP server by hand instead. With `--json`, or run by an agent, `--yes` also names the installed `docs/agents.md` as the page to read next.
- The network capture summary checks mitmproxy as `doctor` does and lists only the iOS simulator step still missing.
- Run outside a project that has Tapsmith installed (`npx tapsmith init` before `npm i -D tapsmith`, or a global install), it offers to install it with the project's package manager, since the files it writes import `tapsmith`. Declined, it prints the command as the first next step.
- In a directory without a `package.json` it does not offer the install, since a bare `npm i -D tapsmith` would install into the nearest parent directory that has one (a monorepo root, say). It warns, naming that directory (run the install there if it is the project's root), and the next step creates the `package.json` first (`npm init -y && npm i -D tapsmith`, or the package manager's equivalent). `doctor`, `verify` and the config-load error give the same command.
- An install that exits non-zero but leaves `tapsmith` importable counts as done: pnpm 11 and later exit 1 over the dependency build scripts they skipped. When init could not record `allowBuilds` for them first (above), it then prints the snippet that silences that error (see [Package manager notes](getting-started.md#pnpm-err_pnpm_ignored_builds)).

**Expo and Yarn Plug'n'Play projects**

- **Expo** (`expo` among the dependencies, plus `app.json` or `app.config.*`): with no build found, init gives the Expo build commands: `npx expo prebuild`, then a release `./gradlew assembleRelease` or `xcodebuild` build, with `EXPO_PUBLIC_TAPSMITH_HOOKS=1` when the app uses `@tapsmith/react-native` (which the app must pass to the hooks' `enabled` prop itself). It pre-fills the package and bundle ID prompts from the app config when it can't read them from the build. In any Android project, the package prompt is otherwise pre-filled from `applicationId` in `app/build.gradle(.kts)`.
- **Yarn Plug'n'Play** (`.pnp.cjs` beside it, or run by `yarn` under Plug'n'Play): the wizard and `--yes` warn up front that tests can't run there, and the first next step switches the project to `nodeLinker: node-modules`. Init itself still writes its files.

**Non-interactive setup**

The wizard lays its lists out in 24 rows when the terminal reports none (an IDE or CI pseudo-terminal sized 0 rows), instead of showing empty lists.

Pass `--yes` or any setup flag below (every flag but `--json`) to run non-interactively instead, for scripts and AI agents: anything not given is auto-detected, and a choice that cannot be made (two APKs, say) exits 1 naming the candidates and the flag that picks one. `--json` only changes the output, so an agent passes `--yes --json`. Without a terminal and without `--yes` or a setup flag, `init` exits 1 rather than waiting for input. iOS physical devices need the interactive wizard, for its code-signing preflight.

| Flag | Meaning |
| --- | --- |
| `-y`, `--yes` | Accept auto-detected defaults for anything not specified |
| `--platform <list>` | `android`, `ios`, or `android,ios` (default: inferred — Android when `--apk` is given, there is an Android project (an `android/` directory or a `settings.gradle`/`settings.gradle.kts` at the root), or `--package` is given beside `--bundle-id` or with nothing pointing at iOS (no `--app`, no iOS project), iOS when `--app` is given or, on macOS, there is an iOS project (an `ios/` directory, or an `.xcodeproj`/`.xcworkspace` at the root or one folder down); in a React Native or Expo project on macOS that leaves iOS out, init warns, with how to add it). When both platforms are inferred and only one has a build (found, or given with `--apk`/`--app`), that one is used and a warning names the other, unless a flag names the other (`--package` alone, `--bundle-id`, `--simulator`, `--avd`, `--device`). |
| `--apk <path>` | Android APK (default: auto-detected in any Gradle module's `build/outputs/apk/` of the Android project, such as `android/app/…` or `app/…`; instrumentation APKs are skipped) |
| `--package <id>` | Android package name (default: read from the APK with `aapt2`, found on PATH or in the build-tools of `ANDROID_HOME`, `ANDROID_SDK_ROOT` or Android Studio's default SDK location, else, in an Expo project, `expo.android.package` from the app config, with a warning). With no APK found, `--package` alone writes a config without `apk`, for an app already installed on the device (a dev client, say): Tapsmith launches and resets it but does not install it, and init warns. In a setup with no Android, init ignores `--package` with a warning that names `--bundle-id`, the iOS flag (and an unused `--bundle-id` likewise) |
| `--app <path>` | iOS simulator `.app` bundle (default: auto-detected in any `*-iphonesimulator/` products folder of the iOS project, such as `ios/build/…` or `build/Build/Products/…`, skipping XCUITest runners; with none there, this project's build in Xcode's default DerivedData, with a warning that the path exists only on this Mac) |
| `--bundle-id <id>` | iOS bundle identifier (default: read from `Info.plist`, else, in an Expo project, `expo.ios.bundleIdentifier` from the app config, with a warning) |
| `--avd <name>` | Android AVD to use (default: the AVD of an emulator already running, unless another Tapsmith session is using it, so the first run boots nothing extra; else the one that supports HTTPS capture, else one whose system image can't be read, else any, the newest API level first — Google Play images don't support capture or `device.route()`, so with only those init suggests `create-avd`, and with capture on warns). `doctor` suggests the same AVD. The config gets a comment above `avd`: on CI, where the workflow boots its own emulator, Tapsmith uses that emulator when the AVD isn't on the machine (see [CI Setup](ci-setup.md#the-avd-in-a-config-from-tapsmith-init)) |
| `--device <serial>` | The Android device to use, by its `adb devices` serial. A running emulator writes its AVD as `avd`, which works on any machine with that AVD; a physical device, or an emulator whose AVD name adb can't report, is pinned as `device`, with a warning that only this machine has it. A serial adb doesn't list exits 1 with `DEVICE_NOT_FOUND`, naming the connected serials; one it lists as unauthorized, offline or without permissions exits 1 with `DEVICE_UNUSABLE` and the fix for that state (accept the USB debugging prompt, say); with adb not on PATH it exits 1 with `ADB_NOT_FOUND`; with `--avd` or `--device-type` it exits 1 with `CONFLICTING_FLAGS`, and in a setup without Android with `DEVICE_NEEDS_ANDROID` (an iOS simulator is chosen with `--simulator`, which takes a name or a UDID) |
| `--simulator <name>` | iOS simulator name (default: a booted iOS simulator, else the newest available iPhone, preferring stock names such as `iPhone 16` to simulators you renamed; a renamed one exists only on your Mac, so when init writes one anyway, the config says so in a comment and init warns). A booted simulator the app is installed on comes first when the default does not have it, and when a simulator other than the one picked is booted, init lists the booted simulators with their UDIDs |
| `--device-type <type>` | `emulator`, `physical` or `both` (default: `emulator`) |
| `--network-capture` | Record HTTP(S) traffic in traces: writes `trace: { mode: 'retain-on-failure' }`. The default, as in the wizard, unless the only device set up is an Android emulator on a Google Play image |
| `--no-network-capture` | Write no `trace` setting. Network mocking still works: the proxy starts when the tests need it ([Network prerequisites](network.md#prerequisites)) |
| `--force` | Overwrite an existing `tapsmith.config.*` |
| `--agents-md-only` | Add the `AGENTS.md` section to a project already set up, or bring it up to date, and write nothing else. Implies non-interactive; refuses every other setup flag with `CONFLICTING_FLAGS`. An `AGENTS.md` with stray or repeated `tapsmith:begin` / `tapsmith:end` markers is left alone (`AGENTS_MD_MARKERS`) |
| `--no-example-test` | Skip the example test, `tests/example.tapsmith.ts` |
| `--no-agents-md` | Skip the `AGENTS.md` section, which tells coding agents how to find locators, run and debug tests. Not needed to keep an existing `AGENTS.md`: without the flag, init adds its section alongside the content already there, not over it. Unless an instructions file already has the section, init warns, with the command that adds it later |
| `--json` | Machine-readable output, on success and on errors (see [JSON output](#json-output---json)); needs `--yes` or a setup flag |

```bash
npx tapsmith init                                  # interactive wizard
npx tapsmith init --yes                            # accept every detected default
npx tapsmith init --yes --json                     # AI agents: keep the AGENTS.md section
npx tapsmith init --agents-md-only                 # add the AGENTS.md section to a project already set up
npx tapsmith init --yes --platform android --apk ./app-debug.apk --json
npx tapsmith init --yes --device emulator-5554       # use this running emulator's AVD
```

See [Using Tapsmith with AI coding agents](agents.md) for the non-interactive setup loop.

### `tapsmith doctor [--json] [-c <path>]`

Run a non-interactive system health check. Verifies all prerequisites: Node.js version, daemon binary, config file, ADB (Android), connected devices, agent APKs, AVD system image compatibility, Xcode (iOS), simulators, and network capture dependencies. Each check prints `✓`, `⚠` (warning) or `✗` (error); most warnings and errors are followed by a `↳` line with the fix, often the exact command to run. Exits with code 0 unless a check is an error.

Which platforms are checked follows the config. A platform the config targets (per project `use.platform`, else the root `platform`; when unset, iOS if `app`, `simulator` or `iosXctestrun` is set, otherwise Android) is always checked. When it is the config's only platform, a missing ADB or Xcode is an error, as is an iOS-only config on a non-Mac; when the config targets both, it is a warning as long as the other platform can run here (select its projects with `--project`), and an error when neither can. A config (or project) that sets `app`, `simulator` or `iosXctestrun` without `platform` is an error (`config-platform`), because `tapsmith test` refuses it. A `package` that its scope's platform cannot have is an `app-id` error, one row naming the projects, since every launch refuses it: an Android package name may contain only letters, digits, dots and underscores; an iOS bundle identifier letters, digits, dots, hyphens and underscores (so Expo's default `com.anonymous.my-app` is fine), not starting with a hyphen. `tapsmith init` warns about such an id, and asks again for a typed one. A config `tapsmith test` refuses before it starts is a `config-load` error carrying the message the run prints, every problem listed at once: one that cannot be loaded or has an invalid key or value, and one whose `projects` the run rejects (a project without a name, two with the same name, a dependency on a project that does not exist or on itself, a dependency cycle, or a project `use` that mixes Android and iOS fields); doctor still checks the platforms its projects run on. A platform the config does not target is skipped, with a `– skipped: …` line saying so. With no config file (or one that cannot be loaded), doctor checks whatever is installed: a missing ADB or Xcode is a warning that the platform's checks were skipped, not an error — unless neither platform can run here (no ADB, and no Xcode or not a Mac), which is a `no-platform` error: doctor exits 1 and its summary line ends `— no platform can run tests on this machine`. ADB is the `adb` on `PATH`, else the one in an Android SDK's `platform-tools` (`$ANDROID_HOME`, `$ANDROID_SDK_ROOT`, then Android Studio's default location), which every Tapsmith command and its daemon use as well; the ADB check then names that directory, since your own shell still lacks it. A missing ADB's fix depends on what is there: installing platform-tools when an Android SDK lacks them, or installing Android Studio (or the command-line tools) and setting `ANDROID_HOME` when there is no SDK at all. The `simctl` check counts the iOS simulators `xcrun simctl list devices available` lists (watchOS, tvOS and visionOS simulators and Tapsmith's worker clones do not count, as in `tapsmith init`). With none, which is what an Xcode installed without its iOS simulator runtime gives, it says how to install the runtime (Xcode → Settings → Components, or `xcodebuild -downloadPlatform iOS`): an error when an iOS project of the config names a `simulator` (a warning, as for a missing Xcode, when the config also targets Android and Android can run here), otherwise a warning, since an iOS config without one may run on a physical device. The `simulator` check then looks up each `simulator` the config's iOS scopes name (the root's, or a project's `use`, one row per distinct value naming its projects) the way `tapsmith test` does: an exact UDID, else an exact, case-sensitive name, among the available simulators. One that is not there is an error (a warning in a mixed config whose Android projects can run here) whose fix lists this Mac's iOS simulators and, when the value differs from one only in case, suggests it. A name several simulators share is a warning naming their iOS versions: a run takes a booted one, else the first in `xcrun simctl list devices -j` (its JSON order, which can differ from the text listing), so the fix gives each UDID to pin one. A scope whose every device is pinned (`device`, or a `device` on every `use.devices` member) is not checked, since the run never boots its `simulator`. The `ios-app` check judges each iOS scope's `app` and `package` (on a Mac, with or without Xcode), in one row that names the projects each problem belongs to. It is an error when `app` does not exist, is not a built `.app` directory (a file, or a directory without an `Info.plist`), is built for the wrong kind of device (an `iphoneos` build where the scope runs on a simulator, or a simulator build where it runs on a physical device: a `device` with a simulator's UDID is a simulator, any other `device` a physical one, and without one the scope runs on its `simulator`, or on the paired physical device when it sets none), or carries a bundle identifier (`CFBundleIdentifier`) other than `package`; these are warnings in a mixed config whose Android projects can run here and Xcode is missing, as `app-apk` is. An unset `app` is a warning (the run installs nothing and uses whatever build is already on the device), and so is an unset `package` (the run never launches or resets the app), whose fix names the bundle identifier the build carries. An `Info.plist` doctor cannot read is a warning. The `app-build` check covers an Android scope that sets `package` but no `apk`, so that Tapsmith installs nothing: it asks the connected Android devices the run could use (the pinned `device`, else under `deviceStrategy: 'avd-only'` the emulators running its `avd`, else any) whether the app is installed. Installed on one is a pass, since a config for an app installed by hand is fine. On none of them is an error, in a mixed config too, since the run stops at its install step on that device, and no connected device, or none that could answer, is a warning, because doctor cannot tell. Its fix is the one build step: for an Expo project `npx expo prebuild -p android && (cd android && ./gradlew assembleRelease)`, then set `apk` to the build it writes, or run `tapsmith init --force`, which finds it (a plain `init` keeps the config that exists by then). `tapsmith test` and `tapsmith verify` stop at the app install step on a device that lacks such an app, saying so, and the `tapsmith init` wizard ends with the same build step when it writes such a config for an app no device has (`init --yes` warns that the config has no `apk`). An x64 Node running under Rosetta on Apple Silicon is a `node-arch` warning, with the fix (an arm64 Node, then reinstall dependencies); `tapsmith init` and `tapsmith test` print the same warning. A Yarn Plug'n'Play install is a `yarn-pnp` error, since `tapsmith test`, `verify` and `mcp-server` refuse to run there (see [Package manager notes](getting-started.md#yarn-use-the-node-modules-linker)). The mitmproxy and Network Extension checks run only when iOS is checked. When an Android project sets `avd`, doctor also looks for the emulator binary the way `tapsmith test` does (`$ANDROID_HOME/emulator`, `$ANDROID_SDK_ROOT/emulator`, the default SDK location, then PATH) and lists every path it tried; a missing emulator is an error when Tapsmith would launch the AVD, and a warning with `launchEmulators: false` or when this machine only runs a mixed config's iOS projects.

With no config file, the `config` warning's fix is several lines (a string with `\n` between them under `--json`). The first is `npx tapsmith init --yes --json` alone, run the way the project's package manager runs Tapsmith, and the next says what init writes and names the wizard. When `init` would find no build, the next line says to build the app first, with the commands, and which platform, if any, is built already. The last lines, one per coding agent `init` would list, are the [plugin](agents.md#the-plugin-recommended) install, which a coding agent running doctor is asked to pass on to the user, or a line registering the MCP server when there is no agent. `verify` gives the same fix with its `NO_CONFIG` error. With one, the `agents-md` check warns when no `AGENTS.md`, `CLAUDE.md` or `.claude/CLAUDE.md`, from the working directory or the config's folder up to the git root, has the Tapsmith section `init` writes; its fix, `tapsmith init --agents-md-only`, adds the section and leaves the config alone.

The `ios-sim-agent` check names the iOS simulator agent build that runs will use — the prebuilt `@tapsmith/agent-ios-simulator-<arch>` package, the auto-build cache, or a local Xcode build — with its simulator SDK and, for the cache, the Tapsmith version that built it. Each Tapsmith version caches its own build (in `~/.tapsmith/ios-simulator-agent/<version>`) and never runs another version's, and a release's package build for the installed simulator SDK is preferred over the cache. After an upgrade the next iOS simulator run builds this version's agent (as it does after an Xcode update), and until then doctor warns that the cached build is out of date and names the version that made it.

On a Mac with Xcode, the `ios-springboard-crashes` warning counts the iOS simulator SpringBoard crashes from the last 7 days that came from Apple's XCTest teardown bug (the macOS "SpringBoard quit unexpectedly" dialog at the end of a session; see [Debugging](debugging.md#springboard-quit-unexpectedly-ios-simulator)). Nothing needs fixing; its `fix` gives the macOS setting that turns the dialog into a notification, which doctor never changes itself. With no such crash there is no row.

`--json` prints `{ ok, checks, inventory }`: the checks (with a `fix` wherever the text output has one) and the device inventory (AVDs, simulators, connected devices), described under [JSON output](#json-output---json). A skipped platform has no checks in the JSON. `-c` / `--config` checks a specific config file; without it, doctor finds the config the same way `tapsmith test` does (`tapsmith.config.ts`, `.js` or `.mjs` in the current directory).

```bash
npx tapsmith doctor
npx tapsmith doctor --json -c tapsmith.config.ci.mjs   # machine-readable, against a specific config
```

### `tapsmith verify [--json] [-c <path>] [--project <name>]`

Prove the setup works end to end: runs one test file through the real `tapsmith test` path (daemon, device or emulator launch, app install) and reports whether it passed. It picks `example.tapsmith.ts` (or an older init's `example.test.ts`) if the project has one, otherwise the first test file; a project with no tests yet gets a throwaway smoke test, removed afterwards. Exits 1 when the run fails, when no test ran (the file has none, every one was skipped, or a `grep` / `grepInvert` filtered them all out — a pass with nothing run proves nothing), when there is no `tapsmith.config.*` (unless `-c` names one), or when the config cannot be loaded.

Each failed test is listed with the runner's whole error message, after the name of the project it ran in when the config has projects (`- [android] app launches successfully: …`), since the file runs once per project. `--json` prints `{ ok, passed, failed, skipped, duration, failures, testFile }`, each failure `{ fullName, project, error, screenshotPath }` (`project` only with projects, `screenshotPath` only when one was taken), or the [JSON error envelope](#json-output---json). `-c` / `--config` uses a specific config file. `--project <name>` (repeatable) verifies only those projects of the config, as `tapsmith test --project` does, and runs one example test per selected project (`testFile` lists them), and fails with `NO_TESTS_RAN` when a selected project has no test files. Without it every project that runs the file is verified. An unknown name, or `--project` on a config with no `projects` (other than `default`), is a `BAD_ARGS` error.

```bash
npx tapsmith verify
npx tapsmith verify --json
npx tapsmith verify --project ios
```

### `tapsmith telemetry [status|enable|disable] [--json]`

Show or switch the anonymous usage telemetry described in [Telemetry](telemetry.md). `status` (the default) says whether this process would report and, if not, which switch decided it: the environment (`TAPSMITH_TELEMETRY`, `DO_NOT_TRACK`), the project config (`telemetry: false`), or the machine-wide switch. `disable` turns it off for every project on this machine by writing to `~/.tapsmith/telemetry.json`; `enable` turns it back on (it cannot override the environment or a config opt-out). `--json` emits the status object for scripting (see [JSON output](#json-output---json)). Pass `-c <file>` to consult a specific config.

```bash
npx tapsmith telemetry            # status
npx tapsmith telemetry disable
npx tapsmith telemetry enable
npx tapsmith telemetry status --json
```

### `tapsmith mcp-server [-c <path>] [--prefer-ui]`

Run the MCP server on stdio, for an AI coding agent to launch as a subprocess. It runs its own headless test session, with its own daemon and device. `-c` / `--config` uses a specific config file. Stdout carries the MCP protocol, so messages and usage errors go to stderr. See the [MCP Server Guide](mcp-server.md) for setup.

`--prefer-ui` (or `TAPSMITH_MCP_PREFER_UI=1`) makes it work in the project's running `tapsmith test --ui` session when there is one, and headless when there is not, checking before every tool call. The Tapsmith plugin for coding agents starts the server this way. [One server that follows UI mode](mcp-server.md#one-server-that-follows-ui-mode) has the rules for moving between the two.

```bash
claude mcp add tapsmith-headless -- npx tapsmith mcp-server
codex mcp add tapsmith-headless-ios -- npx tapsmith mcp-server --config tapsmith.config.ios.mjs
claude mcp add tapsmith -- npx tapsmith mcp-server --prefer-ui
```

### `tapsmith create-avd [--api <level>] [--name <name>] [--device <profile>] [--abi <abi>] [--force] [--install-tools]`

Create an Android AVD that supports HTTPS network capture. Downloads a **Google APIs** system image with `sdkmanager` and creates the AVD with `avdmanager` — Google Play images (the ones Android Studio preselects) block `adb root`, so Tapsmith cannot decrypt HTTPS traffic on them (see [Android emulator image requirements](./network.md#android-emulator-image-requirements)).

If the Android SDK command-line tools are missing (Android Studio doesn't install them by default), the command offers to download and install them into `$ANDROID_HOME/cmdline-tools/latest` for you — pass `--install-tools` to skip the prompt in scripts/CI. When no `java` is available, Android Studio's bundled JDK is used automatically. A system image that is already installed is not re-downloaded; the Android emulator is installed alongside it when the SDK lacks one. The AVD is created in the AVD home the emulator reads (`$ANDROID_AVD_HOME` when set), so Tapsmith can launch it straight away.

Defaults: API level 36, name `Tapsmith_Phone_API_<api>`, device profile `medium_phone`, ABI matching the machine's architecture (`arm64-v8a` on Apple Silicon — including when Node runs under Rosetta — and `x86_64` on Intel). `--force` overwrites an existing AVD with the same name.

```bash
npx tapsmith create-avd                         # Tapsmith_Phone_API_36
npx tapsmith create-avd --api 34 --device pixel_7
npx tapsmith create-avd --install-tools         # non-interactive bootstrap (CI)
```

### `tapsmith list-devices [--json]`

Print a table of every device Tapsmith can target: Android (ADB), iOS simulators (simctl), and iOS physical devices (devicectl). Each row shows a one-line status (`Ready` or an imperative fix). An Android device adb lists but cannot use — unauthorized (the USB-debugging prompt was not accepted), offline, or `no permissions` (Linux without udev rules) — is listed as not ready with the same fix `tapsmith doctor` gives; Tapsmith never selects one for a test run. When a run finds no usable device, its error also names any attached device adb cannot use, with its adb state. A device another running Tapsmith session has claimed shows `In use by` that session's command and pid. With no devices at all, it says per platform how to start one — or, when that platform's toolchain is missing (no ADB on `PATH`, no Xcode), what to install first. An Android test run that finds no device (or would launch an emulator) and an iOS run whose simulator cannot be found give the same toolchain advice. `--json` prints `{ devices }`, or the [JSON error envelope](#json-output---json) when the daemon cannot be started or cannot list devices.

```bash
npx tapsmith list-devices
npx tapsmith list-devices --json
```

### `tapsmith show-trace <file.zip>`

Open the trace viewer in the default browser to inspect a recorded trace. Traces are written to
`<outputDir>/traces/` (`tapsmith-results/traces/` by default), named
`trace-[<project>-]<test name>[-retry<n>]-<timestamp>.zip`.

```bash
npx tapsmith show-trace tapsmith-results/traces/trace-my_test-1767225600000.zip
```

The command prints the viewer's URL (`http://127.0.0.1:<port>/?trace=/trace.zip`), which you can
open in another browser while it runs, and stays up until Ctrl+C. A file that is not a readable
Tapsmith trace (a corrupt zip, a zip without the trace's `metadata.json`, or a trace recorded in a
newer format) is refused in the terminal, with no viewer started.

The trace viewer shows:
- **Actions panel** — chronological list of actions with icons, locators, and durations
- **Timeline filmstrip** — screenshot thumbnails for quick navigation
- **Screenshot panel** — before/after screenshots with tap coordinate overlays
- **Detail tabs** — Call info, Console output, Source code, View hierarchy, Network requests, Errors
- **Keyboard navigation** — Arrow keys or j/k to move between actions

### `tapsmith test --trace [mode]`

Record traces during test execution. Overrides the `trace` config option. `mode` is one of the
[`TraceMode`](configuration.md#tracemode) values: `off`, `on`, `on-first-retry`, `on-all-retries`,
`retain-on-failure`, `retain-on-first-failure`, `retain-on-failure-and-retries`. A bare `--trace` means `on`.
Any other value is an error that lists the valid modes, so a typo such as `--trace retain-on-falure` fails
the run instead of silently recording nothing. The same check applies to `trace` in the config file, in a
project's `use`, and in `test.use()`.

```bash
npx tapsmith test --trace on                    # Record all tests
npx tapsmith test --trace retain-on-failure     # Only keep traces for failures
```

A bare `--trace` directly followed by a test file reads the file as the mode (and fails): write
`--trace on login.tapsmith.ts`, or put the file first.

### `tapsmith test --video [mode]`

Record an MP4 of the device screen for the lifetime of each test. Mirrors
Playwright's `video` flag and overrides the `video` config option. Accepts
the same mode set as `--trace`, validated the same way (a bare `--video`
means `on`; an unknown mode, here or in the config, is an error). See
[Video recording](#video-recording).

```bash
npx tapsmith test --video on                    # Record every test
npx tapsmith test --video retain-on-failure     # Only keep videos for failed tests
```

### `tapsmith merge-reports [dir]`

Merge blob reports from sharded CI runs into a single report: by default the HTML report in
`tapsmith-report/` plus the `list` output in the terminal.

```bash
# After collecting all shard blob-report/ directories:
npx tapsmith merge-reports           # reads from blob-report/
npx tapsmith merge-reports ./blobs   # custom directory
npx tapsmith merge-reports ./blobs --reporter html,junit   # pick the reporters
npx tapsmith merge-reports -c tapsmith.config.ci.ts   # reporters from a specific config
```

The merged results go to:

1. the reporters named by `--reporter`, comma-separated as in Playwright (for example
   `--reporter html,list`), in place of the config's;
2. otherwise the reporters in the config (`-c` / `--config` picks the file), leaving out `blob`;
3. otherwise, when the config sets no `reporter` (as the config `tapsmith init` writes) or only
   `blob`, `list` and `html`. This HTML report is written to `tapsmith-report/index.html` under
   the config's `rootDir` (the directory you run in when there is no config) and is never opened
   automatically.

`html` keeps the options it has in the config, such as `outputFolder`, only when it comes from the
config; `--reporter html` uses the defaults (`tapsmith-report/`, opened when the merged run failed,
except in CI).
A config whose reporters include anything besides `blob` gets just those, so add `html` to it
(or pass `--reporter`) to get an HTML report from the merge. `--reporter blob` is refused, as is an
unknown reporter name, with a one-line error and exit status 1 before anything is merged.

It checks the blobs before merging. It refuses to merge, printing a one-line error and exiting
with status 1, when:

- the directory holds no blob reports (`*.jsonl`), for example after a failed artifact download;
- a file is not a valid blob report (`Invalid blob file <name>: …`);
- a blob was written by a newer Tapsmith (its blob format is newer than this version reads);
- the sharded blobs aren't one split: a shard appears twice, the blobs come from different
  splits (say `1/3` and `2/4`), or an unsharded blob sits among sharded ones. Merge each run,
  such as Android and iOS, from its own directory. A set of unsharded blobs is merged without
  these checks.

When a shard is **missing**, the shards that are present are still merged and reported, so CI
keeps a report to triage from. The merged status is `failed`, the missing shards are named, and
the command exits 1.

Once a complete set is merged, the command exits 0 even if the merged run has failed tests.
Playwright's `merge-reports` does the same, since the shard jobs already carry the failure. The
last line gives the merged status, e.g.
`Merged 3 blob reports (shards 1–3 of 3): failed — 41 passed, 2 failed`.
A `blob` reporter in the config is skipped here, because merging reads blobs and never writes one.

### `tapsmith show-report [dir]`

Open the HTML test report in the default browser.

```bash
npx tapsmith show-report               # opens tapsmith-report/index.html
npx tapsmith show-report ./my-report   # custom directory
```

### `tapsmith ios`

iOS setup commands (macOS only), in two tracks:

- **Physical iPhone/iPad**: `tapsmith ios setup-device` (preflight), then
  `tapsmith ios build-agent` (the signed runner). See
  [docs/ios-physical-devices.md](./ios-physical-devices.md) for the full
  walkthrough; `tapsmith list-devices` (above) lists physical devices too, with
  their UDIDs.
- **Network capture**, under `tapsmith ios network`: one setup for
  simulators, and a per-device profile for physical devices.

iOS simulators need no setup to run tests. `tapsmith ios` or
`tapsmith ios network` on its own prints that group's help and exits 0.

**Old top-level names.** Tapsmith 0.5.0 and earlier had these commands at the
top level. Those names are not aliases: they fail as unknown commands.

| Old name | Use |
|---|---|
| `tapsmith setup-ios-device` | `tapsmith ios setup-device` |
| `tapsmith build-ios-agent` | `tapsmith ios build-agent` |
| `tapsmith setup-ios` | `tapsmith ios network setup-simulator` |
| `tapsmith configure-ios-network <udid>` | `tapsmith ios network configure <udid>` |
| `tapsmith refresh-ios-network <udid>` | `tapsmith ios network configure <udid> --refresh` |
| `tapsmith verify-ios-network <udid>` | `tapsmith ios network verify <udid>` |

#### `tapsmith ios setup-device [--json]`

Run the host-side preflight for physical iOS devices (macOS only). Takes no
arguments: it checks the Mac, then every device `xcrun devicectl` lists. Host checks: Xcode
command-line tools, `xcrun devicectl`, libimobiledevice (`iproxy`), a code
signing identity and an Apple Developer team registered with Xcode; and, as
advisory checks, passwordless `sudo` for the Developer Disk Image mount (so a
test run does not stop at a password prompt), a signed agent runner (found the way
`tapsmith test` finds it, taking the current directory as `rootDir`: see
`ios build-agent` below; a runner an earlier
Tapsmith version built for an npm install is flagged for a rebuild), and the
provisioning profile's expiry. Device check: each listed device is paired and
does not have Developer Mode off (`unknown`, as on devices before iOS 16, passes).
devicectl also lists devices it remembers that are not plugged in. It does not
check the Developer Disk Image (Tapsmith mounts it when a test run starts) or
the macOS firewall (`ios network configure --fix-firewall` handles that).
Each check prints `✓`, `⚠` (advisory, not blocking) or `✗` with the fix; the
command exits 1 if a required check fails, no device is listed, or any listed
device is unpaired or has Developer Mode off. When the
required checks pass, it ends with the steps it cannot check from the Mac
(trusting the developer certificate, turning off Auto-Lock) and notes that
`tapsmith test` finds the device and the runner itself. Either way it
ends by pointing at network capture: `tapsmith ios network configure <udid>`
for the device, `tapsmith ios network setup-simulator` for a simulator.
`--json` prints the same checks and the listed devices as `{ ok, checks, devices, notConnected }`
(see [JSON output](#json-output---json)), with the same exit code.

#### `tapsmith ios build-agent [--team-id <id>] [--cwd <path>] [--derived-data-path <path>] [-v]`

Build the signed `TapsmithAgent` XCUITest runner for physical devices with
your provisioning profile. Auto-detects the Apple Developer team ID from
the accounts signed in to Xcode if `--team-id` is omitted (when Xcode has none, from
the team of your keychain's signing certificate). `-v` /
`--verbose` streams the raw `xcodebuild` output.

Run it from your app's project. With Tapsmith installed from npm, the agent
source is the copy the package extracts to `~/.tapsmith/ios-agent/` (replaced
when the installed Tapsmith version changes), and the build products go to
`~/.tapsmith/ios-agent/.build-device`. `--derived-data-path` writes them
somewhere else. `--cwd` is for building from a Tapsmith repo checkout: when
`<cwd>/ios-agent/` (default: the current directory) holds the agent's Xcode
project, that source is built instead, into `ios-agent/.build-device`. Without `iosXctestrun` (or the `TAPSMITH_IOS_XCTESTRUN` environment
variable), `tapsmith test` uses the newest device runner under an
`ios-agent/.build-device` in or up to five levels above `rootDir` (a checkout),
and otherwise the one under `~/.tapsmith/ios-agent/.build-device` (an npm
install), but only if the installed Tapsmith version built it. Upgrading
Tapsmith replaces `~/.tapsmith/ios-agent/` the next time Tapsmith builds an agent, so rebuild
after an upgrade; until then `tapsmith test` reports that the runner was built
by the earlier version. When the build finishes, the command says whether
`tapsmith test` will find the runner on its own. For a checkout build it also
prints an absolute `iosXctestrun:` line to pin it, and for a build the lookup will
not find (such as one with `--derived-data-path`) the line to add; it offers no
pin for the npm build, which an upgrade replaces. An `iosXctestrun` or `TAPSMITH_IOS_XCTESTRUN`
naming a file that does not exist stops the run before the agent starts, with
the path in the error.

#### `tapsmith ios network`

Network capture setup. Simulators capture through mitmproxy and a macOS
Network Extension (`setup-simulator`, once per Mac). Physical devices capture
through a Wi-Fi proxy profile (`configure`, then `verify`, once per device and
Wi-Fi network). See [iOS network capture](ios-network-capture.md) and
[physical-device network tracing](ios-physical-device-network-tracing.md).

#### `tapsmith ios network setup-simulator`

First-run setup for iOS **simulator** network capture. Checks, one step at a
time, that mitmproxy is installed (its redirector where the daemon and `tapsmith
doctor` look: `/Applications`, `~/.tapsmith/redirector`, the Homebrew cask or
`TAPSMITH_REDIRECTOR_APP`) and that its Mitmproxy
Redirector Network Extension is registered and approved; for the approval step
it opens System Settings on the right pane and waits for you to allow it. Each
step prints what to do next, and every run ends by pointing physical-device
users at `tapsmith ios setup-device`.

Exits 0 when capture is ready, and also on a fresh Mac where the extension is
not registered yet: that is expected, since the first simulator test run with
network capture registers it and macOS then asks you to allow it. Exits 1 when
mitmproxy is missing, the approval wait times out, or the extension's state
cannot be read.

```bash
npx tapsmith ios network setup-simulator
```

#### `tapsmith ios network configure <udid> [--refresh] [--ssid <name>] [--device-name <name>] [--fix-firewall]`

Generate a `.mobileconfig` profile that routes the physical device's Wi-Fi
traffic through Tapsmith's MITM proxy, and reveal it in Finder so you can
AirDrop it to the device. The command then prints the install walkthrough:
send and install the profile, trust the Tapsmith CA, enter the proxy (PAC) URL
in the device's Wi-Fi settings, and verify. Decrypted capture is available for
clients that trust the Tapsmith CA; pinned or embedded-root clients may need
passthrough. `--ssid` targets a specific Wi-Fi network (defaults to the host's
current SSID); `--device-name` sets the profile's `PayloadDisplayName`;
`--fix-firewall` turns off macOS Application Firewall stealth mode (via sudo),
which otherwise drops the device's connections to the proxy.

`--refresh` regenerates the profile after the Mac's IP address or Wi-Fi network
changed. Its walkthrough starts with removing the old profile from the device,
and prints the new proxy URL to enter, since that URL carries the Mac's IP.
`tapsmith test` warns with this command when it detects the drift.

#### `tapsmith ios network verify <udid>`

End-to-end sanity check that the installed profile plus the trusted CA
actually produce decrypted HTTPS capture for a normal system-trust client.
Starts the proxy, asks you to load an HTTPS page in Safari on the device, then
reports whether Tapsmith saw the request and could decrypt the body. Exits
non-zero on failure with fix-it hints for each failure mode.

### `tapsmith --version` / `tapsmith -v`

Print the Tapsmith version.

### `tapsmith --help` / `tapsmith -h` / `tapsmith help [command]`

Show the available commands, or one command's options (`tapsmith help test`, same as `tapsmith test --help`). Nested commands work the same way: `tapsmith help ios network configure` is `tapsmith ios network configure --help`.
Help never runs the command: `tapsmith --help init` prints the command list rather than starting the wizard.

---

## Video recording

Tapsmith records continuous screen video over the duration of each test,
mirroring Playwright's `video` config. Retained videos land in
`<outputDir>/videos/` as `<safe-test-name>-<timestamp>-<random>.mp4` and are surfaced
on `TestResult.videoPath`. The HTML reporter embeds an inline `<video>`
element and a download link in each test's detail panel.

### Modes

```typescript
import { defineConfig } from 'tapsmith'

export default defineConfig({
  video: 'retain-on-failure', // mode shorthand
  // — or —
  // video: {
  //   mode: 'on',
  //   size: { width: 1280, height: 720 }, // Android only
  // },
})
```

The supported modes are the same as `trace`:

| Mode                        | Behaviour                                              |
| --------------------------- | ------------------------------------------------------ |
| `off`                       | No recording (default).                                |
| `on`                        | Record every test, retain every video.                 |
| `retain-on-failure`         | Record every test; keep videos only for failed tests.  |
| `retain-on-first-failure`   | Like `retain-on-failure` but limited to attempt 0.     |
| `on-first-retry`            | Record only on the first retry attempt.                |
| `on-all-retries`            | Record on every retry attempt (skips the first run).   |
| `retain-on-failure-and-retries` | Record every test; keep the video for any run that failed or that is a retry. |

**Recording cost**: `retain-on-failure` still records (and pays the video
encode cost for) every test — it only deletes the file for passing tests
afterwards. `on-first-retry` starts no recorder at all on the first attempt,
eliminating encode load on healthy runs while still producing a video for
any test flaky or broken enough to be retried. The trade-off: it requires
`retries >= 1` to ever produce a video (the runner warns at startup if
`retries` is 0, and in [UI mode](ui-mode.md#each-test-runs-once), which never
retries, whatever `retries` is), and the recorded retry won't show first-attempt-only
failures. This mirrors Playwright's `on-first-retry` caveat.

### Implementation

| Platform              | Recorder                                                   |
| --------------------- | ---------------------------------------------------------- |
| Android               | `adb shell screenrecord` (3-min hard cap per recording).   |
| iOS Simulator         | `xcrun simctl io <udid> recordVideo --codec h264`.         |
| iOS physical device   | `ffmpeg -f avfoundation` — requires `ffmpeg` on `PATH`.    |

**Android 3-minute cap**: `screenrecord` truncates at 180 seconds, so the
video of a longer test ends at 3 minutes. The daemon logs a warning for each
recording that reaches the cap.

**iOS physical devices**: ffmpeg's AVFoundation backend captures the
iPhone's screen via the CoreMediaIO video device that appears on macOS once
the device is paired in Xcode and you have accepted the "Trust This
Computer" prompt. The daemon resolves the device by friendly name; if
multiple iPhones are connected, name conflicts can cause the wrong device
to be recorded. See [ios-physical-devices.md](./ios-physical-devices.md).

**`size` option**: honoured on Android only (passed through as
`screenrecord --size WxH`). On iOS the daemon logs a one-time warning and
records at native resolution.

---

## WebView Testing

Test hybrid apps that embed WebViews (login screens, payment flows, in-app browsers, Cordova/Ionic).

### Prerequisites

- **Android**: The app must enable WebView debugging: `WebView.setWebContentsDebuggingEnabled(true)`. React Native WebView provides a `webviewDebuggingEnabled` prop.
- **iOS**: The WKWebView must set `isInspectable = true` (required since iOS 16.4). React Native WebView provides a `webviewDebuggingEnabled` prop which sets this automatically. Tapsmith connects directly to the simulator's WebKit Inspector — no external tools needed. WebViews can be tested on iOS simulators only, not on a physical iPhone.

### `device.webview(packageName?: string): Promise<WebViewHandle>`

Switch to a WebView context. Discovers available WebViews on the device and connects to one, through the Chrome DevTools Protocol on Android and the WebKit Inspector on iOS. Without `packageName`, the config's `package` is the target when it is set.

```typescript
const webview = await device.webview()
// or the WebView of another app than the config's `package`
// const webview = await device.webview("com.example.otherapp")
```

`packageName` picks the app, not one of several WebViews inside it. On iOS, when no inspectable page of that app is found, Tapsmith connects to the newest app that has one (Mobile Safari, say), so make sure the app's own WebView is inspectable and loaded. While a connection from an earlier `device.webview()` call in the file is still open, the call reuses it, whatever `packageName` says; close it first with `webview.close()` to switch apps.

Auto-waits for the WebView to appear up to the device timeout. Throws if no WebView is found.

### `device.native(): Promise<void>`

Switch back to the native context. The WebView connection stays open: the next `device.webview()` reuses it while it is alive, `webview.close()` closes it, and the runner closes it at the end of the test file. Each test starts in the native context.

```typescript
await device.native()
// Now you can interact with native elements again
await device.getByRole("button", { name: "Continue" }).tap()
```

### WebViewHandle

Returned by `device.webview()`. All methods use CSS selectors and auto-wait for elements. `click`, `fill`, `textContent`, `innerHTML`, `inputValue` and `getAttribute` take a last `options` argument with a per-call `timeout`, which bounds the wait and the action and overrides the WebView's timeout for that call (`webview.click("#login", { timeout: 5000 })`). Their options are checked as native actions' are ([Per-call timeout](api-reference.md#per-call-timeout)).

#### `webview.click(selector: string, options?): Promise<void>`

Click an element in the WebView.

```typescript
await webview.click("#login-button")
await webview.click(".submit-btn")
```

#### `webview.fill(selector: string, value: string, options?): Promise<void>`

Fill an input element with text. Dispatches `input` and `change` events.

```typescript
await webview.fill("#email", "user@test.com")
await webview.fill("#password", "secret123")
```

#### `webview.textContent(selector: string, options?): Promise<string>`

Get the text content of an element.

```typescript
const heading = await webview.textContent("h1")
```

#### `webview.innerHTML(selector: string, options?): Promise<string>`

Get the inner HTML of an element.

#### `webview.inputValue(selector: string, options?): Promise<string>`

Get the current value of an input element.

#### `webview.getAttribute(selector: string, name: string, options?): Promise<string | null>`

Get an attribute value from an element.

#### `webview.isVisible(selector: string, options?): Promise<boolean>`

Check if an element is visible: it must be rendered (have layout boxes — an ancestor with `display: none` counts as hidden) and not have `display: none`, `visibility: hidden`, or `opacity: 0`.

#### `webview.isHidden(selector: string, options?): Promise<boolean>`

The opposite of `isVisible(selector)`: `true` when nothing matches the selector or the match is not visible. One DOM read, no auto-wait. Both string forms appear as their own row in a trace, like the locator forms. Both take an `options` argument whose `timeout` is checked but, as in Playwright, has no effect.

#### `webview.evaluate<T>(expression: string): Promise<T>`

Execute arbitrary JavaScript in the WebView and return the result.

```typescript
const count = await webview.evaluate<number>("document.querySelectorAll('li').length")
const title = await webview.evaluate<string>("document.title")
```

#### `webview.goto(url: string): Promise<void>`

Navigate the WebView to a URL.

#### `webview.title(): Promise<string>`

Get the document title.

#### `webview.url(): Promise<string>`

Get the current URL.

#### `webview.locator(cssSelector: string): WebViewLocator`

Create a lazy locator for a CSS selector. Returns a `WebViewLocator` that can be used with `expect()` assertions.

```typescript
const loginBtn = webview.locator("#login-button")
await loginBtn.click()
await expect(loginBtn).toBeVisible()
```

#### `webview.getByText(text, options?)` and friends

Playwright-style locators for DOM elements, mirroring the native `device.getBy*` API:

| Method | Matches |
|---|---|
| `webview.getByText(text, { exact? })` | Leaf elements by visible text (substring by default; unlike `device.getByText`, case-sensitive) |
| `webview.getByRole(role, { name?, exact?, includeHidden? })` | ARIA role, optionally filtered by accessible name, as Playwright's `page.getByRole` matches them (below) |
| `webview.getByPlaceholder(text)` | `placeholder` attribute |
| `webview.getByTestId(testId)` | `data-testid` attribute |
| `webview.getByLabel(text, { exact? })` | Label text, as Playwright's `page.getByLabel` reads it: the element's `aria-labelledby` targets, else its `aria-label`, else, for a form control, its `<label>`s (`for=` or wrapping). `text` may be a RegExp |

```typescript
await webview.getByRole("button", { name: "Login" }).click()
await webview.getByLabel("Email").fill("user@test.com")
await webview.getByRole("textbox", { name: "Password" }).fill("secret123")
await webview.getByPlaceholder("Enter your email").fill("user@test.com")
await expect(webview.getByText("Welcome back")).toBeVisible()
```

**Roles and names.** `webview.getByRole` follows Playwright's rules, so a locator ported from a Playwright web test finds the same elements:

- The role is the element's `role` attribute (its first ARIA role) or its tag's implicit ARIA role: `<input>`, `<input type="email">` and `<textarea>` are `textbox`, `<input type="search">` is `searchbox`, `<input type="number">` is `spinbutton`, `<img alt="">` is `presentation`, a `<button role="tab">` is a `tab` and not a `button`. Role names are case-insensitive. Tapsmith's native names also work: `textfield` finds any `textbox`, `searchbox` or `spinbutton`, and `image` finds an `img`. Any other role that is not an ARIA role throws at once, listing the roles it takes.
- The accessible name follows the accessible name computation: `aria-labelledby` (falling through when its targets have no text), `aria-label`, a form control's `<label>`s, then a button's, link's, heading's or tab's content, then `title`. A text field's `title` outranks its `placeholder`. A `dialog`, `list` or `textbox` is not named by its content.
- `name` matches as a case-insensitive substring by default, with whitespace normalized; `exact: true` matches the whole name case-sensitively; a RegExp is tested against the name. So `{ name: "Sign in" }` also finds "Sign in with Google": pass `exact: true` to tell them apart.
- Elements hidden from assistive technology (`display: none`, `visibility: hidden`, `aria-hidden`, the content of a closed `<details>`) are skipped unless `includeHidden: true`. A dropdown `<select>`'s options are not hidden, so `webview.getByRole("option", { name: "Red" })` finds one.
- A field inside a label or a name contributes its value to that name, as in Playwright, except a password field, whose value never enters a name (names are recorded in traces).

`webview.getByLabel` matches its text the same way (substring by default, `exact`, or a RegExp), and finds hidden elements too, as in Playwright. On an Ionic page, `webview.getByLabel("Email")` and `webview.getByRole("textbox", { name: "Email" })` both find the `<input>` inside `<ion-input label="Email">`. `getByRole` does not take Playwright's state options (`checked`, `level`, `pressed`, …) for WebView locators: passing one throws.

**Shadow DOM.** As in Playwright, every WebView locator, and the string-selector methods (`webview.click(css)`, …), also finds elements inside open shadow roots, where Ionic, Stencil, Lit and Shoelace render their native controls: `webview.getByRole("button", { name: "Sign in" })` finds the `<button>` inside an `<ion-button>Sign in</ion-button>`. Matches come in shadow-including document order (an element, then its shadow root's contents, then its children). Playwright lists a tree's own matches before its shadow roots', so when a locator matches in both, `.first()` and `.nth()` can differ from Playwright's. Prefer a role or name to a position there. A `getByRole` name reads text slotted into the component, and `aria-labelledby` and `<label for>` are looked up in the element's own shadow tree, as are `getByLabel`'s. Elements inside closed shadow roots cannot be found. An attribute a component keeps on its host and also copies onto its inner control (a `placeholder`, a `data-testid`) matches both elements, as in Playwright: narrow with `getByRole(…)` or `.first()`. A CSS selector is matched within each tree separately, so its combinators do not cross a shadow boundary: `webview.locator("ion-button button")` finds nothing, while `webview.locator("button")` finds the button inside every `ion-button`.

#### `webview.close(): Promise<void>`

Close the WebView connection. `device.native()` switches back to the native context but keeps the connection open for reuse; the runner closes it at the end of the test file.

### WebViewLocator

Lazy reference to an element within a WebView, created by `webview.locator()` or the `webview.getBy*` methods. Supports actions and assertions.

**Actions & queries (strict):** `click(options?)`, `fill(value, options?)`, `textContent(options?)`, `innerHTML(options?)`, `inputValue(options?)`, `getAttribute(name, options?)` — each takes a per-call `timeout` like the native [actions](api-reference.md#per-call-timeout) (`webview.getByRole("button", { name: "Login" }).click({ timeout: 5000 })`) — and `isVisible(options?)`, `isHidden(options?)`, whose `timeout` is checked but, as in Playwright, has no effect (both a single DOM read with no auto-wait — the same non-waiting contract as on `ElementHandle`, minus the native probe's stale-snapshot re-reads, which a DOM query does not need)

**Narrowing & multi-element (strict-mode exempt):**

- `.first()` / `.last()` / `.nth(index)` — narrow to one match positionally (negative `nth` counts from the end). Returns a new `WebViewLocator`.
- `.count()` — number of elements currently matching (no auto-wait). Like the native `count()` and `all()`, it throws when given an argument.
- `.all()` — one positionally-narrowed locator per current match.

WebView locators are [strict](#strict-mode): acting or asserting on a locator that resolves to more than one DOM element throws a `StrictModeViolationError` listing the matches.

```typescript
const rows = webview.locator("li.result")
await expect(rows.first()).toBeVisible()
console.log(await rows.count())
for (const row of await rows.all()) {
  console.log(await row.textContent())
}
```

### WebView Assertions

`expect(webview.locator(selector))` returns WebView-specific assertions:

```typescript
await expect(webview.locator(".header")).toBeVisible()
await expect(webview.locator(".header")).toHaveText("Welcome")
await expect(webview.locator(".header")).toContainText("Welc")
await expect(webview.locator(".header")).toHaveText(/^Welcome/)
await expect(webview.locator(".error")).toBeHidden()
await expect(webview.locator("#email")).toExist()
await expect(webview.locator("#email")).toHaveValue("user@test.com")
await expect(webview.locator("a")).toHaveAttribute("href", "/about")
```

`toHaveText` and `toContainText` take a string or a RegExp here; an array of texts throws a `TypeError` (not supported for WebView locators yet).

All assertions support `.not` and a `{ timeout }` option; `toBeVisible` also takes `{ visible: false }`, which asserts the element is hidden, like `toBeHidden()`. Any other option throws a `TypeError`, as for native locator assertions.

As for native locators, `toHaveText`, `toContainText`, `toHaveValue` and `toHaveAttribute` need the element to exist, with or without `.not`: on a locator that matches nothing they wait out the timeout and fail with `… but no element matched`.

```typescript
await expect(webview.locator(".spinner")).not.toBeVisible()
await expect(webview.locator(".loaded")).toBeVisible({ timeout: 10_000 })
```

## MCP Server

Tapsmith includes a built-in MCP server that lets AI coding agents interact with devices, run tests, and inspect results. It supports two transport modes:

- **Streamable HTTP** (hosted by `tapsmith test --ui`): the agent shares the UI session, with its test tree, results, watch mode, and one run at a time between the agent and you.
- **Stdio** (`tapsmith mcp-server`, launched by the MCP client): the agent gets its own headless test session, daemon, and device.

Both expose the same tools.

`tapsmith mcp-server --prefer-ui`, which the Tapsmith plugin for coding agents registers, chooses between the two for each tool call: the project's running UI session when there is one, a headless session otherwise.

See the [MCP Server Guide](mcp-server.md) for setup instructions, the full tool reference, and the recommended workflow.

## ESLint Plugin

### `eslintPlugin`

```typescript
import { eslintPlugin } from "tapsmith"
```

An ESLint plugin with four rules: `prefer-role`, `no-bare-locator-xpath`, `prefer-accessible-locators` and `prefer-app-reset-option`. The [Locators Guide](locators.md#eslint-plugin) describes each rule and has the setup for a TypeScript project.

### `eslintPlugin.configs.recommended`

A flat config object. List it in `extends` next to your own `files`, as the [Locators Guide](locators.md#eslint-plugin) setup does. It contains:

- `name`: `"tapsmith/recommended"`
- `files`: every JavaScript and TypeScript extension (`**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}`). In `extends`, ESLint combines this with your own `files`, so your `files` decides which files are linted. If you add the config directly to the config array instead, it applies to every file in the project, including app code and unit tests that call Testing Library's `getByTestId()`.
- `plugins`: `{ tapsmith: eslintPlugin }`
- `rules`: each rule at its default level (`no-bare-locator-xpath` is an error, the other three are warnings)

The config does not set a parser. To lint TypeScript, add one, for example `tseslint.configs.base` from `typescript-eslint`.
