/**
 * The code that answers a system alert by button name, for the messages
 * that name an alert (PILOT-1379): a locator miss under a covering alert,
 * and the notice for one a test left up.
 */

/**
 * The `device.systemAlert()` call that presses one of an alert's `buttons`
 * by name (PILOT-1379): its first button that is not a denial ("Don’t
 * Allow"), as an example. Kept in step with the iOS agent's own
 * (`SystemAlert.answerCall`).
 */
export function systemAlertAnswerCall(buttons: readonly string[]): string {
  const denial = (label: string) => /^don[’']t/i.test(label);
  const button = buttons.find((b) => !denial(b)) ?? buttons[0] ?? '…';
  return `device.systemAlert().getByRole("button", { name: ${JSON.stringify(button)}, exact: true }).tap()`;
}
