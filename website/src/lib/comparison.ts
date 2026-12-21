// The feature comparison of Tapsmith with other mobile testing tools: one source for the
// homepage table and the /compare/tapsmith-vs-<tool>/ pages, so the two never disagree.
//
// Every mark and note about another tool comes from that tool's own docs, repository,
// releases or issues, and every note links its source. A claim that can't be checked there is
// left out rather than hedged.
//
// Refreshing (see website/README.md, "Comparison pages"): for each tool, open every `source`
// below and re-check the mark and note against it, check the tool's latest release, then
// update its `version` and `verified` date in TOOLS. The pages and the homepage legend show
// those dates, so only bump a date after re-checking that tool's whole column.

export type Mark = 'Y' | 'P' | 'N'

export type ComparedTool = 'maestro' | 'detox' | 'appium'

/** The homepage also shows e2e (e2e.com), which has no page of its own. */
type HomepageTool = ComparedTool | 'e2e'

export interface ToolProfile {
  id: ComparedTool
  name: string
  /** The release the marks were checked against. */
  version: string
  versionSource: string
  /** When the column was last checked against its sources, YYYY-MM-DD. */
  verified: string
}

export const TOOLS: Record<ComparedTool, ToolProfile> = {
  maestro: {
    id: 'maestro',
    name: 'Maestro',
    version: 'Maestro CLI 2.14.0',
    versionSource: 'https://github.com/mobile-dev-inc/maestro/releases',
    verified: '2026-12-21',
  },
  detox: {
    id: 'detox',
    name: 'Detox',
    version: 'Detox 20.51.4',
    versionSource: 'https://www.npmjs.com/package/detox',
    verified: '2026-12-21',
  },
  appium: {
    id: 'appium',
    name: 'Appium',
    version: 'Appium 4.1.0 with WebdriverIO',
    versionSource: 'https://github.com/appium/appium/releases',
    verified: '2026-12-21',
  },
}

/** The /compare/tapsmith-vs-<tool>/ pages' titles and descriptions (scripts/comparison.test.mjs
 * keeps them in the ranges docs-seo.test.mjs sets for the docs pages). */
export const COMPARE_PAGES: Record<
  ComparedTool,
  { title: string; seoTitle: string; description: string }
> = {
  maestro: {
    title: 'Tapsmith vs Maestro',
    seoTitle: 'Tapsmith vs Maestro: Mobile E2E Testing Compared',
    description:
      'Tapsmith and Maestro compared for iOS and Android E2E testing: TypeScript tests or YAML flows, waiting, network mocking, traces, and when to pick each.',
  },
  detox: {
    title: 'Tapsmith vs Detox',
    seoTitle: 'Tapsmith vs Detox: React Native E2E Testing Compared',
    description:
      'Tapsmith and Detox compared for React Native and Expo E2E tests: gray-box sync or auto-waiting, native setup, network mocking, traces, and when to pick each.',
  },
  appium: {
    title: 'Tapsmith vs Appium',
    seoTitle: 'Tapsmith vs Appium: Mobile Test Automation Compared',
    description:
      'Tapsmith and Appium compared for iOS and Android test automation: setup, languages, auto-waiting, network mocking, device clouds, and when to pick each.',
  },
}

/** The e2e column on the homepage, checked against its docs and source (Nov 2026). */
export const E2E_VERIFIED = '2026-11-30'

interface Note {
  text: string
  /** The primary sources the note is checked against; every claim in it is on one of them. */
  sources: string[]
}

export interface ComparisonRow {
  feature: string
  /** Shown in the homepage table too (which has the e2e column). */
  homepage: boolean
  tapsmith: Mark
  /** What Tapsmith does, and the docs page that says so. */
  tapsmithNote: { text: string; href: string }
  marks: Record<ComparedTool, Mark> & { e2e?: Mark }
  notes: Record<ComparedTool, Note>
}

