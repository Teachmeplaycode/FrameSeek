import type { SetSummary } from '../../stores/reviewState'
import type { QuestionType, StudySet } from '../../types'
import { isPracticeQuestion } from '../questions/questionTypes'

export const UNGROUPED_FILTER = '__ungrouped__'

export type DailyTaskBankItem = {
  id: string
  title: string
  group?: string
  mistakes: number
  due: number
  attempted: number
  questionCount: number
  enabledCount: number
  lastAttemptAt?: number
  updatedAt: number
}

export type DailyTaskOverview = {
  totalMistakes: number
  totalDue: number
  totalTasks: number
  mistakeBankIds: string[]
  dueBankIds: string[]
  items: DailyTaskBankItem[]
  continueBankId: string | null
}

export type LibraryFilterableRow = {
  id: string
  title: string
  group?: string
  sourceFile: string
  updatedAt: number
  questionCount: number
  tags: QuestionType[]
  entry?: { title: string; group?: string }
}

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
}

export function normalizeBankGroup(group: string | undefined | null): string | undefined {
  if (typeof group !== 'string') return undefined
  const trimmed = group.trim().slice(0, 40)
  return trimmed || undefined
}

/**
 * Aggregate due knowledge points and open mistakes across ALL local study sets
 * (no 8-bank cap) so learners can launch a single guided cross-bank daily review.
 */
export function buildDailyTaskOverview(
  sets: readonly StudySet[],
  summaries: Readonly<Record<string, SetSummary>>,
): DailyTaskOverview {
  const items: DailyTaskBankItem[] = []
  let totalMistakes = 0
  let totalDue = 0
  let continueCandidate: { id: string; scoreAt: number } | null = null

  for (const set of sets) {
    if (set.inspectedDocument && set.aiOrganization?.status !== 'complete') continue
    const summary = summaries[set.id]
    const enabledCount = set.questions.filter((q) => isPracticeQuestion(q, set.origin)).length
    const knowledgeCount = set.knowledge?.length ?? 0
    const mistakes = enabledCount > 0 ? Math.max(0, summary?.mistakes ?? 0) : 0
    const due = knowledgeCount > 0 ? Math.max(0, summary?.due ?? 0) : 0
    const lastAttemptAt = summary?.lastAttemptAt

    if (enabledCount > 0 || knowledgeCount > 0) {
      const scoreAt = lastAttemptAt || set.updatedAt
      if (!continueCandidate || scoreAt > continueCandidate.scoreAt) {
        continueCandidate = { id: set.id, scoreAt }
      }
    }

    if (mistakes > 0 || due > 0) {
      totalMistakes += mistakes
      totalDue += due
      items.push({
        id: set.id,
        title: set.title,
        group: normalizeBankGroup(set.group),
        mistakes,
        due,
        attempted: summary?.attempted ?? 0,
        questionCount: set.questions.length,
        enabledCount,
        lastAttemptAt,
        updatedAt: set.updatedAt,
      })
    }
  }

  items.sort((a, b) => (b.mistakes * 2 + b.due) - (a.mistakes * 2 + a.due) || b.updatedAt - a.updatedAt)

  const mistakeBankIds = items
    .filter((item) => item.mistakes > 0)
    .sort((a, b) => b.mistakes - a.mistakes || b.updatedAt - a.updatedAt)
    .map((item) => item.id)

  const dueBankIds = items
    .filter((item) => item.due > 0)
    .sort((a, b) => b.due - a.due || b.updatedAt - a.updatedAt)
    .map((item) => item.id)

  return {
    totalMistakes,
    totalDue,
    totalTasks: totalMistakes + totalDue,
    mistakeBankIds,
    dueBankIds,
    items,
    continueBankId: continueCandidate?.id ?? null,
  }
}

export function collectBankGroups(rows: readonly Pick<LibraryFilterableRow, 'group'>[]): {
  groups: { name: string; count: number }[]
  ungroupedCount: number
} {
  const counts = new Map<string, number>()
  let ungroupedCount = 0
  for (const row of rows) {
    const g = normalizeBankGroup(row.group)
    if (!g) ungroupedCount += 1
    else counts.set(g, (counts.get(g) ?? 0) + 1)
  }
  const groups = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
  return { groups, ungroupedCount }
}

export function filterLibraryRows<T extends LibraryFilterableRow>(
  rows: readonly T[],
  options: {
    query: string
    questionType: QuestionType | ''
    group: string
    sortBy: 'updated' | 'size' | 'title'
  },
): T[] {
  const term = normalize(options.query)
  return rows.filter((row) => {
    if (options.questionType && !row.tags.includes(options.questionType)) return false
    const rowGroup = normalizeBankGroup(row.group)
    if (options.group === UNGROUPED_FILTER) {
      if (rowGroup) return false
    } else if (options.group) {
      if (rowGroup !== options.group) return false
    }
    if (!term) return true
    return normalize(`${row.title} ${row.sourceFile} ${rowGroup ?? ''} ${row.entry?.title ?? ''} ${row.entry?.group ?? ''}`).includes(term)
  }).sort((a, b) => {
    if (options.sortBy === 'size') return b.questionCount - a.questionCount || b.updatedAt - a.updatedAt
    if (options.sortBy === 'title') return a.title.localeCompare(b.title, 'zh-CN')
    return b.updatedAt - a.updatedAt
  })
}
