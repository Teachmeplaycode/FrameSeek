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

export function readQuizDraft(): Promise<QuizDraft | null> {
  return queue(async () => {
    const legacy = readLocalDraft()
    if (legacy) return legacy
    try {
      return validate(await (await draftDb()).get('drafts', ACTIVE_DRAFT))
    } catch {
      return null
    }
  })
}

export function writeQuizDraft(draft: QuizDraft): Promise<boolean> {
  let serialized: string
  try {
    serialized = JSON.stringify(draft)
  } catch {
    return Promise.resolve(false)
  }
  return queue(async () => {
    try {
      await (await draftDb()).put('drafts', JSON.parse(serialized), ACTIVE_DRAFT)
      removeLocal(DRAFT_KEY)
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
      if (!studySetId || (await tx.store.get(ACTIVE_DRAFT))?.studySetId === studySetId) {
        await tx.store.delete(ACTIVE_DRAFT)
      }
      await tx.done
    } catch {
      // The older local-storage fallback was cleared above where applicable.
    }
  })
}
