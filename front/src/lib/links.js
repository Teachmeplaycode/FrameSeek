export const MAX_IMPORT_LINKS = 5

// Several links pasted at once (one per line, a space between, or run together: a text box drops the
// line breaks): each distinct one, in order. A share text's words around a link are left out.
const URL = /https?:\/\/[^\s【】「」（）()，,"'<>]+?(?=https?:\/\/|[\s【】「」（）()，,"'<>]|$)/gi
const BILIBILI_ID = /\b(?:BV[0-9A-Za-z]{10}|av\d+)\b/g

export function extractLinks(text) {
  const found = [...(text || '').matchAll(URL)].map((m) => m[0].replace(/[。.;；]+$/, ''))
  const bare = (text || '').replace(URL, ' ').match(BILIBILI_ID) || []
  return [...new Set([...found, ...bare.map((id) => `https://www.bilibili.com/video/${id}`)])]
}

export function withoutLinks(text) {
  return text.replace(URL, '').replace(BILIBILI_ID, '').trim()
}

// Ignore Bilibili share tracking, but never combine different parts of a video.
// Other platforms may put the actual video identifier in the query, so match them exactly.
export function videoLinkKey(url, source) {
  const video = /^https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?(?:[?#]|$)/i.exec(url)
  if (!video) return url
  const params = new URLSearchParams(url.split('#')[0].split('?')[1])
  const id = video[1].startsWith('BV') && source?.video_id ? source.video_id : video[1]
  return `bilibili:${id}:${params.get('p') || source?.part || 1}`
}
