/**
 * Expo development builds (`expo-dev-client`) and Metro.
 *
 * A dev-client build carries no JavaScript: it opens Expo's dev launcher, and
 * the app appears only once the launcher loads a bundle from a dev server.
 * A launch after a clear (Tapsmith's default reset) has no "recently opened"
 * server and stays on the launcher; a launch that does reload the last server
 * opens the dev menu over the app. So after every launch Tapsmith makes of a
 * dev-client build, it connects the build to the Metro server running for
 * this app with the dev-client link Expo's own CLI opens
 * (`exp+<slug>://expo-development-client/?url=…`), with the dev menu and its
 * floating button switched off for that process.
 *
 * Everything here is pure or host-side (HTTP to Metro, `adb reverse`); the
 * device side is in session-preflight.
 */

import * as fs from 'node:fs';
import { unzipSync } from 'fflate';
import { getCurrentHostIp } from './ios-host-ip-check.js';
import { readIosUrlSchemes } from './ios-app-bundle.js';

// ─── Is the build a dev client? ───

/** What an app build says about itself. */
export interface DevBuildInfo {
  /** It bundles expo-dev-launcher: an Expo development build (Debug). */
  devClient: boolean
  /** The `exp+<slug>` scheme expo-dev-client registered for it, when found. */
  scheme?: string
  /** It carries a JavaScript bundle, so it runs without Metro (a Release build). */
  embedsJs: boolean
}

const EXP_SCHEME = /^exp\+[a-z0-9][a-z0-9+.-]*$/i;

/**
 * The strings of a binary AndroidManifest.xml. Its string pool holds each one
 * as UTF-16: a length unit, the characters, a zero unit.
 */
function manifestStrings(manifest: Uint8Array): string[] {
  const text = Buffer.from(manifest.buffer, manifest.byteOffset, manifest.byteLength - (manifest.byteLength % 2)).toString('utf16le');
  const strings: string[] = [];
  for (const chunk of text.split('\0')) {
    // A string is the chunk after its length unit, when that unit matches.
    if (chunk.length > 1 && chunk.charCodeAt(0) === chunk.length - 1) strings.push(chunk.slice(1));
  }
  return strings;
}

/** Read an APK's manifest: dev-launcher's activity and the `exp+` scheme. */
function inspectApk(apkPath: string): DevBuildInfo | undefined {
  try {
    let embedsJs = false;
    const entries = unzipSync(fs.readFileSync(apkPath), {
      filter: (f) => {
        if (/^assets\/[^/]+\.bundle$/.test(f.name)) embedsJs = true;
        return f.name === 'AndroidManifest.xml';
      },
    });
    const manifest = entries['AndroidManifest.xml'];
    if (!manifest) return undefined;
    const strings = manifestStrings(manifest);
    const devClient = strings.includes('expo.modules.devlauncher.launcher.DevLauncherActivity');
    const scheme = strings.find((s) => EXP_SCHEME.test(s));
    return { devClient, embedsJs, ...(scheme ? { scheme } : {}) };
  } catch {
    return undefined;
  }
}

/** Read a simulator or device `.app`: dev-launcher's bundle and the `exp+` scheme. */
function inspectApp(appPath: string, readSchemes: (appPath: string) => string[]): DevBuildInfo | undefined {
  try {
    if (!fs.statSync(appPath).isDirectory()) return undefined;
    const files = fs.readdirSync(appPath);
    const devClient = files.some((f) => /^EXDevLauncher.*\.bundle$/.test(f));
    const embedsJs = files.some((f) => f.endsWith('.jsbundle'));
    const scheme = readSchemes(appPath).find((s) => EXP_SCHEME.test(s));
    return { devClient, embedsJs, ...(scheme ? { scheme } : {}) };
  } catch {
    return undefined;
  }
}

const buildInfoCache = new Map<string, DevBuildInfo | undefined>();

/**
 * Whether the app build at `buildPath` (an `.apk` or a `.app`) is an Expo
 * development build, and its dev-client scheme. Undefined when it cannot be
 * told (no such file, an unreadable archive): the screen after launch
 * decides then. Cached per path and modification time, since a rebuild can
 * change the answer.
 */
