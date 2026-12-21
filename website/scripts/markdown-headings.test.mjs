import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { rebaseHeadings } from '../src/lib/markdown-headings.mjs'

describe('rebaseHeadings', () => {
  it('makes the dropped `##` section heading’s children h2, and theirs h3', () => {
    assert.equal(
      rebaseHeadings('### `device.tap()`\n\ntext\n\n#### Options\n\n###### Deep', 2),
      '## `device.tap()`\n\ntext\n\n### Options\n\n##### Deep',
    )
  })

  it('makes the children of a dropped `###` heading h2 too, not h3', () => {
    assert.equal(
      rebaseHeadings(
        '#### `device.route()`\n\n##### Options\n\n### Route\n\n#### `route.abort()`',
        3,
      ),
      '## `device.route()`\n\n### Options\n\n## Route\n\n### `route.abort()`',
    )
  })

  it('keeps a later section that is a sibling of the dropped heading above its own subsections', () => {
    assert.equal(
      rebaseHeadings('### `tapsmith test`\n\n## Video recording\n\n### Modes\n\n#### Detail', 2),
      '## `tapsmith test`\n\n## Video recording\n\n### Modes\n\n#### Detail',
    )
  })

  it('leaves lines that only start with # alone', () => {
    const md = '#hashtag\n\n####### seven is not a heading'
    assert.equal(rebaseHeadings(md, 2), md)
  })

  it('leaves comment lines inside fenced code alone', () => {
    const md = '```sh\n### not a heading\n```\n\n### Heading\n\n~~~\n#### also code\n~~~'
    assert.equal(
      rebaseHeadings(md, 2),
      '```sh\n### not a heading\n```\n\n## Heading\n\n~~~\n#### also code\n~~~',
    )
  })

  it('only closes a fence with the same marker, at least as long', () => {
    const md = '````md\n```\n### inside\n```\n````\n### outside'
    assert.equal(rebaseHeadings(md, 2), '````md\n```\n### inside\n```\n````\n## outside')
  })
})
