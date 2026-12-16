// Callers pass only the documents visible in the current account / local grants.
// A citation never grants access, and paths and headings are never identities.
const opaque = value => typeof value === 'string' && value.length <= 256 &&
  /^[\p{L}\p{N}_.~-]+$/u.test(value) && value !== '.' && value !== '..'

export function isRelativePath(path) {
  return typeof path === 'string' && path.split('/').every(segment =>
    segment && segment !== '.' && segment !== '..' && !/[\\:\u0000-\u001f]/.test(segment))
}

export function sourceRef(document, { sectionId, assetId, startMs, endMs } = {}) {
  const { rootId, documentId, revision } = document ?? {}
  if (![rootId, documentId, revision].every(opaque)) throw new TypeError('无效的文档标识或版本')
  const ref = { rootId, documentId, revision }
  for (const [key, id] of Object.entries({ sectionId, assetId })) {
    if (id === undefined) continue
    if (!opaque(id)) throw new TypeError('无效的章节或附件标识')
    ref[key] = id
  }
  if (startMs !== undefined || endMs !== undefined) {
    if (!assetId || !Number.isSafeInteger(startMs) || startMs < 0 ||
        !Number.isSafeInteger(endMs) || endMs <= startMs) throw new TypeError('无效的视频时间段')
    Object.assign(ref, { startMs, endMs })
  }
  return ref
}

export function resolveSource(reference, documents) {
  let ref
  try { ref = sourceRef(reference, reference) } catch { return { status: 'invalid' } }
  const matches = documents.filter(doc => doc.rootId === ref.rootId && doc.documentId === ref.documentId)
  if (matches.length !== 1) return { status: matches.length ? 'ambiguous' : 'missing' }
  const [doc] = matches
  if (!isRelativePath(doc.path)) return { status: 'invalid' }
  // Even when an old section was deleted, distinguish a new revision from
  // a broken citation. Callers must explicitly choose to open another version.
  if (doc.revision !== ref.revision) return { status: 'changed' }
  for (const [id, items] of [[ref.sectionId, doc.sections], [ref.assetId, doc.assets]]) {
    if (!id) continue
    const targets = (items || []).filter(item => item.id === id)
    if (targets.length !== 1) return { status: targets.length ? 'ambiguous' : 'missing' }
    if (id === ref.assetId && items === doc.assets && ref.endMs !== undefined) {
      const asset = targets[0]
      if (asset.kind !== 'video' || (asset.durationMs != null && asset.durationMs < ref.endMs)) {
        return { status: 'invalid' }
      }
    }
  }
  return { status: 'exact', path: doc.path, ...ref }
}

// Offsets stay local in the editor's UTF-16 coordinates. Send only the sizes
// of the selected excerpts, in the Unicode code points used by Python.
export function noteMaterial(name, text, source) {
  let cursor = 0
  const lengths = source.ranges.map(([start, end], index) => {
    if (index) {
      if (text.slice(cursor, cursor + 2) !== '\n\n') throw new Error('笔记分段已变化，请重新选择章节。')
      cursor += 2
    }
    const excerpt = text.slice(cursor, cursor + end - start)
    cursor += end - start
    return Array.from(excerpt).length
  })
  if (cursor !== text.length || lengths.some(n => n < 1)) throw new Error('笔记范围已变化，请重新选择章节。')
  return { title: name.slice(0, 180), text, section_lengths: lengths }
}

// A generated section number only has meaning within this request. Never
// accept a local document ID from a generation service or rebind a kept row.
export function bindNoteSources(questions, source, previous, noteOnly) {
  const kept = new Set(previous?.questions?.map(row => row.id))
  return questions.map(({ noteSource: _untrusted, materialSection, ...row }) => {
    if (!source || kept.has(row.id)) return row
    // Older servers did not return a section index. A single, exclusive
    // excerpt is unambiguous. Never guess a chapter in a mixed request.
    const index = materialSection === undefined && noteOnly && source.ranges.length === 1 ? 0 : materialSection
    if (!Number.isSafeInteger(index) || index < 0 || index >= source.ranges.length) return row
    return { ...row, noteSource: { ...sourceRef(source), ranges: [source.ranges[index]] } }
  })
}