export function inspectDevBuild(
  buildPath: string | undefined,
  deps: { readIosSchemes?: (appPath: string) => string[] } = {},
): DevBuildInfo | undefined {
  if (!buildPath) return undefined;
  let key: string;
  try {
    key = `${buildPath}\0${fs.statSync(buildPath).mtimeMs}`;
  } catch {
    return undefined;
  }
  if (buildInfoCache.has(key)) return buildInfoCache.get(key);
  const info = buildPath.endsWith('.apk')
    ? inspectApk(buildPath)
    : inspectApp(buildPath, deps.readIosSchemes ?? readIosUrlSchemes);
  buildInfoCache.set(key, info);
  return info;
}

// ─── Finding Metro ───

/** Metro's default port and the ones Expo's CLI moves to when it is taken. */
const DEFAULT_PORTS = Array.from({ length: 10 }, (_, i) => 8081 + i);

/**
 * The ports to look for Metro on: `RCT_METRO_PORT` when set (React Native's
 * own variable for a Metro on another port), else 8081–8090.
 */
export function devServerPorts(env: NodeJS.ProcessEnv = process.env): number[] {
  const port = Number(env.RCT_METRO_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? [port] : DEFAULT_PORTS;
}

/** A Metro server on this machine, as read from its status page and Expo manifest. */
export interface DevServer {
  port: number
  /** The app id its Expo config declares for the platform (`android.package` / `ios.bundleIdentifier`). */
  appId?: string
  /** The Expo project's slug: the dev client's scheme is `exp+<slug>`. */
  slug?: string
  /** Its Expo config could not be read (no answer in time, or a server error): whose app it serves is unknown. */
  unread?: true
}

/** One HTTP GET, bounded. Undefined on any failure. */
export type DevServerFetch = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<{ status: number; body: string } | undefined>;

const defaultFetch: DevServerFetch = async (url, headers, timeoutMs) => {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text() };
  } catch {
    return undefined;
  }
};

/** A port with nothing on it refuses at once; a busy Metro answers late. */
const STATUS_TIMEOUT_MS = 5_000;
/** The first manifest evaluates the app config, its plugins and expo-updates. */
const MANIFEST_TIMEOUT_MS = 15_000;

/** Read one port: undefined when no Metro answers there. */
async function probeDevServer(port: number, platform: 'android' | 'ios', get: DevServerFetch): Promise<DevServer | undefined> {
  const status = await get(`http://127.0.0.1:${port}/status`, {}, STATUS_TIMEOUT_MS);
  if (!status || !status.body.includes('packager-status:running')) return undefined;
  const server: DevServer = { port };
  const manifest = await get(`http://127.0.0.1:${port}/`, {
    'expo-platform': platform,
    accept: 'application/expo+json,application/json',
  }, MANIFEST_TIMEOUT_MS);
  if (!manifest || manifest.status >= 500) return { ...server, unread: true };
  if ( manifest.status === 200) {
    try {
      const json = JSON.parse(manifest.body) as { extra?: { expoClient?: Record<string, unknown> } };
      const expo = json.extra?.expoClient;
      if (expo) {
        if (typeof expo.slug === 'string') server.slug = expo.slug;
        const section = expo[platform] as Record<string, unknown> | undefined;
        const id = platform === 'android' ? section?.package : section?.bundleIdentifier;
        if (typeof id === 'string') server.appId = id;
      }
    } catch {
      // Not an Expo manifest: a bare React Native Metro.
    }
  }
  return server;
}

/** The outcome of looking for this app's Metro. */
export type DevServerSearch =
  | { server: DevServer }
  | { server?: undefined; reason: string };

/**
 * Find the Metro serving this app: a server on one of {@link devServerPorts}
 * whose Expo config names `appId`, else one whose project has the build's own
 * dev-client scheme (a debug or variant build's app id differs from the one
 * the config resolves to), else one whose config names no app id for the
 * platform. A server whose config names another app or project is
 * never used, and one that could not be read is reported rather than guessed
 * at (two projects' Metros side by side is common); with several for
 * this app, the lowest port wins.
 */
