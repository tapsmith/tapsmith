// Starlight route middleware (https://starlight.astro.build/guides/route-data/): adjusts the
// <head> Starlight renders for every docs page, from its route data.
import { defineRouteMiddleware } from '@astrojs/starlight/route-data'
import { breadcrumbList, jsonLdScript } from './lib/structured-data.mjs'

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute

  // Starlight canonicalises the 404 page to /404/, which is not a page that exists.
  if (route.id === '404') {
    route.head = route.head.filter((tag) => !(tag.tag === 'link' && tag.attrs?.rel === 'canonical'))
    return
  }

  const breadcrumbs = breadcrumbList(route.sidebar)
  if (breadcrumbs) {
    route.head.push({
      tag: 'script',
      attrs: { type: 'application/ld+json' },
      content: jsonLdScript(breadcrumbs),
    })
  }
})
