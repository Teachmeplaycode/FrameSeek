import { listQuestionImageRefs } from '../assist/questionTutor'
import { describe, expect, it } from 'vitest'
import type { ImportedText, OcrPage } from '../../types'
import { buildQuestionsFromImport } from './importedQuestions'
import { isVisualOnlyQuestion } from '../questions/visualQuestion'
import { isPracticeQuestion } from '../questions/questionTypes'
import { gradeQuestion } from '../grading/grader'
import { explanationBlock } from './questionExplanation'
import { canSuggestAnswer } from './answerSuggestions'
import { parseStudyBankArchive, serializeStudyBankArchive } from '../db/bankArchive'
import { attachOcrVisuals, imagePagesToQuestions, questionsFromOcrPages } from './ocrVisuals'

describe('ocr visual question conversion', () => {
  it('preserves incomplete OCR fields for repair and never marks the candidate as confirmed', () => {
    const questions = questionsFromOcrPages([makePage()])

    expect(questions).toHaveLength(1)
    expect(questions[0].stem).toBe('识别出的题干')
    expect(questions[0].raw).toBe('1. 识别出的题干')
    expect(questions[0].answer).toBe('A')
    expect(questions[0].options).toEqual([{ label: 'A', text: '选项' }])
    expect(questions[0].optionNeedsReview).toBe(true)
    expect(questions[0].ocrReviewState).toBe('needs_review')
  })

  it('creates a full-image question for image imports without OCR text', () => {
    const questions = imagePagesToQuestions([{ ...makePage(), candidates: [], lines: [] }])

    expect(questions).toHaveLength(1)
    expect(questions[0].stem).toBe('第 1 页图片题')
    expect(questions[0].visual?.box).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  })
})

function makePage(): OcrPage {
  return {
    pageNumber: 1,
    assetId: 'asset_1',
    width: 100,
    height: 100,
    engine: 'rapidocr',
    pageReviewState: 'needs_review',
    candidateCount: 1,
    lines: [
      {
        id: 'p1_l1',
        text: '1. 识别出的题干',
        confidence: 0.92,
        box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
      },
    ],
    candidates: [
      {
        id: 'p1_q1',
        pageNumber: 1,
        type: 'choice',
        stem: '识别出的题干',
        options: [{ label: 'A', text: '选项' }],
        answer: 'A',
        raw: '1. 识别出的题干',
        confidence: 0.92,
        warnings: ['未识别到标准答案'],
        ignored: false,
        reviewState: 'needs_review',
        engine: 'rapidocr',
        visual: {
          source: 'ocr',
          assetId: 'asset_1',
          pageNumber: 1,
          pageWidth: 100,
          pageHeight: 100,
          box: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
          lineIds: ['p1_l1'],
          confidence: 0.92,
          engine: 'rapidocr',
        },
      },
    ],
  }
}

function mixedDocument(): ImportedText {
  const page = makePage()
  const template = page.candidates![0]
  const candidates = [0, 1].map(index => ({
    ...template, id: 'column-' + index, engine: 'pdf_text' as const, stem: index ? '第二题选哪项？' : '如图所示，甲组有几人？',
    options: [{ label: 'A', text: '五人' }, { label: 'B', text: '三人' }], answer: index ? 'A' : 'B',
    explanation: '第一种解法', explanationFigureAssetIds: index ? [] : ['why'], hasPromptFigure: !index,
    reviewState: 'confirmed' as const, warnings: [],
    visual: { ...template.visual, box: { x: index * 0.5, y: 0.05, width: 0.45, height: 0.6 }, lineIds: [String(index)] },
  }))
  const asset = (id: string) => ({ id, mimeType: 'image/png', width: 100, height: 100, dataUrl: 'data:image/png;base64,AA==' })
  return { title: '混合', sourceFile: '混合.pdf', text: '', figureAssets: [asset('why')],
    ocr: { mode: 'auto', sourceKind: 'pdf', status: 'complete', pages: [
      { ...page, engine: 'pdf_text', pageReviewState: 'confirmed', candidateCount: 2, candidates, lines: [] },
      { pageNumber: 2, assetId: 'scan', engine: 'failed', pageReviewState: 'needs_review', width: 100, height: 100, lines: [] },
    ], assets: [asset(page.assetId), asset('scan')] } }
}

