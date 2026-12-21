import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { promoteHeadings } from '../src/lib/markdown-headings.mjs'

describe('promoteHeadings', () => {
  it('raises headings of level 3 to 6 by one', () => {
    assert.equal(
      promoteHeadings('### `device.tap()`\n\ntext\n\n#### Options\n\n###### Deep'),
      '## `device.tap()`\n\ntext\n\n### Options\n\n##### Deep',
    )
  })

  it('leaves level 1 and 2 headings, and lines that only start with #, alone', () => {
    const md = '# Title\n\n## Section\n\n#hashtag\n\n####### seven is not a heading'
    assert.equal(promoteHeadings(md), md)
  })

  it('leaves comment lines inside fenced code alone', () => {
    const md = '```sh\n### not a heading\n```\n\n### Heading\n\n~~~\n#### also code\n~~~'
    assert.equal(
      promoteHeadings(md),
      '```sh\n### not a heading\n```\n\n## Heading\n\n~~~\n#### also code\n~~~',
    )
  })

  it('only closes a fence with the same marker, at least as long', () => {
    const md = '````md\n```\n### inside\n```\n````\n### outside'
    assert.equal(promoteHeadings(md), '````md\n```\n### inside\n```\n````\n## outside')
  })
})
