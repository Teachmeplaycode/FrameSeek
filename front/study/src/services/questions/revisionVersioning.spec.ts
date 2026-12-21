import { describe, expect, it } from 'vitest'
import type { ParsedQuestion, StudySet } from '../../types'
import { applyInPlaceRevision, isLightQuestionRevision, rollbackStudySetSnapshot } from './revisionVersioning'

function makeQuestion(overrides: Partial<ParsedQuestion> = {}): ParsedQuestion {
  return {
    id: 'q1',
    type: 'choice',
    stem: '下列哪个算法的时间复杂度最低？',
    options: [
      { label: 'A', text: '二分查找' },
      { label: 'B', text: '冒泡排序' },
    ],
    answer: 'A',
    explanation: '二分查找为 O(log n)。',
    raw: '下列哪个算法的时间复杂度最低？',
    confidence: 1,
    warnings: [],
    enabled: true,
    ...overrides,
  }
}

function makeBank(questions: ParsedQuestion[]): StudySet {
  return {
    id: 'set_bank_1',
    bankVersion: 1,
    title: '算法基础',
    sourceFile: 'algo.txt',
    questions,
    createdAt: 1000,
    updatedAt: 1000,
  }
}

describe('revisionVersioning (S1-1)', () => {
  it('distinguishes light answer/explanation edits from semantic rewrites', () => {
    const original = makeQuestion()
    const light = makeQuestion({ answer: 'B', explanation: '更正解析。' })
    const stemChanged = makeQuestion({ stem: '快速排序在最坏情况下的时间复杂度是？' })
    const optionChanged = makeQuestion({
      options: [
        { label: 'A', text: '哈希查找' },
        { label: 'B', text: '冒泡排序' },
      ],
    })
    const typeChanged = makeQuestion({ type: 'short', options: [] })

    expect(isLightQuestionRevision(original, light)).toBe(true)
    expect(isLightQuestionRevision(original, stemChanged)).toBe(false)
    expect(isLightQuestionRevision(original, optionChanged)).toBe(false)
    expect(isLightQuestionRevision(original, typeChanged)).toBe(false)

    // Operator / grouping changes in math or code are semantic rewrites, never light edits
    const addQ = makeQuestion({ type: 'calculation', stem: 'Calculate 2 + 3', options: [], answer: '5' })
    const subQ = makeQuestion({ type: 'calculation', stem: 'Calculate 2 - 3', options: [], answer: '-1' })
    const groupedQ = makeQuestion({ type: 'calculation', stem: 'Calculate (2 + 3) * 4', options: [], answer: '20' })
    const ungroupedQ = makeQuestion({ type: 'calculation', stem: 'Calculate 2 + 3 * 4', options: [], answer: '14' })
    expect(isLightQuestionRevision(addQ, subQ)).toBe(false)
    expect(isLightQuestionRevision(groupedQ, ungroupedQ)).toBe(false)
    const caseLower = makeQuestion({ type: 'code', stem: 'Return "abc" for input x', options: [], answer: 'abc' })
    const caseUpper = makeQuestion({ type: 'code', stem: 'Return "ABC" for input x', options: [], answer: 'ABC' })
    expect(isLightQuestionRevision(caseLower, caseUpper)).toBe(false)

    // Python indentation changes in code prompts are semantic rewrites
    const py1 = makeQuestion({ type: 'code', stem: 'for i in range(3):\n    print(i)\nprint("done")', options: [], answer: '0 1 2 done' })
    const py2 = makeQuestion({ type: 'code', stem: 'for i in range(3):\n    print(i)\n    print("done")', options: [], answer: '0 done ...' })
    expect(isLightQuestionRevision(py1, py2)).toBe(false)
  })

  it('applies keep, light revise, semantic revise, new, and archives removed questions in place', () => {
    const q1 = makeQuestion({ id: 'q1', verification: { status: 'verified', blindMatch: true } })
    const q2 = makeQuestion({ id: 'q2', type: 'short', stem: '简述进程与线程的区别。', options: [], answer: '资源分配与调度单位不同。' })
    const q3 = makeQuestion({ id: 'q3', type: 'short', stem: '什么是死锁？', options: [], answer: '循环等待资源。' })
    const q4 = makeQuestion({ id: 'q4', type: 'short', stem: '将被移除的题目', options: [], answer: '旧答案' })
    const bank = makeBank([q1, q2, q3, q4])

    const incoming = [
      makeQuestion({ id: 'incoming_1', stem: q1.stem, answer: q1.answer }), // keep:1
      makeQuestion({ id: 'incoming_2', type: 'short', stem: '简述进程与线程的区别。', options: [], answer: '进程是资源分配最小单位，线程是 CPU 调度最小单位。' }), // revise:2 (light)
      makeQuestion({ id: 'incoming_3', type: 'short', stem: '请说明银行家算法如何避免死锁。', options: [], answer: '检查安全性序列。' }), // revise:3 (semantic)
      makeQuestion({ id: 'incoming_4', type: 'short', stem: '全新增加的题目：什么是虚存？', options: [], answer: '按需分页。' }), // new
    ]

    const updated = applyInPlaceRevision(
      bank,
      incoming,
      [
        { op: 'keep', sourceIndex: 1, sourceId: 'q1', targetIndex: 1 },
        { op: 'revise', sourceIndex: 2, sourceId: 'q2', targetIndex: 2 },
        { op: 'revise', sourceIndex: 3, sourceId: 'q3', targetIndex: 3 },
        { op: 'new', sourceIndex: null, sourceId: null, targetIndex: 4 },
      ],
      { title: '算法基础 v2', revisionSummary: '修订第 2、3 题，新增 1 题，移除 1 题', now: 2000 },
    )

    expect(updated.id).toBe('set_bank_1')
    expect(updated.bankVersion).toBe(2)
    expect(updated.revisionHistory).toHaveLength(1)
    expect(updated.revisionHistory?.[0].version).toBe(1)
    expect(updated.revisionHistory?.[0].questions).toHaveLength(4)

    // keep preserves ID, version, verification
    expect(updated.questions[0].id).toBe('q1')
    expect(updated.questions[0].contentVersion).toBe(1)
    expect(updated.questions[0].verification?.status).toBe('verified')

    // light revise preserves logical ID and bumps contentVersion
    expect(updated.questions[1].id).toBe('q2')
    expect(updated.questions[1].contentVersion).toBe(2)
    expect(updated.questions[1].derivedFrom).toBeUndefined()

    // semantic revise issues a new ID linked via derivedFrom
    expect(updated.questions[2].id).not.toBe('q3')
    expect(updated.questions[2].contentVersion).toBe(1)
    expect(updated.questions[2].derivedFrom).toBe('q3')

    // new gets a fresh ID
    expect(updated.questions[3].id).toBe('incoming_4')
    expect(updated.questions[3].contentVersion).toBe(1)

    // removed q4 and semantically replaced q3 are archived (disabled)
    const archivedIds = (updated.archivedQuestions ?? []).map((q) => q.id).sort()
    expect(archivedIds).toEqual(['q3', 'q4'])
    expect(updated.archivedQuestions?.every((q) => q.archived === true && q.enabled === false)).toBe(true)
  })

  it('keeps a single bank across 5 consecutive revisions and supports append-only rollback', () => {
    let bank = makeBank([makeQuestion({ id: 'q1', answer: 'A' })])
    for (let step = 1; step <= 5; step += 1) {
      bank = applyInPlaceRevision(
        bank,
        [makeQuestion({ id: `draft_${step}`, answer: step % 2 ? 'B' : 'A', explanation: `第 ${step} 次修订` })],
        [{ op: 'revise', sourceIndex: 1, sourceId: 'q1', targetIndex: 1 }],
        { revisionSummary: `第 ${step} 次修订`, now: 1000 + step * 100 },
      )
    }

    expect(bank.id).toBe('set_bank_1')
    expect(bank.bankVersion).toBe(6)
    expect(bank.questions[0].id).toBe('q1')
    expect(bank.questions[0].contentVersion).toBe(6)
    expect(bank.revisionHistory?.map((h) => h.version)).toEqual([1, 2, 3, 4, 5])

    // Roll back to v1 generates v7 without erasing history
    const rolledBack = rollbackStudySetSnapshot(bank, 1, 9000)
    expect(rolledBack.id).toBe('set_bank_1')
    expect(rolledBack.bankVersion).toBe(7)
    expect(rolledBack.questions[0].id).toBe('q1')
    expect(rolledBack.questions[0].answer).toBe('A')
    expect(rolledBack.revisionHistory?.map((h) => h.version)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('resolves revision sources by stable sourceId before positional index and clears knowledge on rollback when snapshot had none', () => {
    const qA = makeQuestion({ id: 'qA', stem: '题目 A', answer: 'A' })
    const qB = makeQuestion({ id: 'qB', stem: '题目 B', answer: 'B' })
    // User reordered to [qB, qA] before revision completed with stale positions [keep:1(qA), keep:2(qB)]
    const reordered = makeBank([qB, qA])
    const updated = applyInPlaceRevision(
      reordered,
      [
        makeQuestion({ id: 'tmp1', stem: '题目 A', answer: 'A' }),
        makeQuestion({ id: 'tmp2', stem: '题目 B', answer: 'B' }),
      ],
      [
        { op: 'keep', sourceIndex: 1, sourceId: 'qA', targetIndex: 1 },
        { op: 'keep', sourceIndex: 2, sourceId: 'qB', targetIndex: 2 },
      ],
      {
        knowledge: [{ id: 'k1', title: '新知识点', chapter: '第一章', summary: '摘要', keyPoints: [], terms: [], importance: 2, prerequisites: [], related: [] }],
        jobId: 'job_123',
        now: 3000,
      },
    )
    expect(updated.questions.map((q) => q.id)).toEqual(['qA', 'qB'])
    expect(updated.appliedRevisionJobs).toEqual(['job_123'])
    expect(updated.knowledge).toHaveLength(1)

    const rolled = rollbackStudySetSnapshot(updated, 1, 4000)
    expect(rolled.knowledge).toBeUndefined()
  })

  it('preserves concurrent user edits on kept questions and treats diagram replacements as semantic rewrites', () => {
    const editedKeep = makeQuestion({ id: 'q1', stem: '用户刚修正过的题干', answer: 'B' })
    const diagramQ = makeQuestion({ id: 'q2', stem: '求图示电路的等效电阻。', figureAssetIds: ['fig_v1'], options: [], type: 'calculation', answer: '4Ω' })
    const bank = makeBank([editedKeep, diagramQ])

    const updated = applyInPlaceRevision(
      bank,
      [
        makeQuestion({ id: 'q1', stem: '旧题干', answer: 'A' }), // stale echoed keep
        makeQuestion({ id: 'q2_new', stem: '求图示电路的等效电阻。', figureAssetIds: ['fig_v2'], options: [], type: 'calculation', answer: '6Ω' }),
      ],
      [
        { op: 'keep', sourceIndex: 1, sourceId: 'q1', targetIndex: 1 },
        { op: 'revise', sourceIndex: 2, sourceId: 'q2', targetIndex: 2 },
      ],
      { now: 5000 },
    )

    // Kept question retains latest saved user edit rather than stale echoed incoming row
    expect(updated.questions[0].stem).toBe('用户刚修正过的题干')
    expect(updated.questions[0].answer).toBe('B')
    // Replaced diagram is a semantic rewrite: new ID, derivedFrom old ID, old question archived
    expect(updated.questions[1].id).not.toBe('q2')
    expect(updated.questions[1].derivedFrom).toBe('q2')
    expect(updated.archivedQuestions?.map((q) => q.id)).toContain('q2')
  })
})
