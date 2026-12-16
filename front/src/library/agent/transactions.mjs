import { isRelativePath, sourceRef } from '../sources.mjs'
import { applyEdit } from '../outline/outline.js'

// Only a transport failure can be reconciled by reading back state. Never
// treat an explicit revision/access failure as our own successful change.
const lostReply = error => /Failed to fetch|NetworkError|Load failed|lost response/i.test(error?.message)
const conflict = () => new Error('笔记已变化，请重新读取并预览。')
const parent = path => path.split('/').slice(0, -1).join('/')
const safePath = path => isRelativePath(path) && path.split('/').every(p => !p.startsWith('.'))
const lf = text => text.replace(/\r\n?/g, '\n')

export async function current(api, ref) {
  const doc = await api.readById(ref.rootId, ref.documentId)
  if (doc.rootId !== ref.rootId || doc.documentId !== ref.documentId || doc.revision !== ref.revision ||
      (ref.path && doc.path !== ref.path)) throw conflict()
  return doc
}

export function previewChange(doc, before, after) {
  const text = doc.text
  const offset = before ? text.indexOf(before) : text.length
  if (offset < 0) throw new Error('找不到这段原文，请核对。')
  if (before && offset !== text.lastIndexOf(before)) throw new Error('原文出现多次，请补充上下文。')
  if (!before) {
    const newline = text.match(/\r\n?|\n/)?.[0] || '\n'
    const prefix = text && !lf(text).endsWith('\n\n') ? (lf(text).endsWith('\n') ? newline : newline + newline) : ''
    after = prefix + after + newline
  }
  const nextText = text.slice(0, offset) + after + text.slice(offset + before.length)
  if (text === nextText) throw new Error('内容没有变化。')
  return {
    kind: 'edit', ...sourceRef(doc), path: doc.path, text, nextText, before, after,
    line: lf(text.slice(0, offset)).split('\n').length,
  }
}

async function save(api, plan) {
  const doc = await current(api, plan)
  const next = applyEdit(plan, doc.text, doc.revision)
  let result
  try {
    result = await api.save(doc.rootId, doc.path, next, doc.revision)
  } catch (error) {
    if (!lostReply(error)) throw error
    // A response may be lost after a successful write. Never repeat it blindly.
    const actual = await api.readById(doc.rootId, doc.documentId).catch(() => null)
    if (!actual || actual.documentId !== doc.documentId || actual.rootId !== doc.rootId ||
        actual.path !== doc.path || actual.revision === doc.revision || lf(actual.text) !== lf(next)) throw error
    result = actual
  }
  if (result.documentId !== doc.documentId || result.rootId !== doc.rootId ||
      result.path !== doc.path || lf(result.text) !== lf(next)) throw conflict()
  return {
    documents: [result],
    inverse: { kind: 'edit', ...sourceRef(result), path: result.path, text: result.text, nextText: doc.text },
  }
}

async function guard(api, row) {
  if (!api.hosted) return row.revision
  const list = await api.list(row.rootId, parent(row.path))
  const value = list.find(entry => entry.path === row.path && entry.kind === 'file')?.guard
  if (!value) throw conflict()
  return value
}

export async function previewMoves(api, file, query, directory, signal) {
  if (!safePath(directory) || directory.length > 256) throw new Error('请选择当前目录内的相对文件夹。')
  const results = await api.search(query)
  const candidates = results.filter(hit => hit.rootId === file.rootId && safePath(hit.path) &&
    /\.(md|mdx|markdown)$/i.test(hit.path) && parent(hit.path) !== directory)
  if (!candidates.length) throw new Error('当前目录内没有可移动的 Markdown 笔记。')
  if (candidates.length > 20 || results.length >= 100) throw new Error('匹配过多，请缩小范围，每次最多移动 20 篇。')
  const occupied = new Set((await api.list(file.rootId, directory)).map(entry => entry.path.toLowerCase()))
  const rows = []
  for (const hit of candidates) {
    signal?.throwIfAborted()
    const to = directory + '/' + hit.path.split('/').at(-1)
    if (occupied.has(to.toLowerCase())) throw new Error('存在同名文件，不能覆盖 ' + to)
    occupied.add(to.toLowerCase())
    const value = await guard(api, hit)
    const doc = await api.read(file.rootId, hit.path)
    if (doc.path !== hit.path || doc.rootId !== file.rootId || (hit.documentId && hit.documentId !== doc.documentId) ||
        (hit.revision && hit.revision !== doc.revision) ||
        !(doc.path.toLowerCase().includes(query.toLowerCase()) || doc.text.toLowerCase().includes(query.toLowerCase()))) throw conflict()
    rows.push({ ...sourceRef(doc), path: doc.path, to, guard: api.hosted ? value : doc.revision })
  }
  return { kind: 'move', rows }
}

function reverse({ guard: _, path, to, ...ref }) {
  return { ...ref, path: to, to: path }
}

async function moveOne(api, row) {
  const value = row.guard || await guard(api, row)
  await current(api, row)
  try {
    await api.move(row.rootId, row.path, row.to, value)
  } catch (error) {
    if (!lostReply(error)) throw error
    // Only recover a lost response when ID, revision and destination all agree.
    const recovered = await current(api, reverse(row)).catch(() => null)
    if (!recovered) throw error
    return recovered
  }
  return current(api, reverse(row))
}

async function moveBatch(api, rows) {
  if (!rows?.length) throw new Error('请选择要移动的笔记。')
  // Preflight the whole selection before the first write. Each individual
  // operation additionally checks its revision/guard inside the adapter.
  for (const row of rows) {
    if (!safePath(row.path) || !safePath(row.to)) throw conflict()
    await current(api, row)
    if ((await api.list(row.rootId, parent(row.to))).some(e => e.path.toLowerCase() === row.to.toLowerCase())) {
      throw new Error('目标位置已有同名文件。')
    }
  }
  const documents = [], inverse = []
  for (const row of rows) {
    try {
      documents.push(await moveOne(api, row))
      inverse.unshift(reverse(row))
    } catch (error) {
      const unknown = []
      if (!await current(api, row).catch(() => null)) unknown.push(row.path)
      for (const undo of inverse) {
        try { await moveOne(api, undo) } catch { unknown.push(undo.path) }
      }
      if (unknown.length) throw new Error('部分位置无法核实，请刷新目录核对 ' + unknown.join('、'))
      throw new Error('移动中止，已保持原位置。' + error.message)
    }
  }
  return { documents, inverse: { kind: 'move', rows: inverse } }
}

export async function applyChange(api, plan) {
  if (plan.kind === 'edit') return save(api, plan)
  if (plan.kind === 'move') return moveBatch(api, plan.rows)
  throw new Error('无可提交的操作。')
}
