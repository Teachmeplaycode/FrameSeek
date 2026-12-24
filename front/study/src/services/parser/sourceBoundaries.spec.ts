import { expect, it } from 'vitest'
import { applyAnswerSuggestion, needsAnswerSuggestion } from '../importers/answerSuggestions'
import { reconcileInspectedWord } from '../importers/inspectedQuestionBank'
import { bindDocxFigures } from '../importers/docxFigures'
import { isPracticeQuestion } from '../questions/questionTypes'
import { parseQuestions } from './questionParser'

it('keeps consecutive circled keys spanning paragraphs when the stem explicitly lists those slots', () => {
  const text = '填空题\n3. 填写 ①____ 与 ②____。\n答：①甲段文字\n\n②乙段文字\n4. 填写____\n答：丙'
  const [first, next] = parseQuestions(text)
  expect(first.answer).toContain('②乙段文字')
  expect(first.raw).toContain('①甲段文字\n\n②乙段文字')
  expect(first.blankAnswers).toEqual([['甲段文字'], ['乙段文字']])
  expect(next).toMatchObject({ sourceLabel: '填空题 4', answer: '丙' })
})

it('continues multiple sequential paragraphs but cannot consume a new unnumbered prompt', () => {
  const rows = parseQuestions('填空题\n1. 依次填 ①____ ②____ ③____。\n答案：①甲\n②乙\n③丙\n2. 填 ①____ ②____。\n答：①前\n②新题 ____。\n答：后')
  expect(rows[0].answer).toContain('③丙')
  expect(rows[1].answer).toBe('①前')
  expect(rows[2].answer).toBe('后')
  expect(rows[2].stem).toContain('②新题')
})

it.each(['③跳过了第二项', '①重复首项', '②___'])('does not invent a continuation for %s', line => {
  const [first] = parseQuestions('填空题\n1. 依次填 ①____ ②____。\n答：①首项\n' + line + '\n2. 后续____。\n答：后')
  expect(first.raw.split('\n')).not.toContain(line)
  expect(first.answer).toBe('①首项')
})

it('retains a number-only image as unverified, without inventing an answer or moving the next solution', () => {
  const text = '简答题\n1\n2. 说明上图。\n答：文字及附图。'
  const figures = ['prompt', 'solution'].map(id => ({ id, mimeType: 'image/png', width: 1, height: 1, dataUrl: '' }))
  const html = '<h2>简答题</h2><p>1</p><p><img src="data:,prompt"></p><p>2. 说明上图。</p><p>答：文字及附图。<img src="data:,solution"></p>'
  const result = bindDocxFigures(html, figures, parseQuestions(text))
  const [only, next] = result.questions
  expect(only).toMatchObject({ raw: '1', answer: '', answerNeedsReview: true, figureAssetIds: ['prompt'] })
  expect(only.warnings.join('')).toContain('仅题号和图')
  expect(isPracticeQuestion(only)).toBe(false)
  expect(needsAnswerSuggestion(only)).toBe(false)
  expect(applyAnswerSuggestion(only, { suggestedAnswer: '猜测', answerRepairNote: '猜测' })).toBe(false)
  expect(next.explanationFigureAssetIds).toEqual(['solution'])
  const doc = { title: '练习', sourceFile: '练习.docx', text, figureAssets: figures }
  const proposal = { ...only, answer: '猜测', suggestedAnswer: '推断', answerNeedsReview: undefined }
  const checked = reconcileInspectedWord({ ...doc, questions: [proposal, next] }, { ...doc, questions: [only, next] })
  expect(checked.questions?.[0]).toMatchObject({ answer: '', answerNeedsReview: true })
  expect(checked.questions?.[0].suggestedAnswer).toBeUndefined()
})

