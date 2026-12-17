import { afterEach, expect, it, vi } from 'vitest'
import type { ImportedText, ParsedQuestion } from '../../types'
import { importPublicFile, reconcilePublicBank } from './publicImport'
import { importStudyFile } from './fileImporter'
import { aiRequest } from './aiImporter'

vi.mock('./fileImporter', () => ({ importStudyFile: vi.fn() }))
vi.mock('./aiImporter', () => ({ aiRequest: vi.fn() }))
vi.mock('../studyIdentity', () => ({ publicStudySignedIn: () => true }))
afterEach(() => vi.resetAllMocks())

const original: ParsedQuestion = {
  id: 'original', type: 'choice', stem: '选出偶数', answer: 'A',
  raw: '选出偶数 A. 4 B. 3', options: [{ label: 'A', text: '4' }, { label: 'B', text: '3' }],
  enabled: true, warnings: [], confidence: 1,
}
const proposed = { ...original, id: 'new', explanation: '4 能被 2 整除。' }
const doc: ImportedText = { title: '整数', sourceFile: 'sample.docx', text: original.raw, questions: [original] }

it('keeps original IDs, keys, options and figures even when the model misses or changes questions', () => {
  const illustrated = { ...original, stem: '根据下图选择', id: 'figure', figureAssetIds: ['image'] }
  const bank = { ...doc, questions: [original, illustrated] }
  const result = reconcilePublicBank(bank, [proposed])
  expect(result.questions?.[0]).toMatchObject({ ...original, explanation: proposed.explanation, explanationSource: 'ai' })
  expect(result.questions?.[1]).toMatchObject(illustrated)
  expect(result.importWarnings?.length).toBe(1)
  for (const changed of [{ answer: 'B' }, { options: original.options.slice(0, 1) }, { passage: '另一篇原文' }]) {
    expect(reconcilePublicBank(doc, [{ ...proposed, ...changed }]).questions?.[0]).toMatchObject(original)
    expect(reconcilePublicBank(doc, [{ ...proposed, ...changed }]).questions?.[0].explanation).toBeFalsy()
  }
  expect(reconcilePublicBank(doc, [proposed, proposed]).questions?.[0].explanation).toBeFalsy()
})

it('does not spend a model call on visual-only, complete or over-limit banks', async () => {
  for (const bank of [
    { ...doc, questions: [{ ...original, figureAssetIds: ['fig'] }] },
    { ...doc, questions: [proposed] },
    { ...doc, text: 'x'.repeat(16001), questions: [proposed] },
  ]) {
    vi.mocked(importStudyFile).mockResolvedValueOnce(bank)
    const result = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
    expect(result.questions).toEqual(bank.questions)
    expect(result.importWarnings ?? []).toEqual([])
  }
  expect(aiRequest).not.toHaveBeenCalled()
})

it('keeps a usable source bank on quota failure but never claims that a lecture generated exercises', async () => {
  vi.mocked(importStudyFile).mockResolvedValue(doc)
  vi.mocked(aiRequest).mockRejectedValue(new Error('今日提问次数已用完'))
  const file = new File([], 'sample.docx')
  const result = await importPublicFile(file, 'questions', true)
  expect(result.questions).toEqual(doc.questions)
  expect(aiRequest).not.toHaveBeenCalled()
  await expect(importPublicFile(file, 'material', true)).rejects.toThrow('提问次数已用完')
})

it('keeps a large parsed bank local and delegates only missing fields to the post-save queue', async () => {
  const bank = { ...doc, text: 'x'.repeat(17000), questions: [
    { ...original, id: 'missing', answer: '', answerNeedsReview: true }, original, { ...proposed, id: 'done' },
  ] }
  vi.mocked(importStudyFile).mockResolvedValue(bank)
  const result = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
  expect(result.importWarnings ?? []).toEqual([])
  expect(result.questions).toEqual(bank.questions)
  expect(aiRequest).not.toHaveBeenCalled()
})

it('forwards chat instructions only when generating new exercises', async () => {
  vi.mocked(importStudyFile).mockResolvedValue(doc)
  vi.mocked(aiRequest).mockResolvedValue({ questions: [proposed] })
  await importPublicFile(new File([], 'notes.txt'), 'material', true, undefined, '只出一道题')
  expect(JSON.parse(String(vi.mocked(aiRequest).mock.calls[0][1]?.body))).toEqual({
    text: doc.text, mode: 'material', instruction: '只出一道题',
  })
})

it('keeps model-extracted rows and unassigned pictures for review when local parsing found no rows', async () => {
  const bank = { ...doc, questions: [], figureAssets: [{ id: 'fig', width: 50, height: 50, dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png' }] }
  vi.mocked(importStudyFile).mockResolvedValue(bank)
  vi.mocked(aiRequest).mockResolvedValue({ questions: [proposed] })
  const imported = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
  expect(imported.questions).toMatchObject([{ id: 'new', answerNeedsReview: true, verification: { status: 'needs_review' } }])
  expect(imported.unassignedFigureAssetIds).toEqual(['fig'])
})