// e2e notes (homepage only) stay as comments, as before:
// e2e is scored on its mobile engine (@e2e-dev/mobile on agent-device), not its Playwright web
// engine: browser.route, session save/restore and the like are web-only there.
export const COMPARISON_ROWS: ComparisonRow[] = [
  {
    // e2e: screen.getByRole/getByTestId, locator.filter and Playwright's expect matchers on
    // devices (docs/mobile.mdx, reference/expect.mdx).
    feature: 'Playwright-style TypeScript API',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'A Playwright-style test runner, locators and web-first assertions, for native apps.',
      href: '/guides/playwright-for-mobile/',
    },
    marks: { appium: 'N', maestro: 'N', detox: 'P', e2e: 'Y' },
    notes: {
      appium: {
        text: 'The WebDriver protocol, with clients in Java, Python, Ruby, C# and JavaScript (WebdriverIO, a community client).',
        sources: ['https://appium.io/docs/en/latest/ecosystem/clients/'],
      },
      maestro: {
        text: 'Flows are YAML files; JavaScript runs through runScript and evalScript.',
        sources: ['https://docs.maestro.dev/maestro-flows/javascript/run-and-debug-javascript'],
      },
      detox: {
        text: 'JavaScript or TypeScript on Jest, with its own element(by.id(…)) matchers and expect().',
        sources: ['https://github.com/wix/Detox/blob/master/docs/api/expect.md'],
      },
    },
  },
  {
    feature: 'Reusable helpers, loops & fixtures',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'Plain TypeScript, with test.extend() fixtures and screen objects.',
      href: '/writing-tests/',
    },
    marks: { appium: 'Y', maestro: 'P', detox: 'Y', e2e: 'Y' },
    notes: {
      appium: {
        text: 'Tests are code in a general-purpose language.',
        sources: ['https://appium.io/docs/en/latest/ecosystem/clients/'],
      },
      maestro: {
        text: 'runFlow, repeat and conditions reuse steps; anything else is JavaScript.',
        sources: [
          'https://docs.maestro.dev/maestro-flows/flow-control-and-logic/nested-flows',
          'https://docs.maestro.dev/maestro-flows/flow-control-and-logic/loops',
        ],
      },
      detox: {
        text: 'Tests are JavaScript on Jest, so helpers and loops are ordinary code.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/config/testRunner.mdx'],
      },
    },
  },
  {
    feature: 'iOS + Android single suite',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'One suite; projects pick the platform and device.',
      href: '/reference/api/test-runner/',
    },
    marks: { appium: 'Y', maestro: 'Y', detox: 'Y', e2e: 'Y' },
    notes: {
      appium: {
        text: 'XCUITest and UiAutomator2 drivers, plus drivers for macOS, Windows, tvOS and browsers.',
        sources: ['https://appium.io/docs/en/latest/ecosystem/drivers/'],
      },
      maestro: {
        text: 'Android, iOS and web from one flow syntax.',
        sources: ['https://docs.maestro.dev/get-started/supported-platform'],
      },
      detox: {
        text: 'iOS simulators and Android emulators and devices.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/config/devices.mdx'],
      },
    },
  },
  {
    feature: 'Physical iOS devices',
    homepage: false,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'Real iPhones and iPads, with a signed test agent.',
      href: '/platform/ios-physical-devices/',
    },
    marks: { appium: 'Y', maestro: 'N', detox: 'N' },
    notes: {
      appium: {
        text: 'The XCUITest driver runs on real devices with a provisioning profile.',
        sources: ['https://appium.github.io/appium-xcuitest-driver/latest/'],
      },
      maestro: {
        text: 'Its README says physical iOS devices are not yet supported (Android devices are).',
        sources: ['https://github.com/mobile-dev-inc/maestro'],
      },
      detox: {
        text: 'No device type for real iPhones; the request is open as issue #95.',
        sources: ['https://github.com/wix/Detox/issues/95'],
      },
    },
  },
  {
    // e2e: `npx e2e init`; agent-device is an npm dependency of @e2e-dev/mobile and starts its
    // own daemon.
    feature: 'One npm install, no server or drivers',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'The daemon, device agents and trace viewer ship in the npm package.',
      href: '/getting-started/',
    },
    marks: { appium: 'N', maestro: 'Y', detox: 'P', e2e: 'Y' },
    notes: {
      appium: {
        text: 'A server, plus a driver installed for each platform (appium driver install …).',
        sources: ['https://appium.io/docs/en/latest/quickstart/install/'],
      },
      maestro: {
        text: 'One CLI from an install script or Homebrew. It needs Java 17 or newer.',
        sources: ['https://docs.maestro.dev/maestro-cli/how-to-install-maestro-cli'],
      },
      detox: {
        text: 'An npm package, plus Gradle changes, a DetoxTest class and a test APK on Android, and applesimutils on iOS.',
        sources: [
          'https://github.com/wix/Detox/blob/master/docs/introduction/project-setup.mdx',
          'https://github.com/wix/Detox/blob/master/docs/introduction/environment-setup.md',
        ],
      },
    },
  },
  {
    feature: 'Auto-waiting on every action',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'Each action waits for its element; a tap also waits until it is enabled and not covered.',
      href: '/writing-tests/#waiting-strategies',
    },
    marks: { appium: 'P', maestro: 'Y', detox: 'Y', e2e: 'Y' },
    notes: {
      appium: {
        text: 'WebdriverIO waits for an element before acting, but its clickability check works only in browsers and webviews, not native screens.',
        sources: [
          'https://webdriver.io/docs/autowait',
          'https://webdriver.io/docs/api/element/isClickable/',
        ],
      },
      maestro: {
        text: 'Handles flakiness and UI settling, and waits for network content and animations to load.',
        sources: ['https://docs.maestro.dev/get-started/what-is-maestro'],
      },
      detox: {
        text: 'Synchronizes with the app: waits for network, timers, animations and the React Native threads to go idle.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/articles/how-detox-works.md'],
      },
    },
  },
  {
    feature: 'Rich assertions with auto-retry',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'toBeVisible(), toHaveText(), toHaveCount() and more, each retried until it passes.',
      href: '/reference/api/assertions/',
    },
    marks: { appium: 'P', maestro: 'P', detox: 'P', e2e: 'Y' },
    notes: {
      appium: {
        text: 'expect-webdriverio matchers retry until a timeout; most are web-oriented.',
        sources: ['https://webdriver.io/docs/api/expect-webdriverio/'],
      },
      maestro: {
        text: 'assertVisible and assertNotVisible poll the screen until they pass or time out.',
        sources: ['https://docs.maestro.dev/maestro-flows/flow-control-and-logic/wait-commands'],
      },
      detox: {
        text: 'Nine matchers; waiting for a state uses waitFor(…).withTimeout().',
        sources: ['https://github.com/wix/Detox/blob/master/docs/api/expect.md'],
      },
    },
  },
  {
    // e2e: browser.route is in the web engine's `browser` fixture only; the mobile `device`
    // fixture has setNetwork/setAirplaneMode (Android), no request interception.
    feature: 'Network mocking in the test API (no mock server)',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'device.route() fulfils, modifies or aborts the app’s HTTP and HTTPS requests (Android emulators need a Google APIs or AOSP image for HTTPS).',
      href: '/guides/network/#android-emulator-image-requirements',
    },
    marks: { appium: 'P', maestro: 'N', detox: 'N', e2e: 'N' },
    notes: {
      appium: {
        text: 'WebdriverIO’s mock() needs WebDriver BiDi (browsers); for native apps, a third-party plugin covers Android only.',
        sources: [
          'https://webdriver.io/docs/api/browser/mock',
          'https://github.com/AppiumTestDistribution/appium-interceptor-plugin',
        ],
      },
      maestro: {
        text: 'No network mocking in the current docs; the changelog deprecates the earlier mocking feature.',
        sources: ['https://github.com/mobile-dev-inc/maestro/blob/main/CHANGELOG.md'],
      },
      detox: {
        text: 'Mocks are swapped in at bundle time through Metro; setURLBlacklist only affects synchronization.',
        sources: [
          'https://github.com/wix/Detox/blob/master/docs/guide/mocking.md',
          'https://github.com/wix/Detox/blob/master/docs/api/device.md',
        ],
      },
    },
  },
  {
    // e2e: mobile.mdx "What differs from the web" says session save/restore is not available on
    // devices ("sign in per test or seed the app").
    feature: 'Save & restore app state (log in once)',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'Sign in once in a setup project; each test file (or each test) restores the saved app data.',
      href: '/writing-tests/#authentication-patterns',
    },
    marks: { appium: 'P', maestro: 'N', detox: 'N', e2e: 'N' },
    notes: {
      appium: {
        text: 'pushFile and pullFile move files to and from the device; restoring a signed-in app is up to you.',
        sources: ['https://appium.io/docs/en/latest/reference/api/appium/'],
      },
      maestro: {
        text: 'clearState and clearKeychain reset the app; there is no command to save or restore its state.',
        sources: [
          'https://docs.maestro.dev/reference/commands-available/clearstate',
          'https://docs.maestro.dev/reference/commands-available/clearkeychain',
        ],
      },
      detox: {
        text: 'launchApp({ delete: true }) and resetAppState() reset the app; nothing saves or restores it.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/api/device.md'],
      },
    },
  },
  {
    // e2e: a markdown trace.md per failed test plus an optional single-file HTML report (steps,
    // screenshots, video); no zip and no viewer (migrate/playwright.mdx).
    feature: 'Trace viewer',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'Every action with a screenshot, the view hierarchy and the network calls, on one timeline.',
      href: '/guides/trace-viewer/',
    },
    marks: { appium: 'P', maestro: 'P', detox: 'P', e2e: 'P' },
    notes: {
      appium: {
        text: 'WebdriverIO DevTools records each step’s screenshot, a screencast and, in native apps, the element tree; its network tab covers browsers.',
        sources: ['https://webdriver.io/docs/devtools/wdio'],
      },
      maestro: {
        text: 'With --analyze (an AI feature that needs a free Maestro Cloud account), a screenshot and the view hierarchy for every step and a recording of the whole test, plus an HTML report that lists the steps; no network calls.',
        sources: [
          'https://docs.maestro.dev/maestro-flows/workspace-management/test-reports-and-artifacts',
          'https://docs.maestro.dev/maestro-flows/workspace-management/ai-test-analysis',
        ],
      },
      detox: {
        text: 'Screenshots, videos, logs and the iOS view hierarchy, plus a trace file for Perfetto.',
        sources: [
          'https://github.com/wix/Detox/blob/master/docs/config/artifacts.mdx',
          'https://github.com/wix/Detox/blob/master/docs/api/logger.mdx',
        ],
      },
    },
  },
  {
    // e2e: --shard exists, but "e2e can't merge shard reports yet" (ci.mdx).
    feature: 'CI sharding with merged reports',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: '--shard on each CI machine, then tapsmith merge-reports.',
      href: '/guides/parallel-and-sharding/',
    },
    marks: { appium: 'P', maestro: 'P', detox: 'P', e2e: 'P' },
    notes: {
      appium: {
        text: 'WebdriverIO has --shard=x/y; its docs describe no report merge.',
        sources: ['https://webdriver.io/docs/sharding'],
      },
      maestro: {
        text: '--shard-split and --shard-all spread flows over the devices connected to one machine.',
        sources: ['https://docs.maestro.dev/maestro-cli/maestro-cli-commands-and-options'],
      },
      detox: {
        text: 'Parallel workers through Jest’s --maxWorkers; its docs describe no sharding or merge.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/guide/parallel-test-execution.md'],
      },
    },
  },
  {
    // e2e: several targets run the same test once per device; one test never drives two.
    feature: 'Multi-device tests (two devices, one test)',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'A devices fixture drives a group of phones, with one trace for all of them.',
      href: '/guides/multi-device/',
    },
    marks: { appium: 'P', maestro: 'N', detox: 'N', e2e: 'N' },
    notes: {
      appium: {
        text: 'WebdriverIO multiremote runs two sessions in one test, which the test coordinates itself.',
        sources: ['https://webdriver.io/docs/multiremote/'],
      },
      maestro: {
        text: 'Not supported; the request (#2957) was closed with a reply that it isn’t planned.',
        sources: ['https://github.com/mobile-dev-inc/maestro/issues/2957'],
      },
      detox: {
        text: 'Not supported; the request (#393) is still open.',
        sources: ['https://github.com/wix/Detox/issues/393'],
      },
    },
  },
  {
    // e2e: terminal --step / --watch only, no UI.
    feature: 'Interactive UI mode',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'A browser UI with the test tree, a live device mirror and a locator picker.',
      href: '/guides/ui-mode/',
    },
    marks: { appium: 'P', maestro: 'Y', detox: 'N', e2e: 'N' },
    notes: {
      appium: {
        text: 'WebdriverIO DevTools has a live dashboard that reruns a single test; Appium Inspector inspects a live screen but does not run tests.',
        sources: [
          'https://webdriver.io/docs/devtools/wdio',
          'https://appium.io/docs/en/latest/ecosystem/tools/',
        ],
      },
      maestro: {
        text: 'Maestro Studio, a desktop app for writing, running and debugging flows.',
        sources: ['https://docs.maestro.dev/maestro-studio/maestro-studio-overview'],
      },
      detox: {
        text: 'Runs from the command line.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/cli/test.md'],
      },
    },
  },
  {
    // e2e: `e2e mcp` live device sessions, `e2e explore`, a coding-agent skill.
    feature: 'MCP for AI agents (locators, traces)',
    homepage: true,
    tapsmith: 'Y',
    tapsmithNote: {
      text: 'An agent reads the screen, checks locators, runs tests and reads their traces.',
      href: '/guides/mcp-server/',
    },
    marks: { appium: 'P', maestro: 'Y', detox: 'N', e2e: 'Y' },
    notes: {
      appium: {
        text: 'The official appium-mcp drives sessions and generates tests; it does not run suites or read traces.',
        sources: ['https://github.com/appium/appium-mcp'],
      },
      maestro: {
        text: 'maestro mcp ships in the CLI: inspect the screen, take screenshots and run flows.',
        sources: ['https://docs.maestro.dev/get-started/maestro-mcp'],
      },
      detox: {
        text: 'No first-party MCP server in the Detox repository.',
        sources: ['https://github.com/wix/Detox'],
      },
    },
  },
  {
    // e2e: agent.act / agent.assert, with cached replay and self-healing.
    feature: 'Natural-language test steps (LLM-driven)',
    homepage: true,
    tapsmith: 'N',
    tapsmithNote: {
      text: 'Tests are deterministic code; the AI support is the MCP server, which writes that code.',
      href: '/guides/agents/',
    },
    marks: { appium: 'P', maestro: 'P', detox: 'Y', e2e: 'Y' },
    notes: {
      appium: {
        text: 'WebdriverIO’s AI service runs a plain-language step with a model you supply, caches the commands and heals failing steps; in native apps it doesn’t check the step’s effects.',
        sources: ['https://webdriver.io/docs/ai-steps', 'https://webdriver.io/docs/ai-service'],
      },
      maestro: {
        text: 'assertWithAI and assertNoDefectsWithAI, marked experimental; they need a (free) Maestro Cloud account.',
        sources: ['https://docs.maestro.dev/maestro-flows/workspace-management/ai-test-analysis'],
      },
      detox: {
        text: 'Pilot runs steps written in plain language with an LLM you supply; its docs mark it work in progress.',
        sources: ['https://github.com/wix/Detox/blob/master/docs/api/pilot.md'],
      },
    },
  },
]

const HOMEPAGE_TOOLS: HomepageTool[] = ['appium', 'maestro', 'detox', 'e2e']

/** The homepage's other columns, in order. */
export const homepageColumns = HOMEPAGE_TOOLS.map((id) => (id === 'e2e' ? 'e2e' : TOOLS[id].name))

/** The homepage rows: [feature, Tapsmith, ...one mark per homepage column]. */
export const homepageRows: string[][] = COMPARISON_ROWS.filter((row) => row.homepage).map((row) => [
  row.feature,
  row.tapsmith,
  ...HOMEPAGE_TOOLS.map((id) => {
    const mark = row.marks[id]
    if (!mark) throw new Error(`comparison: no ${id} mark for "${row.feature}"`)
    return mark
  }),
])

/** "Dec 2026" from 2026-12-21. */
export function monthLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** "21 December 2026" from 2026-12-21. */
export function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** The month of the oldest of these YYYY-MM-DD dates. */
export function oldestMonth(dates: string[]): string {
  return monthLabel([...dates].sort()[0])
}

/** The homepage table's "last verified" month: its oldest column, e2e included. */
export const homepageVerified = oldestMonth([
  ...Object.values(TOOLS).map((t) => t.verified),
  E2E_VERIFIED,
])
