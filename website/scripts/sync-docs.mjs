#!/usr/bin/env node

// Syncs documentation from docs/ (repo root) into the Starlight content
// directory. Run before `astro build` or `astro dev` to pick up changes.
//
// What it does:
//   1. Copies each docs/*.md file into src/content/docs/<target>, adding
//      Starlight frontmatter (title, search-result title, description) and
//      stripping the leading `# Heading`. Titles and descriptions are kept
//      unique and in range by scripts/docs-seo.test.mjs.
//   2. Splits api-reference.md into 11 focused sub-pages under
//      src/content/docs/reference/api/.
//   3. Rewrites internal cross-reference links to match Starlight's
//      URL scheme (e.g. `locators.md` → `/guides/locators/`). A link to a
//      heading of api-reference.md goes to the sub-page holding that
//      heading, keeping the anchor.
//   4. Turns a fenced block marked `<!-- package-manager-tabs -->` (one
//      command per line, each starting with its package manager; every line
//      after the first commented out, so copying the block on GitHub runs one
//      install) into Starlight tabs, writing that page as MDX.

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, cpSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import GithubSlugger from 'github-slugger'
import { rebaseHeadings } from '../src/lib/markdown-headings.mjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const DOCS = join(ROOT, 'docs')
const OUT = join(ROOT, 'website', 'src', 'content', 'docs')

// ─── File mapping: source → target + frontmatter ───

