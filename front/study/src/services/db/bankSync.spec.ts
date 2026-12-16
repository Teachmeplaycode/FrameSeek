import { afterEach, expect, it, vi } from 'vitest'
import { backupBank } from './bankSync'
import * as db from './indexedDb'
import * as identity from '../studyIdentity'
import { readTextFile } from '../importers/fileImporter'
import type { StudySet } from '../../types'

const bank: StudySet = {
  id: 'private-bank', title: '存储器', sourceFile: '练习.md', sourceAssetId: 'private-docx', createdAt: 1, updatedAt: 2,
  questions: [{ id: 'q', type: 'short', stem: '什么是缺页？', answer: '所需页面不在内存', raw: '',
    options: [], enabled: true, confidence: 1, warnings: [], sourceVideoId: 'private-video',
    noteSource: { rootId: 'private-root', documentId: 'private-doc', revision: 'private-rev', ranges: [[0, 5]] } }],
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('only prepares a scrubbed file for the host dialog, without uploading', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('parent', { postMessage })
  const network = vi.fn()
  vi.stubGlobal('fetch', network)
  const read = vi.spyOn(db, 'listStudyAssets').mockResolvedValue([])
  const scope = vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  await backupBank(bank, 'account-A')
  expect(postMessage).toHaveBeenCalledTimes(1)
  const [message, target] = postMessage.mock.calls[0]
  expect(target).toBe(location.origin)
  expect(message).toMatchObject({ type: 'backup-bank', study_scope: 'account-A' })
  expect(message.file.name).toBe('存储器.frameseek.json')
  const archive = await readTextFile(message.file)
  expect(archive).toContain('什么是缺页')
  expect(archive).not.toMatch(/private-|account-A/)
  read.mockImplementation(async () => { scope.mockReturnValue('account-B'); return [] })
  await expect(backupBank(bank, 'account-A')).rejects.toThrow('账号')
  expect(postMessage).toHaveBeenCalledTimes(1)
  expect(network).not.toHaveBeenCalled()
})

it('exports only selected practice fields to a fresh bank, never other questions, sources or histories', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('parent', { postMessage })
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('')
  vi.spyOn(db, 'listStudyAssets').mockResolvedValue([])
  const selected = {
    ...bank.questions[0], id: 'private-q', raw: 'private-source', reference: { title: '参考', url: 'file:///private-notes' },
    sourceLabel: 'private-book', sourceSection: 'private-section', sourceTag: 'private-label',
    knowledgeIds: ['private-concept'], warnings: ['private-warning'], lastAnswer: 'private-student',
    answerLayout: { components: ['paper' as const] }, explanation: '访问时该页不在内存。',
  }
  const original = {
    ...bank, title: 'private-title', sourceFile: '/Users/private/lecture.pdf',
    unassignedFigureAssetIds: ['private-extra'], importWarnings: ['private-import'],
    questions: [selected, { ...bank.questions[0], id: 'private-other', stem: '其他题目' }],
    attempts: [{ answer: 'private-attempt' }], mistakes: [{ note: 'private-note' }],
  }
  await backupBank(original, '', ['private-q'])
  const file = postMessage.mock.calls[0][0].file
  expect(file.name).toBe('错题练习（1 题）.frameseek.json')
  const text = await readTextFile(file)
  expect(text).not.toMatch(/private|Users|其他题目|attempts|lastAnswer|mistakes/)
  const { studySet, assets } = JSON.parse(text)
  expect(assets).toHaveLength(0)
  expect(studySet.questions).toHaveLength(1)
  expect(studySet.questions[0]).toMatchObject({
    stem: selected.stem, answer: selected.answer, explanation: selected.explanation, answerLayout: selected.answerLayout,
  })
  expect(original.questions[0]).toEqual(selected)
  expect(selected.noteSource?.rootId).toBe('private-root')
  expect(selected.id).toBe('private-q')
  await expect(backupBank(original, '', [])).rejects.toThrow('重新选择')
  await expect(backupBank(original, '', ['invalid'])).rejects.toThrow('重新选择')
  await expect(backupBank({ ...bank, questions: [{ ...selected, enabled: false }] }, '', [selected.id])).rejects.toThrow('重新选择')
  expect(postMessage).toHaveBeenCalledTimes(1)
})

it('fails closed on missing diagrams, whole pages, overlapping crops and ambiguous page references', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('parent', { postMessage })
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('')
  vi.spyOn(db, 'listStudyAssets').mockResolvedValue([{
    id: 'page', studySetId: bank.id, blob: new Blob(['private-whole-page'], { type: 'image/png' }),
    mimeType: 'image/png', width: 100, height: 100, createdAt: 1,
  }])
  const question = bank.questions[0]
  const box = { x: 0, y: 0, width: 1, height: 0.5 }
  const visual = { assetId: 'page', pageNumber: 1, pageWidth: 100, pageHeight: 100, source: 'ocr' as const,
    box, lineIds: [], confidence: 1 }
  const send = (...questions: StudySet['questions']) => backupBank({ ...bank, questions }, '', ['q'])
  await expect(send({ ...question, figureAssetIds: ['missing'] })).rejects.toThrow('题图缺失')
  await expect(send({ ...question, visual, figureAssetIds: ['page'] })).rejects.toThrow('题图缺失')
  await expect(send({ ...question, visual }, { ...question, visual, id: 'other' })).rejects.toThrow('重叠')
  for (const height of [0, 1, 2, Infinity, NaN]) {
    await expect(send({ ...question, visual: { ...visual, box: { ...box, height } } })).rejects.toThrow('整页')
  }
  expect(postMessage).not.toHaveBeenCalled()
})
