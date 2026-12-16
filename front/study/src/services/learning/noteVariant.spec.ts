import { afterEach, expect, it, vi } from 'vitest'
import * as ai from '../importers/aiImporter'
import * as identity from '../studyIdentity'
import * as db from '../db/indexedDb'
import type { ParsedQuestion } from '../../types'
import { noteVariant } from './noteVariant'

afterEach(() => vi.restoreAllMocks())

it('makes one independent variant from the original question and its figure without sending answers or identities', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('private-scope')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const question: ParsedQuestion = {
    id: 'old', type: 'short', stem: '计算三角形面积', options: [], answer: 'private-solution', raw: '', warnings: [],
    confidence: 1, enabled: true, figureAssetIds: ['img'], noteSource: {
      rootId: 'private-root', documentId: 'private-doc', revision: 'private-rev', ranges: [[2, 10]], studyScope: 'private-scope',
    },
  }
  const blob = new Blob(['a'], { type: 'image/png' })
  vi.spyOn(db, 'listStudyAssets').mockResolvedValue([
    { id: 'img', studySetId: 'private-set', blob, mimeType: 'image/png', width: 1, height: 1, createdAt: 5 },
  ])
  const request = vi.spyOn(ai, 'aiRequest').mockResolvedValue({
    questions: [{ ...question, materialSection: 0, id: 'new', stem: '求斜边长度' }],
  })
  const run = () => noteVariant('private-set', question, new AbortController().signal)
  const result = await run()
  expect(request.mock.calls[0][1]?.body).not.toContain('private-')
  expect(request.mock.calls[0][1]?.body).toContain('data:image/png;base64,YQ==')
  expect(result.questions?.[0]).toMatchObject({ id: 'new', sourceTag: '笔记变式', noteSource: question.noteSource })
  expect(question.stem).toBe('计算三角形面积')
  request.mockResolvedValue({ questions: [{ ...question, id: 'other', materialSection: 0 }] })
  await expect(run()).rejects.toThrow('独立变式')
})
