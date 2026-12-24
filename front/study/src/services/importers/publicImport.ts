import type { ImportedText, ImportMode, ParsedQuestion } from '../../types'
import { isDynamicModuleLoadError, MODULE_LOAD_ERROR_MESSAGE } from '../moduleLoadError'
import { publicStudySignedIn } from '../studyIdentity'
import { aiRequest } from './aiImporter'
import { importStudyFile } from './fileImporter'
import { parseImportedQuestions } from './importedQuestions'
import type { OnStep } from './importStep'
import { quarantine } from './sourceIntegrity'

function notice(imported: ImportedText, message: string) {
  return { ...imported, importWarnings: [...(imported.importWarnings ?? []), message] }
}

function canEnrich(q: ParsedQuestion) {
  return !q.visual && !q.figureAssetIds?.length && !q.optionNeedsReview && !q.answerNeedsReview &&
    !q.explanation?.trim() && Boolean(q.answer.trim())
}

/** Bind model feedback only to exact matches. Retain all source rows, figures, formulas and keys. */
export function reconcilePublicBank(imported: ImportedText, rows: ParsedQuestion[]): ImportedText {
  const originals = parseImportedQuestions(imported)
  if (!originals.length && !imported.ocr) {
    if (imported.figureAssets?.length) {
      const reason = '已从文字整理，题图未能定位。请核对原图和题目后再练习。'
      return notice({ ...imported, questions: rows.map(row => quarantine(row, reason)),
        unassignedFigureAssetIds: imported.figureAssets.map(asset => asset.id) }, reason)
    }
    return notice({ ...imported, questions: rows }, '由 AI 从文字整理，请对照原件核对题目与答案。')
  }
  const key = (q: ParsedQuestion) => JSON.stringify([q.type, q.stem.trim(), q.passage?.trim() ?? '', q.options.map(o => [o.label, o.text.trim()])])
  const candidates = new Map<string, ParsedQuestion | null>()
  for (const row of rows) candidates.set(key(row), candidates.has(key(row)) ? null : row)
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const q of originals) {
    if (seen.has(key(q))) ambiguous.add(key(q))
    seen.add(key(q))
  }
  let matched = 0
  const questions = originals.map(q => {
    const row = candidates.get(key(q))
    if (!row || ambiguous.has(key(q)) || q.answer.trim() !== row.answer.trim()) return q
    matched++
    if (!canEnrich(q) || !row.explanation) return q
    return { ...q, explanation: row.explanation, explanationSource: 'ai' as const }
  })
  const result = { ...imported, questions }
  return matched === originals.length && matched === rows.length ? result :
    notice(result, 'AI 整理结果与原件未能逐题对应，保留了原题和题图。请核对题目数量与标答。')
}

export async function importPublicFile(file: File, mode: ImportMode, useAi: boolean, signal?: AbortSignal, instruction?: string, onStep?: OnStep) {
  if (useAi && !publicStudySignedIn()) throw new Error('请先登录帧寻，再使用 AI 整理。')
  const imported = await importStudyFile(file, { textOcrEnabled: false, onStep }, signal)
  signal?.throwIfAborted()
  if (!useAi) return imported
  try {
    if (mode === 'questions') {
      const existing = parseImportedQuestions(imported)
      // Once parsed, repair by stable question ID after saving. Never re-send a large bank.
      if (existing.length) return imported
      if (imported.ocr) return notice(imported, '未能识别题目，已保留原页，请核对后再生成解析。')
    }
    onStep?.({ stage: mode === 'material' ? 'write' : 'organize' })
    if (mode === 'material') {
      const { generateDocumentExercise } = await import('./documentExercise')
      signal?.throwIfAborted()
      const exercise = await generateDocumentExercise(imported, instruction, signal)
      if (exercise) return exercise
    }
    const text = imported.text.trim()
    if (!text) throw new Error('未提取到文字，请使用带文字的文档。')
    if (text.length > 16000) throw new Error('AI 单次最多处理 16000 字，请拆分材料后重试。')
    const { questions: generated } = await aiRequest<{ questions: ParsedQuestion[] }>('/organize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ mode, text, instruction: mode === 'material' ? instruction : undefined }),
    })
    signal?.throwIfAborted()
    // Navigation identifiers are minted locally, never supplied by a model.
    const questions = generated.map(({ noteSource: _binding, sourceVideoId: _video, ...row }) => row)
    if (mode === 'material') return notice({ ...imported, questions }, '练习由 AI 根据提取的文字生成，请核对参考答案。')
    return reconcilePublicBank(imported, questions)
  } catch (error) {
    signal?.throwIfAborted()
    if (isDynamicModuleLoadError(error)) throw new Error(MODULE_LOAD_ERROR_MESSAGE)
    if (mode === 'material' || (!parseImportedQuestions(imported).length && !imported.ocr?.pages.length)) throw error
    return notice(imported, (error instanceof Error ? error.message : 'AI 整理未完成。') + ' 已按普通方式导入。')
  }
}
