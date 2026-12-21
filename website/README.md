# Tapsmith Website

The [tapsmith.dev](https://tapsmith.dev) documentation site. Built with [Astro](https://astro.build) + [Starlight](https://starlight.astro.build).

## Development

```bash
cd website
npm ci
npm run dev       # http://localhost:4321
```

## Doc sync

Documentation lives in `docs/` at the repo root. The sync script copies it into the website at build time:

```bash
npm run sync-docs
```

This runs automatically as part of `npm run dev` and `npm run build`. Do not edit files in `src/content/docs/` directly — they are gitignored and regenerated on every build.

## Scripts

| Command                | Action                                     |
| :--------------------- | :----------------------------------------- |
| `npm run dev`          | Start dev server (syncs docs first)        |
| `npm run build`        | Production build (sync + build + validate) |
| `npm run typecheck`    | TypeScript checking                        |
| `npm run lint`         | ESLint                                     |
| `npm run format`       | Prettier (write)                           |
| `npm run format:check` | Prettier (check only)                      |
| `npm run knip`         | Unused code detection                      |
| `npm run lighthouse`   | Lighthouse CI on the built site (`dist/`)  |

## Performance and accessibility

- **Fonts.** Inter and JetBrains Mono are self-hosted from the `@fontsource-variable` packages through Astro's `fonts` setting (`astro.config.mjs`): latin subset, one variable file per family. `src/components/Fonts.astro` inlines their `@font-face` rules and preloads them; docs pages get it through the `Head` override, the homepage and `/benchmarks/` render it in their own `<head>`. Astro also generates a fallback face per family, Arial or Courier New resized to the font's metrics, so text doesn't shift when the font arrives. No page requests anything from another origin.
- **Images.** Images go through `astro:assets` (`<Image>`, `<Picture>`, `getImage`) so they get AVIF/WebP renditions, `srcset` widths and explicit dimensions: the homepage screenshots and phone, the logos (`src/components/SiteLogo.astro`, and `src/components/SiteTitle.astro` for docs pages), and the video posters (`src/components/PosterVideo.astro`, which picks a poster width for the player with a few lines of inline script, since `poster` has no `srcset`). Files in `public/` are served as they are, so put an image a page shows in `src/assets/` and import it. The homepage screenshots are imported from `docs/images/`.
- **Stylesheets** are inlined into each page (`build.inlineStylesheets`), so none blocks the first paint.

### Lighthouse CI

`npm run lighthouse` runs [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci) on the built site, so run `npm run build` first. It serves `dist/`, audits `/`, `/getting-started/`, `/reference/api/locators/`, `/benchmarks/` and `/compare/tapsmith-vs-maestro/` (the three compare pages share one template) three times each as a mid-range phone on a throttled mobile network, and checks the median run against `lighthouserc.cjs`. It needs Chrome installed. The CI `website` job runs it after the build.

- **Fail the job:** the accessibility, SEO and best-practices scores below 100; a failing `unsized-images`, `render-blocking-insight`, `image-delivery-insight` (oversized or old-format images), `canonical`, `meta-description`, `document-title`, `image-alt`, `heading-order` or `color-contrast` audit; any request to another origin (this is what keeps Google Fonts out); a page over its byte budget for everything, images or fonts.
- **Also fail the job (timing):** the performance score below 90, FCP over 1.8 s, LCP over 2.5 s, CLS over 0.1, TBT over 200 ms, each the median of 3 runs. Timings vary between runs on shared CI runners. If one turns out flaky, first check whether the page has crept close to the limit and fix the page; loosen the threshold only when the variance is the runner's, and never by demoting it to a warning.

Byte budgets are per page (mobile, transfer size). They live in `BUDGETS` in `lighthouserc.cjs`; each has headroom over what the page weighed when it was set, shown in brackets:

| Page                            | Total           | Images        | Fonts          |
| :------------------------------ | :-------------- | :------------ | :------------- |
| `/`                             | 200 KB (129 KB) | 60 KB (21 KB) | 100 KB (87 KB) |
| `/getting-started/`             | 260 KB (181 KB) | 25 KB (13 KB) | 100 KB (87 KB) |
| `/reference/api/locators/`      | 260 KB (178 KB) | 25 KB (13 KB) | 100 KB (87 KB) |
| `/benchmarks/`                  | 250 KB (153 KB) | 80 KB (37 KB) | 100 KB (87 KB) |
| `/compare/tapsmith-vs-maestro/` | 260 KB (163 KB) | 25 KB (13 KB) | 100 KB (87 KB) |

A new page is not audited until it is added to `PAGES` with its own budgets. In CI each report is uploaded to Lighthouse CI's temporary public storage (kept 7 days) and its link printed in the job log; locally they are written to `.lighthouseci/reports/`. To see why an audit fails, open the report and expand that audit.

## Comparison pages

The homepage comparison table and the `/compare/tapsmith-vs-<tool>/` pages (Maestro, Detox, Appium) share one data file, `src/lib/comparison.ts`: a mark and a one-line note per tool for each feature, and the primary source (the tool's own docs, repository, releases or issues) that each note was checked against. Each page's prose is `src/compare/<tool>.mdx`, and every claim it makes about the other tool links its source too. A claim that can't be checked against a primary source is left out.

The pages show when each tool's column was last verified, and against which release; the homepage shows the oldest of those dates. To refresh a tool, every few months or when it ships a major release:

1. Check its latest release and update `version` in `TOOLS`.
2. Open every `source` for that tool in `COMPARISON_ROWS` and every link in its `.mdx` page, and re-check each mark, note and sentence against it. Fix or remove what no longer holds; a changed mark changes the homepage table too.
3. Set `verified` to the day you finished. Only bump it after re-checking the whole column.

`npm test` (`scripts/comparison.test.mjs`) checks that every row has a mark, a note and a source for each tool, and that the pages' titles and descriptions stay in range. `npm run build` ends with `scripts/check-site-links.mjs`, which checks every link to the compare pages and `/benchmarks/`, and every link on them and on the homepage (the links validator only knows the docs pages).

## Deployment

Deployed to Cloudflare Pages by the "Deploy Website" workflow (`deploy-website.yml`). It runs when a release is published (`release.yml` starts it) and when the promo video is published, and can be run by hand from GitHub Actions. A merge to `main` alone does not deploy.

Every PR that changes `website/` or `docs/` gets a preview deployment (`preview-website.yml`), linked in a PR comment.

`wrangler.toml` holds the Pages project's settings, including its bindings.

## Search

- **Canonicals.** The homepage and `/benchmarks/` carry their own `<link rel="canonical">` to `tapsmith.dev`; docs pages get theirs from Starlight, and the 404 page none (`src/starlightRouteData.ts`). `www.tapsmith.dev` and the `pages.dev` hostname serve the same site, so these are what tell search engines which copy is the real one.
- **Structured data.** The homepage has an Organization, WebSite and SoftwareApplication graph, docs pages a BreadcrumbList from the sidebar group, `/benchmarks/` a TechArticle (`src/lib/structured-data.mjs`).
- **robots.txt.** `public/robots.txt` allows everything and names `sitemap-index.xml`. With Cloudflare's managed robots.txt on (Bot Preference Sync), Cloudflare prepends its content-signals comments to this file instead of replacing it, so the `Sitemap:` line survives.
- **Sitemap `<lastmod>`.** Each page's date is the last git commit of its source (`src/lib/lastmod.mjs`): the `docs/` file a docs page is synced from, the page's own source for `/` and `/benchmarks/`, the newest release date the generated changelog page lists for `/changelog/` (not git: it is built from GitHub Releases). The `/reference/api/*` pages are slices of one file (`docs/api-reference.md`), so a commit to any section would re-date all of them: they get none. In a shallow clone git cannot give those dates, so a page gets no `<lastmod>` rather than a wrong one; the workflows that build the site check out full history (`fetch-depth: 0`) for this.

## Canonical host

`functions/_middleware.ts` redirects the production `tapsmith.pages.dev` host to `https://tapsmith.dev` (path and query kept; 301, or 308 for methods other than GET and HEAD), so search engines don't index a duplicate. Only that exact host: PR previews (`<hash>.tapsmith.pages.dev`) are untouched, and Cloudflare already sends them `X-Robots-Tag: noindex`. Static files skip the function, so `public/_headers` sends `X-Robots-Tag: noindex` for everything on the `tapsmith.pages.dev` host. The host logic is in `analytics/canonical-host.ts`.

## Analytics

`functions/_middleware.ts` logs each HTML page view to [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/). It runs on the server, so ad and tracker blockers don't hide visits as they do from Cloudflare Web Analytics' browser script. Requests under `/_astro/` and `/pagefind/`, and for images, video, `.xml` and `.txt` files, skip it (`public/_routes.json`), so they don't use up the daily Functions request allowance. Every other response that isn't an HTML page is ignored by the middleware.

Each page view is one row in the `tapsmith_site_pageviews` dataset (PR previews write to `tapsmith_site_pageviews_preview`):

| Column    | Holds                                                                                                                             |
| :-------- | :-------------------------------------------------------------------------------------------------------------------------------- |
| `blob1`   | Host (`tapsmith.dev`, `www.tapsmith.dev`)                                                                                         |
| `blob2`   | Path                                                                                                                              |
| `blob3`   | Referrer host only, empty when there is none                                                                                      |
| `blob4`   | Country code                                                                                                                      |
| `blob5`   | `browser` or `bot` ([isbot](https://github.com/omrilotan/isbot)'s list, or no user agent)                                         |
| `blob6`   | HTTP status, so a 404 shows a broken inbound link                                                                                 |
| `blob7`   | `utm_source` query parameter, if any                                                                                              |
| `blob8`   | `Sec-Purpose` header (`prefetch`, `prefetch;prerender`) when the browser loaded the page before the visitor opened it, else empty |
| `double1` | Always 1                                                                                                                          |

No IP address, full user agent or cookie is kept. The logic is in `analytics/pageview.ts` and tested by `npm test`.

Query it with the [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/), using an API token with the Account Analytics Read permission. Analytics Engine samples at high volume, so count with `SUM(_sample_interval)`, not `COUNT()`. Referrers of human page views over the last 7 days:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/analytics_engine/sql" \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --data "SELECT blob3 AS referrer, SUM(_sample_interval) AS views
          FROM tapsmith_site_pageviews
          WHERE blob5 = 'browser' AND timestamp > NOW() - INTERVAL '7' DAY
          GROUP BY referrer ORDER BY views DESC"
```

`analytics/grafana-dashboard.json` is a Grafana dashboard over this dataset: totals, views over time, top pages, referrers, countries, `utm_source` campaigns, 404s with their referrers, and what bots fetch. To use it, install the [Altinity plugin for ClickHouse](https://grafana.com/grafana/plugins/vertamedia-clickhouse-datasource/) and add a data source of that type as [Cloudflare describes](https://developers.cloudflare.com/analytics/analytics-engine/grafana/): the SQL API URL above, every auth toggle off, and an `Authorization: Bearer <token>` custom header. Then import the JSON under Dashboards → New → Import and pick that data source.

Rows are kept for 3 months.
