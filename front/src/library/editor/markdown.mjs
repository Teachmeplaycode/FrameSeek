import { isRelativePath } from '../sources.mjs'
import { parseOutline } from '../outline/outline.js'

// All offsets point into the original draft. Reading, following a link and
// opening a block for editing must never reserialize the document.
export function noteBlocks(text) {
  const at = new Map(parseOutline(text).nodes.map(h => [h.offset, h]))
  const headings = []
  const lines = [...text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)]
  const blocks = []
  const append = (first, last, meta = {}) => {
    const start = lines[first].index
    const end = lines[last].index + lines[last][1].length
    blocks.push({ start, end, text: text.slice(start, end), ...meta })
  }
  let i = 0
  if (/^\uFEFF?---[ \t]*$/.test(lines[0][1])) {
    const close = lines.findIndex((m, n) => n && /^(?:---|\.\.\.)[ \t]*$/.test(m[1]))
    if (close > 0) {
      append(0, close, { literal: true })
      i = close + 1
    }
  }
  let paragraph = null
  const flush = () => {
    if (paragraph !== null) append(paragraph, i - 1)
    paragraph = null
  }
  for (; i < lines.length; i++) {
    const line = lines[i][1]
    const heading = at.get(lines[i].index + (i === 0 && line.startsWith('\uFEFF') ? 1 : 0))
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const math = /^\s*(\$\$|\\\[)/.exec(line)
    const comment = /^\s*<!--/.test(line)
    if (!line.trim() || heading || fence || math || comment) flush()
    if (fence) {
      const first = i
      while (++i < lines.length) {
        const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(lines[i][1])
        if (close?.[1].startsWith(fence[1])) break
      }
      append(first, Math.min(i, lines.length - 1), {
        lang: fence[2].trim().split(/\s/)[0],
        code: text.slice(lines[first + 1]?.index ?? text.length, lines[i]?.index).replace(/\r?\n$/, ''),
      })
    } else if (comment || math) {
      const first = i
      const marker = comment ? '<!--' : math[1]
      const close = comment ? '-->' : marker === '$$' ? '$$' : '\\]'
      if (!line.slice(line.indexOf(marker) + marker.length).includes(close)) {
        while (i + 1 < lines.length) {
          i++
          if (lines[i][1].includes(close)) break
        }
      }
      append(first, i, { literal: comment, formula: !!math })
    } else if (heading) {
      headings.push(heading)
      append(i, i + Number(heading.setext), { heading })
      if (heading.setext) i++
    } else if (line.trim() && paragraph === null) paragraph = i
  }
  flush()
  return { headings, blocks }
}

const LINK = /\\[^\n]|(`+)[^\n]*?\1|\\\([^\n]*?\\\)|\$[^$\n]+\$|<!--[\s\S]*?(?:-->|$)|(!?)\[\[([^\[\]|\r\n]+)(?:\|([^\]\r\n]*))?\]\]|(!?)\[([^\[\]\r\n]*)\]\((<[^<>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/gu

export function inlineLinks(text) {
  const links = []
  for (const m of text.matchAll(LINK)) {
    const wiki = m[3] != null
    if (!wiki && m[7] == null) continue
    const target = (wiki ? m[3] : m[7].replace(/^<(.*)>$/, '$1')).trim()
    if (!target) continue
    links.push({
      start: m.index, end: m.index + m[0].length,
      target, label: (wiki ? m[4] : m[6])?.trim() || target,
      wiki, embed: (wiki ? m[2] : m[5]) === '!',
    })
  }
  return links
}

export function noteLinks(text) {
  return noteBlocks(text).blocks.flatMap(block => {
    if (block.literal || block.formula || block.code != null) return []
    return inlineLinks(block.text).map(link => ({
      ...link, start: link.start + block.start, end: link.end + block.start,
    }))
  })
}

const mimes = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
}

export function mediaSpec(path, target) {
  const ext = path?.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase()
  if (!Object.hasOwn(mimes, ext)) return null
  const mime = mimes[ext]
  const kind = mime.split('/')[0]
  if (kind === 'image' || !target.includes('#')) return { mime, kind, start: 0, end: null }
  const range = /#t=(\d{1,8}(?:\.\d+)?)(?:,(\d{1,8}(?:\.\d+)?))?$/.exec(target)
  if (!range) return null
  const start = Number(range[1]), end = range[2] ? Number(range[2]) : null
  if (end !== null && end <= start) return null
  return { mime, kind, start, end }
}

// Code attached to a paragraph is opened as text only. Do not turn arbitrary
// Markdown targets into filesystem reads or executable HTML.
export const codePath = path => typeof path === 'string' &&
  /\.(?:py|js|mjs|cjs|ts|jsx|tsx|vue|html?|css|scss|java|kt|go|rs|rb|c|h|cpp|hpp|cc|cs|swift|sql|sh|r|json|jsonc|xml|yaml|yml|toml|tex)$/i.test(path)

export async function readCode(readDocument, rootId, path) {
  if (!codePath(path) || !isRelativePath(path) || path.split('/').some(s => s.startsWith('.'))) {
    throw new Error('源文件路径无效')
  }
  const result = await readDocument(rootId, path)
  if (result?.rootId !== rootId || result.path !== path || typeof result.text !== 'string' || result.text.includes('\0')) {
    throw new Error('FORMAT 源文件格式无效')
  }
  return result.text
}

// Reuse the existing video-note editor. A link is never an authorization.
export const isNoteBoard = target => /^#\/notes\/[A-Za-z0-9_-]{1,96}$/.test(target)
