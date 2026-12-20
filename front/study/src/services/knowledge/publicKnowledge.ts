import { openDB, type DBSchema } from 'idb'
import type { KnowledgePoint, ParsedQuestion, StudySet } from '../../types'
import { createId } from '../../stores/reviewHelpers'
import { assertStudySetUnchanged, getStoredStudySet } from '../db/indexedDb'
import { aiRequest } from '../importers/aiImporter'
import { frameSeekBase } from '../recallApi'
import { getStudyScope, publicStudySignedIn, studyStorageKey } from '../studyIdentity'

export const BATCH_SIZE = 30

type Links = Pick<KnowledgePoint, 'prerequisites' | 'related'>
type Batch = {
  knowledge: KnowledgePoint[]
  questionLinks: Record<string, string[]>
  titleLinks?: Record<string, Links>
}
type Draft = { signature: string; batches: Batch[] }
type DraftDb = DBSchema & { banks: { key: string; value: Draft } }
export type KnowledgeRun = { id: string; done: number; total: number; topics: number; pausing: boolean }

// Informational only. Concurrent requests on another device can change this
// allowance, so the server still admits and meters each batch independently.
export async function remainingQuestions(signal: AbortSignal) {
  const response = await fetch(frameSeekBase() + '/api/health', {
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (!response.ok) return
  const data = await response.json()
  const usage = data?.user?.questions
  if (publicStudySignedIn() && data.study_scope === getStudyScope() &&
      Number.isSafeInteger(usage?.limit) && Number.isSafeInteger(usage?.used)) {
    return Math.max(0, usage.limit - usage.used)
  }
}

// Kept outside studySets so a partial graph is never published, backed up, or
// mistaken for a complete result. No question text or answers in this cache.
function drafts() {
  return openDB<DraftDb>(studyStorageKey('review-knowledge-batches'), 1, {
    upgrade(db) { db.createObjectStore('banks') },
  })
}

export async function forgetKnowledgeDraft(id?: string) {
  const db = await drafts()
  try {
    if (id) await db.delete('banks', id)
    else await db.clear('banks')
  } finally { db.close() }
}

// Avoid sending half of a surrogate pair at the request boundary.
function clip(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

export function knowledgeRows(questions: ParsedQuestion[]) {
  return questions.map(q => ({
    id: q.id,
    stem: clip([q.stem, ...q.options.map(opt => opt.label + '. ' + opt.text)].join('\n'), 500),
    answer: clip(q.answer, 300),
  }))
}

type Row = ReturnType<typeof knowledgeRows>[number]
async function fingerprint(rows: Row[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(rows))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

// Mirrors the server's title comparison without merging merely similar topics.
const keyOf = (title: string) => title.replace(/[\s·・、,，.。:：()（）\[\]【】"'“”‘’-]+/gu, '').toLowerCase()
const unique = (items: string[]) => [...new Set(items.filter(Boolean))]

export function mergeKnowledge(batches: Batch[]) {
  const byTitle = new Map<string, KnowledgePoint>()
  const ids = new Set<string>()
  const links = new Map<string, string[]>()
  const edges: { source: KnowledgePoint; names: Links }[] = []
  for (const batch of batches) {
    const remap = new Map<string, KnowledgePoint>()
    for (const point of batch.knowledge) {
      const key = keyOf(point.title)
      if (!key) continue
      const prior = byTitle.get(key)
      if (prior) {
        prior.keyPoints = unique([...prior.keyPoints, ...point.keyPoints]).slice(0, 8)
        prior.terms = unique([...prior.terms, ...point.terms]).slice(0, 10)
        if (point.importance > prior.importance) prior.importance = point.importance
        remap.set(point.id, prior)
      } else {
        const id = ids.has(point.id) ? createId('k') : point.id
        ids.add(id)
        const copy = { ...point, id, related: [], prerequisites: [] }
        byTitle.set(key, copy)
        remap.set(point.id, copy)
      }
    }
    for (const point of batch.knowledge) {
      const source = remap.get(point.id)
      if (!source) continue
      const titles = batch.titleLinks?.[point.id]
      const names = (field: keyof Links) => [
        ...point[field].map(id => remap.get(id)?.title ?? ''), ...(titles?.[field] ?? []),
      ]
      edges.push({ source, names: { related: names('related'), prerequisites: names('prerequisites') } })
    }
    for (const [question, refs] of Object.entries(batch.questionLinks)) {
      const mapped = refs.flatMap(ref => remap.get(ref)?.id ?? [])
      if (mapped.length) links.set(question, unique([...(links.get(question) ?? []), ...mapped]))
    }
  }
  for (const { source, names } of edges) {
    for (const field of ['prerequisites', 'related'] as const) {
      for (const name of names[field]) {
        const target = byTitle.get(keyOf(name))
        if (target && source !== target && !source[field].includes(target.id)) source[field].push(target.id)
      }
    }
  }
  const knowledge = [...byTitle.values()]
  for (const point of knowledge) point.related = point.related.filter(id => !point.prerequisites.includes(id))
  return { knowledge, questionLinks: Object.fromEntries(links) as Record<string, string[]> }
}

export async function savedKnowledgeProgress(id: string, questions: ParsedQuestion[]) {
  const db = await drafts()
  try {
    const draft = await db.get('banks', id)
    if (!draft || draft.signature !== await fingerprint(knowledgeRows(questions))) return 0
    return Object.keys(mergeKnowledge(draft.batches).questionLinks).length
  } finally { db.close() }
}

async function requestBatch(sourceFile: string, rows: Row[], points: KnowledgePoint[]) {
  const payload = {
    sourceFile: clip(sourceFile, 512),
    // Imported IDs may be longer than the model API accepts.
    questions: rows.map(({ stem, answer }, i) => ({ id: 'q' + (i + 1), stem, answer })),
    knownTitles: points.slice(-80).map(p => p.title),
  }
  const result = await aiRequest<Batch>('/knowledge', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(110_000),
  })
  if (!result?.knowledge?.length || !result.questionLinks) throw new Error('本批未返回可用知识点，请重试。')
  const ids = new Set(result.knowledge.filter(p => keyOf(p.title)).map(p => p.id))
  const links = new Map<string, string[]>()
  for (const [i, row] of rows.entries()) {
    const refs = result.questionLinks[payload.questions[i].id]
    if (Array.isArray(refs) && refs.some(id => ids.has(id))) links.set(row.id, refs.filter(id => ids.has(id)))
  }
  if (!links.size) throw new Error('本批没有返回有效的题目关联，请重试。')
  return { ...result, questionLinks: Object.fromEntries(links) }
}

export async function derivePublicKnowledge(bank: StudySet, rows: Row[], run: KnowledgeRun,
  current: () => boolean, apply: (result: ReturnType<typeof mergeKnowledge>) => Promise<void>) {
  if (!publicStudySignedIn()) throw new Error('请先登录帧寻，再使用 AI 服务。')
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('题目编号重复，请重新打开题库。')
  const check = () => {
    if (!publicStudySignedIn() || !current()) throw new Error('题库或账号已变动，归纳已停止。请重新检查题目。')
  }
  const execute = async () => {
    const signature = await fingerprint(rows)
    const db = await drafts()
    try {
      const saved = await db.get('banks', bank.id)
      const batches = saved?.signature === signature ? saved.batches : []
      let result = mergeKnowledge(batches)
      const todo = rows.filter(row => !Object.hasOwn(result.questionLinks, row.id))
      run.done = rows.length - todo.length
      run.topics = result.knowledge.length
      for (let start = 0; start < todo.length; start += BATCH_SIZE) {
        // Stop before paying for more batches if a second tab edited the bank.
        assertStudySetUnchanged(await getStoredStudySet(bank.id), bank)
        check()
        if (run.pausing) return
        const chunk = todo.slice(start, start + BATCH_SIZE)
        const batch = await requestBatch(bank.title, chunk, result.knowledge)
        check()
        batches.push(batch)
        result = mergeKnowledge(batches)
        await db.put('banks', { signature, batches }, bank.id)
        run.done = Object.keys(result.questionLinks).length
        run.topics = result.knowledge.length
      }
      // Finish the planned calls when one response omitted some links. Never
      // start another paid pass without an explicit action from the user.
      if (run.done !== rows.length) {
        throw new Error('AI 漏掉了部分题目。已保留完成的关联，继续时只归纳剩余题目。')
      }
      check()
      await apply(result)
      await db.delete('banks', bank.id)
    } finally { db.close() }
  }
  if (!navigator.locks) return execute()
  await navigator.locks.request(studyStorageKey('knowledge-' + bank.id), { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('另一窗口正在归纳这套题，请在那里查看进度。')
    await execute()
  })
}
