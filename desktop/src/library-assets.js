'use strict'

const path = require('node:path')

// Only hand media to the corresponding img, video or audio element. In
// particular SVG bytes must never be inserted into the document as markup.
function imageSvg(bytes) {
  let xml
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return false
  }
  const source = xml.trim().replace(/^<\?xml\s[^?]*\?>\s*/i, '').replace(/<!--[\s\S]*?-->/g, '').trim()
  if (!/^<svg(?:\s|\/?>)/.test(source) || !/(?:<\/svg\s*>|\/>)$/.test(source)) return false
  // Decline active or externally referenced content. The renderer still has
  // to use an image context; this is a format check, not an HTML sanitizer.
  return !/[\x00]|<\?|<!|<(?:[\w.-]+:)?(?:script|foreignObject|animate\w*|set|iframe|object|embed)\b|\bon[a-z]+\s*=|@import\b/i.test(source)
    && !/\bhref\s*=\s*["'](?!#)|\burl\s*\(\s*(?![\s"']*#)/i.test(source)
}

const signatures = {
  '.png': ['image/png', (bytes, header) => header.startsWith('\x89PNG\r\n\x1a\n') && header.slice(12, 16) === 'IHDR'],
  '.jpg': ['image/jpeg', (bytes, header) => header.startsWith('\xff\xd8\xff')],
  '.gif': ['image/gif', (bytes, header) => /^GIF8[79]a/.test(header)],
  '.webp': ['image/webp', (bytes, header) => header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'],
  '.svg': ['image/svg+xml', imageSvg],
  '.mp4': ['video/mp4', (bytes, header) => header.slice(4, 8) === 'ftyp' && /^(?:isom|iso[2-9]|avc1|mp4[12]|M4V |dash)/.test(header.slice(8))],
  '.webm': ['video/webm', (bytes, header) => header.startsWith('\x1aE\xdf\xa3') && header.includes('webm')],
  '.mp3': ['audio/mpeg', (bytes, header) => header.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 0xe6) === 0xe2)],
  '.wav': ['audio/wav', (bytes, header) => header.startsWith('RIFF') && header.slice(8, 12) === 'WAVE'],
  '.ogg': ['audio/ogg', (bytes, header) => header.startsWith('OggS')],
}

function assetSignature(relative) {
  const extension = path.posix.extname(relative).toLowerCase()
  return signatures[extension === '.jpeg' ? '.jpg' : extension]
}

module.exports = { assetSignature }