const FILES = [
  {
    src: 'getting-started.md',
    dest: 'getting-started.md',
    title: 'Installation & First Test',
    seoTitle: 'Get Started: Mobile E2E Testing for iOS & Android',
    desc: 'Install Tapsmith, configure a project and run your first Playwright-style end-to-end test on an iOS simulator or Android emulator in minutes.',
  },
  {
    src: 'writing-tests.md',
    dest: 'writing-tests.md',
    title: 'Writing Tests',
    seoTitle: 'Writing Mobile Tests: Structure & Best Practices',
    desc: 'Structure iOS and Android E2E tests with fixtures, screen objects and isolated app state, and follow the practices that keep a mobile suite reliable.',
  },
  {
    src: 'locators.md',
    dest: 'guides/locators.md',
    title: 'Locators',
    seoTitle: 'Locator Guide: Find iOS & Android Elements',
    desc: 'Pick the right locator for each mobile element: role, text, label or test ID. Write queries that stay reliable, accessible and the same on iOS and Android.',
  },
  {
    src: 'network.md',
    dest: 'guides/network.md',
    title: 'Network Interception',
    seoTitle: 'Mock Network Requests in iOS & Android Tests',
    desc: 'Mock, modify, block and inspect HTTP and HTTPS requests in iOS and Android app tests with Playwright-style route handlers and no proxy setup in your app.',
  },
  {
    src: 'react-native.md',
    dest: 'guides/react-native.md',
    title: 'React Native and Expo',
    seoTitle: 'React Native & Expo Test Builds, Hermes & Expo Go',
    desc: 'End-to-end test React Native and Expo apps on iOS and Android: supported versions, build variants, Hermes, over-the-air updates and Expo Go.',
  },
  {
    src: 'react-native-e2e-testing.md',
    dest: 'guides/react-native-e2e-testing.md',
    title: 'Testing React Native and Expo Apps',
    seoTitle: 'How to E2E Test React Native & Expo Apps',
    desc: 'A step-by-step guide to end-to-end testing a React Native or Expo app on iOS and Android: build it, write tests, reset state, mock the API and run in CI.',
  },
  {
    src: 'playwright-for-mobile.md',
    dest: 'guides/playwright-for-mobile.md',
    title: 'Playwright for Mobile Apps',
    seoTitle: 'Playwright for Mobile Apps: Native iOS & Android',
    desc: 'Coming from Playwright? See how its locators, auto-waiting, assertions, network routes, trace viewer and UI mode map to tests of native iOS and Android apps.',
  },
  {
    src: 'webview.md',
    dest: 'guides/webview.md',
    title: 'WebView Testing',
    seoTitle: 'WebView Testing: Hybrid App E2E on iOS & Android',
    desc: 'Test hybrid apps end to end: switch between native and WebView contexts and drive web content with CSS selectors on both iOS and Android.',
  },
  {
    src: 'trace-viewer.md',
    dest: 'guides/trace-viewer.md',
    title: 'Trace Viewer',
    seoTitle: 'Trace Viewer: Debug Mobile Test Failures',
    desc: 'Record a trace of every test action with screenshots, view hierarchy and network calls, then step through a failed mobile test in the trace viewer.',
  },
  {
    src: 'warm-reset.md',
    dest: 'guides/warm-reset.md',
    title: 'Warm App Reset',
    seoTitle: 'Fast App Reset Between Mobile Tests (React Native)',
    desc: 'Reset React Native app state in-process in about a second with @tapsmith/react-native, so every mobile test starts clean without a slow reinstall.',
  },
  {
    src: 'watch-mode.md',
    dest: 'guides/watch-mode.md',
    title: 'Watch Mode',
    seoTitle: 'Watch Mode: Rerun Mobile Tests on Save',
    desc: 'Iterate on iOS and Android tests from the terminal: watch mode keeps the daemon, device and app agent alive, so re-runs skip the slow setup.',
  },
  {
    src: 'ui-mode.md',
    dest: 'guides/ui-mode.md',
    title: 'UI Mode',
    seoTitle: 'UI Mode: Interactive Mobile Test Runner',
    desc: 'Run and debug iOS and Android tests in a browser-based UI with a test tree, live device mirrors, trace actions and a built-in MCP endpoint for agents.',
  },
  {
    src: 'parallel-and-sharding.md',
    dest: 'guides/parallel-and-sharding.md',
    title: 'Parallel Execution',
    seoTitle: 'Run Mobile Tests in Parallel & Sharded on CI',
    desc: 'Run mobile tests in parallel across several simulators and emulators with work-stealing distribution, then shard the suite across CI machines.',
  },
  {
    src: 'multi-device.md',
    dest: 'guides/multi-device.md',
    title: 'Multi-Device Tests',
    seoTitle: 'Multi-Device Testing: Two Phones in One Test',
    desc: 'Drive two app sessions from a single test with device groups (use.devices), for chat, calls, sync and any other flow that needs two users on two phones.',
  },
  {
    src: 'debugging.md',
    dest: 'guides/debugging.md',
    title: 'Debugging',
    seoTitle: 'Debugging Flaky iOS & Android E2E Tests',
    desc: 'Troubleshoot failing and flaky mobile E2E tests: read the failure, step through the trace, use screenshots and retries and fix common setup problems.',
  },
  {
    src: 'mcp-server.md',
    dest: 'guides/mcp-server.md',
    title: 'MCP Server',
    seoTitle: 'MCP Server: Mobile Testing for AI Coding Agents',
    desc: 'Connect Claude Code, Cursor or any MCP client to Tapsmith so an AI agent can inspect a live app, tap through it, and run and debug iOS and Android tests.',
  },
  {
    src: 'agents.md',
    dest: 'guides/agents.md',
    title: 'AI Coding Agents',
    seoTitle: 'Mobile Testing with Claude Code, Codex & Cursor',
    desc: 'Set up Tapsmith so an AI coding agent such as Claude Code, Codex or Cursor can write, run and fix iOS and Android tests unattended, step by step.',
  },
  {
    src: 'migrating-from-maestro.md',
    dest: 'guides/migrating-from-maestro.md',
    title: 'Migrating from Maestro',
    seoTitle: 'Migrate from Maestro to Tapsmith: YAML to TypeScript',
    desc: 'Switch from Maestro to Tapsmith: port YAML flows to TypeScript tests concept by concept, with real locators, assertions and auto-waiting in code.',
  },
  {
    src: 'migrating-from-detox.md',
    dest: 'guides/migrating-from-detox.md',
    title: 'Migrating from Detox',
    seoTitle: 'Migrate from Detox to Tapsmith: React Native E2E',
    desc: 'Switch from Detox to Tapsmith: map matchers to locators, synchronization to auto-waiting and .detoxrc to tapsmith.config.ts for React Native E2E tests.',
  },
  {
    src: 'migrating-from-appium.md',
    dest: 'guides/migrating-from-appium.md',
    title: 'Migrating from Appium',
    seoTitle: 'Migrate from Appium to Tapsmith: Mobile E2E Tests',
    desc: 'Switch from Appium to Tapsmith: map capabilities to config, XPath to role and text locators and explicit waits to auto-waiting in your mobile tests.',
  },
  {
    src: 'ci-setup.md',
    dest: 'platform/ci-setup.md',
    title: 'CI Setup',
    seoTitle: 'Run Mobile E2E Tests in GitHub Actions & CI',
    desc: 'Run iOS and Android E2E tests in GitHub Actions and other CI: Android emulator and macOS simulator workflows, sharding and test artifact uploads.',
  },
  {
    src: 'ios-physical-devices.md',
    dest: 'platform/ios-physical-devices.md',
    title: 'iOS Physical Devices',
    seoTitle: 'Test on Physical iOS Devices: iPhone & iPad Setup',
    desc: 'Run Tapsmith tests on a real iPhone or iPad: build and sign the iOS test agent, trust the device and run your suite, step by step.',
  },
  {
    src: 'ios-network-capture.md',
    dest: 'platform/ios-network-capture.md',
    title: 'iOS Network Capture',
    seoTitle: 'iOS Simulator HTTPS Network Capture & Interception',
    desc: 'Set up HTTPS capture on iOS simulators so Tapsmith can record, mock and modify your app’s network traffic during tests, and fix the usual trust issues.',
  },
  {
    src: 'ios-physical-device-network-tracing.md',
    dest: 'platform/ios-physical-device-network-tracing.md',
    title: 'iOS Device Network Tracing',
    seoTitle: 'Capture Network Traffic on Physical iOS Devices',
    desc: 'Record your app’s network traffic on a real iPhone or iPad during a test run and see each request in the trace, with the setup and limits explained.',
  },
  {
    src: 'configuration.md',
    dest: 'reference/configuration.md',
    title: 'Configuration',
    seoTitle: 'tapsmith.config.ts Reference: All Config Options',
    desc: 'Every tapsmith.config.ts option with its default and an example: devices, projects, timeouts, retries, reporters, tracing and app launch settings.',
  },
  {
    src: 'environment-variables.md',
    dest: 'reference/environment-variables.md',
    title: 'Environment Variables',
    seoTitle: 'Environment Variables Reference for Tapsmith & CI',
    desc: 'All environment variables that configure the Tapsmith daemon, devices and CI runs, with what each one does and when you would set it.',
  },
  {
    src: 'telemetry.md',
    dest: 'reference/telemetry.md',
    title: 'Telemetry',
    seoTitle: 'Telemetry: What Data Tapsmith Collects & Opt-Out',
    desc: 'Exactly what anonymous usage data Tapsmith collects, what it never collects, and how to opt out with TAPSMITH_TELEMETRY=0, DO_NOT_TRACK or your config.',
  },
  {
    src: 'trace-format.md',
    dest: 'reference/trace-format.md',
    title: 'Trace Archive Format',
    seoTitle: 'Trace Archive Format: Tapsmith trace.zip Spec',
    desc: 'The versioned contract for what a Tapsmith trace .zip contains, with its JSON Schema, so you can build your own tools on top of mobile test traces.',
  },
]