export async function findDevServer(
  appId: string,
  platform: 'android' | 'ios',
  options: { ports?: number[]; fetch?: DevServerFetch; scheme?: string } = {},
): Promise<DevServerSearch> {
  const ports = options.ports ?? devServerPorts();
  const get = options.fetch ?? defaultFetch;
  const servers = (await Promise.all(ports.map((p) => probeDevServer(p, platform, get))))
    .filter((s): s is DevServer => s !== undefined);
  const exact = servers.find((s) => s.appId === appId);
  if (exact) return { server: exact };
  const scheme = options.scheme?.toLowerCase();
  const sameScheme = scheme ? servers.find((s) => s.slug !== undefined && devClientScheme(s.slug) === scheme) : undefined;
  if (sameScheme) return { server: sameScheme };
  const unread = servers.find((s) => s.unread);
  if (unread) {
    return { reason: `the Metro server on port ${unread.port} did not answer with its Expo config (is it still starting, or is its app config failing?)` };
  }
  const unnamed = servers.find((s) => s.appId === undefined && !(scheme && s.slug !== undefined));
  if (unnamed) return { server: unnamed };
  const where = ports.length === 1 ? `port ${ports[0]}` : `ports ${ports[0]}–${ports.at(-1)}`;
  if (servers.length > 0) {
    const others = servers.map((s) => `${s.appId ?? s.slug} on ${s.port}`).join(', ');
    return { reason: `the Metro servers running on this machine are for other apps (${others}), none for ${appId}` };
  }
  return { reason: `no Metro server answered on ${where}` };
}

// ─── Connecting ───

/** Where the device reaches a server on this machine. */
export interface DevServerHostOptions {
  platform: 'android' | 'ios'
  /** The device's adb serial or simulator/device UDID. */
  serial: string
  port: number
}

/** Shell out, bounded; resolves even on failure (with the error). */
async function run(cmd: string, args: string[], timeoutMs: number): Promise<Error | undefined> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err) => resolve(err ?? undefined));
  });
}

const SIMULATOR_UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;

/** Runs adb with these arguments, resolving to its error, if any. */
export type HostAdb = (args: string[]) => Promise<Error | undefined>;

const defaultAdb: HostAdb = (args) => run('adb', args, 10_000);

/**
 * Forward `port` on the Android device `serial` to the same port on this
 * machine (`adb reverse`), so the device's `localhost:<port>` reaches a server
 * here, as `react-native run-android` and `expo run:android` set up for Metro.
 * Resolves to adb's error, if any.
 */
