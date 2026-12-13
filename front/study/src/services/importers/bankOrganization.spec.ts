import { describe, expect, it } from 'vitest'
import type { ParsedQuestion, StudySet } from '../../types'
import { mergeResult } from './bankOrganization'
import { applyOrganizationSnapshot } from '../db/organizationSnapshot'
import { isPracticeQuestion } from '../questions/questionTypes'
import { buildQuestionsFromImport } from './importedQuestions'
import { explanationBlock } from './questionExplanation'

const diagram: ParsedQuestion = {
  id: 'diagram', type: 'short', stem: '如图所示，物体受到的合力是多少？', raw: '1. 如图所示，物体受到的合力是多少？',
  answer: '10 N', options: [], enabled: true, warnings: [], confidence: 1,
}
const upload = { title: '练习', sourceFile: '练习.pdf', text: '' }

describe('intake after figure assignment', () => {
  it.each(['根据图计算物体的加速度。', '结合图回答问题。', '见题图，求合力。', '据图分析运动状态。',
    '如图甲所示，求物体受到的合力。', '如图（a）所示，求物体的加速度。',
    '请选择速度较大的物体。\n对象 | 速度曲线\n--- | ---\n甲 | 如图1所示\n乙 | 如图2所示'])(
    'requires an actual diagram for practice and explanations of %s', stem => {
      const row = { ...diagram, stem }
      expect(explanationBlock(row)).toBe('缺少原题图表')
      const [missing, attached] = buildQuestionsFromImport({ ...upload,
        questions: [row, { ...row, id: 'attached', figureAssetIds: ['im'] }] }, () => 'stored')
      expect(isPracticeQuestion(missing)).toBe(false)
      expect(isPracticeQuestion(attached)).toBe(true)
      expect(explanationBlock(attached)).toBe('')
    },
  )

  it('checks option references against the passage in both practice and explanation generation', () => {
    const row = { ...diagram, stem: '请选择正确的说法。', type: 'choice' as const, answer: 'A',
      passage: 'a | b\n-- | --\n1 | 2',
      options: [{ label: 'A', text: '见表1' }, { label: 'B', text: '均不符合' }] }
    const missing = { ...row, id: 'missing', options: [{ label: 'A', text: '见图1' }, row.options[1]] }
    const rows = buildQuestionsFromImport({ ...upload, questions: [row, missing] })
    expect(rows.map(q => isPracticeQuestion(q))).toEqual([true, false])
    expect(explanationBlock(row)).toBe('')
    expect(explanationBlock(missing)).toBe('缺少原题图表')
  })

  it('checks model questions and offline text for missing diagrams and nonconsecutive choice labels', () => {
    const gap = { ...diagram, id: 'gap', type: 'choice' as const, stem: '选出偶数。', answer: 'D',
      options: [{ label: 'A', text: '1' }, { label: 'B', text: '3' }, { label: 'D', text: '4' }] }
    const bank = { questions: [] as ParsedQuestion[] } as StudySet
    mergeResult(bank, { ...upload, questions: [diagram, gap] }, new Map())
    const offline = buildQuestionsFromImport({ ...upload, sourceFile: '练习.txt',
      text: '简答题\n1. 如图所示，物体受到的合力是多少？\n答案：10 N\n选择题\n2. 选出偶数。\nA. 1 B. 3 D. 4\n答案：D' })
    for (const rows of [bank.questions, offline]) {
      expect(rows).toHaveLength(2)
      expect(rows.every(q => !isPracticeQuestion(q))).toBe(true)
      expect(rows[0].verification?.status).toBe('needs_review')
      expect(rows[1]).toMatchObject({ optionNeedsReview: true, answer: 'D', options: gap.options })
    }
  })

  it('retains valid assignments, deduplicates IDs and quarantines lost prompt figures only', () => {
    const bank = { questions: [] as ParsedQuestion[] } as StudySet
    const questions = [
      { ...diagram, figureAssetIds: ['ghost'], explanationFigureAssetIds: ['solution'] },
      { ...diagram, id: 'ok', figureAssetIds: ['a', 'a'], explanationFigureAssetIds: ['absent'] },
      { ...diagram, id: 'partial', figureAssetIds: ['b', 'pending'] },
      { ...diagram, id: 'implicit', stem: '求合力。', figureAssetIds: ['ghost'] },
    ]
    mergeResult(bank, { ...upload, sourceFile: '练习.docx', questions, unassignedFigureAssetIds: ['pending'] },
      new Map([['a', 'saved-a'], ['b', 'saved-b'], ['pending', 'unassigned'], ['solution', 'answer']]))
    expect(bank.questions.map(q => isPracticeQuestion(q))).toEqual([false, true, false, false])
    expect(bank.questions[0]).toMatchObject({ figureAssetIds: [], explanationFigureAssetIds: ['answer'] })
    expect(bank.questions[1].figureAssetIds).toEqual(['saved-a'])
    expect(bank.questions[2].figureAssetIds).toEqual(['saved-b'])
    expect(bank.unassignedFigureAssetIds).toEqual(['unassigned'])
    expect(questions[2].figureAssetIds).toEqual(['b', 'pending'])
    expect(buildQuestionsFromImport({ ...upload, questions: bank.questions })).toEqual(bank.questions)
  })

  it('accepts real visual prompts and respects confirmed and ignored rows', () => {
    const visual = { source: 'ocr' as const, assetId: 'page', pageNumber: 1, pageWidth: 200, pageHeight: 100,
      box: { x: 0, y: 0, width: 1, height: 1 }, lineIds: [], confidence: 1 }
    const rows = buildQuestionsFromImport({ ...upload, questions: [
      { ...diagram, visual },
      { ...diagram, visual: { ...visual, source: 'synthetic_text' } },
      { ...diagram, verification: { status: 'verified', manuallyConfirmed: true } },
      { ...diagram, ignored: true },
    ] })
    expect(rows.map(q => isPracticeQuestion(q))).toEqual([true, false, true, false])
    expect(rows[3].answerNeedsReview).toBeUndefined()
  })

  it('checks only added rows on resume without reclassifying an existing bank', () => {
    const existing = { ...diagram, id: 'old', stem: '如图所示，求速度。' }
    const bank = { questions: [existing] } as StudySet
    const recovered: string[] = []
    const result = { ...upload, questions: [{ ...diagram, figureAssetIds: ['ghost'] }] }
    mergeResult(bank, result, new Map(), recovered)
    mergeResult(bank, result, new Map(), recovered)
    expect(recovered).toEqual(['diagram'])
    expect(bank.questions.map(q => isPracticeQuestion(q))).toEqual([true, false])
    expect(existing.answerNeedsReview).toBeUndefined()
  })
})

