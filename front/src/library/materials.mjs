import { sourceRef } from './sources.mjs'
import { resolveNotePath } from './paths.mjs'
import { codePath, mediaSpec, noteLinks } from './editor/markdown.mjs'

const lf = text => text.replace(/\r\n?/g, '\n')
const stale = '出题资料或附件已变化，请重新打开笔记并选择范围。'
const limit = api => api.hosted ? 16000 : 36000
const MAX_PICTURE = 2 * 1024 ** 2
const base = path => path.split('/').pop()

// Render in an isolated image context, never an inline SVG or executable HTML.
// Re-encode to remove metadata and limit the decoded dimensions.
export async function renderImage({ mime, base64 }) {
  const image = new Image()
  image.src = 'data:' + mime + ';base64,' + base64
  try { await image.decode() } catch { throw new Error('无法解码插图，请检查附件格式。') }
  const { naturalWidth: w, naturalHeight: h } = image
  if (!w || !h || w * h > 40000000) throw new Error('插图尺寸异常，请缩小图片。')
  const scale = Math.min(1, 1920 / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  const png = canvas.toDataURL('image/png')
  return png.length * .75 <= MAX_PICTURE ? png : canvas.toDataURL('image/jpeg', .88)
}

async function checked(api, file) {
  const now = await api.readById(file.rootId, file.documentId)
  if (now.revision !== file.revision || now.documentId !== file.documentId ||
      now.rootId !== file.rootId || (file.path && file.path !== now.path)) throw new Error(stale)
  return now
}

// Every section corresponds to a contiguous source range. A referenced code
// file gets its own reference, never a fictitious range inside its parent.
export async function collectMaterials(api, documents, { name, scope, ranges, render = renderImage, signal } = {}) {
  signal?.throwIfAborted()
  if (!documents.length || documents.length > 128 || (ranges && documents.length !== 1)) {
    throw new Error('请选择 1 至 128 篇笔记。')
  }
  const sections = []
  let bytes = 0, count = 0, length = 0
  function add(file, text, span) {
    length += Array.from(text).length + (sections.length ? 2 : 0)
    if (!text.trim()) throw new Error('选中的内容为空，请重新选择。')
    if (length > limit(api)) throw new Error('资料超过 ' + limit(api).toLocaleString() + ' 字，请缩小范围。')
    if (sections.length >= 128) throw new Error('每次最多选择 128 个章节，请分批出题。')
    const section = { name: base(file.path), path: file.path, text, source: { ...sourceRef(file), ranges: [span] } }
    sections.push(section)
    return section
  }
  for (const snapshot of documents) {
    const file = await checked(api, snapshot)
    signal?.throwIfAborted()
    const draft = lf(file.text)
    const links = /\.(?:md|mdx|markdown)$/i.test(file.path) ? noteLinks(draft) : []
    for (const [start, end] of ranges ?? [[0, draft.length]]) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > draft.length) {
        throw new Error('笔记范围已失效或内容为空。')
      }
      const section = add(file, draft.slice(start, end), [start, end])
      for (const link of links) {
        if (link.start < start || link.end > end) continue
        const path = resolveNotePath(file.path, link.target)
        if (!path && link.embed) throw new Error('选段包含未授权或外部附件，请改为当前目录的相对路径。')
        if (!path) continue
        if (link.embed && codePath(path)) {
          const doc = await api.read(file.rootId, path)
          signal?.throwIfAborted()
          if (doc.rootId !== file.rootId || doc.path !== path) throw new Error(stale)
          const text = lf(doc.text)
          add(doc, text, [0, text.length]).linked = true
          continue
        }
        const spec = mediaSpec(path, link.target)
        if (spec?.kind !== 'image') continue
        if (++count > 8) throw new Error('最多选择 8 张插图。')
        const asset = await api.readAsset(file.rootId, path)
        signal?.throwIfAborted()
        if (asset.path !== path || asset.mime !== spec.mime || !asset.assetId || !asset.revision) {
          throw new Error('无法核对插图版本，请重新选择。')
        }
        const dataUrl = await render(asset)
        signal?.throwIfAborted()
        const size = Math.ceil(dataUrl.split(',')[1].length * .75)
        bytes += size
        if (size > MAX_PICTURE || bytes > 3 * MAX_PICTURE) throw new Error('图片过大，单张限 2 MiB，合计限 6 MiB。')
        ;(section.images ??= []).push({ dataUrl, alt: link.label })
        ;(section.assetRefs ??= []).push({ path, assetId: asset.assetId, revision: asset.revision })
      }
    }
  }
  const single = documents.length === 1 && !sections.some(s => s.linked)
  return { name: name || base(documents[0].path), scope: scope || documents.length + ' 篇笔记',
    text: sections.map(s => s.text).join('\n\n'), sections,
    ...(single && { source: { ...sourceRef(documents[0]), ranges: sections.map(s => s.source.ranges[0]) } }) }
}

export async function validateMaterials(api, note) {
  if (!api || !note?.sections?.length) throw new Error('笔记目录未连接，请重新选择资料。')
  const verified = new Map()
  for (const section of note.sections) {
    const { rootId, documentId, revision, ranges } = section.source
    const key = JSON.stringify([rootId, documentId])
    if (!verified.has(key)) {
      const doc = await checked(api, { rootId, documentId, revision, path: section.path })
      verified.set(key, { revision, text: lf(doc.text), rootId, documentId })
    }
    const file = verified.get(key)
    if (revision !== file.revision || section.text !== file.text.slice(...ranges[0])) throw new Error(stale)
    for (const ref of section.assetRefs || []) {
      const asset = await api.readAsset(rootId, ref.path)
      if (asset.assetId !== ref.assetId || asset.revision !== ref.revision || asset.path !== ref.path) throw new Error(stale)
    }
  }
  for (const file of verified.values()) await api.checkpoint?.(file.rootId, file.documentId, file.revision)
}

// Enumerate names first. Do not read the text of every file merely to
// populate a picker, especially when a desktop grant points at a repository.
export async function directoryFiles(api, rootId, path, signal) {
  const queue = [path], files = []
  for (const dir of queue) {
    signal?.throwIfAborted()
    for (const item of await api.list(rootId, dir)) {
      if (item.kind === 'directory') queue.push(item.path)
      else if (item.editable) files.push(item.path)
      if (files.length > 1000 || queue.length > 256) throw new Error('目录较大，请从下一级文件夹选取。')
    }
  }
  return files
}