export function reverseDevServerPort(serial: string, port: number, deps: { adb?: HostAdb } = {}): Promise<Error | undefined> {
  return (deps.adb ?? defaultAdb)(['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
}

/**
 * Why a device may fail to reach a Metro that answers this machine, and what
 * to check, for the error a Debug build's "no dev server" screen ends in.
 * `buildPort` is the port the build asks for ({@link devServerPorts}' first),
 * `serverPort` the one Metro answered on, and `buildPortFromEnv` whether
 * `buildPort` came from `RCT_METRO_PORT` in Tapsmith's environment (which
 * says nothing certain about the build, made with its own environment).
 */
export function devServerRouteHint(options: { platform: 'android' | 'ios'; serial: string; buildPort: number; serverPort: number; buildPortFromEnv: boolean }): string {
  const hint = routeHint(options);
  return options.buildPortFromEnv && options.buildPort !== 8081
    ? `${hint} Tapsmith took the port the build asks for from RCT_METRO_PORT (${options.buildPort}): a build made without it asks for port 8081.`
    : hint;
}

function routeHint(options: { platform: 'android' | 'ios'; serial: string; buildPort: number; serverPort: number }): string {
  const { platform, serial, buildPort, serverPort } = options;
  if (serverPort !== buildPort) {
    return `The build asks for Metro on port ${buildPort}, not ${serverPort}: start Metro on port ${buildPort} `
      + `(\`npx react-native start --port ${buildPort}\`), or set RCT_METRO_PORT=${serverPort} both when you build the app and when you run Tapsmith.`;
  }
  const port = buildPort;
  if (platform === 'android') {
    const s = serial ? `-s ${serial} ` : '';
    const proxy = `Check for an HTTP proxy set on the device, which its requests to Metro go through (\`adb ${s}shell settings get global http_proxy\`; `
      + `\`adb ${s}shell settings put global http_proxy :0\` clears it), and for a VPN or firewall in the way.`;
    if (EMULATOR_SERIAL.test(serial)) {
      return `On an Android emulator, React Native asks for Metro at 10.0.2.2:${port} (the host's address on stock emulator images) or at localhost:${port}, `
        + `which Tapsmith forwards to this machine with \`adb reverse tcp:${port} tcp:${port}\`. ${proxy}`;
    }
    return `A physical Android device asks for Metro at localhost:${port}, which Tapsmith forwards to this machine with \`adb reverse tcp:${port} tcp:${port}\`. ${proxy}`;
  }
  if (!serial || SIMULATOR_UDID.test(serial)) {
    return `A simulator asks for Metro at localhost:${port} on this Mac: check for a proxy or VPN on this Mac that takes over local connections.`;
  }
  return `A physical iPhone asks for Metro at the Mac's network address it was built with: it must be on the same network as this Mac, `
    + `and the Mac's firewall must let it connect to port ${port}.`;
}

/**
 * The server's address as the device sees it: an Android emulator reaches
 * the host as `10.0.2.2`; any other Android device through an `adb reverse`
 * of the port (as `expo run:android` sets up); an iOS simulator shares the
 * Mac's network (`localhost`); a physical iPhone needs the Mac's LAN address,
 * which Metro listens on by default.
 */
export async function devServerUrlForDevice(
  options: DevServerHostOptions,
  deps: { adb?: HostAdb; hostIp?: () => string | undefined } = {},
): Promise<string> {
  const { platform, serial, port } = options;
  if (platform === 'android') {
    if (EMULATOR_SERIAL.test(serial)) return `http://10.0.2.2:${port}`;
    const err = await reverseDevServerPort(serial, port, deps.adb ? { adb: deps.adb } : {});
    if (err) throw new Error(`could not forward port ${port} to ${serial} for Metro (adb reverse failed: ${err.message})`);
    return `http://localhost:${port}`;
  }
  if (SIMULATOR_UDID.test(serial)) return `http://localhost:${port}`;
  const ip = (deps.hostIp ?? getCurrentHostIp)();
  if (!ip) throw new Error('could not find this Mac\'s network address for the iPhone to reach Metro on');
  return `http://${ip}:${port}`;
}

/**
 * The link that has a dev client load `serverUrl`: the legacy
 * `expo-development-client` host every expo-dev-client version understands,
 * plus switches for the dev menu. `disableOnboarding` and `disableAutoLaunch`
 * are saved in the build's preferences, so the menu stays closed on later
 * launches too (`disableOnboarding` is also on the server URL itself, where
 * iOS builds before SDK 55 look for it; a restart reloads the last server without this link, and the
 * menu it would open lands after the app has drawn, past any check). The
 * floating tools button is hidden for this process only (`__expo_disable_fab`,
 * read by newer versions and ignored by older ones), leaving the button the
 * developer sees outside tests alone.
 */
export function devClientLaunchUrl(scheme: string, serverUrl: string): string {
  const params = new URLSearchParams({
    url: `${serverUrl}?disableOnboarding=1`,
    disableOnboarding: '1',
    disableAutoLaunch: '1',
    __expo_disable_onboarding: '1',
    __expo_disable_auto_launch: '1',
    __expo_disable_fab: '1',
  });
  return `${scheme}://expo-development-client/?${params.toString()}`;
}

/** The scheme expo-dev-client registers for a project (`exp+<slug>`). */
export function devClientScheme(slug: string): string {
  return `exp+${slug.toLowerCase().replace(/[^a-z0-9+.-]/g, '')}`;
}
