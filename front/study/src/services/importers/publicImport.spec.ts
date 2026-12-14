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
    { ...doc, text: 'x'.repeat(16001) },
  ]) {
    vi.mocked(importStudyFile).mockResolvedValueOnce(bank)
    const result = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
    expect(result.questions).toEqual(bank.questions)
    expect(result.importWarnings).toHaveLength(1)
  }
  expect(aiRequest).not.toHaveBeenCalled()
})

it('keeps a usable source bank on quota failure but never claims that a lecture generated exercises', async () => {
  vi.mocked(importStudyFile).mockResolvedValue(doc)
  vi.mocked(aiRequest).mockRejectedValue(new Error('今日提问次数已用完'))
  const file = new File([], 'sample.docx')
  const result = await importPublicFile(file, 'questions', true)
  expect(result.questions).toEqual(doc.questions)
  expect(result.importWarnings?.[0]).toContain('提问次数已用完')
  await expect(importPublicFile(file, 'material', true)).rejects.toThrow('提问次数已用完')
})
