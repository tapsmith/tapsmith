// Heading levels in synced Markdown.

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const HEADING = /^(#{1,6})(?=[ \t]|$)/

/**
 * Re-levels the headings of an API reference page. Each page is one section of
 * docs/api-reference.md with its own heading (level `droppedLevel`) removed, so
 * without this the page would jump from its title (h1) to h3, or h4 for a
 * section that started at `###`.
 *
 * The dropped heading's subsections become h2, theirs h3, and so on. A heading
 * at or above `droppedLevel` that the page also holds (a later section the split
 * runs on into) becomes h2 as well, with its own subsections below it. Fenced
 * code is left alone.
 *
 * @param {string} markdown
 * @param {number} droppedLevel level of the section heading that was removed
 * @returns {string}
 */
export function rebaseHeadings(markdown, droppedLevel) {
  // A heading at level `base` maps to level `target`; deeper ones keep their distance
  let base = droppedLevel
  let target = 1
  /** @type {string | null} the open fence's marker, while inside one */
  let fence = null
  return markdown
    .split('\n')
    .map((line) => {
      const fenceMatch = FENCE.exec(line)
      if (fence !== null) {
        // A closing fence: the same character, at least as long, nothing after it
        if (
          fenceMatch &&
          fenceMatch[1][0] === fence[0] &&
          fenceMatch[1].length >= fence.length &&
          line.trim() === fenceMatch[1]
        ) {
          fence = null
        }
        return line
      }
      if (fenceMatch) {
        fence = fenceMatch[1]
        return line
      }
      const heading = HEADING.exec(line)
      if (!heading) return line
      const level = heading[1].length
      if (level <= base) {
        base = level
        target = 2
      }
      return '#'.repeat(level - base + target) + line.slice(level)
    })
    .join('\n')
}
