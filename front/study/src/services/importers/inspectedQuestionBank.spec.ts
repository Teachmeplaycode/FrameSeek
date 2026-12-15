import { describe, expect, it } from 'vitest'
import { parseQuestions } from '../parser/questionParser'
import type { ImportedText, ParsedQuestion } from '../../types'
import { applyDocumentTextEdits } from './documentTextEdits'
import { finishDocumentInspection, reconcileInspectedWord } from './inspectedQuestionBank'

function question(stem: string, fields: Partial<ParsedQuestion> = {}): ParsedQuestion {
  return { id: stem, stem, raw: stem, type: 'short', options: [], answer: '',
    answerSource: 'missing', warnings: [], confidence: 1, enabled: true, ...fields }
}
const document = (questions: ParsedQuestion[]): ImportedText => ({ title: '操作系统', sourceFile: '操作系统.docx', text: '', questions })
const source = document([
  question('什么是线程？', { sourceSection: '简答题', answer: '调度实体', raw: '1．什么是线程？\n答案：调度实体', answerSource: 'source' }),
  question('进程管理由____负责。', { sourceSection: '填空题', type: 'blank', raw: '2．进程管理由____负责。' }),
  question('3.', { sourceSection: '简答题', raw: '3.' }),
])

describe('document inspection', () => {
  it('uses only unique adjacent lines for edits and keeps ambiguous edits out', () => {
    const test = applyDocumentTextEdits('一、简答题\n1.\n\n为什么？\n答：\n参考\n答：\n参考', [
      { before: ['1.', '为什么？'], after: ['1. 为什么？'] },
      { before: ['答：', '参考'], after: ['答：参考'] },
    ])
    expect(test).toEqual({ text: '一、简答题\n1. 为什么？\n答：\n参考\n答：\n参考', unmatched: 1 })
  })

  it('restores an original numbered and answered row while keeping the AI-matched blank in document order', () => {
    const model = document([question('进程管理由____负责。', { id: 'from-model' })])
    expect(reconcileInspectedWord(model, source).questions).toMatchObject([
      { stem: '什么是线程？', answer: '调度实体', sourceSection: '简答题' },
      { id: 'from-model', type: 'blank', sourceSection: '填空题' },
    ])
  })

  it('keeps a partial Word key for review even if the model skips or completes that row', () => {
    const original = { ...document([]), questions: undefined, text: '一、填空题\n1. 先____再____。\n答案：读\n2. 最后____。\n答案：写' }
    const last = question('最后____。', { type: 'blank', answer: '写' })
    const partial = { type: 'blank', answer: '读', answerSource: 'source', answerNeedsReview: true }
    expect(reconcileInspectedWord(document([last]), original).questions).toMatchObject([partial, { answer: '写' }])
    const repaired = question('先____再____。', { type: 'blank', answer: '读；算', id: 'model-1' })
    expect(reconcileInspectedWord(document([repaired, last]), original).questions?.[0])
      .toMatchObject({ ...partial, id: 'model-1', suggestedAnswer: '读；算' })
  })

  it.each(['user mode', '读；；写', '读；未知', '读；写 / 略'])('rejects an ambiguous Word repair %s', (answer) => {
    const original = { ...document([]), questions: undefined, text: '一、填空题\n1. 先____再____。\n答案：读' }
    const model = question('先____再____。', { type: 'blank', answer })
    const row = reconcileInspectedWord(document([model]), original).questions?.[0]
    expect(row).toMatchObject({ answer: '读', answerNeedsReview: true })
    expect(row?.suggestedAnswer).toBeUndefined()
  })

  it('does not replace a valid Word key with a longer conflicting model key', () => {
    const original = { ...document([]), questions: undefined, text: '一、填空题\n1. 先____再____。\n答案：读；算' }
    const conflict = question('先____再____。', { type: 'blank', answer: '读；算；写' })
    const row = reconcileInspectedWord(document([conflict]), original).questions?.[0]
    expect(row?.blankAnswers).toEqual([['读'], ['算']])
    expect(row?.answerNeedsReview).toBeUndefined()
  })

  it('keeps merged and rewritten model boundaries without re-inserting local split rows', () => {
    const model = document([question('结合管理与调度，解释线程的作用。')])
    expect(reconcileInspectedWord(model, source).questions).toEqual(model.questions)
  })

  it('keeps a model merge with an unchanged first stem, including the second part and its figure', () => {
    const first = source.questions![0]
    const second = question('请画出线程状态转换图。', { raw: '2. 请画出线程状态转换图。\n答案：见图',
      sourceSection: '简答题', answerSource: 'source', answer: '见图', figureAssetIds: ['diagram'] })
    const combined = question(first.stem, { passage: second.stem, answer: '线程是调度实体，状态转换如图。' })
    const result = reconcileInspectedWord(document([combined]), document([first, second]))
    expect(result.questions).toHaveLength(1)
    expect(result.questions?.[0]).toMatchObject({ stem: first.stem, passage: second.stem,
      answer: combined.answer, figureAssetIds: ['diagram'] })
  })

  it('only retains a bare question number when its question image exists', async () => {
    const picture = { id: 'fig', mimeType: 'image/png', width: 12, height: 6, dataUrl: 'data:image/png;base64,AA==' }
    const input = { ...document([question('1.'), question('第 2 题（题目见原图）', { explanationFigureAssetIds: ['fig'] }),
      question('3.', { figureAssetIds: ['fig'] }), question('计算 2 + 3。')]), figureAssets: [picture] }
    const result = await finishDocumentInspection(input, new File(['material'], 'ok.txt'), new AbortController().signal)
    expect(result.questions?.map(({ stem }) => stem)).toEqual(['题目见原图', '计算 2 + 3。'])
    expect(result.questions?.[0].figureAssetIds).toEqual(['fig'])
  })

  it('drops numbered placeholders, dangling figure IDs, empty punctuation and answer headings without hiding real prompts', async () => {
    const placeholders = ['题目文字待核对', '第十二题（如图所示）。', '3. 见题图 F2', '题干缺失',
      '（十一）', '三、', '第六题：', '（。）？！', '4. 参考答案与解析', '二、选择题', '答案：B']
    const prompts = ['如图所示，线程何时进入就绪态？', '3.14 与 π 相差多少？', '解析函数 f(x) 的导数是什么？']
    const input = document([...placeholders.map((stem) => question(stem, { figureAssetIds: ['missing'] })),
      ...prompts.map((stem) => question(stem))])
    const result = await finishDocumentInspection(input, new File([], 'ok.txt'), new AbortController().signal)
    expect(result.questions?.map(({ stem }) => stem)).toEqual(prompts)
  })

  it('keeps a figure-only prompt together with its actual image', async () => {
    const picture = { id: 'F2', mimeType: 'image/png', width: 1, height: 1, dataUrl: 'data:image/png;base64,AA==' }
    const input = { ...document([question('如图所示', { explanationFigureAssetIds: ['F2'] }),
      question('见题图 F2', { figureAssetIds: ['F2'] })]), figureAssets: [picture] }
    const result = await finishDocumentInspection(input, new File([], 'ok.txt'), new AbortController().signal)
    expect(result.questions).toMatchObject([{ stem: '题目见原图', figureAssetIds: ['F2'] }])
    expect(result.figureAssets).toEqual([picture])
  })
})