// ─── API reference split definitions ───
// Each entry defines a slice of api-reference.md by start/end markers.

const API_SPLITS = [
  {
    dest: 'reference/api/locators.md',
    title: 'Locators',
    seoTitle: 'Locators API Reference: getByRole, getByText & More',
    desc: 'Find UI elements on iOS and Android with getByText, getByRole, getByDescription and the other locator methods, plus filtering, chaining and strict mode.',
    startMarker: '## Locators',
    endMarker: '## Device',
  },
  {
    dest: 'reference/api/device.md',
    title: 'Device',
    seoTitle: 'Device API Reference: Swipe, Launch, Permissions',
    desc: 'Device-level actions for mobile tests: swipe, press keys, launch and terminate apps, grant permissions, rotate the screen and control device state.',
    startMarker: '## Device',
    endMarker: '### Network Interception',
  },
  {
    dest: 'reference/api/network.md',
    title: 'Network',
    seoTitle: 'Network API Reference: Route, Mock & Intercept',
    desc: 'Intercept, mock and modify network requests with the Route API (fulfill, continue, abort) and wait for requests and responses in iOS and Android tests.',
    startMarker: '### Network Interception',
    endMarker: '## ElementHandle',
  },
  {
    dest: 'reference/api/element-handle.md',
    title: 'ElementHandle',
    seoTitle: 'ElementHandle API: Tap, Type, Scroll & Drag',
    desc: 'Tap, type, scroll, drag and query elements with the lazy, auto-waiting ElementHandle and locator API, with every method, option and return type.',
    startMarker: '## ElementHandle',
    endMarker: '## Assertions',
  },
  {
    dest: 'reference/api/assertions.md',
    title: 'Assertions',
    seoTitle: 'Assertions API: Auto-Waiting expect for Mobile',
    desc: 'Auto-waiting expect assertions for mobile locators, such as toBeVisible, toHaveText and toHaveCount, plus generic value assertions and custom timeouts.',
    startMarker: '## Assertions',
    endMarker: '## Test Runner',
  },
  {
    dest: 'reference/api/test-runner.md',
    title: 'Test Runner',
    seoTitle: 'Test Runner API: test, describe, Hooks & Fixtures',
    desc: 'Define tests with test and describe, use hooks and fixtures, and set up projects, timeouts and retries with the Tapsmith test runner API for mobile apps.',
    startMarker: '## Test Runner',
    endMarker: '## API Request Fixture',
  },
  {
    dest: 'reference/api/request.md',
    title: 'Request Fixture',
    seoTitle: 'Request Fixture API: HTTP Requests in Mobile Tests',
    desc: 'Make HTTP requests to your backend from a mobile test with the request fixture, using baseURL and shared headers, to seed data or check server state.',
    startMarker: '## API Request Fixture',
    endMarker: '## Configuration',
  },
  // Skip ## Configuration — it has its own standalone doc
  {
    dest: 'reference/api/tracing.md',
    title: 'Tracing',
    seoTitle: 'Tracing API Reference: Record Mobile Test Traces',
    desc: 'Record step-by-step traces of a mobile test with screenshots, view hierarchy and network calls, and control when traces are kept, from the API or the CLI.',
    startMarker: '## Tracing',
    endMarker: '## Reporters',
  },
  {
    dest: 'reference/api/reporters.md',
    title: 'Reporters',
    seoTitle: 'Reporters API: Built-in & Custom Test Reporters',
    desc: 'Choose built-in reporters (list, line, dot, JSON, HTML, JUnit) or write a custom one to send Tapsmith mobile test results to your CI and dashboards.',
    startMarker: '## Reporters',
    endMarker: '## CLI',
  },
  {
    dest: 'reference/api/cli.md',
    title: 'CLI',
    seoTitle: 'CLI Reference: Run & Manage Mobile Tests',
    desc: 'The Tapsmith command-line interface: run tests, pick devices and projects, use watch, UI and trace modes, shard on CI and record video, with every flag.',
    startMarker: '## CLI',
    endMarker: '## WebView Testing',
  },
  {
    dest: 'reference/api/webview.md',
    title: 'WebView',
    seoTitle: 'WebView API Reference: CSS Selectors in Hybrid Apps',
    desc: 'Test hybrid apps from the WebView API: list and switch contexts, then use CSS selectors, locators and assertions inside web content on iOS and Android.',
    startMarker: '## WebView Testing',
    endMarker: null,
  },
]