it('leaves an empty choice key for review and only accepts suggestions as proposals', () => {
  const [first, second] = parseQuestions('选择题\n3. 选正确项。\nA. 一 B. 二 C. 三 D. 四\n答：\n4. 下题。\nA. 甲 B. 乙\n答：B')
  expect(first).toMatchObject({ answer: '', answerSource: 'missing', answerNeedsReview: true })
  expect(isPracticeQuestion(first)).toBe(false)
  expect(needsAnswerSuggestion(first)).toBe(true)
  expect(applyAnswerSuggestion(first, { suggestedAnswer: 'A', answerRepairNote: '候选理由' })).toBe(true)
  expect(first.answer).toBe('')
  expect(second.answer).toBe('B')
  const original = { title: '练习', sourceFile: '练习.docx', text: '选择题\n3. 选正确项。\nA. 一 B. 二 C. 三 D. 四\n答：' }
  const model = { ...first, answer: 'A', answerNeedsReview: undefined, suggestedAnswer: undefined }
  const checked = reconcileInspectedWord({ ...original, questions: [model] }, original)
  expect(checked.questions?.[0]).toMatchObject({ answer: '', suggestedAnswer: 'A', answerNeedsReview: true })
  const reordered = { ...model, options: [...model.options].reverse() }
  const conflict = reconcileInspectedWord({ ...original, questions: [reordered] }, original)
  expect(conflict.questions?.[0].suggestedAnswer).toBeUndefined()
})

it.each(['简答题', '分析题', '应用题', '综合题'])('preserves tables, subprompts and multiline answers in %s', section => {
  const stem = '依据下表说明。\n\n项目 | 内容\n:--- | ---:\n1. 甲 | A. 示例\n2. 乙 | B. 示例\n\n（1）描述变化。\n①说明原因。'
  const answer = '（1）见下表。\n\n| 项目 | 原因 |\n| --- | --- |\n| 甲 | **变化** |\n\n①结论。'
  const raw = '1. ' + stem + '\n答案：\n' + answer + '\n解析：按表说明。'
  const rows = parseQuestions(section + '\n' + raw + '\n2. 另一题。\n答：另一个答案。')
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({ type: 'short', sourceSection: section, stem, answer, explanation: '按表说明。', raw, options: [] })
  expect(rows[1].answer).toBe('另一个答案。')
})

it.each(['（原题缺失/乱码，略）', '原题缺失', '（略）', '【题干乱码】', '���'])('quarantines placeholder %s even with a printed answer', placeholder => {
  const text = '简答题\n1. ' + placeholder + '\n答案：原有答案。\n2. 为什么会出现乱码？\n答案：编码错误。'
  const [missing, next] = parseQuestions(text)
  expect(missing).toMatchObject({ stem: placeholder, answer: '原有答案。', answerNeedsReview: true })
  expect(missing.warnings.join('')).toMatch(/题干.*核对/)
  expect(isPracticeQuestion(missing)).toBe(false)
  expect(isPracticeQuestion(next)).toBe(true)
})

it('retains missing prompts without a key in both plain text and mixed annotated banks', () => {
  for (const text of ['1. （略）', '原题缺失', '1. 原题缺失\n2. 下一题。\n答：略']) {
    const [row] = parseQuestions(text)
    expect(row).toMatchObject({ answerNeedsReview: true, answer: '' })
    expect(isPracticeQuestion(row)).toBe(false)
  }
})

it('separates adjacent prompt and answer tables and preserves literal token text', () => {
  const stem = '比较 \uE0020\uE003。\n| 项 | 值 |\n| --- | --- |\n| 甲 | 1 |'
  const answer = '| 项 | 值 |\n| --- | --- |\n| 乙 | 2 |'
  const raw = '1. ' + stem + '\n答案：' + answer
  expect(parseQuestions(raw)[0]).toMatchObject({ stem, answer, raw })
})

it('keeps nested parts of an unnumbered unanswered section together', () => {
  const stem = '依据以下条件。\n（1）列式。\n①说明理由。'
  expect(parseQuestions('综合题\n' + stem)).toMatchObject([{ stem, answer: '', sourceSection: '综合题' }])
})

it('keeps a one-column table separate from a following key containing a pipe', () => {
  const stem = '写出等价形式。\n| 表达式 |\n| --- |\n| x |'
  expect(parseQuestions('1. ' + stem + '\n答案：x | x')[0]).toMatchObject({ stem, answer: 'x | x' })
  expect(parseQuestions('1. ' + stem)[0]).toMatchObject({ stem, answer: '' })
})
