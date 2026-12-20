import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { QuizDraft } from '../../types'
import { readLocal, removeLocal, writeLocal } from '../db/browserStorage'
import { studyStorageKey } from '../studyIdentity'
import { restorePracticeTypes, restoreQuestionType } from '../questions/questionTypes'
import { isMathQuestionType, mathResponse } from '../questions/mathResponse'

const DRAFT_KEY = 'review.quiz-draft'
const ACTIVE_DRAFT = 'active'
type DraftDb = DBSchema & { drafts: { key: string; value: QuizDraft } }

let database: Promise<IDBPDatabase<DraftDb>> | undefined
let operations: Promise<unknown> = Promise.resolve()

function draftDb() {
  const name = studyStorageKey('review-practice-drafts')
  database ??= openDB<DraftDb>(name, 1, {
    upgrade(db) { db.createObjectStore('drafts') },
  }).catch((error) => {
    database = undefined
    throw error
  })
  return database
}

function queue<T>(operation: () => Promise<T>): Promise<T> {
  const next = operations.then(operation)
  operations = next.catch(() => undefined)
  return next
}

function validate(value: QuizDraft | null | undefined): QuizDraft | null {
  if (!value || !Array.isArray(value.questions) || !value.questions.length || !value.answers || !Array.isArray(value.config?.types)) return null
  const questions = value.questions.map(restoreQuestionType)
  const answers = { ...value.answers }
  for (const { id, type } of questions) {
    if (answers[id] !== undefined && isMathQuestionType(type)) answers[id] = mathResponse(answers[id], type)
  }
  return {
    ...value,
    questions,
    answers,
    config: { ...value.config, types: restorePracticeTypes(value.config.types) },
  }
}

function readLocalDraft(): QuizDraft | null {
  try {
    return validate(JSON.parse(readLocal(DRAFT_KEY) ?? 'null'))
  } catch {
    return null
  }
}

// Keep an unfinished bank available when the learner pauses, changes banks,
// or submits just one section. The startup key remains backward compatible.
const parkedKey = (id: string) => 'paused:' + id

export function pausedDrafts(draft: QuizDraft | null): QuizDraft['paused'] {
  if (!draft) return
  const { paused = [], ...current } = draft
  return [current, ...paused]
}

export function readQuizDraft(studySetId?: string): Promise<QuizDraft | null> {
  return queue(async () => {
    const legacy = readLocalDraft()
    if (legacy && (!studySetId || legacy.studySetId === studySetId)) return legacy
    try {
      const db = await draftDb()
      const active = validate(await db.get('drafts', ACTIVE_DRAFT))
      if (!studySetId || active?.studySetId === studySetId) return active
      return validate(await db.get('drafts', parkedKey(studySetId)))
    } catch {
      return null
    }
  })
}

export function writeQuizDraft(draft: QuizDraft, park = false): Promise<boolean> {
  let serialized: string
  try {
    serialized = JSON.stringify(draft)
  } catch {
    return Promise.resolve(false)
  }
  return queue(async () => {
    try {
      const tx = (await draftDb()).transaction('drafts', 'readwrite')
      const target = park ? parkedKey(draft.studySetId) : ACTIVE_DRAFT
      const active = readLocalDraft() ?? await tx.store.get(ACTIVE_DRAFT)
      if (!park && active && active.studySetId !== draft.studySetId) {
        await tx.store.put(active, parkedKey(active.studySetId))
      }
      await tx.store.put(JSON.parse(serialized), target)
      if (park && active?.studySetId === draft.studySetId) await tx.store.delete(ACTIVE_DRAFT)
      await tx.done
      if (!park || active?.studySetId === draft.studySetId) removeLocal(DRAFT_KEY)
      return true
    } catch {
      return writeLocal(DRAFT_KEY, serialized)
    }
  })
}

export function clearQuizDraft(studySetId?: string): Promise<void> {
  return queue(async () => {
    if (!studySetId || readLocalDraft()?.studySetId === studySetId) removeLocal(DRAFT_KEY)
    try {
      const tx = (await draftDb()).transaction('drafts', 'readwrite')
      if (!studySetId) await tx.store.clear()
      else {
        if ((await tx.store.get(ACTIVE_DRAFT))?.studySetId === studySetId) await tx.store.delete(ACTIVE_DRAFT)
        await tx.store.delete(parkedKey(studySetId))
      }
      await tx.done
    } catch {
      // The older local-storage fallback was cleared above where applicable.
    }
  })
}
