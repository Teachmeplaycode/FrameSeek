import { describe, expect, it } from 'vitest'
import type { ImportedOcrAsset } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { bindDocxFigures } from './docxFigures'

function assetIds(...ids: string[]): ImportedOcrAsset[] {
  return ids.map((id) => ({ id, mimeType: 'image/png', width: 1, height: 1, dataUrl: 'data:image/png;base64,AA==' }))
}

describe('bindDocxFigures', () => {
  it('keeps the question and solution figures in their original order without exposing the solution in the question', () => {
    const questions = parseQuestions('1. 下图里的进程是什么？\nA. 父进程\nB. 子进程\n答案：B\n2. 解释上下文切换。\n答案：保存并恢复状态')
    const html = `
      <ol><li>下图里的进程是什么？<img src="data:,first"></li></ol>
      <p><img src="data:,second"> 答案：B <img src="data:,inline-explanation"></p>
      <p><img src="data:,next-paragraph-explanation"></p>
      <p>2. 解释上下文切换。<img src="data:,last-question"></p>
    `
    const bound = bindDocxFigures(html, assetIds('first', 'second', 'inline-explanation', 'next-paragraph-explanation', 'last-question'), questions)

    expect(bound.questions.map((question) => question.figureAssetIds)).toEqual([['first', 'second'], ['last-question']])
    expect(bound.questions[0].explanationFigureAssetIds).toEqual(['inline-explanation', 'next-paragraph-explanation'])
    expect(bound.questions.map((question) => question.answer)).toEqual(['B', '保存并恢复状态'])
    expect(bound.unassignedFigureAssetIds).toEqual([])
  })

  it('keeps literal markers in the prompt while using the real inline marker for figure offsets', () => {
    const source = '1. What does this program print?\nprint("Output Answer: A")\nAnswer: A'
    const questions = parseQuestions(source)
    expect(questions[0]).toMatchObject({ stem: 'What does this program print?\nprint("Output Answer: A")', answer: 'A' })
    const html = '<p>1. What does this program print?</p>' +
      '<p>print("Output Answer: A")<img src="data:,prompt"> Answer: A<img src="data:,key"></p>'
    const bound = bindDocxFigures(html, assetIds('prompt', 'key'), questions)
    expect(bound.questions[0]).toMatchObject({ figureAssetIds: ['prompt'], explanationFigureAssetIds: ['key'] })
  })

  it('keeps a figure after a choice instruction with the prompt', () => {
    const questions = parseQuestions('1. Choose the correct answer:\nA. 2\nB. 4\nAnswer: B')
    const html = '<p>1. Choose the correct answer:<img src="data:,prompt"></p>' +
      '<p>A. 2</p><p>B. 4</p><p>Answer: B<img src="data:,key"></p>'
    const bound = bindDocxFigures(html, assetIds('prompt', 'key'), questions)
    expect(bound.questions[0]).toMatchObject({ figureAssetIds: ['prompt'], explanationFigureAssetIds: ['key'] })
  })

  it('retains option figures and keeps a repeated stem in the answer appendix unassigned', () => {
    const questions = parseQuestions('1. 请选择正确的结构示意图。\nA. 栈\nB. 队列\n答案：A')
    const html = `
      <p>1. 请选择正确的结构示意图。</p>
      <p>A. 栈<img src="data:,option-a"></p>
      <p>B. 队列<img src="data:,option-b"></p>
      <h2>参考答案（含解析）</h2>
      <p>1. 请选择正确的结构示意图。<img src="data:,appendix"></p>
    `
    const bound = bindDocxFigures(html, assetIds('option-a', 'option-b', 'appendix'), questions)

    expect(bound.questions[0].figureAssetIds).toEqual(['option-a', 'option-b'])
    expect(bound.unassignedFigureAssetIds).toEqual(['appendix'])
  })

  it('does not guess which of two identical source labels owns a figure', () => {
    const questions = parseQuestions('1. 观察下图，求出距离。\n答案：3 米\n1. 观察下图，求出距离。\n答案：5 米')
    const bound = bindDocxFigures('<p>1. 观察下图，求出距离。</p><p><img src="data:,ambiguous"></p>', assetIds('ambiguous'), questions)

    expect(bound.questions.every((question) => !question.figureAssetIds)).toBe(true)
    expect(bound.unassignedFigureAssetIds).toEqual(['ambiguous'])
  })

  it('uses the source number to distinguish repeated stems and keeps continued wording and tables with the same question', () => {
    const text = '一、简答题\n1. 观察下图。\n说明箭头方向。\n解：逆时针。\n2. 观察下图。\n计算阴影面积。\n解：3 平方米。'
    const questions = parseQuestions(text)
    const html = `
      <h2>一、简答题</h2>
      <p>1. 观察下图。</p><p>说明箭头方向。</p>
      <table><tbody><tr><td>示意图</td><td><img src="data:,diagram-one"></td></tr></tbody></table>
      <p>解：逆时针。</p><p>因此可得<img src="data:,solution-one"></p>
      <p>2. 观察下图。</p><p>计算阴影面积。 <img src="data:,diagram-two"></p>
      <p>解：3 平方米。 <img src="data:,solution-two"></p>
    `
    const bound = bindDocxFigures(html, assetIds('diagram-one', 'solution-one', 'diagram-two', 'solution-two'), questions)

    expect(bound.questions.map((question) => question.stem)).toEqual(['观察下图。\n说明箭头方向。', '观察下图。\n计算阴影面积。'])
    expect(bound.questions.map((question) => question.figureAssetIds)).toEqual([['diagram-one'], ['diagram-two']])
    expect(bound.questions.map((question) => question.explanationFigureAssetIds)).toEqual([['solution-one'], ['solution-two']])
    expect(bound.unassignedFigureAssetIds).toEqual([])
  })

  it('retains a numbered image-only prompt before the next text question without inventing text', () => {
    const text = '三．简答题\n1\n2．解释上下文切换。\n答：保存并恢复状态'
    const html = `
      <h2>三．简答题</h2><p>1</p><p><img src="data:,question-only"></p>
      <p>2．解释上下文切换。</p><p>答：保存并恢复状态</p>
    `
    const bound = bindDocxFigures(html, assetIds('question-only'), parseQuestions(text))

    expect(bound.questions.map((question) => [question.stem, question.answer])).toEqual([
      ['第 1 题（题目见原图）', ''],
      ['解释上下文切换。', '保存并恢复状态'],
    ])
    expect(bound.questions[0]).toMatchObject({ sourceSection: '简答题', figureAssetIds: ['question-only'] })
    expect(bound.unassignedFigureAssetIds).toEqual([])
  })
})

