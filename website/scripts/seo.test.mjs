// The search-facing outputs of the site: sitemap <lastmod> dates, structured data, robots.txt.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  hasFullHistory,
  lastCommitDate,
  lastmodFor,
  changelogDate,
  sourcesFor,
  withLastmod,
} from '../src/lib/lastmod.mjs'
import { seoProblems } from '../src/lib/seo-build-checks.mjs'
import { breadcrumbList, homepageGraph, jsonLdScript } from '../src/lib/structured-data.mjs'

const WEBSITE = join(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'tapsmith-seo-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

function git(cwd, args, date) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      // annotated tags need a committer identity; CI runners have no usable default
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  })
}

/** A repo with docs/a.md changed on 2026-01-10 then 2026-03-05, docs/b.md only on 2026-01-10. */
function makeRepo() {
  const root = mkdtempSync(join(scratch, 'repo-'))
  const run = (args, date) => git(root, args, date)
  const commit = (message, date) =>
    run(
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message],
      date,
    )
  run(['init', '-q', '-b', 'main'], '2026-01-01T00:00:00Z')
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs', 'a.md'), 'a1')
  writeFileSync(join(root, 'docs', 'b.md'), 'b1')
  run(['add', '.'], '2026-01-10T12:00:00Z')
  commit('first', '2026-01-10T12:00:00+02:00')
  run(['tag', 'v1.0.0'], '2026-01-10T12:00:00Z')
  writeFileSync(join(root, 'docs', 'a.md'), 'a2')
  run(['add', '.'], '2026-03-05T08:30:00Z')
  commit('second', '2026-03-05T08:30:00Z')
  run(['tag', '-a', '-m', 'v1.1.0', 'v1.1.0'], '2026-03-06T00:00:00Z')
  run(['tag', 'not-a-release'], '2026-04-01T00:00:00Z')
  return root
}

