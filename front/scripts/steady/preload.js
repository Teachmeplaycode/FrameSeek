// Stands in for Vite's own preload helper (see ../steady.ts). A part of the page is fetched first, as often as it
// takes, and imported from the cache then: when an `import()` was lost once, Chromium answers every later one of the
// same address with the same failure, however good the line is by that time.
const PAUSES = [400, 1200, 2800]
const rest = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const held = new Map([[fetched, new Map()], [styled, new Map()]])

async function fetched(url) {
  for (let attempt = 0; ; attempt += 1) {
    let gone = false
    try {
      const response = await fetch(url, { credentials: 'same-origin' })
      gone = response.status === 404
      if (!response.ok) throw new Error(response.status)
      await response.arrayBuffer()
      return
    } catch {
      // The browser's own words: both apps know them and explain what to do.
      if (gone || attempt >= PAUSES.length) throw new TypeError(`Failed to fetch dynamically imported module: ${url}`)
      await rest(PAUSES[attempt])
    }
  }
}

function once(url, bring) {
  const known = held.get(bring)
  if (!known.has(url)) {
    const coming = bring(url)
    known.set(url, coming)
    coming.catch(() => known.delete(url)) // Asked for again, it is brought again.
  }
  return known.get(url)
}

function styled(url) {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.crossOrigin = ''
    link.href = url
    link.onload = resolve
    link.onerror = () => { link.remove(); reject(new Error(`Unable to preload CSS for ${url}`)) }
    document.head.append(link)
  })
}

export async function __vitePreload(load, files, base) {
  // Vite leaves the list empty when a part needs nothing but its own file.
  const own = /\bimport\(\s*(["'`])([^"'`]+)\1\s*\)/.exec(String(load))?.[2]
  const present = new Set(Array.from(document.querySelectorAll('link[href], script[src]'), (tag) => tag.href || tag.src))
  const wanted = [...new Set([...(files ?? []), ...(own ? [own] : [])].map((file) => new URL(file, base ?? document.baseURI).href))]
    .filter((url) => held.get(fetched).has(url) || !present.has(url))
  await Promise.all(wanted.map((url) => once(url, fetched)))
  // All at once and in the order of the list, whichever came first: a later style may overrule an earlier one.
  await Promise.all(wanted.filter((url) => url.endsWith('.css')).map((url) => once(url, styled)))
  return load()
}
