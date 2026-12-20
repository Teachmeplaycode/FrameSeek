import type { useReviewStore } from '../../stores/review'
import type { ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { getStoredStudySet, listStudyAssets, updateSourceBank } from '../db/indexedDb'
import { questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'
import { hasChoiceLabelGap } from '../questions/questionTypes'
import { invalidateGenerated } from './questionExplanation'
import { prepareQuestionFigureAssets } from './figureAssets'
import { importStudyFile } from './fileImporter'
import { buildQuestionsFromImport } from './importedQuestions'
import { blankAnchor, legacyMatch, legacySourceChange, missingSourceKey } from './legacySourceRepair'
import { choiceConflict, missingCondition, planSourceRepair, sameFigures, sourceCandidates, stemKey } from './sourceIntegrity'

type Store = ReturnType<typeof useReviewStore>
type Finding = { id?: string; position: string; detail: string }
type Change = Finding & { before: ParsedQuestion; after: ParsedQuestion }

export type SourceReport = {
  source: StudyAsset
  sourceFile: string
  assets: StudyAsset[]
  total: number
  skipped: number
  changes: Change[]
  review: Finding[]
  warnings: string[]
}

const noFile = '未找到这份题库保存的 Word 原件，无法复查或复原。'
const stale = '原件或题库已变化，请重新复查。'
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const skip = (q: ParsedQuestion) => q.ignored || q.ocrReviewState === 'ignored' || !q.enabled
const labels = (q: ParsedQuestion) => q.options.map(o => o.label).join('、') || '无'
const rawKey = (q: ParsedQuestion) => q.raw.normalize('NFKC').replace(/\s+/g, '')

function describe(before: ParsedQuestion, after: ParsedQuestion) {
  const parts: string[] = []
  if (!same(before.options, after.options)) parts.push('选项 ' + labels(before) + ' → ' + labels(after))
  if (before.stem !== after.stem) parts.push('移除题干误并的选项')
  if (before.answer !== after.answer) parts.push('同步原文选项编号')
  for (const field of questionFigureFields) {
    const oldIds = before[field] ?? []
    const newIds = after[field] ?? []
    if (!same(oldIds, newIds)) parts.push((field === 'figureAssetIds' ? '题图' : '解析图') +
      (oldIds.length === newIds.length ? '调整顺序' : ' ' + oldIds.length + ' → ' + newIds.length + ' 张'))
  }
  if (before.explanation && !after.explanation) parts.push('清除旧 AI 解析')
  return parts.join('，')
}

// Narrow the search by stem, pre-option prefix or raw source. The shared matcher still verifies every candidate.
function indexSource(rows: ParsedQuestion[], byId: Map<string, string>) {
  const index = new Map<string, ParsedQuestion[]>()
  for (const row of rows) {
    const anchor = blankAnchor(row)
    const keys = ['s' + stemKey(row), 'r' + rawKey(row)]
    if (anchor) keys.push('b' + anchor)
    for (const key of keys) {
      const group = index.get(key) ?? []
      group.push(row)
      index.set(key, group)
    }
  }
  return (q: ParsedQuestion) => {
    const candidates = new Set(index.get('r' + rawKey(q)))
    let stem = ''
    for (const line of q.stem.split('\n')) {
      stem += line.normalize('NFKC').replace(/\s+/g, '').replace(/_{2,}/g, '____')
      for (const item of index.get('s' + stem) ?? []) candidates.add(item)
    }
    const anchor = blankAnchor(q)
    if (anchor) for (const item of index.get('b' + anchor) ?? []) candidates.add(item)
    const matches = new Set(sourceCandidates(q, [...candidates]))
    for (const item of candidates) if (legacyMatch(q, item, byId)) matches.add(item)
    return [...matches]
  }
}

function occupiedFigures(questions: ParsedQuestion[]) {
  const byId = new Map<string, string | null>()
  for (const row of questions) {
    for (const id of questionFigureIds(row)) byId.set(id, byId.has(id) ? null : row.id)
  }
  return byId
}

function unsafeFigure(q: ParsedQuestion, owners: ReturnType<typeof occupiedFigures>) {
  return questionFigureIds(q).some(id => owners.has(id) && owners.get(id) !== q.id)
}

export async function inspectSourceBank(current: StudySet, signal: AbortSignal): Promise<SourceReport> {
  if (!/\.docx?$/i.test(current.sourceFile) || !current.sourceAssetId) throw new Error(noFile)
  const [saved, previous] = await Promise.all([getStoredStudySet(current.id), listStudyAssets(current.id)])
  signal.throwIfAborted()
  if (!saved || saved.sourceAssetId !== current.sourceAssetId || saved.sourceFile !== current.sourceFile) throw new Error(stale)
  const source = previous.find(a => a.id === saved.sourceAssetId && a.studySetId === saved.id)
  if (!source) throw new Error(noFile)
  const file = new File([source.blob], saved.sourceFile, { type: source.mimeType })
  const imported = await importStudyFile(file, { textOcrEnabled: false }, signal)
  const rows = buildQuestionsFromImport(imported)
  if (!rows.length) throw new Error('原件中未能定位题目，已保留现有题库。')
  const { assets, byId } = await prepareQuestionFigureAssets(saved, imported, previous)
  signal.throwIfAborted()

  const savedById = new Map(saved.questions.map(q => [q.id, q]))
  const owners = occupiedFigures(saved.questions)
  const positions = new Map(rows.map((q, i) => [q, i + 1]))
  const match = indexSource(rows, byId)
  const candidates = current.questions.map(match)
  const claims = new Map<ParsedQuestion, number>()
  const ids = new Set<string>()
  const duplicates = new Set<string>()
  current.questions.forEach((q, index) => {
    if (ids.has(q.id)) duplicates.add(q.id)
    ids.add(q.id)
    for (const row of candidates[index]) claims.set(row, (claims.get(row) ?? 0) + 1)
  })
  const changes: Change[] = []
  const review: Finding[] = []
  let skipped = 0
  current.questions.forEach((q, index) => {
    if (skip(q)) { skipped++; return }
    const matches = candidates[index]
    const before = savedById.get(q.id)
    const row = matches[0]
    const position = '第 ' + (index + 1) + ' 题' + (matches.length === 1 ? ' · 原件第 ' + positions.get(row) + ' 题' : '')
    const warn = (detail: string) => review.push({ id: q.id, position, detail })
    if (!before || !same(q, before)) return warn('有未保存的编辑或后台更新，先保存再复查')
    if (!matches.length) return warn('未在原件中定位到相同题干和材料')
    if (matches.length > 1 || claims.get(row) !== 1 || duplicates.has(q.id)) return warn('存在重复题或多个候选，无法唯一定位')
    if (missingCondition(row)) return warn('原题提及的图表未能定位')
    if (row.optionNeedsReview || hasChoiceLabelGap(row.options)) return warn('原件选项不完整，无法直接补写')
    if (questionFigureIds(row).some(id => !byId.has(id))) return warn('原图无法读取')
    const original = { ...row }
    for (const field of questionFigureFields) original[field] = row[field]?.map(id => byId.get(id)!)
    const legacy = legacySourceChange(before, original)
    const missingKey = missingSourceKey(original)
    if (missingKey && !legacy && !before.answer) return warn(missingKey + '，请人工核对')
    const plan = legacy ? { next: legacy.next, confirm: false, figuresOnly: false } : planSourceRepair(before, original)
    if (!plan) {
      if (choiceConflict(before, original) || (before.type !== 'choice' && original.answerSource === 'source' &&
        before.answer.trim() && before.answer !== original.answer)) return warn('标答与原件冲突')
      if ((before.type === 'blank' && !same(before.blankAnswers, original.blankAnswers)) ||
        (before.answerNeedsReview && !original.answerNeedsReview && original.answerSource === 'source')) {
        return warn('答案分组或待核对状态有差异，保留当前内容')
      }
      if (stemKey(before) !== stemKey(original) || before.type !== original.type || !same(before.options, original.options) ||
        !sameFigures(before, original)) return warn('题干、题型、选项或图片有差异，保留当前内容')
      return
    }
    if (plan.confirm || before.suggestedAnswer || before.suggestedOptions || (plan.next.answerNeedsReview && !legacy) ||
      (plan.figuresOnly && before.answer !== original.answer)) return warn('可能涉及手动编辑、待确认内容或标答冲突')
    if (unsafeFigure(plan.next, owners)) return warn('图片也被其他题使用，归属待确认')
    const after = { ...plan.next }
    if (!legacy || before.type !== after.type || before.stem !== after.stem || before.answer !== after.answer || !same(before.blankAnswers, after.blankAnswers)) {
      invalidateGenerated(after, true)
      delete after.explanationTask
    } else if (after.explanationTask?.status === 'review') delete after.explanationTask
    const detail = legacy ? legacy.detail + (before.explanation && !after.explanation ? '，清除旧 AI 解析' : '') : describe(before, after)
    changes.push({ id: before.id, before, after, position, detail })
  })
  for (const row of rows) if (!claims.has(row)) {
    review.push({ position: '原件第 ' + positions.get(row) + ' 题', detail: '题库中未匹配，可能已合并、删除或漏导' })
  }
  const needed = new Set(changes.flatMap(c => questionFigureIds(c.after)))
  return { source, sourceFile: saved.sourceFile, assets: assets.filter(a => needed.has(a.id)),
    total: current.questions.length, skipped, changes, review, warnings: imported.importWarnings ?? [] }
}

async function verifySource(report: SourceReport) {
  const { source } = report
  const latest = (await listStudyAssets(source.studySetId)).find(a => a.id === source.id && a.studySetId === source.studySetId)
  if (!latest || latest.createdAt !== source.createdAt || latest.blob.size !== source.blob.size) throw new Error(stale)
  if (latest.blob === source.blob) return
  const [a, b] = await Promise.all([latest.blob.arrayBuffer(), source.blob.arrayBuffer()])
  const bytes = new Uint8Array(b)
  if (!new Uint8Array(a).every((value, i) => value === bytes[i])) throw new Error(stale)
}

/** Both apply and undo compare each full row at write time, including any newly arrived explanation. */
export async function applySourceReport(store: Store, report: SourceReport, signal: AbortSignal) {
  const current = store.currentSet
  const { source, sourceFile } = report
  const valid = (bank: StudySet) => bank.id === source.studySetId && bank.sourceAssetId === source.id && bank.sourceFile === sourceFile
  if (!current || !valid(current)) throw new Error(stale)
  await verifySource(report)
  signal.throwIfAborted()

  const changes = new Map(report.changes.map(c => [c.before.id, c]))
  const applied: Change[] = []
  const conflicts: Finding[] = []
  let loadImages = false
  const saved = await updateSourceBank(source, signal, bank => {
    if (current !== store.currentSet || !valid(bank) || !valid(current) || store.submitting) return
    const live = new Map(current.questions.map(q => [q.id, q]))
    const owners = occupiedFigures(bank.questions)
    const liveOwners = occupiedFigures(current.questions)
    const pool = new Set(bank.unassignedFigureAssetIds)
    const needed = new Set<string>()
    for (const [i, q] of bank.questions.entries()) {
      const item = changes.get(q.id)
      if (!item || !same(q, item.before) || !same(live.get(q.id), item.before) ||
        unsafeFigure(item.after, owners) || unsafeFigure(item.after, liveOwners)) continue
      bank.questions[i] = item.after
      applied.push(item)
      changes.delete(q.id)
      for (const id of questionFigureIds(q)) pool.add(id)
      for (const id of questionFigureIds(item.after)) needed.add(id)
    }
    if (!applied.length) return
    for (const row of bank.questions) for (const id of questionFigureIds(row)) pool.delete(id)
    bank.unassignedFigureAssetIds = pool.size ? [...pool] : undefined
    const assets = report.assets.filter(a => needed.has(a.id))
    loadImages = assets.length > 0
    return assets
  })
  signal.throwIfAborted()
  if (store.currentSet !== current || !valid(current) || !saved) throw new Error('题目或原件已有更新，未覆盖新内容，请重新复查。')
  for (const item of changes.values()) conflicts.push({ position: item.position, id: item.id, detail: '内容或图片归属已变化，未覆盖新内容' })
  const accepted = new Map(applied.map(c => [c.before.id, c]))
  for (const set of [current, ...store.recentSets]) {
    if (!valid(set)) continue
    for (const [index, q] of set.questions.entries()) {
      const item = accepted.get(q.id)
      if (item && same(q, item.before)) set.questions[index] = structuredClone(item.after)
    }
    set.unassignedFigureAssetIds = saved.unassignedFigureAssetIds
    set.updatedAt = saved.updatedAt
  }
  if (loadImages) await store.loadAssetUrls(saved.id).catch(() => {
    conflicts.push({ position: '题图已保存', detail: '重新打开题库后查看图片' })
  })
  const reverse = applied.map(c => ({ ...c, before: c.after, after: c.before }))
  return { applied, conflicts, undo: { ...report, assets: [], changes: reverse } }
}
