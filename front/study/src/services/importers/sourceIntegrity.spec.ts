import { inspectImportedRow } from './sourceIntegrity'
import { describe, expect, it } from 'vitest'
import { parseQuestions } from '../parser/questionParser'
import { isPracticeQuestion } from '../questions/questionTypes'
import { bindDocxFigures } from './docxFigures'
import { reconcileInspectedWord } from './inspectedQuestionBank'

const text = '一、选择题\n1．选出结果。\nA．甲 B．乙\nＣ．原文含ＡＢＣ D．丁\n答案：Ｄ'
const doc = { title: '练习', sourceFile: '练习.docx', text }

describe('source-backed intake checks', () => {
  it('normalizes full-width labels and keys only, leaving the prompt, each option and raw evidence intact', () => {
    const [question] = parseQuestions(text)
    expect(question.options.map(option => option.label)).toEqual(['A', 'B', 'C', 'D'])
    expect(question.options.map(option => option.text)).toEqual(['甲', '乙', '原文含ＡＢＣ', '丁'])
    expect(question.stem).toBe('选出结果。')
    expect(question.answer).toBe('D')
    expect(question.raw).toContain('Ｃ．原文含ＡＢＣ')
    expect(isPracticeQuestion(question)).toBe(true)
  })

  it('keeps Latin words ending with a label and full stop inside an option', () => {
    const [question] = parseQuestions('选择题\n1. 混排。\nA．ABC. ＡＢＣ． B．其他\n答：A')
    expect(question.options.map(o => o.text)).toEqual(['ABC. ＡＢＣ．', '其他'])
  })

  it('flags a real gap without inventing a missing option or assuming four labels', () => {
    const [gap, three, six] = parseQuestions('选择题\n1. 问题甲\nA. 甲 B. 乙 D. 丁\n答：D\n2. 问题乙\nＡ. 甲 B. 乙 C. 丙\n答：A\n3. 问题丙\n(1) 甲 (2) 乙 (3) 丙 (4) 丁 (5) 戊 (6) 己\n答：(1)、(6)')
    expect(gap.options.map(o => o.label)).toEqual(['A', 'B', 'D'])
    expect(gap.optionNeedsReview).toBe(true)
    expect(isPracticeQuestion(gap)).toBe(false)
    expect(three.options).toHaveLength(3)
    expect(six.options).toHaveLength(6)
    expect([three, six].every(q => isPracticeQuestion(q))).toBe(true)
  })

  it('keeps a leading image before the very first character of a solution in the stem', () => {
    const questions = parseQuestions('应用题\n5. 依据下表计算。\n解：如下。\n6. 下一题\n解：先计算。')
    const figures = ['input', 'solution', 'extra'].map(id => ({ id, mimeType: 'image/png', width: 2, height: 2, dataUrl: '' }))
    const html = '<p>应用题</p><p>5. 依据下表计算。</p><p><img src="data:,input">解：如下。<img src="data:,solution"></p><p><img src="data:,extra"></p>'
    const result = bindDocxFigures(html, figures, questions)
    expect(result.questions[0].figureAssetIds).toEqual(['input'])
    expect(result.questions[0].explanationFigureAssetIds).toEqual(['solution', 'extra'])
    expect(result.unassignedFigureAssetIds).toEqual([])
  })

  it('repairs verified option text absorbed into a model stem, with a stable ID and no additions on a second pass', () => {
    const [original] = parseQuestions(text)
    const broken = { ...original, id: 'stable', stem: original.stem.split('\n')[0] + '\nＣ．原文含ＡＢＣ D．丁',
      raw: '选出结果。', options: original.options.filter(option => option.label !== 'C'), answer: 'D' }
    const once = reconcileInspectedWord({ ...doc, questions: [broken] }, doc)
    expect(once.questions?.[0]).toMatchObject({ id: 'stable', stem: '选出结果。', answer: 'D' })
    expect(once.questions?.[0].options.map(option => option.label)).toEqual(['A', 'B', 'C', 'D'])
    expect(reconcileInspectedWord(once, doc).questions).toEqual(once.questions)
  })
})