it('ends a per-question explanation at the next prompt and keeps the rest of a bank', () => {
  const questions = parseQuestions('1. 写出一个质数。\n答案：3\n2. 写出一个合数。\n答案：4')
  const bound = bindDocxFigures('<p>1. 写出一个质数。</p><p>解析</p><p><img src="data:,key"></p>' +
    '<p>2. 写出一个合数。<img src="data:,next"></p>', assetIds('key', 'next'), questions)
  expect(bound.solutionFigureAssetIds).toEqual(['key'])
  expect(bound.questions[0].explanationFigureAssetIds).toEqual(['key'])
  expect(bound.questions[1].figureAssetIds).toEqual(['next'])
})

it('recovers standalone numbered pictures across empty paragraphs without creating a duplicate parser stub', () => {
  const bound = bindDocxFigures('<p>59.</p> \n<p>&nbsp;</p><p><img src="data:,a"></p>' +
    '<p>60．<img src="data:,b"></p><h2>参考答案</h2><p>61.</p><p><img src="data:,key"></p>',
    assetIds('a', 'b', 'key'), parseQuestions('59.\n60．'))
  expect(bound.questions.map(q => [q.stem, q.figureAssetIds, q.answerNeedsReview])).toEqual([
    ['第 59 题（题目见原图）', ['a'], true], ['第 60 题（题目见原图）', ['b'], true],
  ])
  expect(bound.solutionFigureAssetIds).toEqual(['key'])
  expect(bound.unassignedFigureAssetIds).toEqual(['key'])
})

it('matches a split mathematical prompt in a cell but refuses another source number with the same text', () => {
  const questions = parseQuestions('简答题\n59. 求 \\(x^{2}+1\\) 的值？\n给出步骤。\n答：5\n60. 下题。\n答：略')
  const bound = bindDocxFigures('<table><tr><td>59、求 x²+1 的值。</td><td><img src="data:,a"></td></tr></table>' +
    '<p>给出步骤。</p><p>61. 下题。<img src="data:,other"></p><p>60. 下题。<img src="data:,b"></p>',
    assetIds('a', 'other', 'b'), questions)
  expect(bound.questions.map(q => q.figureAssetIds)).toEqual([['a'], ['b']])
  expect(bound.unassignedFigureAssetIds).toEqual(['other'])
})

it('matches a Markdown table row to its numbered first cell without treating data as a new prompt', () => {
  const [question] = parseQuestions('1. 说明变化。\n答：略')
  const bound = bindDocxFigures('<table><tr><td>1. 说明变化。</td><td><img src="data:,a"></td></tr></table>' +
    '<table><tr><th>序号</th><th>图</th></tr><tr><td>59.</td><td><img src="data:,b"></td></tr></table>',
    assetIds('a', 'b'), [{ ...question, raw: '| 1. 说明变化。 | 单位 |\n| --- | --- |', stem: '| 说明变化。 | 单位 |' }])
  expect(bound.questions.map(q => q.figureAssetIds)).toEqual([['a', 'b']])
})

it('quarantines unreadable prompt images even with only a number and leaves solution failures out of the prompt', () => {
  const bound = bindDocxFigures('<p>59.</p><p><img src="data:,"></p><p>60. 下题。</p><p>解：略<img src="data:,"></p>',
    [], parseQuestions('60. 下题。\n解：略'))
  expect(bound.questions).toHaveLength(2)
  expect(bound.questions[0].warnings.join('')).toContain('无法读取')
  expect(bound.questions[1].answerNeedsReview).toBeFalsy()
})

it('recovers image-only prompts omitted by the parser and keeps appendix and inline answers separate', () => {
  const bound = bindDocxFigures('<p>59.</p><p><br></p>\n<p><img src="data:,a"></p><p>60.<img src="data:,b"></p>' +
    '<p>答：略</p><p>1.</p><p><img src="data:,step"></p><h2>参考答案</h2><p>61.<img src="data:,key"></p>',
    assetIds('a', 'b', 'step', 'key'), [])
  expect(bound.questions.map(q => [q.raw, q.figureAssetIds])).toEqual([['59', ['a']], ['60', ['b']]])
  expect(bound.solutionFigureAssetIds).toEqual(['step', 'key'])
})

it('matches a missing equation only with sufficiently distinctive numbered prose', () => {
  const questions = parseQuestions('简答题\n1. 根据 \\(x+y\\) 计算结果。\n答：略\n2. 求 \\(a\\)。\n答：略')
  const bound = bindDocxFigures('<p>1. 根据计算结果。<img src="data:,a"></p><p>2. 求。<img src="data:,b"></p>', assetIds('a', 'b'), questions)
  expect(bound.questions.map(q => q.figureAssetIds)).toEqual([['a'], undefined])
  expect(bound.unassignedFigureAssetIds).toEqual(['b'])
})