describe('mixed OCR documents', () => {
  it('preserves structured prompts and separate explanations in backend order, plus image-only pages for review', async () => {
    const doc = mixedDocument()
    const rows = buildQuestionsFromImport(doc)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({ type: 'choice', stem: '如图所示，甲组有几人？', answer: 'B', answerSource: 'source',
      explanation: '第一种解法', explanationFigureAssetIds: ['why'], ocrReviewState: 'confirmed' })
    expect(rows[0].options).toHaveLength(2)
    expect(rows[0].figureAssetIds).toBeUndefined()
    expect(rows[1].visual?.box.x).toBe(0.5)
    expect(rows[1].answer).toBe('A')
    expect(rows[2]).toMatchObject({ ocrReviewState: 'needs_review', visual: { assetId: 'scan' } })
    expect(rows.map(row => isPracticeQuestion(row))).toEqual([true, true, false])
    expect(rows.map(isVisualOnlyQuestion)).toEqual([false, false, true])
    expect(gradeQuestion({ ...rows[0], sourceType: 'choice' }, 'B').status).toBe('correct')
    const assets = [...doc.ocr!.assets, ...doc.figureAssets!].map(asset => ({
      ...asset, studySetId: 's', blob: new Blob(['test'], { type: 'image/png' }), createdAt: 1 }))
    const json = await serializeStudyBankArchive({ id: 's', sourceFile: doc.sourceFile, title: doc.title, questions: rows,
      createdAt: 1, updatedAt: 1 }, assets)
    const { studySet } = parseStudyBankArchive(json)
    expect(studySet.questions.map(isVisualOnlyQuestion)).toEqual([false, false, true])
    expect(studySet.questions.map(row => isPracticeQuestion(row))).toEqual([true, true, false])
  })

  it('does not silently treat a text box, answer diagram or missing page as prompt evidence', () => {
    const doc = mixedDocument()
    const first = doc.ocr!.pages[0].candidates![0]
    first.hasPromptFigure = false
    const row = buildQuestionsFromImport(doc)[0]
    expect(row.ocrReviewState).toBe('needs_review')
    expect(isPracticeQuestion(row)).toBe(false)
    expect(explanationBlock(row)).not.toBe('')
    expect(canSuggestAnswer({ ...row, answer: '' })).toBe(false)
    doc.ocr!.assets = []
    expect(buildQuestionsFromImport(doc).every(q => !isPracticeQuestion(q))).toBe(true)
  })

  it('quarantines a crop pointing to a different page or containing another question or answer', () => {
    const wrongPage = mixedDocument()
    wrongPage.ocr!.pages[0].candidates![1].visual.assetId = 'scan'
    const second = buildQuestionsFromImport(wrongPage)[1]
    expect(second.visual?.assetId).toBe('asset_1')
    expect(isPracticeQuestion(second)).toBe(false)
    const overlap = mixedDocument()
    const page = overlap.ocr!.pages[0]
    page.candidates![0].visual.box.width = 0.98
    expect(isPracticeQuestion(buildQuestionsFromImport(overlap)[0])).toBe(false)
    const answer = mixedDocument()
    answer.ocr!.pages[0].lines = [{ id: 'key', text: '答案：B', confidence: 1,
      box: { x: 0.12, y: 0.5, width: 0.2, height: 0.05 } }]
    expect(buildQuestionsFromImport(answer).map(q => isPracticeQuestion(q))).toEqual([false, true, false])
  })

  it('keeps real scan candidates pending confirmation and skips progressive page placeholders', () => {
    const doc = mixedDocument()
    doc.ocr!.sourceKind = 'image'
    const pages = doc.ocr!.pages
    pages[0].candidates![0].engine = 'rapidocr'
    pages[1].engine = 'pending'
    const rows = buildQuestionsFromImport(doc)
    expect(rows.map(q => isPracticeQuestion(q))).toEqual([false, true])
    expect(rows[0].options).toHaveLength(2)
  })

  it('refuses guessed line assignments when the only evidence is a cursor or common option', () => {
    const doc = mixedDocument()
    const row = buildQuestionsFromImport(doc)[0]
    const page = makePage()
    page.lines[0].text = 'B. 三人'
    expect(attachOcrVisuals([{ ...row, visual: undefined }], [page], 'ocr')[0].visual).toBeUndefined()
    page.lines[0].text = '另一个毫无关系的题干'
    expect(attachOcrVisuals([{ ...row, visual: undefined }], [page], 'ocr')[0].visual).toBeUndefined()
  })
})

