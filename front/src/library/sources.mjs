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
