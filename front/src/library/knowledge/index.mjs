import { isRelativePath, sourceRef } from '../sources.mjs'
import { noteMoment } from '../../study/reviewVideo.js'

// Mirror Recall's scope on the *outer* page. Importing studyIdentity here
// would treat a hosted page outside /study/ as the desktop database.
export function scopedKey(api, key, base = import.meta.env?.BASE_URL || '/') {
  if (!api.hosted && !api.scope) return key
  if (typeof api.scope !== 'string' || !/^[\x21-\x7e]+$/.test(api.scope)) throw new Error('无法确认学习账号。')
  return 'study:' + encodeURIComponent(base.replace(/\/$/, '')) + ':' + encodeURIComponent(api.scope) + ':' + key
}

export const catalogKey = api => scopedKey(api, 'frameseek.knowledge.v1')
export const docKey = ({ rootId, documentId }) => JSON.stringify([rootId, documentId])
export const videoKey = ({ jobId, time }) => JSON.stringify([jobId, time])

const unique = (rows, key) => [...new Map(rows.map(v => [key(v), v])).values()]
const id = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new Error('无效的标识。')
  return value
}

// Never persist current paths, note text, document titles, video titles or
// bank contents. A course is an ordered set of references, not a copy.
export function normalizeCourse({ id: courseId, name, documents = [], videos = [], banks = [], links = [] }) {
  const title = name?.trim()
  if (!title || title.length > 80) throw new Error('请输入 1 至 80 个字符的课程名称。')
  return {
    id: id(courseId), name: title,
    documents: unique(documents.map(({ rootId, documentId }) => {
      sourceRef({ rootId, documentId, revision: 'current' })
      return { rootId, documentId }
    }), docKey),
    videos: unique(videos.map(({ jobId, time }) => {
      const moment = noteMoment('frameseek://video/' + jobId + '?ms=' + Math.round(time * 1000))
      if (!moment || moment.jobId !== jobId || moment.time !== time) throw new Error('请检查视频和时间。')
      return moment
    }), videoKey),
    banks: unique(banks.map(bank => ({ id: id(bank.id) })), b => b.id),
    links: unique(links.map(({ from, to, kind }) => {
      if (from === to || !['prerequisite', 'related'].includes(kind)) throw new Error('关系无效。')
      return { from: id(from), to: id(to), kind }
    }), l => JSON.stringify([l.from, l.to, l.kind])),
  }
}

export function readCatalog(api) {
  const raw = localStorage.getItem(catalogKey(api))
  return { raw, courses: raw === null ? [] : JSON.parse(raw).map(normalizeCourse) }
}
export function listCourses(api) { return readCatalog(api).courses }

export function saveCatalog(api, previous, courses) {
  const key = catalogKey(api)
  const clean = courses.map(normalizeCourse)
  if (new Set(clean.map(c => c.id)).size !== clean.length) throw new Error('课程标识重复，请刷新后重试。')
  if (localStorage.getItem(key) !== previous.raw) throw new Error('课程已在另一个窗口修改，请刷新。')
  const raw = JSON.stringify(clean)
  localStorage.setItem(key, raw)
  return { raw, courses: clean }
}

export async function enumerateNotes(api, rootId, path, signal) {
  const queue = [path], files = []
  if (path && !isRelativePath(path)) throw new Error('请选择授权目录。')
  const seen = new Set()
  for (const directory of queue) {
    signal?.throwIfAborted()
    for (const item of await api.list(rootId, directory)) {
      if (!isRelativePath(item.path) || item.path.split('/').slice(0, -1).join('/') !== directory ||
          seen.has(item.path)) throw new Error('目录已变更，请重新选择。')
      seen.add(item.path)
      if (item.kind === 'directory') queue.push(item.path)
      if (item.kind === 'file' && item.editable) files.push(item.path)
      if (files.length > 500 || queue.length > 1000) throw new Error('目录过大，请选择子目录分批添加。')
    }
  }
  return files
}

async function parallel(items, fn, signal, limit = 4) {
  const result = []
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      signal?.throwIfAborted()
      const i = cursor++
      result[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  signal?.throwIfAborted()
  return result
}

function checkDocument(doc, rootId) {
  if (doc?.rootId !== rootId || !isRelativePath(doc.path) || typeof doc.text !== 'string') {
    throw new Error('笔记身份已变化，请刷新。')
  }
  return sourceRef(doc)
}

export function resolvePaths(api, rootId, paths, signal) {
  return parallel(paths, async path => {
    if (!isRelativePath(path)) throw new Error('无效的文档路径。')
    const doc = await api.read(rootId, path)
    if (doc.path !== path) throw new Error('目录已变更，请重新选择。')
    return checkDocument(doc, rootId)
  }, signal, 1) // Desktop read() may register a new file in this root. Serialize those writes.
}

export async function loadNotes(api, references, roots, signal) {
  const allowed = new Set(roots.map(r => r.id))
  return parallel(references, async ref => {
    if (!allowed.has(ref.rootId)) return null
    try {
      const doc = await api.readById(ref.rootId, ref.documentId)
      if (docKey(checkDocument(doc, ref.rootId)) === docKey(ref)) return doc
    } catch { /* Keep the opaque reference so the user can restore access. */ }
    return null
  }, signal)
}
