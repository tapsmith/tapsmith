// Heading levels in synced Markdown.

const FENCE = /^ {0,3}(`{3,}|~{3,})/

/**
 * Raises every heading of level 3 and below by one (`###` → `##`), leaving
 * fenced code alone. An API reference page is one `##` section of
 * docs/api-reference.md with that heading dropped, so without this the page
 * would jump from its title (h1) straight to h3.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function promoteHeadings(markdown) {
  /** @type {string | null} the open fence's marker, while inside one */
  let fence = null
  return markdown
    .split('\n')
    .map((line) => {
      const match = FENCE.exec(line)
      if (fence === null) {
        if (match) {
          fence = match[1]
          return line
        }
        return line.replace(/^(#{3,6})(?=[ \t]|$)/, (hashes) => hashes.slice(1))
      }
      // A closing fence: the same character, at least as long, nothing after it
      if (
        match &&
        match[1][0] === fence[0] &&
        match[1].length >= fence.length &&
        line.trim() === match[1]
      ) {
        fence = null
      }
      return line
    })
    .join('\n')
}