// ─── Link rewriting rules ───

// Map from source filename to website path.
// The rewriter handles both `(file.md)` and `(./file.md)` forms,
// and strips any trailing `#anchor` since anchors rarely survive the split.
const LINK_MAP = {
  'locators.md': '/guides/locators/',
  'network.md': '/guides/network/',
  'react-native.md': '/guides/react-native/',
  'react-native-e2e-testing.md': '/guides/react-native-e2e-testing/',
  'playwright-for-mobile.md': '/guides/playwright-for-mobile/',
  'webview.md': '/guides/webview/',
  'trace-viewer.md': '/guides/trace-viewer/',
  'watch-mode.md': '/guides/watch-mode/',
  'ui-mode.md': '/guides/ui-mode/',
  'warm-reset.md': '/guides/warm-reset/',
  'parallel-and-sharding.md': '/guides/parallel-and-sharding/',
  'multi-device.md': '/guides/multi-device/',
  'debugging.md': '/guides/debugging/',
  'mcp-server.md': '/guides/mcp-server/',
  'agents.md': '/guides/agents/',
  'migrating-from-maestro.md': '/guides/migrating-from-maestro/',
  'migrating-from-detox.md': '/guides/migrating-from-detox/',
  'migrating-from-appium.md': '/guides/migrating-from-appium/',
  'ci-setup.md': '/platform/ci-setup/',
  'ios-physical-devices.md': '/platform/ios-physical-devices/',
  'ios-network-capture.md': '/platform/ios-network-capture/',
  'ios-physical-device-network-tracing.md': '/platform/ios-physical-device-network-tracing/',
  'getting-started.md': '/getting-started/',
  'writing-tests.md': '/writing-tests/',
  'configuration.md': '/reference/configuration/',
  'environment-variables.md': '/reference/environment-variables/',
  'telemetry.md': '/reference/telemetry/',
  'trace-format.md': '/reference/trace-format/',
}

