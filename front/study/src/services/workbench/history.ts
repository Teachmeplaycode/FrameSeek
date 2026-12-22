import { readLocal, writeLocal, removeLocal } from '../db/browserStorage'
import { openDB } from 'idb'
import { studyStorageKey } from '../studyIdentity'
import { createId } from '../../stores/reviewHelpers'
import type { LanguageReview, StudySet } from '../../types'
import { examples } from './examples'
import { allBlocks, validFeedback, validWork, validWorkbench, type PracticeView, type SavedWorkbench, type Workbench } from './spec'

const INDEX = 'study.workbench.v1'
export type PracticeItem = SavedWorkbench & {
  id: string; prompt: string; keepTask: boolean; review?: LanguageReview; bank?: string; view?: PracticeView
}

function read(key: string) {
  try { return JSON.parse(readLocal(key) ?? 'null') }
  catch { return null }
}

export function readPractice(media?: Map<string, unknown>) {
  const index = read(INDEX)
  const items: PracticeItem[] = []
  const ids: string[] = Array.isArray(index?.ids) ? index.ids : []
  for (const id of new Set([...ids, ...examples.map(e => e.id)])) {
    if (typeof id !== 'string' || !/^[a-z0-9_]{1,64}$/.test(id)) continue
    const saved = media?.get(id) ?? read(INDEX + '.' + id)
    if (saved?.id === id && validWorkbench(saved.sheet) && validWork(saved.work, saved.sheet)
      && typeof saved.prompt === 'string' && typeof saved.keepTask === 'boolean') {
      if (!validFeedback(saved.review)) delete saved.review
      items.push(saved)
    } else {
      const example = examples.find(e => e.id === id)
      if (example) items.push({ id, sheet: example.sheet, prompt: example.prompt, work: [], keepTask: false })
    }
  }
  const active = items.find(e => e.id === index?.active) ?? items[0]!
  return { items, active: active.id }
}

export function savePractice(item: PracticeItem, items: PracticeItem[]) {
  const ids = items.map(e => e.id)
  return writeLocal(INDEX + '.' + item.id, JSON.stringify(item)) && writeLocal(INDEX, JSON.stringify({ active: item.id, ids }))
}

// Keep existing text drafts readable. A photo-heavy draft lives as a single
// IndexedDB record so a quota failure can't detach a picture from its question.
function imageDb() {
  return openDB(studyStorageKey(INDEX + '.photos'), 1, {
    upgrade(db) { db.createObjectStore('drafts') },
  })
}
let writes = Promise.resolve()
function enqueue(operation: () => Promise<void>) {
  const result = writes.then(operation)
  writes = result.catch(() => {})
  return result.then(() => true, () => false)
}

export async function restorePractice() {
  await writes
  const ids = read(INDEX)?.ids
  const photos = new Map<string, unknown>()
  const pending = Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && /^[a-z0-9_]{1,64}$/.test(id)
    && readLocal(INDEX + '.' + id) === 'photo') : []
  if (pending.length) {
    const db = await imageDb()
    try {
      await Promise.all(pending.map(async id => {
        const saved = await db.get('drafts', id)
        if (!saved || saved.id !== id || !validWorkbench(saved.sheet) || !validWork(saved.work, saved.sheet)) {
          throw Error('图片草稿暂时无法读取')
        }
        photos.set(id, saved)
      }))
    } finally { db.close() }
  }
  return readPractice(photos)
}

export function persistPractice(item: PracticeItem, items?: PracticeItem[]) {
  const { id, sheet, work } = item
  // Snapshot before queuing. A later switch or reset must not change this write.
  const snapshot = JSON.stringify(item)
  const ids = items?.map(i => i.id)
  const hasPhotos = allBlocks(sheet).some((b, i) => b.kind === 'text' && work[i]?.[1])
  return enqueue(async () => {
    const key = INDEX + '.' + id
    // Exercises generated during recitation also go into history. Keep the
    // workbench's active exercise and any concurrent additions to the index.
    const previous = ids ? null : read(INDEX)
    const entries: string[] = Array.isArray(previous?.ids) ? previous.ids : []
    const index = JSON.stringify(ids ? { active: id, ids } : {
      active: previous?.active ?? id, ids: [id, ...entries.filter(other => other !== id)],
    })
    const hadPhotos = readLocal(key) === 'photo'
    if (hasPhotos) {
      const db = await imageDb()
      try { await db.put('drafts', JSON.parse(snapshot), id) } finally { db.close() }
    }
    if (!writeLocal(key, hasPhotos ? 'photo' : snapshot) || !writeLocal(INDEX, index)) throw Error()
    if (hadPhotos && !hasPhotos) await removePhotos(id)
  })
}
async function removePhotos(id: string) {
  const db = await imageDb()
  try { await db.delete('drafts', id) } finally { db.close() }
}
export function forgetPractice(id: string) {
  return enqueue(async () => {
    const key = INDEX + '.' + id
    if (readLocal(key) === 'photo') await removePhotos(id)
    removeLocal(key)
    const index = read(INDEX)
    if (Array.isArray(index?.ids)) {
      const ids = index.ids.filter((entry: string) => entry !== id)
      writeLocal(INDEX, JSON.stringify({ active: index.active === id ? ids[0] : index.active, ids }))
    }
  })
}

// Copy only the exercise, never a student's local file contents or attempts.
export function practiceBank(sheet: Workbench): StudySet {
  const now = Date.now()
  return {
    id: createId('set'), title: sheet.title, sourceFile: '自主练习', createdAt: now, updatedAt: now,
    origin: 'questions', aiReviewDisabled: true,
    questions: [{
      id: createId('q'), type: 'short', stem: sheet.task, sourceSection: sheet.title, options: [], answer: '',
      raw: sheet.task, confidence: 1, warnings: [], enabled: true, workbench: sheet,
    }],
  }
}
