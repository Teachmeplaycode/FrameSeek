import type { StudySet } from '../../types'
import { listStudyAssets } from './indexedDb'
import { getStudyScope, publicStudySignedIn } from '../studyIdentity'
import { MAX_BANK_ARCHIVE_BYTES } from './bankArchiveFile'
import { readTextFile } from '../importers/fileImporter'

export function canSync(scope: string | undefined) {
  return scope !== undefined && scope === getStudyScope() && (!scope || publicStudySignedIn())
}

// Only a user-initiated export can create a package for the host's confirmation dialog.
// No network request happens here. Reuse the local export's privacy and size checks.
export async function backupBank(set: StudySet, scope: string | undefined, mistakeIds?: string[]) {
  if (!canSync(scope) || window.parent === window) throw new Error('无法确认当前学习空间。')
  const [originals, { sanitizeExportFileName, serializeStudyBankArchive }, subset] = await Promise.all([
    listStudyAssets(set.id), import('./bankArchive'), mistakeIds === undefined ? undefined : import('./mistakeBank'),
  ])
  const { bank, assets } = subset && mistakeIds
    ? await subset.mistakeBank(set, mistakeIds, originals) : { bank: set, assets: originals }
  const json = await serializeStudyBankArchive(bank, assets)
  if (!canSync(scope)) throw new Error('学习账号已切换，请重新选择题库。')
  const file = new File([json], sanitizeExportFileName(bank.title), { type: 'application/json' })
  window.parent.postMessage({
    channel: 'frameseek-study', type: 'backup-bank', file, ...(scope && { study_scope: scope }),
  }, window.location.origin)
}

export async function previewBackup(file: File, banks: StudySet[]) {
  if (!(file instanceof File) || !file.size || file.size > MAX_BANK_ARCHIVE_BYTES) {
    throw new Error('题库包为空或超过 50 MiB。')
  }
  // Parsing generates fresh IDs and remaps image references without writing to storage.
  const [text, { parseStudyBankArchive }] = await Promise.all([readTextFile(file), import('./bankArchive')])
  const preview = parseStudyBankArchive(text, file.name)
  const { studySet } = preview
  const titles = new Set(banks.map(item => item.title))
  const original = studySet.title
  for (let index = 1; titles.has(studySet.title); index++) {
    studySet.title = original.slice(0, 100) + (index === 1 ? '（副本）' : '（副本 ' + index + '）')
  }
  studySet.aiReviewDisabled = true
  return preview
}
