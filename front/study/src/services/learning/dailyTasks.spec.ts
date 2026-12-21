import { describe, expect, it } from 'vitest'
import type { SetSummary } from '../../stores/reviewState'
import type { StudySet } from '../../types'
import {
  UNGROUPED_FILTER,
  buildDailyTaskOverview,
  collectBankGroups,
  filterLibraryRows,
  type LibraryFilterableRow,
} from './dailyTasks'

function makeSet(id: string, overrides: Partial<StudySet> = {}): StudySet {
  return {
    id,
    title: `题库 ${id}`,
    sourceFile: `${id}.docx`,
    questions: [
      {
        id: `${id}_q1`,
        type: 'choice',
        stem: '1+1=?',
        options: [{ label: 'A', text: '1' }, { label: 'B', text: '2' }],
        answer: 'B',
        raw: '',
        confidence: 1,
        warnings: [],
        enabled: true,
      },
    ],
    knowledge: [
      {
        id: `${id}_k1`,
        title: '核心概念',
        chapter: '第一章',
        summary: '摘要',
        keyPoints: ['要点'],
        terms: ['术语'],
        importance: 2,
        prerequisites: [],
        related: [],
      },
    ],
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  }
}

describe('dailyTasks (S2-2 cross-bank daily task aggregation and grouping)', () => {
  it('aggregates mistakes and due knowledge across more than 8 banks without truncation', () => {
    const sets = Array.from({ length: 12 }, (_, idx) =>
      makeSet(`set_${idx + 1}`, {
        group: idx % 2 === 0 ? '高数' : '英语',
        updatedAt: 10_000 + idx,
      }),
    )
    const summaries: Record<string, SetSummary> = {}
    sets.forEach((set, idx) => {
      summaries[set.id] = {
        sync: 50,
        due: idx >= 8 ? 2 : 0, // Banks #9..#12 have due points
        explored: 1,
        total: 1,
        attempted: 1,
        mistakes: idx === 11 ? 3 : idx === 0 ? 1 : 0, // Bank #12 (beyond old 8-bank cap!) has 3 mistakes
        lastAttemptAt: 20_000 + idx,
      }
    })

    const overview = buildDailyTaskOverview(sets, summaries)
    expect(overview.totalMistakes).toBe(4)
    expect(overview.totalDue).toBe(8)
    expect(overview.totalTasks).toBe(12)
    // Bank #12 (3 mistakes) ranks first in mistakeBankIds ahead of Bank #1 (1 mistake)
    expect(overview.mistakeBankIds).toEqual(['set_12', 'set_1'])
    expect(overview.dueBankIds).toEqual(['set_12', 'set_11', 'set_10', 'set_9'])
    expect(overview.items[0].id).toBe('set_12')
    expect(overview.continueBankId).toBe('set_12')
  })

  it('collects distinct bank groups and filters by group, ungrouped sentinel, type, and search query', () => {
    const rows: LibraryFilterableRow[] = [
      { id: 'set_1', title: '线性代数期末', group: '数学', sourceFile: 'la.pdf', updatedAt: 100, questionCount: 20, tags: ['calculation'] },
      { id: 'set_2', title: '概率论错题', group: '数学', sourceFile: 'prob.pdf', updatedAt: 200, questionCount: 15, tags: ['choice'] },
      { id: 'set_3', title: '六级阅读', group: '英语', sourceFile: 'cet6.docx', updatedAt: 300, questionCount: 30, tags: ['reading'] },
      { id: 'set_4', title: '未分类笔记', sourceFile: 'misc.md', updatedAt: 400, questionCount: 5, tags: ['short'] },
    ]

    const groupInfo = collectBankGroups(rows)
    expect(groupInfo.groups).toEqual([
      { name: '数学', count: 2 },
      { name: '英语', count: 1 },
    ])
    expect(groupInfo.ungroupedCount).toBe(1)

    expect(filterLibraryRows(rows, { query: '', questionType: '', group: '数学', sortBy: 'updated' }).map((r) => r.id))
      .toEqual(['set_2', 'set_1'])
    expect(filterLibraryRows(rows, { query: '', questionType: '', group: UNGROUPED_FILTER, sortBy: 'updated' }).map((r) => r.id))
      .toEqual(['set_4'])
    // Search matches group name as well
    expect(filterLibraryRows(rows, { query: '英语', questionType: '', group: '', sortBy: 'updated' }).map((r) => r.id))
      .toEqual(['set_3'])
  })
})
