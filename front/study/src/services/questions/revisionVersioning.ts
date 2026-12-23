import type { KnowledgePoint, ParsedQuestion, QuestionOption, QuestionRevisionOp, StudySet, StudySetRevisionEntry } from '../../types'
import { createId } from '../../stores/reviewHelpers'

export const MAX_REVISION_HISTORY = 10

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function normalizePromptText(text: string, preserveIndentation = false): string {
  // Normalize width and prose punctuation/whitespace while preserving case,
  // mathematical, logical, comparison, grouping, and programming symbols.
  const normalized = String(text || '').normalize('NFKC').replace(/\r\n?/g, '\n')
  if (preserveIndentation) {
    return normalized
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .trim()
  }
  return normalized
    .replace(/[，。、；：！？“”‘’《》]/g, ' ')
    .replace(/(^|\s)[,.?;:]+|[,.?;:]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeOptions(options: QuestionOption[] | undefined, preserveIndentation = false): string[] {
  return (options ?? []).map((opt) => `${opt.label.trim().toUpperCase()}:${normalizePromptText(opt.text, preserveIndentation)}`)
}

/**
 * Light edit = same question identity (same type, unchanged normalized stem and choice options),
 * such as fixing reference answer, explanation, warnings, or punctuation/formatting.
 * Changing stem wording/topic, question type, or choice semantics is a semantic rewrite.
 */
export function isLightQuestionRevision(original: ParsedQuestion, incoming: ParsedQuestion): boolean {
  if (original.type !== incoming.type) return false
  // A different starter file, table or command input changes the task even if the stem is identical.
  if (JSON.stringify(original.workbench) !== JSON.stringify(incoming.workbench)) return false
  const keepIndent = original.type === 'code' || /```/.test(original.stem) || /```/.test(incoming.stem)
  if (normalizePromptText(original.stem, keepIndent) !== normalizePromptText(incoming.stem, keepIndent)) return false
  if (normalizePromptText(original.passage ?? '', keepIndent) !== normalizePromptText(incoming.passage ?? '', keepIndent)) return false
  const origFigs = (original.figureAssetIds ?? []).filter(Boolean)
  const nextFigs = (incoming.figureAssetIds ?? []).filter(Boolean)
  if (origFigs.length !== nextFigs.length || origFigs.some((id, idx) => id !== nextFigs[idx])) return false
  if ((original.visual?.assetId ?? '') !== (incoming.visual?.assetId ?? '')) return false
  const origOpts = normalizeOptions(original.options, keepIndent)
  const nextOpts = normalizeOptions(incoming.options, keepIndent)
  if (origOpts.length !== nextOpts.length) return false
  return origOpts.every((val, idx) => val === nextOpts[idx])
}

function isIdenticalContent(original: ParsedQuestion, incoming: ParsedQuestion): boolean {
  if (!isLightQuestionRevision(original, incoming)) return false
  if (String(original.answer ?? '').trim() !== String(incoming.answer ?? '').trim()) return false
  if (String(original.explanation ?? '').trim() !== String(incoming.explanation ?? '').trim()) return false
  return JSON.stringify(original.blankAnswers ?? null) === JSON.stringify(incoming.blankAnswers ?? null)
}

function uniqueById(questions: ParsedQuestion[]): Map<string, ParsedQuestion | null> {
  const map = new Map<string, ParsedQuestion | null>()
  for (const q of questions) {
    if (!q.id) continue
    map.set(q.id, map.has(q.id) ? null : q)
  }
  return map
}

function freshQuestionId(candidate: string | undefined, used: Set<string>): string {
  const base = candidate && !used.has(candidate) ? candidate : createId('q')
  let next = base
  while (used.has(next)) next = createId('q')
  used.add(next)
  return next
}

function resolveOpSource(op: QuestionRevisionOp, previousQuestions: ParsedQuestion[], byUniqueId: Map<string, ParsedQuestion | null>): ParsedQuestion | undefined {
  if (typeof op.sourceId === 'string' && op.sourceId) {
    const matched = byUniqueId.get(op.sourceId)
    return matched ?? undefined
  }
  if (typeof op.sourceIndex === 'number' && Number.isInteger(op.sourceIndex) && op.sourceIndex >= 1 && op.sourceIndex <= previousQuestions.length) {
    return previousQuestions[op.sourceIndex - 1]
  }
  return undefined
}

export type InPlaceRevisionOptions = {
  title?: string
  knowledge?: KnowledgePoint[]
  importWarnings?: string[]
  unassignedFigureAssetIds?: string[]
  revisionSummary?: string
  jobId?: string
  now?: number
}

/**
 * Applies a structured revision to an existing StudySet in place without spawning duplicate banks.
 * - `keep`: preserves ID, contentVersion, derivedFrom, noteSource, verification.
 * - `revise` (light): preserves logical ID and increments contentVersion.
 * - `revise` (semantic): assigns a new ID with `derivedFrom = original.id` and contentVersion = 1.
 * - `new`: assigns a new ID with contentVersion = 1.
 * - Removed questions are archived into `archivedQuestions` with `archived: true, enabled: false`.
 */
export function applyInPlaceRevision(
  previous: StudySet,
  incomingQuestions: ParsedQuestion[],
  revisionOps: QuestionRevisionOp[] | undefined,
  opts: InPlaceRevisionOptions = {},
): StudySet {
  const now = opts.now ?? Date.now()
  const prevQuestions = previous.questions ?? []
  const prevByUniqueId = uniqueById(prevQuestions)
  const opsByTarget = new Map<number, QuestionRevisionOp>()
  if (Array.isArray(revisionOps)) {
    for (const op of revisionOps) {
      if (op && typeof op.targetIndex === 'number' && Number.isInteger(op.targetIndex) && op.targetIndex >= 1) {
        opsByTarget.set(op.targetIndex, op)
      }
    }
  }

  const usedIds = new Set<string>(
    (previous.archivedQuestions ?? []).map((q) => q.id).filter(Boolean),
  )
  const retainedSourceIds = new Set<string>()
  const nextQuestions: ParsedQuestion[] = []

  for (let i = 0; i < incomingQuestions.length; i += 1) {
    const incoming = cloneValue(incomingQuestions[i])
    const op = opsByTarget.get(i + 1)

    if (op) {
      if (op.op === 'keep') {
        const original = resolveOpSource(op, prevQuestions, prevByUniqueId)
        if (original && !usedIds.has(original.id)) {
          usedIds.add(original.id)
          retainedSourceIds.add(original.id)
          const preserved = cloneValue(original)
          nextQuestions.push({
            ...preserved,
            id: original.id,
            contentVersion: original.contentVersion ?? 1,
            archived: undefined,
          })
          continue
        }
      } else if (op.op === 'revise') {
        const original = resolveOpSource(op, prevQuestions, prevByUniqueId)
        if (original) {
          retainedSourceIds.add(original.id)
          if (isLightQuestionRevision(original, incoming) && !usedIds.has(original.id)) {
            usedIds.add(original.id)
            const prevVer = original.contentVersion ?? 1
            nextQuestions.push({
              ...incoming,
              id: original.id,
              contentVersion: isIdenticalContent(original, incoming) ? prevVer : prevVer + 1,
              ...(original.derivedFrom ? { derivedFrom: original.derivedFrom } : {}),
              archived: undefined,
            })
            continue
          }
          // Semantic / structural rewrite: allocate a new ID and link via derivedFrom.
          const newId = freshQuestionId(incoming.id !== original.id ? incoming.id : undefined, usedIds)
          nextQuestions.push({
            ...incoming,
            id: newId,
            contentVersion: 1,
            derivedFrom: original.id,
            archived: undefined,
          })
          continue
        }
      }
      // op.op === 'new' or unresolved source
      const newId = freshQuestionId(incoming.id && !prevByUniqueId.has(incoming.id) ? incoming.id : undefined, usedIds)
      nextQuestions.push({
        ...incoming,
        id: newId,
        contentVersion: 1,
        archived: undefined,
      })
      continue
    }

    // Fallback when no explicit revisionOps were supplied: match strictly by unique ID (never stem similarity).
    const exact = incoming.id ? prevByUniqueId.get(incoming.id) : null
    if (exact && !usedIds.has(exact.id)) {
      retainedSourceIds.add(exact.id)
      if (isIdenticalContent(exact, incoming)) {
        usedIds.add(exact.id)
        nextQuestions.push({
          ...incoming,
          id: exact.id,
          contentVersion: exact.contentVersion ?? 1,
          ...(exact.derivedFrom ? { derivedFrom: exact.derivedFrom } : {}),
          ...(exact.noteSource && !incoming.noteSource ? { noteSource: cloneValue(exact.noteSource) } : {}),
          ...(exact.sourceVideoId && !incoming.sourceVideoId ? { sourceVideoId: exact.sourceVideoId } : {}),
          ...(exact.verification && !incoming.verification ? { verification: cloneValue(exact.verification) } : {}),
          archived: undefined,
        })
      } else if (isLightQuestionRevision(exact, incoming)) {
        usedIds.add(exact.id)
        nextQuestions.push({
          ...incoming,
          id: exact.id,
          contentVersion: (exact.contentVersion ?? 1) + 1,
          ...(exact.derivedFrom ? { derivedFrom: exact.derivedFrom } : {}),
          archived: undefined,
        })
      } else {
        const newId = freshQuestionId(undefined, usedIds)
        nextQuestions.push({
          ...incoming,
          id: newId,
          contentVersion: 1,
          derivedFrom: exact.id,
          archived: undefined,
        })
      }
      continue
    }

    const newId = freshQuestionId(incoming.id && !prevByUniqueId.has(incoming.id) ? incoming.id : undefined, usedIds)
    nextQuestions.push({
      ...incoming,
      id: newId,
      contentVersion: 1,
      archived: undefined,
    })
  }

  // Archive any previous questions that were removed or semantically replaced with a new ID.
  const activeIds = new Set(nextQuestions.map((q) => q.id))
  const archivedMap = new Map<string, ParsedQuestion>()
  for (const oldArchived of previous.archivedQuestions ?? []) {
    if (!activeIds.has(oldArchived.id)) {
      archivedMap.set(oldArchived.id, { ...cloneValue(oldArchived), archived: true, enabled: false })
    }
  }
  for (const prevQ of prevQuestions) {
    if (!activeIds.has(prevQ.id)) {
      archivedMap.set(prevQ.id, { ...cloneValue(prevQ), archived: true, enabled: false })
    }
  }
  const archivedQuestions = [...archivedMap.values()]

  const prevVersion = previous.bankVersion ?? 1
  const snapshot: StudySetRevisionEntry = {
    version: prevVersion,
    updatedAt: previous.updatedAt,
    title: previous.title,
    ...(previous.lastRevisionSummary ? { summary: previous.lastRevisionSummary } : {}),
    questions: cloneValue(prevQuestions),
    ...(previous.knowledge?.length ? { knowledge: cloneValue(previous.knowledge) } : {}),
  }
  const revisionHistory = [...(previous.revisionHistory ?? []), snapshot].slice(-MAX_REVISION_HISTORY)

  const appliedRevisionJobs = opts.jobId
    ? [...new Set([...(previous.appliedRevisionJobs ?? []), opts.jobId])].slice(-20)
    : previous.appliedRevisionJobs

  return {
    ...cloneValue(previous),
    title: opts.title?.trim() || previous.title,
    bankVersion: prevVersion + 1,
    ...(opts.revisionSummary ? { lastRevisionSummary: opts.revisionSummary } : {}),
    ...(appliedRevisionJobs?.length ? { appliedRevisionJobs } : {}),
    revisionHistory,
    questions: nextQuestions,
    ...(archivedQuestions.length ? { archivedQuestions } : { archivedQuestions: undefined }),
    ...(opts.knowledge !== undefined ? { knowledge: opts.knowledge.length ? opts.knowledge : undefined } : {}),
    ...(opts.importWarnings !== undefined ? { importWarnings: opts.importWarnings.length ? opts.importWarnings : undefined } : {}),
    ...(opts.unassignedFigureAssetIds !== undefined ? { unassignedFigureAssetIds: opts.unassignedFigureAssetIds.length ? opts.unassignedFigureAssetIds : undefined } : {}),
    updatedAt: now,
  }
}

/**
 * Rolls back a StudySet to an earlier snapshot version by creating a new monotonic `bankVersion`.
 */
export function rollbackStudySetSnapshot(current: StudySet, targetVersion: number, now = Date.now()): StudySet {
  const entry = (current.revisionHistory ?? []).find((item) => item.version === targetVersion)
  if (!entry) throw new Error(`找不到历史版本 v${targetVersion}。`)
  const currentVersion = current.bankVersion ?? 1
  const nextVersion = currentVersion + 1

  const restoredQuestions = cloneValue(entry.questions).map((q) => ({ ...q, archived: undefined }))
  const activeIds = new Set(restoredQuestions.map((q) => q.id))

  const archivedMap = new Map<string, ParsedQuestion>()
  for (const oldArchived of current.archivedQuestions ?? []) {
    if (!activeIds.has(oldArchived.id)) {
      archivedMap.set(oldArchived.id, { ...cloneValue(oldArchived), archived: true, enabled: false })
    }
  }
  for (const currQ of current.questions ?? []) {
    if (!activeIds.has(currQ.id)) {
      archivedMap.set(currQ.id, { ...cloneValue(currQ), archived: true, enabled: false })
    }
  }
  const archivedQuestions = [...archivedMap.values()]

  const currentSnapshot: StudySetRevisionEntry = {
    version: currentVersion,
    updatedAt: current.updatedAt,
    title: current.title,
    ...(current.lastRevisionSummary ? { summary: current.lastRevisionSummary } : {}),
    questions: cloneValue(current.questions),
    ...(current.knowledge?.length ? { knowledge: cloneValue(current.knowledge) } : {}),
  }
  const revisionHistory = [...(current.revisionHistory ?? []), currentSnapshot].slice(-MAX_REVISION_HISTORY)

  return {
    ...cloneValue(current),
    title: entry.title || current.title,
    bankVersion: nextVersion,
    lastRevisionSummary: `已回退至 v${targetVersion}（生成 v${nextVersion}）`,
    revisionHistory,
    questions: restoredQuestions,
    ...(archivedQuestions.length ? { archivedQuestions } : { archivedQuestions: undefined }),
    knowledge: entry.knowledge?.length ? cloneValue(entry.knowledge) : undefined,
    updatedAt: now,
  }
}
