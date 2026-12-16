import type { useReviewStore } from '../../stores/review'
import type { ParsedQuestion, QuizQuestion } from '../../types'
import { findStatementSupplement } from '../questions/statementSupplements'
import { updateBankSupplement } from '../db/indexedDb'
import { codeStatementIssue, codeStatementLink, isCodeReferenceOnly, prepareCodeStatement, storedStatement } from '../questions/codeStatement'

type Store = ReturnType<typeof useReviewStore>
const stale = '题库或本轮作答已变化，请重新打开题目。'
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)

function sameSource(a: ParsedQuestion, b: ParsedQuestion) {
  const url = codeStatementLink(a)?.url
  const other = codeStatementLink(b)?.url
  return a.id === b.id && (a.type === 'code' || isCodeReferenceOnly(a)) && (b.type === 'code' || isCodeReferenceOnly(b)) &&
    (url || other ? url === other : a.raw === b.raw && Boolean(a.raw) || a.stem === b.stem)
}

export function bankStatement(q: ParsedQuestion, source?: ParsedQuestion) {
  return source?.type === 'code' && sameSource(q, source) && !codeStatementIssue(source.stem, source.programming?.tests) ? source : undefined
}

export function availableStatement(q: ParsedQuestion, source?: ParsedQuestion) {
  const local = bankStatement(q, source)?.stem || storedStatement(q) || (source && storedStatement(source))
  if (local) return { stem: local }
  const supplement = findStatementSupplement(q)
  if (supplement && source && findStatementSupplement(source) === supplement) {
    return { stem: supplement.stem, supplement }
  }
}

function draftWithStatement(q: QuizQuestion, updated: ParsedQuestion): QuizQuestion {
  return { ...updated, id: q.id, sourceType: updated.type, knowledgeIds: q.knowledgeIds }
}

/** Persist only the selected row. A changed draft or another tab's edit takes precedence. */
export async function restoreCodeStatement(store: Store, q: ParsedQuestion, text: string, fromStored = false) {
  const set = store.currentSet
  const rows = set?.questions.filter(row => row.id === q.id)
  const bank = rows?.[0]
  const draft = !store.results.length && store.quizQuestions.find(row => row.id === q.id)
  if (!set || !bank || rows?.length !== 1 || (q !== bank && q !== draft) || !isCodeReferenceOnly(q) ||
    !sameSource(q, bank) || store.submitting) throw new Error(stale)
  const snapshot = JSON.stringify(bank)
  const already = bankStatement(q, bank)
  const stored = availableStatement(q, bank)
  if (already && (!fromStored || text !== already.stem)) throw new Error('题库已有完整题面，请使用已保存的题面。')
  if (fromStored && !already && text !== stored?.stem) throw new Error(stale)
  const supplement = fromStored && stored?.supplement
  const next = already ?? prepareCodeStatement(supplement ? {
    ...bank,
    programming: { language: bank.programming?.language ?? 'python', tests: supplement.samples.map(test => ({ ...test })) },
  } : bank, text, fromStored)
  if (supplement) {
    next.sourceTag = '中文整理版 · ' + supplement.source.title
    next.sourceLabel = next.sourceTag
    // The original license field only described the metadata API.
    delete next.sourceLicense
  }
  const active = () => store.currentSet === set && !store.submitting && set.questions.includes(bank) &&
    JSON.stringify(bank) === snapshot && (!draft || store.quizQuestions.includes(draft))
  let savedRow = false
  if (!already) {
    const saved = await updateBankSupplement(set.id, current => {
      const index = current.questions.findIndex(row => row.id === q.id)
      if (!active() || index < 0 || !same(current.questions[index], bank)) throw new Error(stale)
      current.questions[index] = next
      current.updatedAt = Date.now()
      savedRow = true
    }, true)
    if (!saved || !savedRow || !active()) throw new Error(stale)
    for (const local of [set, ...store.recentSets]) {
      if (local.id !== set.id) continue
      const index = local.questions.findIndex(row => row.id === q.id)
      if (index < 0 || JSON.stringify(local.questions[index]) !== snapshot) continue
      local.questions[index] = JSON.parse(JSON.stringify(next))
      local.updatedAt = saved.updatedAt
    }
  }
  if (draft && sameSource(draft, bank) && isCodeReferenceOnly(draft)) {
    store.quizQuestions[store.quizQuestions.indexOf(draft)] = draftWithStatement(draft, next)
    delete store.codeReviews[q.id]
    delete store.codeSubmissions[q.id]
    delete store.instantChecks[q.id]
    delete store.prefetchedReviews[q.id]
    await store.persistQuizDraft()
  }
  if (store.error.includes('题面未补齐')) store.error = ''
  store.clampQuizCount()
}
