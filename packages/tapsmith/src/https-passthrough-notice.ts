// ─── HTTPS passthrough notice ───
//
// A device that does not trust Tapsmith's CA (an Android Google Play emulator
// image has no adb root; an iOS simulator whose CA install failed) has its
// HTTPS tunnelled through the network proxy uncaptured. `device.route()`
// registers fine there and never fires for an HTTPS request. These helpers
// word that for the registration-time warning and for a failed test's error.

/**
 * Whether a `route()` pattern may match an HTTPS request: false only for a
 * string that names `http://` explicitly. Globs, regular
 * expressions and predicates can match either scheme.
 */
export function routeMayMatchHttps(url: string | RegExp | ((url: URL) => boolean)): boolean {
  return !(typeof url === 'string' && /^http:\/\//i.test(url));
}

/** Why `route()` cannot intercept HTTPS on this device, and what to do about it. */
export const HTTPS_PASSTHROUGH_ROUTE_CAUSE =
  "HTTPS on this device is passed through the network proxy uncaptured because the device does not trust " +
  "Tapsmith's CA, so device.route() cannot intercept it (plain http:// routes still work). On an Android " +
  'emulator that means a Google Play image, which has no adb root: use a Google APIs image ' +
  '(`npx tapsmith create-avd` makes one). On an iOS simulator, installing the CA failed: see the ' +
  '"Network capture warning" printed when capture started';

/** The test-result warning for a `route()` registered on a passthrough device. */
export function httpsPassthroughRouteWarning(pattern: string): string {
  return `route(${pattern}) was registered on a device that cannot decrypt HTTPS: ${HTTPS_PASSTHROUGH_ROUTE_CAUSE}.`;
}

/**
 * Add the passthrough cause to a failed test's error, once, so the failure
 * itself (CLI summary, JUnit, HTML, UI mode) names it. Frozen messages are
 * left alone: the run-level warning still says it.
 */
export function addHttpsPassthroughHint(error: Error | undefined, deviceLabel: string | undefined): void {
  if (!error) return;
  const hint = `Note: ${deviceLabel ? `[${deviceLabel}] ` : ''}this test registered device.route() handlers and none fired. ${HTTPS_PASSTHROUGH_ROUTE_CAUSE}.`;
  if (error.message.includes('none fired. HTTPS on this device is passed through')) return;
  try {
    error.message = `${error.message}\n\n${hint}`;
  } catch {
    // A frozen or getter-only message.
  }
}
