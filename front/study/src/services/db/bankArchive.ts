import {
  QUESTION_TYPES,
  type AnswerLanguage,
  type AnswerLayout,
  type CodeTest,
  type ImportMode,
  type KnowledgePoint,
  type ManualAnswerOverride,
  type OcrEngineKind,
  type OcrReviewState,
  type ParsedQuestion,
  type ProgrammingQuestion,
  type QuestionOriginKind,
  type QuestionOption,
  type QuestionReference,
  type QuestionType,
  type QuestionVerification,
  type QuestionVerificationStatus,
  type QuestionVisual,
  type StudyAsset,
  type StudySet,
  type StudySetRevisionEntry,
  type WebCheck,
  type WebSource,
} from '../../types'
import { validLayout } from '../quiz/answerLayout'
import { validWorkbench } from '../workbench/schema'
import { normalizeRichQuestionText } from '../questions/richTextBlocks'
import { isPracticeQuestion, repairQuestionStructure, restoreQuestionType } from '../questions/questionTypes'
import { createId } from '../../stores/reviewHelpers'

export const BANK_ARCHIVE_FORMAT = 'frameseek-study-bank'
export const BANK_ARCHIVE_VERSION = 1
export const MAX_BANK_ARCHIVE_BYTES = 50 * 1024 * 1024
const VALID_TYPES = new Set<string>(QUESTION_TYPES)
const VALID_ORIGINS = new Set<string>(['questions', 'material', 'knowledge'])
const VALID_WEB_VERDICTS = new Set<string>(['consistent', 'partial', 'conflict', 'unknown'])
const VALID_ORIGIN_KINDS = new Set<string>(['authoritative', 'source_variant', 'ai_generated', 'user_original'])
const VALID_SOURCE_KINDS = new Set<string>(['personal_pool', 'anki_pack', 'open_dataset', 'public_api'])
const VALID_ANSWER_SOURCES = new Set<string>(['source', 'ai', 'missing'])
const VALID_OCR_STATES = new Set<string>(['confirmed', 'needs_review', 'ignored'])
const VALID_OCR_ENGINES = new Set<string>(['pdf_text', 'pdf_text_low_quality', 'rapidocr', 'vision', 'paddle', 'browser_onnx', 'manual', 'pending', 'failed'])
const VALID_VISUAL_SOURCES = new Set<string>(['ocr', 'synthetic_text', 'manual'])
const VALID_VERIFICATION_STATUS = new Set<string>(['verified', 'auto_fixed', 'needs_review'])

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

export type SerializedBankAsset = {
  id: string
  mimeType: string
  width: number
  height: number
  dataUrl: string
}

export type StudyBankArchive = {
  format: typeof BANK_ARCHIVE_FORMAT
  version: typeof BANK_ARCHIVE_VERSION
  exportedAt: number
  studySet: Omit<StudySet, 'id' | 'bankSync' | 'sourceAssetId' | 'inspectedDocument' | 'aiOrganization' | 'docxFigureRecovery' | 'ocr' | 'questions'> & {
    questions: Omit<ParsedQuestion, 'noteSource' | 'sourceVideoId'>[]
    practiceCount?: number
  }
  assets: SerializedBankAsset[]
}

export function isBankArchiveFileName(fileName: string): boolean {
  return /\.json$/i.test(String(fileName || '').trim())
}