describe('reconciliation boundaries', () => {
  it('distinguishes repeated stems using the numbered original and refuses a tie without it', () => {
    const repeated = { ...doc, text: text + '\n2．选出结果。\nA．甲 B．乙\n答：A' }
    const [first, second] = parseQuestions(repeated.text)
    const result = reconcileInspectedWord({ ...doc, questions: [second, first] }, repeated)
    expect(result.questions?.map(q => [q.id, q.options.length, q.answer])).toEqual([[first.id, 4, 'D'], [second.id, 2, 'A']])
    const tie = reconcileInspectedWord({ ...doc, questions: [{ ...second, raw: second.stem }] }, repeated)
    expect(tie.questions).toHaveLength(1)
    expect(tie.questions?.[0].verification?.status).toBe('needs_review')
  })

  it('quarantines duplicate claims and conflicting keys without changing an explicitly confirmed row', () => {
    const [row] = parseQuestions(text)
    const duplicate = reconcileInspectedWord({ ...doc, questions: [row, { ...row, id: 'copy' }] }, doc)
    expect(duplicate.questions?.every(q => !isPracticeQuestion(q))).toBe(true)
    const conflict = { ...row, answer: 'B' }
    const result = reconcileInspectedWord({ ...doc, questions: [conflict] }, doc)
    expect(result.questions?.[0]).toMatchObject({ answer: 'B', suggestedAnswer: 'D', answerNeedsReview: true })
    const manual = { ...conflict, verification: { status: 'verified' as const, manuallyConfirmed: true } }
    expect(reconcileInspectedWord({ ...doc, questions: [manual] }, doc).questions?.[0]).toEqual(manual)
  })

  it('removes wrongly exposed solution images when the original has no prompt image', () => {
    const [row] = parseQuestions('应用题\n1. 计算时间。\n解：答案见图。')
    const result = reconcileInspectedWord({ ...doc, questions: [{ ...row, figureAssetIds: ['bad'] }] },
      { ...doc, questions: [{ ...row, explanationFigureAssetIds: ['answer'] }] })
    expect(result.questions?.[0].figureAssetIds ?? []).toEqual([])
    expect(result.questions?.[0].explanationFigureAssetIds).toEqual(['answer'])
  })
})

describe('missing prompt text', () => {
  const [row] = parseQuestions('简答题\n1. 请解释字符集。\n答：字符的集合。')
  const reason = '原题文字疑似缺失或乱码，请对照原件补录或忽略。'
  it.each(['（原题缺失/乱码，略）', '原题缺失', '乱码', '【题干乱码】', '12．（原题缺失，略）', '���'])('quarantines %s once', stem => {
    const checked = inspectImportedRow({ ...row, stem, enabled: true })
    expect(isPracticeQuestion(checked)).toBe(false)
    expect(checked.verification).toMatchObject({ status: 'needs_review', issues: [reason] })
    expect(inspectImportedRow(checked).warnings.filter(w => w === reason)).toHaveLength(1)
    expect(checked.stem).toBe(stem)
  })
  it('keeps other warnings and respects explicit user decisions', () => {
    const missing = { ...row, stem: '原题缺失' }
    expect(inspectImportedRow(missing, true).warnings).toEqual(expect.arrayContaining([reason, '题干引用的图表没有定位到，请核对原件。']))
    for (const q of [{ ...missing, ignored: true }, { ...missing, verification: { status: 'verified' as const, manuallyConfirmed: true } },
      { ...row, stem: '为什么会出现乱码？' }, { ...row, stem: '原题缺失哪些条件才能唯一确定结果？' }]) {
      expect(inspectImportedRow(q)).toEqual(q)
    }
  })
})