// Build regex-based rewrites from the map
const LINK_REWRITES = Object.entries(LINK_MAP).map(([file, dest]) => {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [
    new RegExp(`\\((?:\\.\\/)?(?:docs\\/)?${escaped}(#[^)]*)?\\)`, 'g'),
    (_, anchor) => `(${dest}${anchor || ''})`,
  ]
})

// Links into api-reference.md (split into multiple pages): a heading's anchor
// goes to the sub-page that holds the heading, a link with no anchor to the
// first sub-page. An anchor with no sub-page to go to (a typo, a heading since
// renamed, or a heading of the unsplit Configuration section) stops the sync,
// since the link would otherwise land on the wrong page without the link
// validator noticing.
const API_REFERENCE_HOME = '/reference/api/locators/'
LINK_REWRITES.push([
  /\((?:\.\/)?api-reference\.md(#[^)]*)?\)/g,
  (_, anchor) => {
    if (!anchor) return `(${API_REFERENCE_HOME})`
    const url = API_ANCHORS.get(anchor.slice(1))
    if (!url) {
      throw new Error(
        `sync-docs: a link to api-reference.md${anchor} names no heading on a docs-site API page`,
      )
    }
    return `(${url})`
  },
])

// Cross-section anchors within the monolithic API reference that now
// point to content in different split files
LINK_REWRITES.push(
  [/\(#scoping\)/g, '(/reference/api/element-handle/)'],
  [/\(#video-recording\)/g, '(/reference/api/cli/)'],
  [/\(#api-request-fixture\)/g, '(/reference/api/request/)'],
  [/\(#reusable-auth-state\)/g, '(/reference/api/test-runner/)'],
  [/\(#projects\)/g, '(/reference/api/test-runner/)'],
  [/\(#strict-mode\)/g, '(/reference/api/locators/#strict-mode)'],
)

// ─── API reference anchors ───

const HEADING = /^#{1,6}\s+(.+?)\s*$/
const FENCE = /^\s*(```|~~~)/

/**
 * Map from the anchor GitHub gives a heading of api-reference.md to that
 * heading's URL on the sub-page holding it. GitHub numbers repeated headings
 * over the whole file (`#configuration-1`), Starlight over each page, so both
 * are counted. A sub-page drops its section's own heading: that anchor goes
 * to the page itself. A heading in a section with no sub-page (Configuration,
 * which configuration.md covers on the site) is left out, so a link to it
 * fails the sync like a dead anchor: link configuration.md instead.
 */
function apiAnchors() {
  const anchors = new Map()
  const path = join(DOCS, 'api-reference.md')
  if (!existsSync(path)) return anchors
  const lines = readFileSync(path, 'utf-8').split(/\r?\n/)

  // Line ranges of the sub-pages, located exactly as the split below does.
  const ranges = API_SPLITS.flatMap((split) => {
    const start = lines.findIndex((l) => l.startsWith(split.startMarker))
    if (start === -1) return []
    let end = split.endMarker
      ? lines.findIndex((l, i) => i > start && l.startsWith(split.endMarker))
      : lines.length
    if (end === -1) end = lines.length
    return [
      { start, end, page: `/${split.dest.replace(/\.md$/, '')}/`, slugger: new GithubSlugger() },
    ]
  })

  const fileSlugger = new GithubSlugger()
  let fenced = false
  lines.forEach((line, n) => {
    if (FENCE.test(line)) fenced = !fenced
    const m = !fenced && HEADING.exec(line)
    if (!m) return
    const text = m[1].replace(/`/g, '')
    const anchor = fileSlugger.slug(text)
    const range = ranges.find((r) => n >= r.start && n < r.end)
    if (!range) return
    anchors.set(
      anchor,
      n === range.start ? range.page : `${range.page}#${range.slugger.slug(text)}`,
    )
  })
  return anchors
}

const API_ANCHORS = apiAnchors()

// ─── Helpers ───

function rewriteLinks(content) {
  for (const [pattern, replacement] of LINK_REWRITES) {
    content = content.replace(pattern, replacement)
  }
  // Docs link the site's own pages that are not docs (the compare pages) by their full URL,
  // since the package ships the docs to read offline; on the site they stay on the site.
  content = content.replace(/\]\(https:\/\/tapsmith\.dev(\/[^)]*)\)/g, (_, path) => `](${path})`)
  // Docs reference images as `images/<file>` so they render on GitHub;
  // the images dir is copied flat into website/public, so serve from `/`.
  // Handles both inline `](images/...)` and reference-style `]: images/...`.
  content = content
    .replace(/\]\((?:\.\/)?images\//g, '](/')
    .replace(/\]:\s*(?:\.\/)?images\//g, ']: /')
  return content
}

function stripFirstHeading(content) {
  return content.replace(/^# .+(?:\r?\n)+/, '')
}

// `title` is the short sidebar label and H1; `seoTitle` is what search results
// show. Starlight lets a `<title>` entry in `head` replace the one it builds
// from `title`, but the replacement gets no " | Tapsmith" suffix, so add it.
const SEO_TITLE_SUFFIX = ' | Tapsmith'

function addFrontmatter(content, title, description, seoTitle) {
  const escape = (str) => str.replace(/"/g, '\\"')
  return `---\ntitle: "${escape(title)}"\ndescription: "${escape(description)}"\nhead:\n  - tag: title\n    content: "${escape(seoTitle + SEO_TITLE_SUFFIX)}"\n---\n\n${content}`
}

// ─── Package-manager tabs ───

const PM_TABS_MARKER = '<!-- package-manager-tabs -->'
const PM_TABS_BLOCK = /<!-- package-manager-tabs -->\r?\n```(\w+)\r?\n([\s\S]*?)\r?\n```/g
const PM_TABS_IMPORT = "import { Tabs, TabItem } from '@astrojs/starlight/components'"

function packageManagerTabs(content, src) {
  const tabbed = content.replace(PM_TABS_BLOCK, (_, lang, body) => {
    const items = body
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => line.replace(/^\s*#\s*/, ''))
      .map((line) => {
        const label = line.trim().split(/\s+/)[0]
        return `<TabItem label="${label}">\n\n\`\`\`${lang}\n${line}\n\`\`\`\n\n</TabItem>`
      })
    return `<Tabs syncKey="package-manager">\n${items.join('\n')}\n</Tabs>`
  })
  // A marker that matched no block would reach MDX as an HTML comment, which
  // MDX rejects with an error that does not name the cause.
  if (tabbed.includes(PM_TABS_MARKER)) {
    throw new Error(
      `sync-docs: ${src} has a "${PM_TABS_MARKER}" marker not followed by a fenced code block`,
    )
  }
  return tabbed
}

function ensureDir(filePath) {
  const dir = dirname(filePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

function writeDoc(destPath, content) {
  const fullPath = join(OUT, destPath)
  ensureDir(fullPath)
  writeFileSync(fullPath, content)
}

// ─── Clean output directory to remove stale files ───

if (existsSync(OUT)) rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

// ─── Sync individual doc files ───

let count = 0

for (const file of FILES) {
  const srcPath = join(DOCS, file.src)
  if (!existsSync(srcPath)) {
    console.warn(`  skip: ${file.src} (not found)`)
    continue
  }

  let content = readFileSync(srcPath, 'utf-8')
  content = stripFirstHeading(content)
  content = rewriteLinks(content)
  let dest = file.dest
  if (content.includes(PM_TABS_MARKER)) {
    content = `${PM_TABS_IMPORT}\n\n${packageManagerTabs(content, file.src)}`
    dest = dest.replace(/\.md$/, '.mdx')
  }
  content = addFrontmatter(content, file.title, file.desc, file.seoTitle)

  writeDoc(dest, content)
  count++
}

// ─── Split API reference ───

const apiRefPath = join(DOCS, 'api-reference.md')
if (existsSync(apiRefPath)) {
  const apiContent = readFileSync(apiRefPath, 'utf-8')
  const lines = apiContent.split(/\r?\n/)

  for (const split of API_SPLITS) {
    const startIdx = lines.findIndex((l) => l.startsWith(split.startMarker))
    if (startIdx === -1) {
      console.warn(`  skip api split: ${split.dest} (marker "${split.startMarker}" not found)`)
      continue
    }

    let endIdx
    if (split.endMarker) {
      endIdx = lines.findIndex((l, i) => i > startIdx && l.startsWith(split.endMarker))
      if (endIdx === -1) endIdx = lines.length
    } else {
      endIdx = lines.length
    }

    // Extract section, trim trailing --- dividers and blank lines
    let section = lines.slice(startIdx, endIdx).join('\n').trim()
    section = section.replace(/\n---\s*$/, '').trim()

    // Demote the section heading (## → remove, content starts clean)
    const droppedLevel = /^(#+) /.exec(section)?.[1].length ?? 2
    section = section.replace(/^##+ .+\n+/, '')
    // …and re-level the rest, so the page goes h1 → h2 → h3
    section = rebaseHeadings(section, droppedLevel)

    section = rewriteLinks(section)
    section = addFrontmatter(section, split.title, split.desc, split.seoTitle)

    writeDoc(split.dest, section)
    count++
  }
}

// ─── Copy images directory ───

const IMAGES_SRC = join(DOCS, 'images')
const IMAGES_DEST = join(ROOT, 'website', 'public')
if (existsSync(IMAGES_SRC)) {
  cpSync(IMAGES_SRC, IMAGES_DEST, { recursive: true })
}

console.log(`sync-docs: ${count} files written to src/content/docs/`)