describe('resuming a partially usable bank', () => {
  const repeated = { ...upload, sourceFile: '练习.docx',
    text: '一、选择题\n1. 选出偶数。\nA. 3 B. 4\n答案：B\n2．选出偶数。\nA. 6 B. 7\n答案：A' }
  const [first, second] = buildQuestionsFromImport(repeated)

  it('recovers an independently numbered original with an identical stem once, keeping existing edits and figures separate', () => {
    const edited = { ...first, answer: 'A', explanation: '手动修改', explanationEdited: true }
    const bank = { questions: [structuredClone(edited)] } as StudySet
    const recovered: string[] = []
    const incoming = { ...second, figureAssetIds: ['prompt'] }
    const figures = new Map([['prompt', 'stored']])
    mergeResult(bank, { ...repeated, questions: [incoming] }, figures, recovered)
    mergeResult(bank, { ...repeated, questions: [first, { ...incoming, id: 'new-id' }] }, figures, recovered)
    expect(recovered).toEqual([second.id])
    expect(bank.questions).toEqual([edited, { ...second, figureAssetIds: ['stored'] }])
  })

  it('requires unambiguous raw positions in the same section, even when the model assigns different labels', () => {
    for (const rows of [
      [{ ...second, raw: second.stem }],
      [{ ...second, raw: '2. 选出偶数。' }],
      [{ ...second, sourceSection: '多项选择题' }],
      [second, { ...second, id: 'duplicate', sourceLabel: '选择题 3' }],
    ]) {
      const bank = { questions: [structuredClone(first)] } as StudySet
      const recovered: string[] = []
      mergeResult(bank, { ...repeated, questions: rows }, new Map(), recovered)
      expect(recovered).toEqual([])
      expect(bank.questions).toEqual([first])
    }
  })

  it('keeps a recovered empty original key for manual review', () => {
    const bank = { questions: [structuredClone(first)] } as StudySet
    const recovered: string[] = []
    mergeResult(bank, { ...repeated, text: repeated.text.replace('答案：A', '答案：') }, new Map(), recovered)
    expect(recovered).toHaveLength(1)
    expect(bank.questions[1]).toMatchObject({ answer: '', answerNeedsReview: true, sourceLabel: '选择题 2' })
    expect(isPracticeQuestion(bank.questions[1])).toBe(false)
  })

  it('does not replace edits or drop new rows with repeated labels across chapters', () => {
    const q = { id: 'first', type: 'choice', options: [{ label: 'A', text: '一' }, { label: 'B', text: '二' }],
      raw: '1. 原题', stem: '编辑过的第一题', answer: 'B', sourceSection: '第一章', sourceLabel: '选择题 1',
      enabled: true, warnings: [], confidence: 1 } as ParsedQuestion
    const set = { id: 'bank', questions: [q], aiOrganization: { status: 'processing' } } as StudySet
    const current = structuredClone(set)
    const recoveredIds: string[] = []
    const upload = { title: '题库', text: '', sourceFile: 'abc.txt', questions: [
      { ...q, id: 'new-id', stem: '第一题' },
      { ...q, id: 'omitted', stem: '第二章原题', sourceSection: '第二章' },
    ] }
    mergeResult(set, upload, new Map(), recoveredIds)
    mergeResult(set, upload, new Map(), recoveredIds)
    set.aiOrganization = { status: 'complete', requestId: 'test', recoveredIds }
    applyOrganizationSnapshot(current, set)
    expect(recoveredIds).toEqual(['omitted'])
    expect(current.questions.map(q => q.stem)).toEqual(['编辑过的第一题', '第二章原题'])
  })
})

it('never copies a figure onto a confirmed or different choice with the same stem during resume', () => {
  const [first, second] = buildQuestionsFromImport({ ...upload,
    text: '一、选择题\n1. 选出偶数。\nA. 3 B. 4\n答案：B\n2．选出偶数。\nA. 6 B. 7\n答案：A' })
  const incoming = { ...second, raw: second.stem, figureAssetIds: ['second'] }
  for (const original of [first, { ...second, verification: { status: 'verified' as const, manuallyConfirmed: true } }]) {
    const set = { questions: [structuredClone(original)] } as StudySet
    mergeResult(set, { ...upload, questions: [incoming] }, new Map([['second', 'mapped']]), [])
    expect(set.questions).toEqual([original])
    expect(set.unassignedFigureAssetIds).toEqual(['mapped'])
  }
})
