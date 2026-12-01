/**
 * The screens a React Native Debug build or an Expo development build shows
 * in place of the app (its dev launcher, dev menu, React Native's red
 * screen…), read from a hierarchy dump. Pure: the session's launch checks
 * and a locator's not-found message both use it.
 */

import { decodeXmlEntities } from './xml-entities.js';

// ─── What is on screen ───

/**
 * A development-build screen standing in for the app:
 * - `launcher`: Expo's dev launcher (its server list), no bundle loaded.
 * - `dev-menu`: the dev menu Expo opens over the app at launch.
 * - `load-error`: the dev launcher's "There was a problem loading the
 *   project." screen (the server is down or the bundle failed), or the red
 *   box of a bundle that does not compile.
 * - `no-dev-server`: React Native's red screen for a Debug build that could
 *   not reach Metro (a bare React Native app, or a dev client's last server).
 * - `loading`: React Native's dev loading banner ("Loading from …",
 *   "Bundling 45%…", "Refreshing..."): the bundle is still on its way, so
 *   whatever else is on screen is not the app yet.
 */
export type DevClientScreen = 'launcher' | 'dev-menu' | 'load-error' | 'no-dev-server' | 'loading';

const TEXT_ATTRIBUTES = new Set(['text', 'content-desc', 'label', 'value', 'name']);

/** Every text-bearing attribute value in a hierarchy dump (Android or iOS), decoded. */
function hierarchyTexts(hierarchyXml: string): Set<string> {
  const texts = new Set<string>();
  // A value that holds a double quote (React Native's red screen does) is
  // written in single quotes. Every attribute is read, so one inside another's
  // value is not taken for its own.
  for (const m of hierarchyXml.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)) {
    if (!TEXT_ATTRIBUTES.has(m[1]!)) continue;
    const value = decodeXmlEntities(m[2] ?? m[3]!).trim();
    if (value) texts.add(value);
  }
  return texts;
}

/**
 * React Native's dev loading banner, as its native views word it
 * (RCTDevLoadingView / RCTJavaScriptLoader on iOS, DevSupportManagerBase /
 * BundleDownloader on Android) and as expo-dev-launcher words its own.
 */
const LOADING_BANNER: RegExp[] = [
  /^Loading from \S+(…|\.\.\.)$/,
  /^(Bundling|Downloading)\b.*\d+(\.\d+)?%/,
  /^Refreshing\.\.\.$/,
  /^Connecting to the development server\.\.\.$/,
];

/**
 * Which development-build screen the hierarchy shows, if any. Read from the
 * screens' own words (expo-dev-launcher and expo-dev-menu are not localised),
 * matched whole so an app's own copy cannot set them off by accident.
 */
export function devClientScreen(hierarchyXml: string): DevClientScreen | undefined {
  const texts = hierarchyTexts(hierarchyXml);
  const has = (t: string): boolean => texts.has(t);
  const hasPrefix = (p: string): boolean => [...texts].some((t) => t.startsWith(p));
  if (has('There was a problem loading the project.')) return 'load-error';
  // React Native's iOS red box for a bundle that does not compile.
  if (hasPrefix('Extra Info') && ['SyntaxError: /', 'TransformError', 'Unable to resolve module', 'UnableToResolveError'].some(hasPrefix)) return 'load-error';
  if (
    [...texts].some((t) => /^development servers$/i.test(t))
    && (has('Development Build') || has('Fetch development servers') || has('Enter URL manually')
      || has('New development server') || has('Start a local development server with:'))
  ) return 'launcher';
  // The launcher before its server list has drawn: its header and tabs alone.
  if (has('Development Build') && has('Home') && has('Updates') && has('Settings') && (has('User') || has('Account'))) return 'launcher';
  // The menu's first-launch introduction, which has none of the menu's own items.
  if (hasPrefix('This is the developer menu.')) return 'dev-menu';
  if (has('Go home') && has('Reload') && (has('Toggle performance monitor') || has('Toggle element inspector'))) {
    return 'dev-menu';
  }
  if (['Unable to load script.', 'No bundle URL present', 'Could not connect to development server', 'No script URL provided'].some(hasPrefix)) {
    return 'no-dev-server';
  }
  if ([...texts].some((t) => LOADING_BANNER.some((re) => re.test(t)))) return 'loading';
  return undefined;
}

/** The getting-started section on Debug and development builds that load from Metro. */
export const GETTING_STARTED_DEV_CLIENT = 'https://tapsmith.dev/getting-started/#debug-and-dev-client-builds-with-metro';

/**
 * What a locator's not-found error says when the app is on an error screen
 * of a build that loads from Metro: nothing of the app can be
 * found there, so a scroll or another locator is not the fix. '' for any
 * other screen.
 */
export function devScreenMissHint(screen: DevClientScreen | undefined): string {
  if (screen === 'no-dev-server') {
    return 'The app is on React Native\'s red "Unable to load script" screen: it is a Debug build that could not load its '
      + 'JavaScript from Metro, so none of its own screens is drawn. Start Metro in the app\'s folder (`npx expo start`, or '
      + '`npx react-native start`) and keep it running while the tests run, or test a Release build, which carries its '
      + `JavaScript. See ${GETTING_STARTED_DEV_CLIENT}`;
  }
  if (screen === 'load-error') {
    return 'The app is showing a load error instead of its own screens: its JavaScript did not load from Metro. '
      + `Check the Metro terminal for a bundling error. See ${GETTING_STARTED_DEV_CLIENT}`;
  }
  return '';
}
