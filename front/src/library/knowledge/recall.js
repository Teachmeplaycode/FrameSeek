import { computeMastery } from '../../../study/src/services/knowledge/mastery.ts'
import { sourceRef } from '../sources.mjs'
import { scopedKey } from './index.mjs'

// Never open a missing store at version 1. Recall owns the entire schema,
// including creation and migrations. Abort the auto-upgrade in older browsers.
async function openExisting(name) {
  if (indexedDB.databases && !(await indexedDB.databases()).some(item => item.name === name)) return null
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onupgradeneeded = () => {
      request.transaction.abort()
      resolve(null)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function citation(source, scope) {
  if (!source || (source.studyScope ?? '') !== scope || !Array.isArray(source.ranges) ||
    !source.ranges.length || !source.ranges.every(r => Array.isArray(r) && r.length === 2 &&
    r.every(Number.isSafeInteger) && r[0] >= 0 && r[0] < r[1])) return
  try { return { ...sourceRef(source), ranges: source.ranges, studyScope: scope } } catch { return }
}

function summarize(set, table, scope) {
  const { id, title, questions, knowledge = [] } = set
  const stats = table.reviewStats.get(id) || []
  const mistakes = new Map((table.mistakes.get(id) || []).filter(m => !m.resolved).map(m => [m.questionId, m]))
  const mastery = computeMastery(knowledge, questions, stats, table.knowledgeStats.get(id) || [])
  const performance = new Map(stats.map(s => [s.questionId, s]))
  return {
    id, title, organized: set.aiOrganization?.status === 'complete' || !!set.aiSupplemented,
    points: knowledge.map(({ id, title, prerequisites, related }) =>
      ({ id, title, prerequisites, related, mastery: mastery.get(id)?.mastery })),
    questions: questions.flatMap((q, i) => {
      if (q.ignored || !q.enabled) return []
      const mistake = mistakes.get(q.id)
      return [{
        id: q.id, number: i + 1, knowledgeIds: q.knowledgeIds || [], noteSource: citation(q.noteSource, scope),
        hasMistake: !!mistake, wrongCount: mistake?.wrongCount, lastWrongAt: mistake?.lastWrongAt,
        lastScore: performance.get(q.id)?.lastScore,
      }]
    }),
  }
}

export async function readRecall(api) {
  const name = scopedKey(api, 'review-slide-tool')
  if (api.hosted) await api.listRoots() // Check the pinned account before and after an async read.
  const db = await openExisting(name)
  if (!db) return []
  try {
    const names = ['studySets', 'reviewStats', 'mistakes', 'knowledgeStats'].filter(s => db.objectStoreNames.contains(s))
    if (!names.includes('studySets')) return []
    const tx = db.transaction(names, 'readonly')
    const table = { reviewStats: new Map(), mistakes: new Map(), knowledgeStats: new Map() }
    const sets = tx.objectStore('studySets').getAll()
    for (const store of names.slice(1)) {
      const request = tx.objectStore(store).getAll()
      request.onsuccess = () => {
        for (const row of request.result) {
          if (!table[store].has(row.studySetId)) table[store].set(row.studySetId, [])
          table[store].get(row.studySetId).push(row)
        }
      }
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
    if (api.hosted) await api.listRoots()
    // No body, answer, explanation, attempt or mistake annotation leaves this adapter.
    return sets.result.map(set => summarize(set, table, api.scope || ''))
  } finally {
    db.close()
  }
}

export async function listNoteMistakes(api) {
  const banks = await readRecall(api)
  return banks.flatMap(({ id: setId, title, questions }) =>
    questions.filter(q => q.hasMistake && q.noteSource).map(q => ({
      setId, title, questionId: q.id, wrongCount: q.wrongCount, lastWrongAt: q.lastWrongAt, noteSource: q.noteSource,
    }))).sort((a, b) => b.lastWrongAt - a.lastWrongAt)
}
