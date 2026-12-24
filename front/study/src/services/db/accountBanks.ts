import { QUESTION_TYPES, type QuestionType, type StudySet } from '../../types'
import { frameSeekBase } from '../recallApi'
import { accountBanksEnabled, getStudyScope, studyRequestHeaders } from '../studyIdentity'
import { MAX_BANK_ARCHIVE_BYTES, blobToDataUrl, parseStudyBankArchive, serializeStudyBankArchive } from './bankArchive'
import { getDb, listStudyAssets } from './indexedDb'
import { packAssets } from './storedAsset'

export type BankEntry = {
  id: string
  title: string
  group?: string
  sourceFile: string
  questionCount: number
  practiceCount: number
  knowledgeCount: number
  imageCount: number
  types: QuestionType[]
  size: number
  revision: string
  updatedAt: number
}

const invalid = '账号题库信息不完整，请刷新后重试。'
const changed = '本机题库有变动，请刷新列表后重新操作。'
const bankId = /^set_[a-zA-Z0-9_-]{1,128}$/
const digest = /^[a-f0-9]{64}$/

export function checkAccount(scope: string | undefined) {
  if (!scope || getStudyScope() !== scope || !accountBanksEnabled()) throw new Error('学习账号已切换，请刷新页面。')
}

function entry(value: BankEntry) {
  if (!value || !bankId.test(value.id) || !digest.test(value.revision) || typeof value.title !== 'string' ||
      (value.group !== undefined && (typeof value.group !== 'string' || value.group.length > 40)) ||
      typeof value.sourceFile !== 'string' || !Array.isArray(value.types) ||
      ![value.updatedAt, value.size, value.questionCount, value.practiceCount, value.knowledgeCount, value.imageCount]
        .every(n => Number.isSafeInteger(n) && n >= 0) || value.practiceCount > value.questionCount ||
        value.size > MAX_BANK_ARCHIVE_BYTES) throw new Error(invalid)
  const group = typeof value.group === 'string' && value.group.trim() ? value.group.trim() : undefined
  return { ...value, ...(group ? { group } : {}), types: value.types.filter(type => QUESTION_TYPES.includes(type)) }
}

async function request(method: string, signal: AbortSignal, id = '', revision = '', body?: string) {
  const scope = getStudyScope()
  checkAccount(scope)
  if ((id && !bankId.test(id)) || (revision && !digest.test(revision))) throw new Error(invalid)
  const res = await fetch(frameSeekBase() + '/api/study/banks' + (id ? '/' + id : ''), {
    method, body, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    headers: {
      ...studyRequestHeaders(),
      ...(revision ? { 'If-Match': '"' + revision + '"' } : id ? { 'If-None-Match': '*' } : {}),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(id ? 90_000 : 12_000)]),
  })
  checkAccount(scope)
  if (!res.ok) {
    const detail = (await res.json().catch(() => null))?.detail
    throw new Error(typeof detail === 'string' ? detail : '连接账号题库失败，请稍后重试。')
  }
  return res
}

export async function listAccountBanks(signal: AbortSignal) {
  const data = await (await request('GET', signal)).json()
  if (!Array.isArray(data?.items)) throw new Error(invalid)
  return (data.items as BankEntry[]).map(entry)
}

