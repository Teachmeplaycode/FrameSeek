import { readLocal, writeLocal, removeLocal } from '../db/browserStorage'
import { createId } from '../../stores/reviewHelpers'
import type { LanguageReview, StudySet } from '../../types'
import { examples } from './examples'
import { validFeedback, validWork, validWorkbench, type SavedWorkbench, type Workbench } from './spec'

const INDEX = 'study.workbench.v1'
export type PracticeItem = SavedWorkbench & {
  id: string; prompt: string; keepTask: boolean; review?: LanguageReview; bank?: string
}

function read(key: string) {
  try { return JSON.parse(readLocal(key) ?? 'null') }
  catch { return null }
}

export function readPractice() {
  const index = read(INDEX)
  const items: PracticeItem[] = []
  const ids: string[] = Array.isArray(index?.ids) ? index.ids : []
  for (const id of new Set([...ids, ...examples.map(e => e.id)])) {
    if (typeof id !== 'string' || !/^[a-z0-9_]{1,64}$/.test(id)) continue
    const saved = read(INDEX + '.' + id)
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

export function forgetPractice(id: string) { removeLocal(INDEX + '.' + id) }

// Copy only the exercise, never a student's local file contents or attempts.
export function practiceBank(sheet: Workbench): StudySet {
  const now = Date.now()
  return {
    id: createId('set'), title: sheet.title, sourceFile: '实操题', createdAt: now, updatedAt: now,
    origin: 'questions', aiReviewDisabled: true,
    questions: [{
      id: createId('q'), type: 'short', stem: sheet.task, sourceSection: '实操题', options: [], answer: '',
      raw: sheet.task, confidence: 1, warnings: [], enabled: true, workbench: sheet,
    }],
  }
}
