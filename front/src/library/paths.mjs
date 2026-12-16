import { isRelativePath } from './sources.mjs'

// Decode once, before walking segments. A Markdown link never changes the root grant.
export function resolveNotePath(from, target) {
  if (!isRelativePath(from) || typeof target !== 'string') return null
  let path
  try { path = decodeURIComponent(target.trim().split(/[?#]/, 1)[0]) }
  catch { return null }
  if (!path) return target.startsWith('#') ? from : null
  if (path.startsWith('/') || path.endsWith('/') || /[\\:\x00-\x1f\x7f]/.test(path)) return null
  const parts = from.split('/').slice(0, -1)
  for (const step of path.split('/')) {
    if (step === '.') continue
    if (step === '..') {
      if (!parts.length) return null
      parts.pop()
    } else if (!step || step.startsWith('.')) return null
    else parts.push(step)
  }
  const relative = parts.join('/')
  return isRelativePath(relative) ? relative : null
}

export function noteTarget(from, raw, wiki = false) {
  let path = resolveNotePath(from, raw)
  if (!path) return null
  if (wiki && !raw.startsWith('#') && !/\.[^./]+$/.test(path)) path += '.md'
  const hash = raw.indexOf('#')
  try { return { path, heading: hash === -1 ? '' : decodeURIComponent(raw.slice(hash + 1)) } }
  catch { return null }
}

export function tagsIn(text) {
  const tags = new Set()
  for (const match of text.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{1,60})(?=\s|[，。；、,.!?！？]|$)/gu)) {
    tags.add(match[1])
    if (tags.size >= 40) break
  }
  return [...tags]
}
