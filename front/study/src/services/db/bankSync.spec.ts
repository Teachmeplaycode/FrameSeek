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
