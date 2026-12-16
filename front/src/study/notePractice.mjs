import { noteMaterial, sourceRef } from '../library/sources.mjs'

// Editor offsets count UTF-16 code units. The API only sees code-point counts
// and section ordinals, never local paths, account scopes or asset revisions.
export function practiceSelection(note, hosted = false) {
  const { name, text, sections, source } = note
  const entries = sections ?? source?.ranges?.map(range => ({ source: { ...source, ranges: [range] } }))
  if (!Array.isArray(entries) || !entries.length || entries.length > 128 ||
      typeof text !== 'string' || !text.trim() || (sections && entries.map(item => item.text).join('\n\n') !== text)) {
    throw new Error('笔记选段已变化，请重新选择要出题的范围。')
  }
  const limit = hosted ? 16_000 : 36_000
  if (Array.from(text).length > limit) throw new Error(`笔记出题每次最多 ${limit} 字，请缩小选区。`)
  const images = []
  const sources = entries.map((entry, section) => {
    const range = entry.source?.ranges?.[0]
    if (entry.source?.ranges?.length !== 1 || !Array.isArray(range) || range.length !== 2 ||
        !range.every(Number.isSafeInteger) || range[0] < 0 || range[0] >= range[1] ||
        (sections && (typeof entry.text !== 'string' || range[1] - range[0] !== entry.text.length))) {
      throw new Error('笔记范围无效，请重新选择章节。')
    }
    for (const { dataUrl, alt } of entry.images ?? []) {
      if (images.length >= 8 || typeof dataUrl !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(dataUrl)) {
        throw new Error('一次最多使用 8 张 PNG、JPEG 或 WebP 图片。')
      }
      images.push({ section, dataUrl, ...(alt && { alt: String(alt).slice(0, 180) }) })
    }
    return { ...sourceRef(entry.source), ranges: [[...range]] }
  })
  const material = noteMaterial(name, text, { ranges: sources.map(item => item.ranges[0]) })
  if (images.length) material.images = images
  return { material, sources }
}

export function bindPracticeSelection(questions, sources, previous, noteOnly) {
  const kept = new Set(previous?.questions?.map(row => row.id))
  return questions.map(({ noteSource: _untrusted, materialSection, ...row }) => {
    if (!sources || kept.has(row.id)) return row
    // Single-section responses from older servers are still unambiguous.
    const index = materialSection === undefined && noteOnly && sources.length === 1 ? 0 : materialSection
    const noteSource = Number.isSafeInteger(index) && sources[index]
    if (!noteSource && noteOnly) throw new Error('未能核对题目的来源选段，请重新出题。')
    return noteSource ? { ...row, noteSource } : row
  })
}