describe('lastCommitDate', () => {
  const repo = makeRepo()

  it('is the date of the newest commit touching the file, in UTC', () => {
    assert.equal(lastCommitDate(['docs/a.md'], repo), '2026-03-05T08:30:00.000Z')
    assert.equal(lastCommitDate(['docs/b.md'], repo), '2026-01-10T10:00:00.000Z')
  })

  it('takes the newest across several paths', () => {
    assert.equal(lastCommitDate(['docs/b.md', 'docs/a.md'], repo), '2026-03-05T08:30:00.000Z')
  })

  it('is undefined for a path that does not exist', () => {
    assert.equal(lastCommitDate(['docs/missing.md'], repo), undefined)
  })

  it('is undefined for a file git has never committed', () => {
    writeFileSync(join(repo, 'docs', 'new.md'), 'x')
    assert.equal(lastCommitDate(['docs/new.md'], repo), undefined)
  })

  it('is undefined in a shallow clone, where every file would get the one fetched commit date', () => {
    const shallow = join(scratch, 'shallow')
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo}`, shallow])
    assert.equal(hasFullHistory(shallow), false)
    assert.equal(lastCommitDate(['docs/b.md'], shallow), undefined)
    assert.equal(lastmodFor('https://tapsmith.dev/guides/b/', shallow), undefined)
    assert.equal(hasFullHistory(repo), true)
  })

  it('is undefined outside a git repository', () => {
    const plain = mkdtempSync(join(scratch, 'plain-'))
    mkdirSync(join(plain, 'docs'))
    writeFileSync(join(plain, 'docs', 'a.md'), 'x')
    assert.equal(lastCommitDate(['docs/a.md'], plain), undefined)
  })
})

describe('changelogDate', () => {
  const page = (body) => {
    const root = mkdtempSync(join(scratch, 'changelog-'))
    const dir = join(root, 'website', 'src', 'content', 'docs')
    mkdirSync(dir, { recursive: true })
    if (body !== undefined) writeFileSync(join(dir, 'changelog.md'), body)
    return root
  }

  it('is the newest release date on the page, as a UTC midnight', () => {
    const root = page(
      '## v0.10.0\n\n_Released December 21, 2026_\n\n## v0.9.2\n\n_Released December 8, 2026_\n\n## v0.9.0\n\n_Released March 3, 2026_\n',
    )
    assert.equal(changelogDate(root), '2026-12-21T00:00:00.000Z')
  })

  it('counts a pre-release, which sync-releases heads with a suffix', () => {
    const root = page('_Released December 21, 2026 · pre-release_\n\n_Released December 8, 2026_\n')
    assert.equal(changelogDate(root), '2026-12-21T00:00:00.000Z')
  })

  it('does not depend on the order of the releases', () => {
    const root = page('_Released March 3, 2026_\n\n_Released November 30, 2026_\n')
    assert.equal(changelogDate(root), '2026-11-30T00:00:00.000Z')
  })

  it('is undefined for the placeholder page, and when there is no page', () => {
    assert.equal(
      changelogDate(page('Release notes will appear here once the first version is published.\n')),
      undefined,
    )
    assert.equal(changelogDate(page()), undefined)
  })

  it('ignores a date in release notes that is not a release heading', () => {
    assert.equal(changelogDate(page('Shipped on _Released June 1, 2020_ in text\n')), undefined)
  })
})

describe('lastmodFor and withLastmod', () => {
  const repo = makeRepo()

  it('dates a docs page from the doc it is synced from', () => {
    assert.equal(lastmodFor('https://tapsmith.dev/guides/a/', repo), '2026-03-05T08:30:00.000Z')
    assert.equal(lastmodFor('https://tapsmith.dev/b/', repo), '2026-01-10T10:00:00.000Z')
  })

  it('dates the changelog from the releases it lists', () => {
    const dir = join(repo, 'website', 'src', 'content', 'docs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'changelog.md'), '_Released March 6, 2026_\n')
    assert.equal(lastmodFor('https://tapsmith.dev/changelog/', repo), '2026-03-06T00:00:00.000Z')
  })

  it('gives a page it cannot date no lastmod', () => {
    assert.equal(lastmodFor('https://tapsmith.dev/guides/unknown/', repo), undefined)
  })

  it('adds lastmod to a sitemap item, and leaves an undatable one untouched', () => {
    const serialize = withLastmod(repo)
    assert.deepEqual(serialize({ url: 'https://tapsmith.dev/guides/a/', priority: 1 }), {
      url: 'https://tapsmith.dev/guides/a/',
      priority: 1,
      lastmod: '2026-03-05T08:30:00.000Z',
    })
    const item = { url: 'https://tapsmith.dev/guides/unknown/' }
    assert.deepEqual(serialize(item), item)
  })
})

describe('sourcesFor', () => {
  it('maps the pages that are not synced docs', () => {
    assert.deepEqual(sourcesFor('/'), [
      'website/src/pages/index.astro',
      'website/src/lib/comparison.ts',
    ])
    assert.deepEqual(sourcesFor('/compare/tapsmith-vs-detox/'), [
      'website/src/compare/detox.mdx',
      'website/src/lib/comparison.ts',
      'website/src/components/ComparisonTable.astro',
      'website/src/components/ComparePage.astro',
    ])
    assert.ok(sourcesFor('/benchmarks/')?.includes('website/src/pages/benchmarks.astro'))
  })

  // api-reference.md is split into the /reference/api/* pages; a commit to one section would
  // re-date all of them, so they get no date rather than a wrong one.
  it('gives the pages split out of one source file no source', () => {
    assert.equal(
      sourcesFor('/reference/api/device/', () => true),
      undefined,
    )
    assert.equal(
      sourcesFor('/reference/api/assertions/', () => true),
      undefined,
    )
  })

  // lastmod finds a docs page's source by its URL's last segment; sync-docs.mjs chooses the URL.
  // Read from its text (it runs the sync on import), without depending on how the table is laid out.
  it('holds for every page scripts/sync-docs.mjs syncs: the URL is named after the source file', () => {
    const syncDocs = readFileSync(join(WEBSITE, 'scripts', 'sync-docs.mjs'), 'utf-8')
    const pairs = [...syncDocs.matchAll(/src:\s*'([^']+\.md)',\s*dest:\s*'([^']+\.md)'/g)]
    assert.ok(pairs.length >= 20, `found only ${pairs.length} src/dest pairs in sync-docs.mjs`)
    for (const [, src, dest] of pairs) {
      assert.equal(basename(dest), basename(src), `${src} is synced to ${dest}`)
      const pathname = `/${dest.replace(/\.md$/, '')}/`
      assert.deepEqual(
        sourcesFor(pathname, () => true),
        [`docs/${src}`],
      )
    }
  })
})

describe('homepage structured data', () => {
  const graph = homepageGraph()
  const byType = (type) => graph['@graph'].find((node) => node['@type'] === type)

  it('has an Organization, a WebSite and a SoftwareApplication', () => {
    assert.deepEqual(
      graph['@graph'].map((node) => node['@type']),
      ['Organization', 'WebSite', 'SoftwareApplication'],
    )
    assert.equal(graph['@context'], 'https://schema.org')
  })

  it('describes the application as free developer tooling', () => {
    const app = byType('SoftwareApplication')
    assert.equal(app.applicationCategory, 'DeveloperApplication')
    assert.equal(app.operatingSystem, 'iOS, Android, macOS, Linux')
    assert.equal(app.offers.price, '0')
    assert.equal(app.url, 'https://tapsmith.dev/')
    assert.ok(app.sameAs.includes('https://github.com/tapsmith/tapsmith'))
    assert.ok(app.sameAs.includes('https://www.npmjs.com/package/tapsmith'))
  })

  it('gives the Organization a name, url and logo, and cross-references by @id', () => {
    const org = byType('Organization')
    assert.deepEqual(
      [org.name, org.url, org.logo],
      ['Tapsmith', 'https://tapsmith.dev/', 'https://tapsmith.dev/logo.png'],
    )
    assert.equal(byType('WebSite').publisher['@id'], org['@id'])
  })

  it('round-trips through JSON, with < escaped so a string cannot close the script', () => {
    const text = jsonLdScript({ name: '</script><b>' })
    assert.ok(!text.includes('<'))
    assert.deepEqual(JSON.parse(text), { name: '</script><b>' })
  })
})

describe('breadcrumbList', () => {
  const link = (label, href, isCurrent = false) => ({ type: 'link', label, href, isCurrent })
  const sidebar = [
    {
      type: 'group',
      label: 'Guides',
      entries: [
        link('Locators', '/guides/locators/'),
        link('Watch Mode', '/guides/watch-mode/', true),
      ],
    },
    {
      type: 'group',
      label: 'API',
      entries: [{ type: 'group', label: 'Nested', entries: [link('Deep', '/deep/')] }],
    },
    link('Changelog', '/changelog/'),
  ]

  it('is Home, the sidebar group, then the page; only the last crumb has no URL', () => {
    assert.deepEqual(breadcrumbList(sidebar), {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://tapsmith.dev/' },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Guides',
          item: 'https://tapsmith.dev/guides/locators/',
        },
        { '@type': 'ListItem', position: 3, name: 'Watch Mode' },
      ],
    })
  })

  it('handles a top-level page', () => {
    const top = breadcrumbList([link('Changelog', '/changelog/', true)])
    assert.deepEqual(
      top.itemListElement.map((i) => i.name),
      ['Home', 'Changelog'],
    )
  })

  it('handles nested groups', () => {
    const deep = breadcrumbList([
      {
        type: 'group',
        label: 'API',
        entries: [
          link('Intro', '/intro/'),
          {
            type: 'group',
            label: 'Nested',
            entries: [link('Shallow', '/shallow/'), link('Deep', '/deep/', true)],
          },
        ],
      },
    ])
    assert.deepEqual(
      deep.itemListElement.map((i) => i.name),
      ['Home', 'API', 'Nested', 'Deep'],
    )
  })

  it('leaves out the group crumb on the first page of its group, which it would point at itself', () => {
    const first = breadcrumbList([
      {
        type: 'group',
        label: 'Guides',
        entries: [
          link('Locators', '/guides/locators/', true),
          link('Watch Mode', '/guides/watch-mode/'),
        ],
      },
    ])
    assert.deepEqual(
      first.itemListElement.map((i) => [i.name, i.item]),
      [
        ['Home', 'https://tapsmith.dev/'],
        ['Locators', undefined],
      ],
    )
  })

  it('is undefined for a page that is not in the sidebar', () => {
    assert.equal(breadcrumbList([link('A', '/a/')]), undefined)
    assert.equal(breadcrumbList([]), undefined)
  })
})

describe('public/robots.txt', () => {
  const lines = readFileSync(join(WEBSITE, 'public', 'robots.txt'), 'utf-8').split('\n')

  it('allows crawling and names the sitemap index', () => {
    assert.ok(lines.includes('User-agent: *'))
    assert.ok(lines.includes('Allow: /'))
    assert.ok(lines.includes('Sitemap: https://tapsmith.dev/sitemap-index.xml'))
  })
})

describe('seoProblems (the built-site check)', () => {
  const ld = (data) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`
  const good = {
    home: '<link rel="canonical" href="https://tapsmith.dev/">' + ld(homepageGraph()),
    notFound: '<title>404</title>',
    docsPage:
      '<link rel="canonical" href="https://tapsmith.dev/guides/locators/"/>' +
      ld({ '@type': 'BreadcrumbList' }),
    comparePage:
      '<link rel="canonical" href="https://tapsmith.dev/compare/tapsmith-vs-maestro/"/>' +
      ld({ '@type': 'TechArticle' }) +
      ld({ '@type': 'BreadcrumbList' }),
    sitemap:
      '<url><loc>https://tapsmith.dev/</loc><lastmod>2026-12-21T12:23:16.000Z</lastmod></url>' +
      '<url><loc>https://tapsmith.dev/getting-started/</loc><lastmod>2026-12-11T14:10:54.000Z</lastmod></url>' +
      '<url><loc>https://tapsmith.dev/compare/tapsmith-vs-maestro/</loc><lastmod>2026-12-21T15:00:00.000Z</lastmod></url>',
    robots: 'User-agent: *\nAllow: /\n\nSitemap: https://tapsmith.dev/sitemap-index.xml\n',
    fullHistory: true,
  }

  it('accepts a correctly built site', () => {
    assert.deepEqual(seoProblems(good), [])
  })

  it('names each thing that is missing', () => {
    const dup = '<link rel="canonical" href="https://tapsmith.dev/">'
    assert.match(seoProblems({ ...good, home: dup + good.home })[0], /exactly one canonical/)
    assert.match(
      seoProblems({ ...good, home: '<link rel="canonical" href="https://www.tapsmith.dev/">' })[0],
      /exactly one canonical/,
    )
    assert.ok(seoProblems({ ...good, home: dup }).some((p) => /no Organization/.test(p)))
    assert.match(seoProblems({ ...good, notFound: dup })[0], /404 page/)
    // attribute order and quoting do not hide a canonical
    for (const tag of ['<link href="/404/" rel="canonical">', '<link rel=canonical href=/404/>']) {
      assert.match(seoProblems({ ...good, notFound: tag })[0], /404 page/)
    }
    assert.match(seoProblems({ ...good, docsPage: '<p>x</p>' })[0], /BreadcrumbList/)
    assert.match(seoProblems({ ...good, robots: 'User-agent: *\n' })[0], /Sitemap/)
    const noArticle = good.comparePage.replace('TechArticle', 'WebPage')
    assert.match(
      seoProblems({ ...good, comparePage: noArticle })[0],
      /compare page has no TechArticle/,
    )
    assert.match(
      seoProblems({ ...good, comparePage: good.comparePage.replace(/<link[^>]*>/, '') })[0],
      /compare page needs exactly one canonical/,
    )
  })

  it('wants lastmod with full history, and tolerates none in a shallow clone', () => {
    const undated = { ...good, sitemap: '<url><loc>https://tapsmith.dev/</loc></url>' }
    assert.match(seoProblems(undated)[0], /no <lastmod>/)
    const noDocs = { ...good, sitemap: good.sitemap.split('<url>').slice(0, 2).join('<url>') }
    assert.match(seoProblems(noDocs)[0], /getting-started/)
    assert.deepEqual(seoProblems({ ...undated, fullHistory: false }), [])
    assert.match(
      seoProblems({ ...good, sitemap: '<lastmod>not a date</lastmod>' })[0],
      /not a date/,
    )
  })
})
