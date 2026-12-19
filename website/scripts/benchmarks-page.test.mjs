// Astro, unlike JSX, renders a line break between markup and the punctuation that follows it as a
// space ("every suite , so read"). Prettier formats markup inside {…} as JSX, where that break is
// harmless, so it puts such breaks back unless the paragraph carries a prettier-ignore comment or
// builds the sentence as one string. This guards the benchmarks page against them.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

/**
 * Template lines (frontmatter, style and script blanked out) where a line break precedes
 * punctuation.
 */
export function spacesBeforePunctuation(source) {
  const blank = (block) => block.replace(/[^\n]/g, '')
  const lines = source
    .replace(/^---\n[\s\S]*?\n---\n/, blank)
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/g, blank)
    .split('\n')
  return lines.flatMap((line, i) => {
    const text = line.trim()
    const leading = /^([,.;!]|\)[.;])(\s|\{|<|$)/.test(text)
    // A conditional on its own line whose branch starts with punctuation, or that punctuation
    // follows (left after the break when the condition is false).
    const branch =
      /^\{[^{}]*(&&|\?)\s*(<>|`|')\s*[,.;]/.test(text) ||
      /^\{[^\s}][^}]*?(&&|\?).*\}[,.;](\s|$)/.test(text)
    return leading || branch ? [`${i + 1}: ${text}`] : []
  })
}

describe('benchmarks page copy', () => {
  it('finds a line break before punctuation', () => {
    assert.deepEqual(
      spacesBeforePunctuation('<p>\n  <a href="x">every suite</a>\n  , so read\n</p>'),
      ['3: , so read'],
    )
    assert.deepEqual(
      spacesBeforePunctuation('<p>\n  work\n  {n != null && <>, {n} runs</>}.\n</p>'),
      ['3: {n != null && <>, {n} runs</>}.'],
    )
    assert.deepEqual(spacesBeforePunctuation('<p>\n  ({pct}\n  ).\n</p>'), ['3: ).'])
    assert.deepEqual(
      spacesBeforePunctuation('<p>\n  Measured {d}\n  {many && <>in {n} sessions</>}.\n</p>'),
      ['3: {many && <>in {n} sessions</>}.'],
    )
    assert.deepEqual(
      spacesBeforePunctuation('---\nconst a = b\n  .map((x) => x)\n---\n<p>ok, fine.</p>'),
      [],
    )
  })

  it('has no line break before punctuation in benchmarks.astro', () => {
    const source = readFileSync(new URL('../src/pages/benchmarks.astro', import.meta.url), 'utf8')
    assert.deepEqual(spacesBeforePunctuation(source), [])
  })
})
