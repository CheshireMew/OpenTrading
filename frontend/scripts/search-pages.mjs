import {
  SEARCH_PAGES, CLIENT_PAGE_PATHS, SEARCH_REDIRECTS, DEFAULT_SITE_ORIGIN,
  getSearchPage, resolveSiteOrigin, escapeHtml, renderMetadata,
} from '../src/app/seo.mjs'

export function renderSearchDocument(template, path, options = {}) {
  const current = getSearchPage(path)
  const links = SEARCH_PAGES.map(entry => {
    const target = getSearchPage(entry.path)
    return `<li><a href="${escapeHtml(target.path)}">${escapeHtml(target.heading)}</a></li>`
  }).join('')
  // This fallback is for visitors with scripting disabled. Normal use mounts the
  // original tool interface, with no extra SEO sections or crawler-only copy.
  const navigation = current.indexable
    ? `<nav aria-label="${escapeHtml(current.labels.tools)}"><ul>${links}</ul></nav>`
    : `<p><a href="/">${escapeHtml(current.labels.back)}</a></p>`
  const body = `<div id="app"><noscript><main class="app-page-inner"><h1 class="app-title">${escapeHtml(current.heading)}</h1><p>${escapeHtml(current.labels.javascript)}</p>${navigation}</main></noscript></div>`
  return template.replace(/<title>[\s\S]*?<\/title>/, renderMetadata(current, options))
    .replace('<div id="app"></div>', body)
}

export function renderSitemap(origin = DEFAULT_SITE_ORIGIN) {
  const site = resolveSiteOrigin(origin)
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + SEARCH_PAGES.map(entry => `  <url><loc>${escapeHtml(site + entry.path)}</loc></url>`).join('\n')
    + '\n</urlset>\n'
}

export function renderRobots(origin = DEFAULT_SITE_ORIGIN) {
  return `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${resolveSiteOrigin(origin)}/sitemap.xml\n`
}

export function searchPages({ publicSite, origin = DEFAULT_SITE_ORIGIN, verification = '' }) {
  const options = { publicSite, origin: resolveSiteOrigin(origin) }
  return {
    name: 'opentrading-search-pages',
    apply: 'build',
    generateBundle: { order: 'post', handler(_output, bundle) {
      const index = bundle['index.html']
      if (!index || index.type !== 'asset') throw new Error('Search pages require the generated index.html.')
      let template = String(index.source)
      if (!template.includes('<div id="app"></div>')) throw new Error('Search page mount point is missing.')
      if (verification.trim()) template = template.replace('</head>', `    <meta name="google-site-verification" content="${escapeHtml(verification.trim())}" />\n  </head>`)
      index.source = renderSearchDocument(template, '/', options)
      const emit = (fileName, source) => this.emitFile({ type: 'asset', fileName, source })
      for (const path of [...SEARCH_PAGES.map(entry => entry.path).filter(path => path !== '/'), ...CLIENT_PAGE_PATHS]) {
        emit(path.slice(1) + '/index.html', renderSearchDocument(template, path, options))
      }
      emit('app.html', renderSearchDocument(template, '/research', options))
      emit('404.html', renderSearchDocument(template, '/page-not-found', options))
      // Static previews retain legacy entry points; production uses HTTP redirects.
      for (const [from, to] of Object.entries(SEARCH_REDIRECTS)) {
        emit(from.slice(1) + '/index.html', renderSearchDocument(template, to, options)
          .replace('</head>', `<meta http-equiv="refresh" content="0;url=${escapeHtml(to)}" /></head>`))
      }
      emit('robots.txt', publicSite ? renderRobots(options.origin) : 'User-agent: *\nDisallow: /\n')
      emit('sitemap.xml', publicSite ? renderSitemap(options.origin) : '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" />\n')
    } },
  }
}
