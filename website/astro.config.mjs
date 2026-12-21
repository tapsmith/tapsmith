// @ts-check
import { defineConfig, fontProviders } from 'astro/config'
import starlight from '@astrojs/starlight'
import starlightLinksValidator from 'starlight-links-validator'
import starlightImageZoom from 'starlight-image-zoom'
import starlightLlmsTxt from 'starlight-llms-txt'
import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'
import emailOff from './integrations/email-off.mjs'
import { withLastmod } from './src/lib/lastmod.mjs'

// Latin subset of the variable fonts, as Google Fonts served it to these pages
/** @type {[string, ...string[]]} */
const LATIN_RANGE = [
  'U+0000-00FF',
  'U+0131',
  'U+0152-0153',
  'U+02BB-02BC',
  'U+02C6',
  'U+02DA',
  'U+02DC',
  'U+0304',
  'U+0308',
  'U+0329',
  'U+2000-206F',
  'U+20AC',
  'U+2122',
  'U+2191',
  'U+2193',
  'U+2212',
  'U+2215',
  'U+FEFF',
  'U+FFFD',
]

export default defineConfig({
  site: 'https://tapsmith.dev',
  // Self-hosted from the @fontsource-variable packages: no request leaves the site,
  // the @font-face CSS is inlined by <Font> (src/components/Fonts.astro), and the
  // metric-adjusted fallback faces Astro generates keep the swap from shifting layout.
  // A generic family must come last in `fallbacks` for those to be generated.
  fonts: [
    {
      provider: fontProviders.local(),
      name: 'Inter',
      cssVariable: '--font-inter',
      fallbacks: ['sans-serif'],
      options: {
        variants: [
          {
            src: ['@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'],
            weight: '100 900',
            style: 'normal',
            unicodeRange: LATIN_RANGE,
          },
        ],
      },
    },
    {
      provider: fontProviders.local(),
      name: 'JetBrains Mono',
      cssVariable: '--font-jetbrains-mono',
      fallbacks: ['monospace'],
      options: {
        variants: [
          {
            src: [
              '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
            ],
            weight: '100 800',
            style: 'normal',
            unicodeRange: LATIN_RANGE,
          },
        ],
      },
    },
  ],
  integrations: [
    starlight({
      title: 'Tapsmith',
      logo: {
        light: './src/assets/logo.png',
        dark: './src/assets/logo-dark.png',
        replacesTitle: true,
      },
      // Starlight emits og:title/description per page but no image; this gives
      // shared docs links the same preview card as the homepage
      head: [
        {
          tag: 'meta',
          attrs: { property: 'og:image', content: 'https://tapsmith.dev/og-image.jpg' },
        },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        {
          tag: 'meta',
          attrs: {
            property: 'og:image:alt',
            content: 'Tapsmith: the web testing experience, on mobile',
          },
        },
        {
          tag: 'meta',
          attrs: { name: 'twitter:image', content: 'https://tapsmith.dev/og-image.jpg' },
        },
      ],
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/tapsmith/tapsmith' }],
      plugins: [
        // It knows only the docs pages, so links to the custom pages (the compare pages and
        // the benchmarks) are left to scripts/check-site-links.mjs, which checks the build.
        starlightLinksValidator({ exclude: ['/compare/**', '/benchmarks/'] }),
        starlightImageZoom(),
        // /llms.txt, /llms-full.txt and /llms-small.txt. Coding agents read the
        // site before the installed docs, so llms.txt opens with the setup they
        // should follow; docs/agents.md has the full loop.
        starlightLlmsTxt({
          description:
            'Tapsmith is a mobile app testing framework for iOS and Android with a Playwright-style TypeScript API: locators, auto-waiting, assertions, network mocking, a trace viewer, UI mode and an MCP server for coding agents.',
          details: [
            'Setting Tapsmith up in a project as a coding agent ([full guide](https://tapsmith.dev/guides/agents/)):',
            '',
            '1. Install it: `npm install -D tapsmith` (or `pnpm add -D tapsmith`, `yarn add -D tapsmith`). It needs Node.js 22.12 or newer.',
            '2. Diagnose the machine: `npx tapsmith doctor --json`. Every failing check has a `fix`.',
            '3. Have a build of the app for init to point at (an APK, or a simulator `.app`). Use an existing one, else build the app.',
            '4. Configure: `npx tapsmith init --yes --json`. Do not hand-write `tapsmith.config.ts`: edit the one init writes.',
            '5. Keep the Tapsmith section init adds to `AGENTS.md`. It goes alongside the content already in the file, so `--no-agents-md` is not needed to keep that.',
            '6. Prove the loop: `npx tapsmith verify --json`, then `npx tapsmith test`.',
            "7. Tell the user to install the Tapsmith plugin for their agent (the MCP server and a test-writing skill), which init's `nextSteps` lists: `claude plugin marketplace add tapsmith/tapsmith && claude plugin install tapsmith@tapsmith` (Claude Code), `codex plugin marketplace add tapsmith/tapsmith && codex plugin add tapsmith@tapsmith` (Codex).",
            '',
            'The npm package ships the docs for its own version: once it is installed, read `node_modules/tapsmith/docs/agents.md`, which may be newer than this site.',
          ].join('\n'),
          promote: ['guides/agents', 'getting-started'],
        }),
      ],
      // Breadcrumb structured data, and no canonical on the 404 page
      routeMiddleware: './src/starlightRouteData.ts',
      customCss: ['./src/styles/global.css'],
      components: {
        // Adds the self-hosted fonts to every docs page's <head>
        Head: './src/components/Head.astro',
        // Serves the logo resized and in WebP
        SiteTitle: './src/components/SiteTitle.astro',
      },
      expressiveCode: {
        themes: ['github-dark', 'github-light'],
      },
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { label: 'Installation & First Test', slug: 'getting-started' },
            { label: 'Writing Tests', slug: 'writing-tests' },
            { label: 'Playwright for Mobile Apps', slug: 'guides/playwright-for-mobile' },
            { label: 'Testing React Native Apps', slug: 'guides/react-native-e2e-testing' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'Locators', slug: 'guides/locators' },
            { label: 'Network Interception', slug: 'guides/network' },
            { label: 'React Native & Expo', slug: 'guides/react-native' },
            { label: 'WebView Testing', slug: 'guides/webview' },
            { label: 'Trace Viewer', slug: 'guides/trace-viewer' },
            { label: 'Watch Mode', slug: 'guides/watch-mode' },
            { label: 'UI Mode', slug: 'guides/ui-mode' },
            { label: 'Warm App Reset', slug: 'guides/warm-reset' },
            { label: 'Parallel Execution', slug: 'guides/parallel-and-sharding' },
            { label: 'Multi-Device Tests', slug: 'guides/multi-device' },
            { label: 'Debugging', slug: 'guides/debugging' },
            { label: 'MCP Server', slug: 'guides/mcp-server' },
            { label: 'AI Coding Agents', slug: 'guides/agents' },
          ],
        },
        {
          label: 'Migrating',
          items: [
            { label: 'From Maestro', slug: 'guides/migrating-from-maestro' },
            { label: 'From Detox', slug: 'guides/migrating-from-detox' },
            { label: 'From Appium', slug: 'guides/migrating-from-appium' },
          ],
        },
        {
          label: 'Compare',
          items: [
            { label: 'Tapsmith vs Maestro', link: '/compare/tapsmith-vs-maestro/' },
            { label: 'Tapsmith vs Detox', link: '/compare/tapsmith-vs-detox/' },
            { label: 'Tapsmith vs Appium', link: '/compare/tapsmith-vs-appium/' },
          ],
        },
        {
          label: 'Platform',
          items: [
            { label: 'CI Setup', slug: 'platform/ci-setup' },
            { label: 'iOS Physical Devices', slug: 'platform/ios-physical-devices' },
            { label: 'iOS Network Capture', slug: 'platform/ios-network-capture' },
            {
              label: 'iOS Device Network Tracing',
              slug: 'platform/ios-physical-device-network-tracing',
            },
          ],
        },
        {
          label: 'API Reference',
          items: [
            { label: 'Locators', slug: 'reference/api/locators' },
            { label: 'Device', slug: 'reference/api/device' },
            { label: 'ElementHandle', slug: 'reference/api/element-handle' },
            { label: 'Assertions', slug: 'reference/api/assertions' },
            { label: 'Network', slug: 'reference/api/network' },
            { label: 'WebView', slug: 'reference/api/webview' },
            { label: 'Test Runner', slug: 'reference/api/test-runner' },
            { label: 'Request Fixture', slug: 'reference/api/request' },
            { label: 'Tracing', slug: 'reference/api/tracing' },
            { label: 'Reporters', slug: 'reference/api/reporters' },
            { label: 'CLI', slug: 'reference/api/cli' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Configuration', slug: 'reference/configuration' },
            { label: 'Environment Variables', slug: 'reference/environment-variables' },
            { label: 'Telemetry', slug: 'reference/telemetry' },
            { label: 'Trace Archive Format', slug: 'reference/trace-format' },
          ],
        },
        { label: 'Changelog', slug: 'changelog' },
        { label: 'Benchmarks', link: '/benchmarks/' },
      ],
    }),
    // Starlight adds this integration itself; declaring it here is how <lastmod> gets in
    sitemap({ serialize: withLastmod() }),
    emailOff(),
  ],
  // Inline every stylesheet into the page. A linked one blocks the first paint
  // for its own round trip (Lighthouse's render-blocking check, asserted in
  // lighthouserc.cjs); the largest is about 5 KB compressed.
  build: { inlineStylesheets: 'always' },
  vite: {
    plugins: [tailwindcss()],
  },
})