it.each([
  ["print(f'Answer: {answer}')", true], ["print(r'答案：B')", true], ["print(fr'解析：{x}')", true],
  ["print(F'Answer: {value}') Solution: A", false], ['print("example") 参考答案：B', false],
  ['print("Answer: A")', true], ["print('答案：A')", true], ['const s = `Explanation: blue`;', true],
  ['输出“解析：示例”', true], ['阅读‘【答案】B’', true], ['print("he said \\"Answer: A\\"")', true],
  ['print("Answer: A") Answer: B', false], ["print('答案：A') 解析：见下图", false],
  ['Answer: "A"', false], ['答案：“A”', false], ["Don't guess. Answer: It's red.", false],
  ['1. Choose the correct answer:', true], ['Select all correct answers:', true], ['Write your answer:', true],
  ['Select the most appropriate answer:', true], ['Choose the best answer', true],
  ['Choose the correct answer: A.', false], ['请选择正确答案：B', false],
  ['请选择正确答案：', true], ['请选出正确的答案：', true], ['根据图示写出答案：', true],
  ['Choose the correct answer: A. 2 B. 4', true], ['请选择正确答案：A. 2 B. 4 正确答案：B', false],
  ['Choose the correct answer: A. 2 B. 4 Answer: B', false], ['Correct answer: A', false], ['正确答案：B', false],
  ['1. How many? Answer: 42', false], ['1. 三加二？答案：5', false], ['答案是否唯一？', true], ['Answering a question', true], ['解答以下问题', true], ['解析几何的定义是什么？', true],
  ['【标准答案】A', false], ['答案：A', false], ['解析: 见图', false], ['Answer & Explanation', false], ['Solution: A', false],
])('distinguishes labels from prose in %s', (text, allowed) => {
  const doc = mixedDocument()
  doc.ocr!.pages[0].lines = [{ id: 'key', text, confidence: 1, box: { x: 0.12, y: 0.5, width: 0.2, height: 0.05 } }]
  expect(isPracticeQuestion(buildQuestionsFromImport(doc)[0])).toBe(allowed)
})

it('keeps text beside inline keys but never displays the answer crop or sends it for tutoring', () => {
  const doc = mixedDocument()
  const first = doc.ocr!.pages[0].candidates![0]
  Object.assign(first, { hidePreview: true, stem: 'How many?', raw: '1. How many? Answer: B' })
  const row = buildQuestionsFromImport(doc)[0]
  expect(row.stem).toBe('How many?')
  expect(row.visual?.structured).toBe(true)
  expect(row.ocrReviewState).toBe('needs_review')
  expect(listQuestionImageRefs(row, { asset_1: 'prompt', why: 'key' }, '', false)).toEqual([])
  expect(listQuestionImageRefs(row, { asset_1: 'prompt', why: 'key' }, '', true)).toEqual([{ label: '解析附图', url: 'key' }])
})

it('keeps recognized short prompts without an answer on scanned pages', () => {
  const doc = mixedDocument()
  Object.assign(doc.ocr!.pages[0].candidates![1], { engine: 'vision', type: 'short', stem: '简述思路。', answer: '', options: [] })
  expect(buildQuestionsFromImport(doc)[1]).toMatchObject({ type: 'short', stem: '简述思路。', ocrReviewState: 'needs_review' })
})

it('preserves choices when only the prompt image was readable', () => {
  const doc = mixedDocument()
  const c = doc.ocr!.pages[0].candidates![0]
  c.stem = ''
  const row = buildQuestionsFromImport(doc)[0]
  expect(row).toMatchObject({ type: 'choice', options: c.options, ocrReviewState: 'needs_review', answer: 'B' })
  expect(row.stem).toContain('第 1 页')
})