export function sanitizeExportFileName(title: string): string {
  const cleaned = String(title || '题库')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${cleaned || '题库'}.frameseek.json`
}

export async function blobToDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  const mime = (blob.type || fallbackMime || 'image/png').split(';')[0].trim()
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return `data:${mime};base64,${btoa(binary)}`
}

function dataUrlToBlob(dataUrl: string, expectedMime: string): Blob {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl || ''))
  if (!match) throw new Error('题库图片数据格式无效')
  const mime = (match[1] || expectedMime || 'image/png').trim()
  if (!mime.startsWith('image/')) throw new Error(`不支持的题库附件类型：${mime}`)
  const payload = match[3] || ''
  if (match[2]) {
    const binary = atob(payload)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: mime })
  }
  return new Blob([decodeURIComponent(payload)], { type: mime })
}

function collectReferencedAssetIds(set: StudySet, includeUnassigned: boolean): Set<string> {
  const ids = new Set<string>()
  const scan = (list: ParsedQuestion[] | undefined) => {
    for (const q of list || []) {
      for (const fid of q.figureAssetIds || []) if (fid) ids.add(fid)
      for (const eid of q.explanationFigureAssetIds || []) if (eid) ids.add(eid)
      if (q.visual?.assetId) ids.add(q.visual.assetId)
    }
  }
  scan(set.questions)
  if (includeUnassigned) {
    scan(set.archivedQuestions)
    for (const entry of set.revisionHistory || []) scan(entry.questions)
    for (const uid of set.unassignedFigureAssetIds || []) if (uid) ids.add(uid)
  }
  if (set.sourceAssetId) ids.delete(set.sourceAssetId)
  return ids
}

export async function serializeStudyBankArchive(set: StudySet, allAssets: StudyAsset[] = [], forAccount = false): Promise<string> {
  if (set.inspectedDocument && set.aiOrganization && set.aiOrganization.status !== 'complete') {
    throw new Error('题库仍在整理中，请等待整理完成后再导出')
  }
  const wantedIds = collectReferencedAssetIds(set, !forAccount)
  const serializedAssets: SerializedBankAsset[] = []
  for (const asset of allAssets) {
    if (!wantedIds.has(asset.id)) continue
    if (!(asset.mimeType || asset.blob?.type || '').startsWith('image/')) continue
    serializedAssets.push({
      id: asset.id,
      mimeType: asset.mimeType || asset.blob.type || 'image/png',
      width: Number.isFinite(asset.width) ? asset.width : 0,
      height: Number.isFinite(asset.height) ? asset.height : 0,
      dataUrl: await blobToDataUrl(asset.blob, asset.mimeType),
    })
  }

  const clone = JSON.parse(JSON.stringify(set)) as Partial<StudySet>
  delete clone.id
  delete clone.bankSync
  delete clone.sourceAssetId
  delete clone.inspectedDocument
  delete clone.aiOrganization
  delete clone.docxFigureRecovery
  delete clone.ocr
  delete clone.appliedRevisionJobs
  // Only strip the originating library's bindings, leaving authored text intact.
  const sanitizeBindings = (list: ParsedQuestion[] | undefined, compactAccount: boolean) => {
    for (const question of list ?? []) {
      delete question.noteSource
      delete question.sourceVideoId
      if (question.workbench && (question.type !== 'short' || !validWorkbench(question.workbench))) delete question.workbench
      if (compactAccount) {
        question.raw = question.stem
        delete question.explanationTask
      }
    }
  }
  sanitizeBindings(clone.questions, forAccount)
  sanitizeBindings(clone.archivedQuestions, false)
  for (const entry of clone.revisionHistory ?? []) {
    sanitizeBindings(entry.questions, false)
  }

  const bank = clone as StudyBankArchive['studySet']
  const archive: StudyBankArchive = {
    format: BANK_ARCHIVE_FORMAT,
    version: BANK_ARCHIVE_VERSION,
    // Retrying a lost response must send exactly the same revision.
    exportedAt: forAccount ? set.updatedAt : Date.now(),
    // Only the fields needed to reopen this bank belong in the account copy.
    studySet: forAccount ? {
      title: bank.title, sourceFile: bank.sourceFile, origin: bank.origin, questions: bank.questions,
      ...(typeof bank.group === 'string' && bank.group.trim() ? { group: bank.group.trim().slice(0, 40) } : {}),
      ...(typeof bank.bankVersion === 'number' && bank.bankVersion > 1 ? { bankVersion: bank.bankVersion } : {}),
      knowledge: bank.knowledge, createdAt: bank.createdAt, updatedAt: bank.updatedAt,
      practiceCount: set.questions.filter(q => isPracticeQuestion(restoreQuestionType(q), set.origin)).length,
    } : bank,
    assets: serializedAssets,
  }
  const jsonText = JSON.stringify(archive, null, forAccount ? undefined : 2)
  if (utf8ByteLength(jsonText) > MAX_BANK_ARCHIVE_BYTES) {
    throw new Error('导出的题库包体积超出 50MB 限制，请拆分题库后再导出')
  }
  return jsonText
}

export async function downloadStudyBankArchive(set: StudySet, allAssets: StudyAsset[] = []): Promise<string> {
  const jsonText = await serializeStudyBankArchive(set, allAssets)
  const fileName = sanitizeExportFileName(set.title || set.sourceFile)
  if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return fileName
}

function sanitizeOptions(raw: unknown): QuestionOption[] {
  if (!Array.isArray(raw)) return []
  const out: QuestionOption[] = []
  for (const opt of raw) {
    if (!opt || typeof opt !== 'object') continue
    const rec = opt as Record<string, unknown>
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    const text = typeof rec.text === 'string' ? rec.text : ''
    if (label && text.trim()) out.push({ label, text })
  }
  return out
}

function sanitizeWebCheck(raw: unknown): WebCheck | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.verdict !== 'string' || !VALID_WEB_VERDICTS.has(rec.verdict)) return undefined
  const sources: WebSource[] = []
  if (Array.isArray(rec.sources)) {
    for (const s of rec.sources) {
      if (!s || typeof s !== 'object') continue
      const sr = s as Record<string, unknown>
      if (typeof sr.index !== 'number' || !Number.isFinite(sr.index)) continue
      if (typeof sr.title !== 'string' || typeof sr.url !== 'string') continue
      sources.push({
        index: sr.index,
        title: sr.title,
        url: sr.url,
        site: typeof sr.site === 'string' ? sr.site : '',
        date: typeof sr.date === 'string' ? sr.date : null,
      })
    }
  }
  return {
    verdict: rec.verdict as WebCheck['verdict'],
    note: typeof rec.note === 'string' ? rec.note : '',
    corrections: Array.isArray(rec.corrections) ? rec.corrections.filter((v): v is string => typeof v === 'string') : [],
    citations: Array.isArray(rec.citations) ? rec.citations.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) : [],
    sources,
    query: typeof rec.query === 'string' ? rec.query : '',
    checkedAt: typeof rec.checkedAt === 'number' && Number.isFinite(rec.checkedAt) ? rec.checkedAt : Date.now(),
  }
}

function sanitizeKnowledge(raw: unknown): KnowledgePoint[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined
  const out: KnowledgePoint[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : createId('kp')
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    if (!title || seen.has(id)) continue
    seen.add(id)
    const imp = rec.importance === 1 || rec.importance === 2 || rec.importance === 3 ? rec.importance : 2
    const web = sanitizeWebCheck(rec.web)
    out.push({
      id,
      title,
      chapter: typeof rec.chapter === 'string' ? rec.chapter : '',
      summary: typeof rec.summary === 'string' ? rec.summary : '',
      keyPoints: Array.isArray(rec.keyPoints) ? rec.keyPoints.filter((v): v is string => typeof v === 'string') : [],
      terms: Array.isArray(rec.terms) ? rec.terms.filter((v): v is string => typeof v === 'string') : [],
      importance: imp,
      prerequisites: Array.isArray(rec.prerequisites) ? rec.prerequisites.filter((v): v is string => typeof v === 'string') : [],
      related: Array.isArray(rec.related) ? rec.related.filter((v): v is string => typeof v === 'string') : [],
      ...(web ? { web } : {}),
    })
  }
  return out.length ? out : undefined
}

function remapIds(ids: unknown, assetIdMap: Map<string, string>): string[] | undefined {
  if (!Array.isArray(ids)) return undefined
  const mapped = ids
    .filter((id): id is string => typeof id === 'string')
    .map((id) => assetIdMap.get(id))
    .filter((id): id is string => Boolean(id))
  return mapped.length ? mapped : undefined
}

function sanitizeBlankAnswers(raw: unknown): string[][] | undefined {
  if (!Array.isArray(raw)) return undefined
  const slots: string[][] = []
  for (const slot of raw) {
    if (Array.isArray(slot)) {
      const variants = slot.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      if (variants.length) slots.push(variants)
    } else if (typeof slot === 'string' && slot.trim().length > 0) {
      slots.push([slot.trim()])
    }
  }
  return slots.length ? slots : undefined
}

function sanitizeProgramming(raw: unknown): ProgrammingQuestion | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (rec.language !== 'python' && rec.language !== 'cpp') return undefined
  const tests: CodeTest[] = []
  if (Array.isArray(rec.tests)) {
    for (const t of rec.tests) {
      if (!t || typeof t !== 'object') continue
      const tr = t as Record<string, unknown>
      if (typeof tr.input !== 'string' || typeof tr.expected !== 'string') continue
      tests.push({ input: tr.input, expected: tr.expected, public: typeof tr.public === 'boolean' ? tr.public : true })
    }
  }
  return { language: rec.language, tests }
}

function sanitizeReference(raw: unknown): QuestionReference | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.title !== 'string' || typeof rec.url !== 'string') return undefined
  if (!rec.title.trim() && !rec.url.trim()) return undefined
  return { title: rec.title, url: rec.url }
}

function sanitizeVerification(raw: unknown): QuestionVerification | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.status !== 'string' || !VALID_VERIFICATION_STATUS.has(rec.status)) return undefined
  const out: QuestionVerification = { status: rec.status as QuestionVerificationStatus }
  const boolKeys = [
    'blindSolved', 'blindMatch', 'selfSufficient', 'mathChecked', 'mathOk',
    'codeChecked', 'codeOk', 'groundingChecked', 'groundingOk', 'repaired', 'manuallyConfirmed',
  ] as const
  for (const k of boolKeys) {
    if (typeof rec[k] === 'boolean') out[k] = rec[k]
  }
  if (typeof rec.blindAnswer === 'string') out.blindAnswer = rec.blindAnswer
  if (Array.isArray(rec.issues)) out.issues = rec.issues.filter((v): v is string => typeof v === 'string')
  if (Array.isArray(rec.initialIssues)) out.initialIssues = rec.initialIssues.filter((v): v is string => typeof v === 'string')
  return out
}

function sanitizeVisual(raw: unknown, assetIdMap: Map<string, string>): QuestionVisual | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  const mappedId = typeof rec.assetId === 'string' ? assetIdMap.get(rec.assetId) : undefined
  if (!mappedId) return undefined
  if (typeof rec.source !== 'string' || !VALID_VISUAL_SOURCES.has(rec.source)) return undefined
  const box = rec.box && typeof rec.box === 'object' ? (rec.box as Record<string, unknown>) : null
  if (!box) return undefined
  const x = typeof box.x === 'number' && Number.isFinite(box.x) ? box.x : NaN
  const y = typeof box.y === 'number' && Number.isFinite(box.y) ? box.y : NaN
  const width = typeof box.width === 'number' && Number.isFinite(box.width) ? box.width : NaN
  const height = typeof box.height === 'number' && Number.isFinite(box.height) ? box.height : NaN
  if ([x, y, width, height].some(Number.isNaN)) return undefined
  const figure = rec.figureBox as Partial<QuestionVisual['box']> | undefined
  const figureBox = figure && typeof figure === 'object' &&
    [figure.x, figure.y, figure.width, figure.height].every(Number.isFinite)
    ? { x: figure.x!, y: figure.y!, width: figure.width!, height: figure.height! } : undefined
  return {
    ...(figureBox && { figureBox }),
    source: rec.source as QuestionVisual['source'],
    ...(rec.structured === true && { structured: true }),
    ...(rec.hidePreview === true && { hidePreview: true }),
    ...(rec.textOnly === true && { textOnly: true }),
    assetId: mappedId,
    pageNumber: typeof rec.pageNumber === 'number' && Number.isFinite(rec.pageNumber) ? rec.pageNumber : 1,
    pageWidth: typeof rec.pageWidth === 'number' && Number.isFinite(rec.pageWidth) ? rec.pageWidth : 0,
    pageHeight: typeof rec.pageHeight === 'number' && Number.isFinite(rec.pageHeight) ? rec.pageHeight : 0,
    box: { x, y, width, height },
    lineIds: Array.isArray(rec.lineIds) ? rec.lineIds.filter((v): v is string => typeof v === 'string') : [],
    confidence: typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) ? rec.confidence : 1,
    ...(typeof rec.engine === 'string' && VALID_OCR_ENGINES.has(rec.engine) ? { engine: rec.engine as OcrEngineKind } : {}),
  }
}

function sanitizeQuestions(raw: unknown, assetIdMap: Map<string, string>): ParsedQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: ParsedQuestion[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawType = typeof rec.type === 'string' && VALID_TYPES.has(rec.type) ? (rec.type as QuestionType) : 'short'
    const stem = typeof rec.stem === 'string' ? rec.stem : ''
    const figureAssetIds = remapIds(rec.figureAssetIds, assetIdMap)
    const explanationFigureAssetIds = remapIds(rec.explanationFigureAssetIds, assetIdMap)
    const visual = sanitizeVisual(rec.visual, assetIdMap)
    if (!stem.trim() && !figureAssetIds?.length && !visual) continue
    let id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : createId('q')
    if (seenIds.has(id)) id = createId('q')
    seenIds.add(id)

    const suggestedType = typeof rec.suggestedType === 'string' && VALID_TYPES.has(rec.suggestedType)
      ? (rec.suggestedType as QuestionType)
      : undefined
    const suggestedOptions = sanitizeOptions(rec.suggestedOptions)
    const blankAnswers = sanitizeBlankAnswers(rec.blankAnswers)
    const programming = sanitizeProgramming(rec.programming)
    const reference = sanitizeReference(rec.reference)
    const verification = sanitizeVerification(rec.verification)
    const knowledgeIds = Array.isArray(rec.knowledgeIds)
      ? rec.knowledgeIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined

    const base: ParsedQuestion = {
      id,
      type: rawType,
      ...(suggestedType ? { suggestedType } : {}),
      stem: normalizeRichQuestionText(stem),
      ...(typeof rec.passage === 'string' ? { passage: rec.passage } : {}),
      ...(typeof rec.readingEvidence === 'string' ? { readingEvidence: rec.readingEvidence } : {}),
      options: sanitizeOptions(rec.options),
      answer: typeof rec.answer === 'string' ? (rawType === 'code' ? rec.answer : normalizeRichQuestionText(rec.answer)) : '',
      ...(typeof rec.explanation === 'string' ? { explanation: normalizeRichQuestionText(rec.explanation) } : {}),
      ...(typeof rec.originalExplanation === 'string' ? { originalExplanation: rec.originalExplanation } : {}),
      ...(rec.explanationEdited === true ? { explanationEdited: true } : {}),
      ...(rec.explanationSource === 'ai' ? { explanationSource: 'ai' } : {}),
      ...(rec.answerLanguage === 'en' || rec.answerLanguage === 'zh' ? { answerLanguage: rec.answerLanguage as AnswerLanguage } : {}),
      ...(reference ? { reference } : {}),
      ...(typeof rec.answerSource === 'string' && VALID_ANSWER_SOURCES.has(rec.answerSource)
        ? { answerSource: rec.answerSource as ParsedQuestion['answerSource'] }
        : {}),
      ...(typeof rec.answerNeedsReview === 'boolean' ? { answerNeedsReview: rec.answerNeedsReview } : {}),
      ...(typeof rec.optionNeedsReview === 'boolean' ? { optionNeedsReview: rec.optionNeedsReview } : {}),
      ...(typeof rec.suggestedAnswer === 'string' ? { suggestedAnswer: rec.suggestedAnswer } : {}),
      ...(suggestedOptions.length ? { suggestedOptions } : {}),
      ...(typeof rec.answerRepairNote === 'string' ? { answerRepairNote: rec.answerRepairNote } : {}),
      ...(typeof rec.sourceLabel === 'string' ? { sourceLabel: rec.sourceLabel } : {}),
      ...(typeof rec.originKind === 'string' && VALID_ORIGIN_KINDS.has(rec.originKind)
        ? { originKind: rec.originKind as QuestionOriginKind }
        : {}),
      ...(typeof rec.sourceKind === 'string' && VALID_SOURCE_KINDS.has(rec.sourceKind)
        ? { sourceKind: rec.sourceKind as ParsedQuestion['sourceKind'] }
        : {}),
      ...(typeof rec.sourcePackId === 'string' && rec.sourcePackId.trim() ? { sourcePackId: rec.sourcePackId.trim().slice(0, 80) } : {}),
      ...(typeof rec.sourceQuestionId === 'string' && rec.sourceQuestionId.trim() ? { sourceQuestionId: rec.sourceQuestionId.trim().slice(0, 80) } : {}),
      ...(typeof rec.sourceTag === 'string' ? { sourceTag: rec.sourceTag } : {}),
      ...(typeof rec.sourceLicense === 'string' ? { sourceLicense: rec.sourceLicense } : {}),
      ...(typeof rec.sourceSection === 'string' ? { sourceSection: rec.sourceSection } : {}),
      ...(blankAnswers ? { blankAnswers } : {}),
      ...(programming ? { programming } : {}),
      ...(knowledgeIds?.length ? { knowledgeIds } : {}),
      raw: typeof rec.raw === 'string' ? rec.raw : stem,
      confidence: typeof rec.confidence === 'number' && Number.isFinite(rec.confidence) ? rec.confidence : 1,
      warnings: Array.isArray(rec.warnings) ? rec.warnings.filter((w): w is string => typeof w === 'string') : [],
      ...(verification ? { verification } : {}),
      ...(rec.manualOverride && typeof rec.manualOverride === 'object'
        && typeof (rec.manualOverride as Record<string, unknown>).answer === 'string'
        && typeof (rec.manualOverride as Record<string, unknown>).contentVersion === 'number'
        && Number.isInteger((rec.manualOverride as Record<string, unknown>).contentVersion)
        && ((rec.manualOverride as Record<string, unknown>).contentVersion as number) >= 1
        && typeof (rec.manualOverride as Record<string, unknown>).confirmedAt === 'number'
        && Number.isFinite((rec.manualOverride as Record<string, unknown>).confirmedAt)
        ? {
          manualOverride: {
            answer: String((rec.manualOverride as Record<string, unknown>).answer),
            contentVersion: (rec.manualOverride as Record<string, unknown>).contentVersion as number,
            confirmedAt: (rec.manualOverride as Record<string, unknown>).confirmedAt as number,
            ...(typeof (rec.manualOverride as Record<string, unknown>).explanation === 'string'
              ? { explanation: String((rec.manualOverride as Record<string, unknown>).explanation) }
              : {}),
          } satisfies ManualAnswerOverride,
        }
        : {}),
      ...(typeof rec.contentVersion === 'number' && Number.isInteger(rec.contentVersion) && rec.contentVersion >= 1
        ? { contentVersion: rec.contentVersion }
        : {}),
      ...(typeof rec.derivedFrom === 'string' && rec.derivedFrom.trim() ? { derivedFrom: rec.derivedFrom.trim() } : {}),
      ...(typeof rec.archived === 'boolean' ? { archived: rec.archived } : {}),
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      ...(typeof rec.ignored === 'boolean' ? { ignored: rec.ignored } : {}),
      ...(typeof rec.ocrReviewState === 'string' && VALID_OCR_STATES.has(rec.ocrReviewState)
        ? { ocrReviewState: rec.ocrReviewState as OcrReviewState }
        : {}),
      ...(visual ? { visual } : {}),
      ...(figureAssetIds ? { figureAssetIds } : {}),
      ...(explanationFigureAssetIds ? { explanationFigureAssetIds } : {}),
    }
    if (rec.visual && !visual && rec.ocrReviewState && !base.ignored) {
      base.ocrReviewState = 'needs_review'
      base.warnings.push('原页图像缺失，请重新导入。')
    }
    if (base.type === 'short' && validWorkbench(rec.workbench)) {
      base.workbench = rec.workbench
      base.stem = stem
    } else if (rec.answerLayout) {
      const assets = Object.fromEntries((figureAssetIds || []).map(id => [id, id]))
      const layout = validLayout({ ...base, sourceType: base.type, answerLayout: rec.answerLayout as AnswerLayout }, assets)
      if (layout) base.answerLayout = layout
    }
    out.push(repairQuestionStructure(restoreQuestionType(base)))
  }
  return out
}

export function parseStudyBankArchive(rawText: string, fileName = 'imported.frameseek.json',
  target?: { id: string; localImages: ReadonlyMap<string, string> }): { studySet: StudySet; assets: StudyAsset[] } {
  if (!rawText || utf8ByteLength(rawText) > MAX_BANK_ARCHIVE_BYTES) {
    throw new Error('题库文件为空或体积超出 50MB 限制')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('题库 JSON 格式无效，请确认文件为导出的 .frameseek.json 题库包')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('题库文件内容无效')
  }
  const root = parsed as Record<string, unknown>
  if (root.format !== BANK_ARCHIVE_FORMAT || !root.studySet || typeof root.studySet !== 'object') {
    throw new Error('不是有效的帧寻题库包（缺少 frameseek-study-bank 标识）')
  }

  const now = Date.now()
  const newSetId = target?.id ?? createId('set')
  const assetIdMap = new Map<string, string>()
  const assets: StudyAsset[] = []

  if (Array.isArray(root.assets)) {
    for (const item of root.assets) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const oldId = typeof rec.id === 'string' ? rec.id.trim() : ''
      const dataUrl = typeof rec.dataUrl === 'string' ? rec.dataUrl : ''
      if (!oldId || !dataUrl || assetIdMap.has(oldId)) continue
      // Old attempts and drafts reference the local asset IDs. Never replace
      // their bytes, and reuse the existing images across text-only changes.
      const existing = target?.localImages.get(dataUrl)
      if (existing) {
        assetIdMap.set(oldId, existing)
        continue
      }
      const mimeType = typeof rec.mimeType === 'string' && rec.mimeType.startsWith('image/') ? rec.mimeType : 'image/png'
      const blob = dataUrlToBlob(dataUrl, mimeType)
      const newAssetId = createId('asset')
      assetIdMap.set(oldId, newAssetId)
      assets.push({
        id: newAssetId,
        studySetId: newSetId,
        mimeType: blob.type || mimeType,
        width: typeof rec.width === 'number' && Number.isFinite(rec.width) ? rec.width : 0,
        height: typeof rec.height === 'number' && Number.isFinite(rec.height) ? rec.height : 0,
        blob,
        createdAt: now,
      })
    }
  }

  const rawSet = root.studySet as Record<string, unknown>
  const questions = sanitizeQuestions(rawSet.questions, assetIdMap)
  const knowledge = sanitizeKnowledge(rawSet.knowledge)
  if (!questions.length && !knowledge?.length) {
    throw new Error('题库包中没有可导入的题目或知识点')
  }

  const fallbackTitle = fileName.replace(/\.(?:frameseek\.)?json$/i, '').trim() || '导入题库'
  const title = (typeof rawSet.title === 'string' && rawSet.title.trim() ? rawSet.title.trim() : fallbackTitle).slice(0, 120)
  const sourceFile = (typeof rawSet.sourceFile === 'string' && rawSet.sourceFile.trim() ? rawSet.sourceFile.trim() : fileName).slice(0, 160)
  const origin = typeof rawSet.origin === 'string' && VALID_ORIGINS.has(rawSet.origin) ? (rawSet.origin as ImportMode) : undefined
  const unassignedFigureAssetIds = remapIds(rawSet.unassignedFigureAssetIds, assetIdMap)

  const bankVersion = typeof rawSet.bankVersion === 'number' && Number.isInteger(rawSet.bankVersion) && rawSet.bankVersion >= 1
    ? rawSet.bankVersion
    : undefined
  const archivedQuestions = Array.isArray(rawSet.archivedQuestions)
    ? sanitizeQuestions(rawSet.archivedQuestions, assetIdMap).map((q) => ({ ...q, archived: true, enabled: false }))
    : []
  const revisionHistory: StudySetRevisionEntry[] = []
  if (Array.isArray(rawSet.revisionHistory)) {
    for (const item of rawSet.revisionHistory.slice(-10)) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const version = typeof rec.version === 'number' && Number.isInteger(rec.version) && rec.version >= 1 ? rec.version : 0
      if (!version) continue
      const snapQuestions = sanitizeQuestions(rec.questions, assetIdMap)
      if (!snapQuestions.length) continue
      const snapKnowledge = sanitizeKnowledge(rec.knowledge)
      revisionHistory.push({
        version,
        updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now,
        title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim().slice(0, 120) : title,
        ...(typeof rec.summary === 'string' && rec.summary.trim() ? { summary: rec.summary.trim().slice(0, 300) } : {}),
        questions: snapQuestions,
        ...(snapKnowledge ? { knowledge: snapKnowledge } : {}),
      })
    }
  }
  const lastRevisionSummary = typeof rawSet.lastRevisionSummary === 'string' && rawSet.lastRevisionSummary.trim()
    ? rawSet.lastRevisionSummary.trim().slice(0, 300)
    : undefined
  const group = typeof rawSet.group === 'string' && rawSet.group.trim()
    ? rawSet.group.trim().slice(0, 40)
    : undefined
  const studySet: StudySet = {
    id: newSetId,
    ...(bankVersion && bankVersion > 1 ? { bankVersion } : {}),
    ...(lastRevisionSummary ? { lastRevisionSummary } : {}),
    ...(revisionHistory.length ? { revisionHistory } : {}),
    ...(archivedQuestions.length ? { archivedQuestions } : {}),
    title,
    ...(group ? { group } : {}),
    sourceFile,
    questions,
    ...(knowledge ? { knowledge } : {}),
    ...(origin ? { origin } : {}),
    ...(unassignedFigureAssetIds ? { unassignedFigureAssetIds } : {}),
    ...(rawSet.aiReviewDisabled === true ? { aiReviewDisabled: true } : {}),
    aiSupplemented: true,
    createdAt: now,
    updatedAt: now,
  }
  return { studySet, assets }
}