describe('Word coverage after model organization', () => {
  const word = (text: string) => ({ ...document([]), questions: undefined, text })
  const repeated = word('选择题\n1. 选出偶数。\nA. 3 B. 4\n答案：B\n2. 选出偶数。\nA. 6 B. 7\n答案：A')
  const prompts = word('简答题\n1. 问题甲？\n答案：甲\n2. 问题乙？\n答案：乙\n3. 问题丙？\n答案：丙')
  it('recovers a skipped same-stem question by original number and preserves model IDs on repeated checks', () => {
    const [first, second] = parseQuestions(repeated.text)
    const once = reconcileInspectedWord(document([{ ...first, id: second.id }]), document([first, second]))
    expect(once.questions?.map(q => q.answer)).toEqual(['B', 'A'])
    expect(once.questions?.[0].id).toBe(second.id)
    expect(new Set(once.questions?.map(q => q.id)).size).toBe(2)
    expect(reconcileInspectedWord(once, repeated).questions).toEqual(once.questions)
  })
  it('never treats a substring in the first question as a merged row or skips checking its answer', () => {
    const original = word('选择题\n1. 哪项询问进程的定义？\nA. 什么是进程？ B. 什么是线程？\n答案：A\n2. 什么是进程？\nA. 指令 B. 运行的程序\n答案：B')
    const [first] = parseQuestions(original.text)
    const result = reconcileInspectedWord(document([{ ...first, answer: 'B' }]), original)
    expect(result.questions).toMatchObject([
      { answerNeedsReview: true, answer: 'B', suggestedAnswer: 'A' }, { stem: '什么是进程？', answer: 'B' },
    ])
    expect(result.importWarnings?.join()).toContain('补回 1 道')
  })
  it('preserves a skipped empty key for review and never infers an answer', () => {
    const original = word(repeated.text.replace('答案：A', '答案：'))
    const [first] = parseQuestions(original.text)
    const result = reconcileInspectedWord(document([first]), original)
    expect(result.questions?.[1]).toMatchObject({ answer: '', answerNeedsReview: true })
  })
  it('reports unmatched source positions without guessing at rewritten or merged content', () => {
    const [first, , third] = parseQuestions(prompts.text)
    const model = document([first, { ...third, stem: '改写了丙？', raw: '3. 改写了丙？' }])
    const result = reconcileInspectedWord(model, prompts)
    expect(result.questions?.map(q => q.stem)).toEqual(['问题甲？', '改写了丙？'])
    expect(result.importWarnings?.join()).toContain('第 2、3 题')
  })
  it('retains unclaimed images in the review pool instead of dropping them along with an unmatched row', () => {
    const [first, second] = parseQuestions(prompts.text)
    const figure = { id: 'F1', mimeType: 'image/png', width: 1, height: 1, dataUrl: 'data:image/png;base64,AA==' }
    const original = { ...document([first, { ...second, figureAssetIds: [figure.id] }]), figureAssets: [figure] }
    const result = reconcileInspectedWord(document([question('重写的题目')]), original)
    expect(result.unassignedFigureAssetIds).toEqual(['F1'])
    expect(result.figureAssets).toEqual([figure])
  })
})

it('does not combine unrelated sections or attach their answers to another question', () => {
  const [first, second] = source.questions!
  const model = document([{ ...first, passage: second.stem }])
  const result = reconcileInspectedWord(model, document([first, { ...second, answer: '内核' }]))
  expect(result.questions?.[0].answerNeedsReview).toBe(true)
  expect(result.importWarnings?.join()).toContain('第 1、2 题')
})

it('keeps a real model-only image through a proven merge', () => {
  const first = source.questions![0]
  const second = question('请绘出状态图。', { sourceSection: first.sourceSection })
  const asset = { id: 'img', mimeType: 'image/png', width: 1, height: 1, dataUrl: 'data:image/png;base64,AA==' }
  const result = reconcileInspectedWord({ ...document([{ ...first, passage: second.stem, figureAssetIds: ['img'] }]),
    figureAssets: [asset] }, document([first, second]))
  expect(result.questions).toHaveLength(1)
  expect(result.questions?.[0].figureAssetIds).toEqual(['img'])
  expect(result.figureAssets).toEqual([asset])
})
