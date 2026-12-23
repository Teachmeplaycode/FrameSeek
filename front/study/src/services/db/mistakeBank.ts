import type { OcrBox, ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { createId } from '../../stores/reviewHelpers'
import { isPracticeQuestion } from '../questions/questionTypes'
import { validLayout } from '../quiz/answerLayout'
import { validWorkbench } from '../workbench/schema'

const cropError = '无法只截取该题，请检查是否框选了整页、与其他题重叠或图片缺失。'
const imageError = '题图缺失或无法安全处理，请检查图片后再备份。'

function validCrop(box: OcrBox) {
  return box && [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= 1 && box.y + box.height <= 1 && (box.width < 1 || box.height < 1)
}

function overlaps(a: OcrBox, b: OcrBox) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

// A visual can point at a whole scanned page. Only encode the selected pixels.
// Re-encoding standalone diagrams also drops filenames, EXIF and other metadata.
async function cleanImage(asset: StudyAsset, studySetId: string, crop?: OcrBox): Promise<StudyAsset> {
  if (typeof createImageBitmap !== 'function' || !/^image\/(?:png|jpeg|webp|gif|bmp)$/i.test(asset.blob.type)) throw new Error(imageError)
  const bitmap = await createImageBitmap(asset.blob).catch(() => { throw new Error(imageError) })
  try {
    const x = crop ? Math.ceil(crop.x * bitmap.width) : 0
    const y = crop ? Math.ceil(crop.y * bitmap.height) : 0
    const width = crop ? Math.floor((crop.x + crop.width) * bitmap.width) - x : bitmap.width
    const height = crop ? Math.floor((crop.y + crop.height) * bitmap.height) - y : bitmap.height
    if (width < 1 || height < 1 || width * height > 16_000_000) throw new Error(imageError)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(imageError)
    ctx.drawImage(bitmap, x, y, width, height, 0, 0, width, height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error(imageError)
    return { id: createId('asset'), studySetId, mimeType: blob.type, width, height, blob, createdAt: Date.now() }
  } finally {
    bitmap.close()
  }
}

// Accept IDs only, never MistakeEntry, attempt, draft or annotation objects.
// Build a new bank from practice fields instead of spreading the source records.
export async function mistakeBank(set: StudySet, ids: string[], allAssets: StudyAsset[]) {
  const wanted = new Set(ids)
  const selected = set.questions.filter(q => wanted.has(q.id) && isPracticeQuestion(q, set.origin))
  if (!wanted.size || selected.length !== wanted.size || new Set(selected.map(q => q.id)).size !== wanted.size) throw new Error('筛选的错题已变化，请重新选择。')
  const now = Date.now()
  const bank: StudySet = {
    id: createId('set'), title: '错题练习（' + selected.length + ' 题）', sourceFile: '错题练习.frameseek.json',
    questions: [], origin: 'questions', createdAt: now, updatedAt: now, aiReviewDisabled: true,
  }
  const originals = new Map(allAssets.filter(a => a.studySetId === set.id && a.id !== set.sourceAssetId).map(a => [a.id, a]))
  const pages = new Set(set.ocr?.pages.map(p => p.assetId))
  for (const q of set.questions) if (q.visual) pages.add(q.visual.assetId)
  const assets: StudyAsset[] = []
  const diagrams = new Map<string, string>()
  async function copyFigures(source?: string[]) {
    const result: string[] = []
    for (const id of source ?? []) {
      const original = originals.get(id)
      if (!original || pages.has(id)) throw new Error(imageError)
      if (!diagrams.has(id)) {
        const copy = await cleanImage(original, bank.id)
        assets.push(copy)
        diagrams.set(id, copy.id)
      }
      result.push(diagrams.get(id)!)
    }
    return result.length ? result : undefined
  }
  for (const q of selected) {
    const copy: ParsedQuestion = {
      id: createId('q'), type: q.type, stem: q.stem, passage: q.passage, readingEvidence: q.readingEvidence,
      options: q.options.map(({ label, text }) => ({ label, text })), answer: q.answer, explanation: q.explanation, originalExplanation: q.originalExplanation, explanationEdited: q.explanationEdited,
      answerLanguage: q.answerLanguage, answerSource: q.answerSource, explanationSource: q.explanationSource,
      blankAnswers: q.blankAnswers?.map(group => [...group]),
      programming: q.programming && { language: q.programming.language,
        tests: q.programming.tests.map(({ input, expected, public: show }) => ({ input, expected, public: show })) },
      figureAssetIds: await copyFigures(q.figureAssetIds),
      explanationFigureAssetIds: await copyFigures(q.explanationFigureAssetIds),
      raw: '', warnings: [], enabled: true, confidence: q.confidence,
    }
    const visual = q.visual
    if (visual && !visual.hidePreview && visual.source !== 'synthetic_text') {
      const { assetId, box } = visual
      const page = originals.get(assetId)
      if (!page || !validCrop(box) || set.questions.some(other => other !== q && other.visual?.assetId === assetId
        && (!validCrop(other.visual.box) || overlaps(box, other.visual.box)))) throw new Error(cropError)
      const crop = await cleanImage(page, bank.id, box)
      assets.push(crop)
      copy.visual = {
        source: 'manual', structured: visual.structured, assetId: crop.id, pageNumber: 1, pageWidth: crop.width, pageHeight: crop.height,
        box: { x: 0, y: 0, width: 1, height: 1 }, lineIds: [], confidence: visual.confidence,
      }
    }
    copy.answerLayout = validLayout({ ...copy, sourceType: copy.type, answerLayout: q.answerLayout },
      Object.fromEntries((copy.figureAssetIds ?? []).map(id => [id, id])))
    if (q.type === 'short' && validWorkbench(q.workbench)) {
      copy.workbench = JSON.parse(JSON.stringify(q.workbench))
    }
    bank.questions.push(copy)
  }
  return { bank, assets }
}