async function checksum(data: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

// Only acknowledge the version actually sent. If a second save happened while
// the request was in flight, queue that change against the new base revision.
export async function updateLink(original: StudySet, revision: string | null, signal: AbortSignal) {
  const db = await getDb()
  signal.throwIfAborted()
  const tx = db.transaction('studySets', 'readwrite')
  const saved = await tx.store.get(original.id)
  if (revision && saved?.bankSync?.revision === revision) {
    await tx.done
    return saved
  }
  if (!saved || saved.bankSync?.revision !== original.bankSync?.revision) {
    await tx.done
    throw new Error(changed)
  }
  if (revision === null) delete saved.bankSync
  else saved.bankSync = { revision, pending: !revision || JSON.stringify(saved) !== JSON.stringify(original) }
  await tx.store.put(saved)
  await tx.done
  return saved
}

export async function publishBank(set: StudySet, base: string, signal: AbortSignal) {
  const scope = getStudyScope()
  const assets = await listStudyAssets(set.id)
  const body = await serializeStudyBankArchive(set, assets, true)
  const hash = await checksum(new TextEncoder().encode(body).buffer)
  checkAccount(scope)
  const item = entry(await (await request('PUT', signal, set.id, base, body)).json())
  checkAccount(scope)
  if (item.id !== set.id || item.revision !== hash) throw new Error('账号副本校验失败，请重试。')
  return { item, saved: await updateLink(set, item.revision, signal) }
}

export async function removeAccountBank(item: BankEntry, signal: AbortSignal) {
  const response = await request('DELETE', signal, item.id, item.revision)
  if ((await response.json()).removed !== true) throw new Error(invalid)
}

export async function downloadBank(item: BankEntry, local: StudySet | undefined, signal: AbortSignal) {
  const scope = getStudyScope()
  const res = await request('GET', signal, item.id, item.revision)
  const bytes = await res.arrayBuffer()
  if (bytes.byteLength !== item.size || await checksum(bytes) !== item.revision) {
    throw new Error('题库下载不完整，请重试。本机内容已保留。')
  }
  const localImages = new Map<string, string>()
  if (local) {
    for (const a of await listStudyAssets(item.id)) {
      if (a.id !== local.sourceAssetId && a.mimeType.startsWith('image/')) {
        localImages.set(await blobToDataUrl(a.blob, a.mimeType), a.id)
      }
    }
  }
  const { studySet, assets } = parseStudyBankArchive(new TextDecoder().decode(bytes), item.sourceFile, { id: item.id, localImages })
  if (studySet.questions.length !== item.questionCount || (studySet.knowledge?.length ?? 0) !== item.knowledgeCount) {
    throw new Error('部分题目或知识点无法还原，已保留本机版本。')
  }
  studySet.bankSync = { revision: item.revision, pending: false }
  studySet.aiReviewDisabled = true
  studySet.updatedAt = item.updatedAt
  if (local) {
    // Documents and source bindings stay on their original device.
    const questions = new Map(local.questions.map(q => [q.id, q]))
    for (const q of studySet.questions) {
      const old = questions.get(q.id)
      if (!old || old.stem !== q.stem) continue
      if (old.noteSource) q.noteSource = old.noteSource
      if (old.sourceVideoId) q.sourceVideoId = old.sourceVideoId
      q.raw = old.raw
    }
    studySet.createdAt = local.createdAt
    for (const key of ['sourceAssetId', 'ocr', 'docxFigureRecovery', 'docxSectionsRecovered', 'docxChoicesRecovered',
      'aiOrganization', 'inspectedDocument', 'unassignedFigureAssetIds', 'importWarnings', 'typeReview',
      'revisionHistory', 'archivedQuestions', 'lastRevisionSummary', 'appliedRevisionJobs'] as const) {
      if (local[key] !== undefined) Object.assign(studySet, { [key]: local[key] })
    }
  }
  const db = await getDb()
  const files = await packAssets(assets)
  checkAccount(scope)
  signal.throwIfAborted()
  const tx = db.transaction(['studySets', 'assets'], 'readwrite')
  try {
    const sets = tx.objectStore('studySets')
    const actual = await sets.get(item.id)
    if (JSON.stringify(actual) !== JSON.stringify(local)) throw new Error(changed)
    await Promise.all([tx.done, sets.put(studySet), ...files.map(a => tx.objectStore('assets').add(a))])
    return studySet
  } catch (cause) {
    try { tx.abort() } catch { /* already finished */ }
    await tx.done.catch(() => {})
    throw cause
  }
}
