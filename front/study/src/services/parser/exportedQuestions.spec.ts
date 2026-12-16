import { describe, expect, it } from 'vitest'
import { parseQuestions } from './questionParser'
import { canConfirmQuestionAnswer, isPracticeQuestion, repairQuestionStructure } from '../questions/questionTypes'

describe('Word question exports with separate answer and analysis blocks', () => {
  it('keeps answer labels quoted in explanations out of both the prompt and the options', () => {
    const rows = parseQuestions(`一、单选题 （共2题，2分）
1、哪个图形有三条边？
A、 正方形
B、 三角形
C、 五边形
D、 圆形
正确答案： B
解析：A、C、D 都不符合要求。
2、哪个数是偶数？
A、 3
B、 4
标准答案：
B
解析：能被 2 整除。`)
    expect(rows.map(q => [q.type, q.sourceSection, q.stem, q.answer, q.explanation])).toEqual([
      ['choice', '单选题', '哪个图形有三条边？', 'B', 'A、C、D 都不符合要求。'],
      ['choice', '单选题', '哪个数是偶数？', 'B', '能被 2 整除。'],
    ])
    expect(rows[0].options.map(o => o.text)).toEqual(['正方形', '三角形', '五边形', '圆形'])
    expect(rows[0].raw).toContain('正确答案： B')
  })

  it('reads inline and line-wrapped named blank keys, keeping partial keys in review', () => {
    const rows = parseQuestions(`二、填空题（共4题）
1、首字母是______。
正确答案： 第1空:A
2、前后分别是______和______。
正确答案：
第1空:前
第2空：后
解析：按出现顺序填写。
3、两个元素______及______。
正确答案：第1空:甲 第2空:乙
4、尚有______、______。
正确答案：第1空:一
解析：这里没有给出第二个答案。`)
    expect(rows.map(q => [q.answer, q.blankAnswers])).toEqual([
      ['A', [['A']]], ['前；后', [['前'], ['后']]], ['甲；乙', [['甲'], ['乙']]], ['一', [['一']]],
    ])
    expect(rows[1].explanation).toBe('按出现顺序填写。')
    expect(rows[3].answerNeedsReview).toBe(true)
    expect(isPracticeQuestion(rows[3])).toBe(false)
    expect(rows[3].warnings[0]).toContain('题干有 2 个空，答案有 1 组')
    expect(rows.every(q => !q.stem.includes('正确答案') && !q.stem.includes('解析'))).toBe(true)
  })

  it.each(['第2空:乙 第1空:甲', '第 2 空：乙\n第1空:甲', '第2空:乙；第1空:甲',
    '第二空：乙 第一空：甲', '第２空：乙；第１空：甲', '第二空乙\n第１空甲'])('orders named answers by slot for %s', key => {
    const [q] = parseQuestions(`填空题\n1、先______再______。\n正确答案：${key}`)
    expect(q.answer).toBe('甲；乙')
    expect(q.blankAnswers).toEqual([['甲'], ['乙']])
    expect(q.raw).toContain(key)
    expect(isPracticeQuestion(q)).toBe(true)
  })

  it.each(['第1空:甲 第3空:丙', '第2空:乙 第2空:甲', '第0空:甲 第1空:乙', '第1空: 第2空:乙',
    '第1空:甲 第2空:乙 第3空:丙', '第1空:甲、乙', '第2空:乙',
    '第一空：甲 第三空：丙', '第１空：甲；第1空：乙', '第一空：甲 第十一空：乙'])('blocks malformed or missing slots for %s', key => {
    const [q] = parseQuestions(`填空题\n1、先______再______。\n正确答案：${key}`)
    expect(q.raw).toContain(key)
    expect(q.answerNeedsReview).toBe(true)
    expect(q.warnings[0]).toContain('填空答案待核对')
    expect(isPracticeQuestion(repairQuestionStructure(q))).toBe(false)
    expect(canConfirmQuestionAnswer(q)).toBe(false)
    expect(canConfirmQuestionAnswer({ ...q, answer: '甲；乙', blankAnswers: undefined })).toBe(true)
  })

  it('retains multiple-choice keys, empty marked keys and explanations for unheaded numbered questions', () => {
    const [a, b, c] = parseQuestions(`1、说明原因。
正确答案：简单。
解析：参考第 2 章。
二、多选题
1、选出正确项。
A、甲
B、乙
正确答案: A、B
解析：都正确。
2、请选择。
A、甲
B、乙
正确答案：
解析：此题尚有争议。`)
    expect(a).toMatchObject({ answer: '简单。', explanation: '参考第 2 章。' })
    expect(b).toMatchObject({ answer: 'AB', explanation: '都正确。' })
    expect(c).toMatchObject({ answer: '', answerNeedsReview: true, explanation: '此题尚有争议。' })
  })
})

it.each([
  ['A\nExplanation: See the blue chart.', 'A', 'See the blue chart.'],
  ['B\nEXPLANATION：A is red.', 'B', 'A is red.'],
  ['A Explanation: Both labels are valid.', 'A', 'Both labels are valid.'],
  ['A B Because both are valid.', 'AB', 'Because both are valid.'],
  ['AB\nEach dot is green.', 'AB', 'Each dot is green.'],
])('keeps English explanation text out of the printed key %s', (tail, answer, explanation) => {
  const rows = parseQuestions('1. Which color is shown in figure 1?\nConsider the area inside the box.\nA. Red   B. Green\nAnswer: ' + tail)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ type: 'choice', answer, explanation })
})

it('keeps answer and option examples in a code literal inside the original prompt', () => {
  const source = '1. What does this program print?\nprint("Answer: A. Red B. Green")\nAnswer: A. Red B. Green'
  const [row] = parseQuestions(source)
  expect(row.stem).toContain('print("Answer: A. Red B. Green")')
  expect(row.options).toEqual([])
  expect(row.answer).toBe('A. Red B. Green')
})

it.each(['', '\n答案：A'])('preserves real option text and ignores labels inside it with suffix %s', suffix => {
  const [row] = parseQuestions('1. Which line is valid?\nA. print("Answer: B. No")   B. print("Value C. Yes")' + suffix)
  expect(row.options).toEqual([
    { label: 'A', text: 'print("Answer: B. No")' },
    { label: 'B', text: 'print("Value C. Yes")' },
  ])
})
