// Lighthouse CI: audits the built site (dist/) in the CI `website` job and in
// `npm run lighthouse`. README.md § Lighthouse CI explains the checks.
//
// Audit ids are Lighthouse 13's: `image-delivery-insight` covers what
// `uses-responsive-images` and `modern-image-formats` used to, and
// `render-blocking-insight` replaced `render-blocking-resources`. An asserted id
// that Lighthouse no longer has fails the run ("auditRan"), so an upgrade that
// renames one can't silently drop a check.

// Lighthouse CI loads its config with require(), so this file is CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { existsSync } = require('node:fs')

// Without a build, every page 404s and Lighthouse reports only that it could not load it.
if (!existsSync(`${__dirname}/dist/index.html`)) {
  throw new Error('No built site in website/dist: run `npm run build` before `npm run lighthouse`.')
}

// Pages to audit. Each has its own byte budgets below, so a page added to the
// site later is not held to another page's numbers.
const PAGES = {
  home: '/',
  docs: '/getting-started/',
  apiReference: '/reference/api/locators/',
  benchmarks: '/benchmarks/',
  compare: '/compare/tapsmith-vs-maestro/',
}

const median = { aggregationMethod: 'median' }
const pass = ['error', { minScore: 1, ...median }]

// Byte budgets, in bytes of transfer, per page. Set with headroom above what
// the pages weigh after PILOT-1667 (README.md § Lighthouse CI lists both).
// Raise one deliberately in the PR that needs it, not to make a red run green.
const KB = 1024
const BUDGETS = {
  home: { total: 200 * KB, image: 60 * KB, font: 100 * KB },
  docs: { total: 260 * KB, image: 25 * KB, font: 100 * KB },
  apiReference: { total: 260 * KB, image: 25 * KB, font: 100 * KB },
  benchmarks: { total: 250 * KB, image: 80 * KB, font: 100 * KB },
  compare: { total: 260 * KB, image: 25 * KB, font: 100 * KB },
}

const budgetAssertions = ({ total, image, font }) => ({
  'resource-summary:total:size': ['error', { maxNumericValue: total, ...median }],
  'resource-summary:image:size': ['error', { maxNumericValue: image, ...median }],
  'resource-summary:font:size': ['error', { maxNumericValue: font, ...median }],
})

/** Matches the audited URL of one page, whatever port the static server picked. */
const urlPattern = (path) => `^https?://[^/]+${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`

module.exports = {
  ci: {
    collect: {
      staticDistDir: './dist',
      url: Object.values(PAGES).map((path) => `http://localhost${path}`),
      numberOfRuns: 3,
      // Lighthouse's default: a mid-range phone on a throttled mobile network
      settings: { formFactor: 'mobile' },
    },
    assert: {
      assertMatrix: [
        {
          matchingUrlPattern: '.*',
          assertions: {
            // Deterministic: the same build gives the same answer every run, so these fail the job
            'categories:seo': pass,
            'categories:accessibility': pass,
            'unsized-images': pass,
            'render-blocking-insight': pass,
            'image-delivery-insight': pass,
            canonical: pass,
            'meta-description': pass,
            'document-title': pass,
            'image-alt': pass,
            'heading-order': pass,
            'color-contrast': pass,
            // The site makes no request to another origin. This is what keeps Google
            // Fonts (fonts.googleapis.com, fonts.gstatic.com) from coming back.
            'resource-summary:third-party:count': ['error', { maxNumericValue: 0, ...median }],

            // Timing varies between runs on shared runners, so these only warn.
            // TODO(PILOT-1667 follow-up): promote CLS and LCP to error once a week or
            // two of CI logs shows how much they vary.
            'categories:performance': ['warn', { minScore: 0.9, ...median }],
            'largest-contentful-paint': ['warn', { maxNumericValue: 2500, ...median }],
            'cumulative-layout-shift': ['warn', { maxNumericValue: 0.1, ...median }],
            'total-blocking-time': ['warn', { maxNumericValue: 200, ...median }],
          },
        },
        ...Object.entries(PAGES).map(([page, path]) => ({
          matchingUrlPattern: urlPattern(path),
          assertions: budgetAssertions(BUDGETS[page]),
        })),
      ],
    },
    upload: {
      // In CI every report is uploaded and its link printed in the job log, so a
      // red check links straight to the report with no artifact to download. They
      // stay public for 7 days, which is fine: they show only this public site.
      // A local run writes them to .lighthouseci/reports/ instead.
      target: process.env.CI ? 'temporary-public-storage' : 'filesystem',
      outputDir: './.lighthouseci/reports',
    },
  },
}
