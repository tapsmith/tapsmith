// Turns one request to the site into one Workers Analytics Engine data point, or none.
//
// Server-side, so ad and tracker blockers (common among developers) don't hide visits the
// way they do from a browser script. Nothing that identifies a person is kept: no IP
// address, no full user agent, no cookie, and only the referrer's host.

/** One row in the dataset. Column order is fixed: queries name blob1…blob7. */
export interface PageviewDataPoint {
  /** host, path, referrer host, country, agent ('browser' | 'bot'), HTTP status, utm_source */
  blobs: string[]
  /** One per page view, so SUM(_sample_interval) counts page views. */
  doubles: number[]
  /** Sampling key: the host, so tapsmith.dev and its preview hosts sample independently. */
  indexes: string[]
}

// Crawlers, link unfurlers, uptime checkers, HTTP libraries and headless browsers. A browser
// user agent never contains these words; a missing user agent counts as a bot too.
const BOT_USER_AGENT =
  /bot\b|bot\/|crawl|spider|slurp|preview|scrape|fetch|monitor|check|scan|curl|wget|python|httpx|axios|node-fetch|undici|go-http|java\/|okhttp|headless|lighthouse|pagespeed|facebookexternalhit|embedly|whatsapp|bitly|feed|rss/i

export function agentKind(userAgent: string | null): 'browser' | 'bot' {
  return !userAgent || BOT_USER_AGENT.test(userAgent) ? 'bot' : 'browser'
}

function refererHost(referer: string | null): string {
  if (!referer) return ''
  try {
    return new URL(referer).host
  } catch {
    // Not a URL: an app identifier such as `android-app://com.reddit.frontpage` parses, but
    // a bare token does not. Keep it, trimmed, since it still names the source.
    return referer.slice(0, 100)
  }
}

/**
 * The data point for a page view, or undefined when the response is not one: a method
 * other than GET, or anything that isn't an HTML page (CSS, JS, images, video, fonts).
 * Error pages count, with their status, so broken inbound links show up.
 */
export function pageviewDataPoint(
  request: Request,
  response: Response,
  country = '',
): PageviewDataPoint | undefined {
  if (request.method !== 'GET') return undefined
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.startsWith('text/html')) return undefined

  const url = new URL(request.url)
  return {
    blobs: [
      url.host,
      url.pathname,
      refererHost(request.headers.get('referer')),
      country,
      agentKind(request.headers.get('user-agent')),
      String(response.status),
      url.searchParams.get('utm_source') ?? '',
    ],
    doubles: [1],
    indexes: [url.host],
  }
}
