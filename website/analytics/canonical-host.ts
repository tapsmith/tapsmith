// The Pages project is also served at its production `tapsmith.pages.dev` hostname, which
// search engines index as a duplicate of tapsmith.dev. This sends it to the canonical site.

const CANONICAL_ORIGIN = 'https://tapsmith.dev'
const PRODUCTION_PAGES_HOST = 'tapsmith.pages.dev'

/**
 * A redirect to tapsmith.dev (same path and query) when the request is for exactly
 * `tapsmith.pages.dev`, otherwise undefined. Exact match only: PR previews
 * (`<hash>.tapsmith.pages.dev`) and branch aliases are different hosts and are left alone.
 * Cloudflare already marks those with `X-Robots-Tag: noindex`, so they need nothing here.
 *
 * 301 for GET and HEAD; 308 for other methods so a POST isn't turned into a GET.
 */
export function canonicalRedirect(request: Request): Response | undefined {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return undefined
  }
  // Hostnames are case-insensitive and may carry a trailing dot (a fully qualified name).
  if (url.hostname.toLowerCase().replace(/\.$/, '') !== PRODUCTION_PAGES_HOST) return undefined
  const method = request.method.toUpperCase()
  const status = method === 'GET' || method === 'HEAD' ? 301 : 308
  return Response.redirect(`${CANONICAL_ORIGIN}${url.pathname}${url.search}`, status)
}
