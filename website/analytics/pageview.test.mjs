import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { agentKind, pageviewDataPoint } from './pageview.ts'

const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function html(status = 200) {
  return new Response('<!doctype html>', {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

function get(url, headers = {}) {
  return new Request(url, { headers: { 'user-agent': CHROME, ...headers } })
}

describe('pageviewDataPoint', () => {
  it('records an HTML page view with its referrer host, country and utm_source', () => {
    const point = pageviewDataPoint(
      get('https://tapsmith.dev/getting-started/?utm_source=newsletter', {
        referer: 'https://www.reddit.com/r/androiddev/comments/abc/some_thread/?share=1',
      }),
      html(),
      'GB',
    )
    assert.deepEqual(point, {
      blobs: [
        'tapsmith.dev',
        '/getting-started/',
        'www.reddit.com',
        'GB',
        'browser',
        '200',
        'newsletter',
        '',
      ],
      doubles: [1],
      indexes: ['tapsmith.dev'],
    })
  })

  it('keeps only the host of the referrer, never its path or query', () => {
    const point = pageviewDataPoint(
      get('https://tapsmith.dev/', { referer: 'https://github.com/someone/private-repo?token=x' }),
      html(),
    )
    assert.equal(point.blobs[2], 'github.com')
  })

  it('records an app referrer, such as the Reddit Android app', () => {
    const point = pageviewDataPoint(
      get('https://tapsmith.dev/', { referer: 'android-app://com.reddit.frontpage/' }),
      html(),
    )
    assert.equal(point.blobs[2], 'com.reddit.frontpage')
  })

  it('records an empty referrer when there is none', () => {
    assert.equal(pageviewDataPoint(get('https://tapsmith.dev/'), html()).blobs[2], '')
  })

  it('records error pages with their status, so broken inbound links show up', () => {
    assert.equal(
      pageviewDataPoint(get('https://tapsmith.dev/old-page/'), html(404)).blobs[5],
      '404',
    )
  })

  it('marks a page the browser prefetched or prerendered before the visitor opened it', () => {
    for (const purpose of ['prefetch', 'prefetch;prerender']) {
      const point = pageviewDataPoint(
        get('https://tapsmith.dev/', { 'sec-purpose': purpose }),
        html(),
      )
      assert.equal(point.blobs[7], purpose)
      assert.equal(point.blobs[4], 'browser')
    }
  })

  it('skips responses that are not HTML pages', () => {
    for (const type of ['text/css', 'application/javascript', 'image/png', 'video/mp4']) {
      const response = new Response('', { headers: { 'content-type': type } })
      assert.equal(pageviewDataPoint(get('https://tapsmith.dev/x'), response), undefined, type)
    }
    assert.equal(pageviewDataPoint(get('https://tapsmith.dev/x'), new Response('')), undefined)
  })

  it('skips methods other than GET', () => {
    const request = new Request('https://tapsmith.dev/', { method: 'HEAD' })
    assert.equal(pageviewDataPoint(request, html()), undefined)
  })
})

describe('agentKind', () => {
  it('calls real browsers browsers', () => {
    assert.equal(agentKind(CHROME), 'browser')
    assert.equal(
      agentKind(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
      'browser',
    )
    assert.equal(
      agentKind('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'),
      'browser',
    )
    // A phone whose model name ends in "bot".
    assert.equal(
      agentKind(
        'Mozilla/5.0 (Linux; Android 11; CUBOT X50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      ),
      'browser',
    )
  })

  it('calls crawlers, unfurlers, scripts and a missing user agent bots', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'facebookexternalhit/1.1',
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
      'Twitterbot/1.0',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'curl/8.7.1',
      'python-requests/2.32.3',
      'GPTBot/1.2',
      'ClaudeBot/1.0',
      // Link previews and fetchers that carry none of the usual bot words.
      'http.rb/5.1.1 (Mastodon/4.2.0; +https://mastodon.social/)',
      'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
      'Iframely/1.3.1 (+https://iframely.com/docs/about)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
      'PostmanRuntime/7.39.0',
    ]) {
      assert.equal(agentKind(ua), 'bot', ua)
    }
    assert.equal(agentKind(null), 'bot')
    assert.equal(agentKind(''), 'bot')
  })
})
