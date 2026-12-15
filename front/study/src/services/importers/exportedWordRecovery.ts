import type { ParsedQuestion, StudySet } from '../../types'
import { listStudyAssets, updateSourceBank } from '../db/indexedDb'
import { wouldDropUnsectionedChoice } from '../parser/annotatedQuestions'
import { canConfirmQuestionAnswer } from '../questions/questionTypes'
import { questionFigureIds } from '../questions/questionFigureFields'
import { importStudyFile } from './fileImporter'
import { buildQuestionsFromImport } from './importedQuestions'

const key = /^(?:正确答案|标准答案)\s*[:：]/m
const affected = (q: ParsedQuestion) => (q.type === 'blank' || q.type === 'choice') &&
  q.answerSource === 'missing' && !q.answer && key.test(q.stem) && q.enabled && !q.ignored &&
  !q.verification && !q.ocrReviewState && !q.explanation && !q.explanationEdited && !q.optionNeedsReview &&
  !q.suggestedAnswer && !q.suggestedOptions && !q.blankAnswers && !q.visual && !questionFigureIds(q).length

/** Only replace an exact historical layout, including the duplicated key on the last option. */
function recoverRow(row: ParsedQuestion, source: ParsedQuestion) {
  if (!affected(row) || row.type !== source.type || row.options.length !== source.options.length ||
    row.warnings.some(w => !['未识别到标准答案', '答案与选项不匹配：未读到标准答案。请对照原文核对。'].includes(w))) return row
  const start = row.raw.search(key)
  if (start < 0) return row
  const suffix = '\n' + row.raw.slice(start).split('\n').filter(line => line.trim()).join('\n').trimEnd()
  if (row.stem !== source.stem + suffix || source.options.some(({ label, text }, i) =>
    label !== row.options[i].label || row.options[i].text !== text + (i === row.options.length - 1 ? suffix : ''))) return row
  return { ...row, ...source, id: row.id, answerNeedsReview: source.answerNeedsReview, explanationTask: undefined }
}

export function reconcileExportedWordKeys(existing: ParsedQuestion[], source: ParsedQuestion[]) {
  if (!existing.some(affected) || new Set(source.map(q => q.raw)).size !== source.length ||
    source.some(q => !q.answer || q.answerSource !== 'source' || !key.test(q.raw) ||
      !['choice', 'blank'].includes(q.type) || q.visual || questionFigureIds(q).length ||
      (q.type === 'choice' && (q.answerNeedsReview || !canConfirmQuestionAnswer(q))))) return existing

  // Validate the entire sequence before filling gaps. A deletion or reorder invalidates the replay.
  const previous = source.filter(q => !wouldDropUnsectionedChoice(q))
  if (previous.length !== existing.length || previous.some((q, i) => q.raw !== existing[i].raw)) return existing
  const recovered = previous.map((q, i) => recoverRow(existing[i], q))
  if (recovered.every((q, i) => q === existing[i])) return existing
  const byRaw = new Map(recovered.map(q => [q.raw, q]))
  const result = source.map(q => byRaw.get(q.raw) ?? q)
  return new Set(result.map(q => q.id)).size === result.length ? result : existing
}

/** Public web imports already marked as layout-recovered still need the separate key repair. */
export async function restoreStoredWordKeys(active: StudySet, isCurrent: () => boolean) {
  if (!active.sourceAssetId || !/\.docx$/i.test(active.sourceFile) || active.inspectedDocument ||
    active.aiOrganization || active.knowledge?.length || !active.questions.some(affected)) return
  const before = JSON.stringify(active.questions)
  const asset = (await listStudyAssets(active.id)).find(a => a.id === active.sourceAssetId)
  if (!asset || !isCurrent()) return
  const imported = await importStudyFile(new File([asset.blob], active.sourceFile, { type: asset.mimeType }))
  if (imported.figureAssets?.length || imported.importWarnings?.length) return
  const original = buildQuestionsFromImport(imported)
  const unchanged = () => isCurrent() && JSON.stringify(active.questions) === before
  const saved = await updateSourceBank(asset, new AbortController().signal, bank => {
    if (!unchanged() || bank.aiOrganization || JSON.stringify(bank.questions) !== before) return
    const fixed = reconcileExportedWordKeys(bank.questions, original)
    if (fixed === bank.questions) return
    bank.questions = fixed
    bank.aiSupplemented = undefined
    return []
  })
  if (saved && unchanged()) return saved
}
