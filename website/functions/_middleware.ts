// Cloudflare Pages middleware: sends the production tapsmith.pages.dev host to tapsmith.dev,
// and logs each HTML page view to Workers Analytics Engine.
// See website/README.md#analytics for what is recorded and how to query it.

import { canonicalRedirect } from '../analytics/canonical-host'
import { pageviewDataPoint, type PageviewDataPoint } from '../analytics/pageview'

interface Env {
  /** Bound in wrangler.toml. Absent under `astro dev`, so writing is skipped there. */
  PAGEVIEWS?: { writeDataPoint(point: PageviewDataPoint): void }
}

interface PagesContext {
  request: Request & { cf?: { country?: string } }
  env: Env
  next(): Promise<Response>
}

export async function onRequest(context: PagesContext): Promise<Response> {
  try {
    const redirect = canonicalRedirect(context.request)
    if (redirect) return redirect
  } catch {
    // Never fail the request over the redirect: fall through and serve the page.
  }
  const response = await context.next()
  try {
    const point = pageviewDataPoint(context.request, response, context.request.cf?.country ?? '')
    // writeDataPoint queues the write and returns at once: the page is never held up for it.
    if (point) context.env.PAGEVIEWS?.writeDataPoint(point)
  } catch {
    // Analytics must never break the site: serve the page whatever happened above.
  }
  return response
}
