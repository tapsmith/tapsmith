/**
 * Locators that search somewhere other than the app under test
 * (PILOT-1379): `device.systemAlert()` returns one for the system's alert.
 *
 * Like Playwright's `frameLocator()`, a scope is not a locator itself: it
 * only builds them. Each getter builds the same ElementHandle the device's
 * getter of that name builds, searching the scope instead of the app, so
 * every action, assertion and modifier works on it, and chained getters,
 * `filter({ has })` and the like stay in the scope.
 */

import { type ElementHandle, locatorOptionsToSelector, type LocatorOptions } from './element-handle.js';
import type { Role } from './roles.js';
import {
  _contentDesc,
  _hint,
  _label,
  _role,
  _testId,
  _text,
  _textContains,
  withScope,
  type RoleLocatorOptions,
  type Selector,
  type SelectorScope,
} from './selectors.js';

/** The getBy* methods of a place locators can search: see {@link Device.systemAlert}. */
export class LocatorScope {
  /** @internal */
  private readonly _build: (selector: Selector) => ElementHandle;
  /** @internal */
  private readonly _scope: SelectorScope;

  /** @internal — `build` makes the device's handle for a selector. */
  constructor(build: (selector: Selector) => ElementHandle, scope: SelectorScope) {
    this._build = build;
    this._scope = scope;
  }

  /** @internal */
  private _handle(selector: Selector): ElementHandle {
    return this._build(withScope(selector, this._scope));
  }

  /** Locate an element by visible text, as `device.getByText()` does. */
  getByText(text: string | RegExp, options?: { exact?: boolean }): ElementHandle {
    return this._handle(options?.exact ? _text(text) : _textContains(text));
  }

  /**
   * Locate an element by accessibility role and name, as `device.getByRole()`
   * does. A name is a case-insensitive substring unless `exact: true`, so
   * `{ name: "Allow" }` also matches "Don’t Allow".
   */
  getByRole(role: Role | (string & {}), options?: RoleLocatorOptions): ElementHandle {
    return this._handle(_role(role, options));
  }

  /** Locate an element by its accessibility description, as `device.getByDescription()` does. */
  getByDescription(text: string): ElementHandle {
    return this._handle(_contentDesc(text));
  }

  /** Locate an element by placeholder text, as `device.getByPlaceholder()` does. */
  getByPlaceholder(text: string): ElementHandle {
    return this._handle(_hint(text));
  }

  /** Locate an element by its test ID, as `device.getByTestId()` does. */
  getByTestId(testId: string): ElementHandle {
    return this._handle(_testId(testId));
  }

  /** Locate an input by its label, as `device.getByLabel()` does. */
  getByLabel(text: string | RegExp): ElementHandle {
    return this._handle(_label(text));
  }

  /** Locate an element by native id or class name, as `device.locator()` does. XPath is refused. */
  locator(options: LocatorOptions): ElementHandle {
    if (options.xpath !== undefined) {
      throw new Error(
        `${this._scope}().locator() does not take an xpath: it is matched against the app's hierarchy dump, not the system alert. ` +
          'Use a getBy* locator, such as getByRole("button", { name: "Allow", exact: true }).',
      );
    }
    return this._handle(locatorOptionsToSelector(options));
  }
}
