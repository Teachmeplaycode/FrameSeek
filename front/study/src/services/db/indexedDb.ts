import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { studyStorageKey } from '../studyIdentity'
import { followUp, type ReviewEvent } from '../learning/followUp'
import { assetSize, packAssets, unpackAsset, writeAssetBatch, type StoredAsset } from './storedAsset'
import type { Attempt, GradedQuestion, GradeStatus, ParsedQuestion, KnowledgeStat, LearningEvent, MasterySnapshot, MistakeEntry, QuestionReviewStat, StudyAsset, StudySet } from '../../types'
import { isManualAssessment, isUnansweredResult, summarizeScore } from '../grading/grader'
import { isAnswerUnverified } from '../questions/verificationState'
import { applyResults, isAttachedVariant, mistakeId } from '../mistakes/mistakeBook'
import { questionFigureIds } from '../questions/questionFigureFields'
import { restoreQuestionType } from '../questions/questionTypes'
import { restoreLegacyWriting } from '../questions/legacyWriting'
import { applyDocxChoiceSnapshot, applyDocxFigureSnapshot, applyDocxSectionSnapshot, applyOrganizationExplanations, applyOrganizationSnapshot } from './organizationSnapshot'

const DEFERRED_BY_USER = '保留为待复习'

function updateReviewStat(stat: QuestionReviewStat, previous: GradeStatus, result: GradedQuestion) {
  const { status, score } = result
  stat.correctCount += Number(status === 'correct') - Number(previous === 'correct')
  stat.wrongCount += Number(status === 'wrong') - Number(previous === 'wrong')
  stat.reviewCount += Number(status === 'review' || status === 'partial') - Number(previous === 'review' || previous === 'partial')
  stat.correctStreak = status === 'correct' ? Math.max(1, stat.correctStreak) : 0
  stat.lastStatus = status
  stat.lastScore = score
  stat.deferred = status === 'review' && result.detail === DEFERRED_BY_USER ? true : undefined
  stat.updatedAt = Date.now()
}

export async function reviseAttemptAssessment(attemptId: string, questionId: string, status: 'correct' | 'review' | 'wrong'): Promise<void> {
  const db = await getDb()
  const tx = db.transaction(['attempts', 'reviewStats'], 'readwrite')
  const attempt = await tx.objectStore('attempts').get(attemptId)
  const result = attempt?.results.find((item) => item.question.id === questionId)
  if (!attempt || !result) return
  const wasSkipped = isUnansweredResult(result) || isAnswerUnverified(result.question)
  const previousStatus = result.status
  result.status = status
  result.score = status === 'correct' ? 1 : 0
  result.detail = status === 'correct' ? '已自评为掌握' : status === 'wrong' ? '已自评为未掌握' : DEFERRED_BY_USER
  attempt.score = summarizeScore(attempt.results)
  await tx.objectStore('attempts').put(cloneForDb(attempt))
  const statId = createReviewStatId(attempt.studySetId, questionId)
  const stat = await tx.objectStore('reviewStats').get(statId)
  if (stat?.lastAttemptAt === attempt.createdAt) {
    updateReviewStat(stat, previousStatus, result)
    await tx.objectStore('reviewStats').put(stat)
  } else if (wasSkipped && (!stat || stat.lastAttemptAt < attempt.createdAt)) {
    const isCorrect = status === 'correct'
    const isReview = status === 'review'
    const isWrong = status === 'wrong'
    const next: QuestionReviewStat = {
      ...(stat?.followUp && { followUp: stat.followUp }),
      id: statId,
      studySetId: attempt.studySetId,
      questionId,
      attempts: (stat?.attempts ?? 0) + 1,
      correctCount: (stat?.correctCount ?? 0) + (isCorrect ? 1 : 0),
      reviewCount: (stat?.reviewCount ?? 0) + (isReview ? 1 : 0),
      wrongCount: (stat?.wrongCount ?? 0) + (isWrong ? 1 : 0),
      correctStreak: isCorrect ? (stat?.correctStreak ?? 0) + 1 : 0,
      lastStatus: status,
      lastScore: result.score,
      ...(isReview ? { deferred: true } : {}),
      lastAttemptAt: attempt.createdAt,
      updatedAt: Date.now(),
    }
    await tx.objectStore('reviewStats').put(next)
  }
  await tx.done
}

/** Merge new language grades into the saved round without replacing a later self-assessment. */
export async function reviseAttemptLanguageReviews(attempt: Attempt): Promise<void> {
  const candidates = new Map(attempt.results.filter((result) => result.languageReview).map((result) => [result.question.id, result]))
  if (!candidates.size) return
  const db = await getDb()
  const tx = db.transaction(['attempts', 'reviewStats', 'mistakes', 'studySets'], 'readwrite')
  const attempts = tx.objectStore('attempts')
  const stats = tx.objectStore('reviewStats')
  const mistakes = tx.objectStore('mistakes')
  try {
    const saved = await attempts.get(attempt.id)
    if (!saved || saved.studySetId !== attempt.studySetId || saved.createdAt !== attempt.createdAt) {
      await tx.done
      return
    }
    const sourceFile = (await tx.objectStore('studySets').get(saved.studySetId))?.sourceFile
    let history: Attempt[] | undefined
    let changed = false
    for (const pending of saved.results) {
      const question = restoreLegacyWriting(pending.question, sourceFile)
      const repairedWriting = question !== pending.question
      if ((pending.languageReview && !repairedWriting) || pending.codeReview || isManualAssessment(pending)) continue
      const grade = candidates.get(pending.question.id)
      if (!grade?.languageReview || grade.question.type !== question.type ||
        grade.question.stem !== question.stem || grade.question.passage !== question.passage ||
        grade.question.answer !== question.answer || grade.question.answerLanguage !== question.answerLanguage ||
        JSON.stringify(grade.userAnswer) !== JSON.stringify(pending.userAnswer)) continue

      const previousStatus = pending.status
      const previousScore = pending.score
      pending.question = question
      pending.languageReview = grade.languageReview
      pending.aiFeedbackOnly = grade.aiFeedbackOnly
      pending.expectedAnswer = grade.expectedAnswer
      const scoreFloor = pending.correction?.previousScore
      if (scoreFloor !== undefined && grade.score + 1e-9 < scoreFloor) {
        pending.score = scoreFloor
        pending.status = pending.correction?.previousStatus ?? previousStatus
        pending.detail = grade.detail.includes('不扣分') ? grade.detail : `${grade.detail}（已保留更正前成绩）`
        pending.correction = { ...pending.correction!, scoreProtected: true }
      } else {
        pending.score = grade.score
        pending.status = grade.status
        pending.detail = grade.detail
      }
      if (grade.hintsUsed !== undefined) pending.hintsUsed = grade.hintsUsed
      changed = true

      if (pending.status === previousStatus && pending.score === previousScore) continue
      const stat = await stats.get(createReviewStatId(saved.studySetId, pending.question.id))
      if (stat?.lastAttemptAt === saved.createdAt) {
        updateReviewStat(stat, previousStatus, pending)
        await stats.put(stat)
        const mistake = await mistakes.get(mistakeId(saved.studySetId, pending.question.id))
        if ((mistake?.resolvedAt ?? 0) <= saved.createdAt) {
          if (repairedWriting && (previousStatus === 'wrong' || previousStatus === 'partial')) {
            if (!mistake) continue
            if (pending.status === 'wrong' || pending.status === 'partial') {
              await mistakes.put({ ...mistake, lastStatus: pending.status, lastScore: pending.score })
              continue
            }
            history ??= (await attempts.index('studySetId').getAll(saved.studySetId)).sort((a, b) => a.createdAt - b.createdAt)
            const rebuilt = replayMistake(history, saved, pending.question.id)
            if (rebuilt) await mistakes.put({ ...rebuilt, reason: mistake.reason, note: mistake.note })
            else if (mistake.reason || mistake.note.trim()) {
              await mistakes.put({ ...mistake, wrongCount: 0, lastStatus: pending.status, lastScore: pending.score, resolved: true, resolvedAt: saved.createdAt })
            } else await mistakes.delete(mistake.id)
          } else {
            const { changed } = applyResults(mistake ? [mistake] : [], [pending], saved.studySetId, saved.createdAt)
            await Promise.all(changed.map((entry) => mistakes.put(cloneForDb(entry))))
          }
        }
      }
      if (isAttachedVariant(pending.question) && pending.question.derivedFrom) {
        const parentId = pending.question.derivedFrom
        const parentKey = mistakeId(saved.studySetId, parentId)
        const existingParent = await mistakes.get(parentKey)
        if ((existingParent?.resolvedAt ?? 0) <= saved.createdAt) {
          history ??= (await attempts.index('studySetId').getAll(saved.studySetId)).sort((a, b) => a.createdAt - b.createdAt)
          const rebuiltParent = replayMistake(history, saved, parentId)
          if (rebuiltParent) {
            await mistakes.put(cloneForDb({
              ...rebuiltParent,
              reason: existingParent?.reason ?? rebuiltParent.reason,
              note: existingParent?.note ?? rebuiltParent.note,
            }))
          }
        }
      }
    }
    if (changed) {
      const nextScore = summarizeScore(saved.results)
      saved.score = saved.results.some((item) => item.correction) ? Math.max(saved.score, nextScore) : nextScore
      await attempts.put(cloneForDb(saved))
    }
    await tx.done
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted or closed. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

function replayMistake(history: Attempt[], repaired: Attempt, questionId: string): MistakeEntry | undefined {
  let entry: MistakeEntry | undefined
  for (const attempt of history) {
    const source = attempt.id === repaired.id ? repaired : attempt
    const relevant = source.results.filter(
      (item) => item.question.id === questionId || (isAttachedVariant(item.question) && item.question.derivedFrom === questionId),
    )
    if (relevant.length) {
      const { changed } = applyResults(entry ? [entry] : [], relevant, repaired.studySetId, source.createdAt)
      const updatedParent = changed.find((item) => item.questionId === questionId)
      if (updatedParent) entry = updatedParent
    }
  }
  return entry
}

export async function applyManualAnswerCorrection(
  studySetId: string,
  questionId: string,
  newAnswer: string,
  newExplanation?: string,
  currentAttemptId?: string,
): Promise<{
  studySet: StudySet
  updatedQuestion: ParsedQuestion
  updatedAttempt?: Attempt
  regradedAttempts: { attemptId: string; status: GradeStatus; score: number; scoreProtected?: boolean }[]
  answerCorrected: boolean
}> {
  const trimmedAnswer = newAnswer.trim()
  if (!trimmedAnswer) throw new Error('更正后的参考答案不能为空。')
  const [{ regradeWithScoreProtection }, { resolveBlankAnswers }] = await Promise.all([
    import('../questions/answerCorrection'),
    import('../questions/blankAnswers'),
  ])
  const now = Date.now()
  const db = await getDb()
  const tx = db.transaction(['studySets', 'attempts', 'reviewStats', 'mistakes'], 'readwrite')
  const setsStore = tx.objectStore('studySets')
  const attemptsStore = tx.objectStore('attempts')
  const statsStore = tx.objectStore('reviewStats')
  const mistakesStore = tx.objectStore('mistakes')
  try {
    const savedSet = await setsStore.get(studySetId)
    if (!savedSet) throw new Error('找不到对应题库。')
    const target = savedSet.questions.find((q) => q.id === questionId)
    if (!target) throw new Error('找不到要更正的题目。')

    const nextContentVersion = (target.contentVersion ?? 1) + 1
    const answerChanged = target.answer.trim() !== trimmedAnswer
    target.answer = trimmedAnswer
    if (answerChanged) {
      const hasStructuredLanguageBlanks = (target.type === 'passage_cloze' && !target.options?.length)
        || (target.type === 'vocabulary' && Boolean(target.blankAnswers?.length))
      if (target.type === 'blank' || hasStructuredLanguageBlanks) {
        const rebuiltGroups = resolveBlankAnswers({
          ...target,
          type: 'blank',
          answer: trimmedAnswer,
          blankAnswers: undefined,
        })
        if (rebuiltGroups.length) target.blankAnswers = rebuiltGroups
        else delete target.blankAnswers
      } else if (target.blankAnswers) {
        delete target.blankAnswers
      }
    }
    if (newExplanation !== undefined) {
      const cleaned = newExplanation.trim()
      if (cleaned) {
        target.explanation = cleaned
        target.explanationEdited = true
      } else {
        delete target.explanation
        delete target.explanationEdited
      }
      delete target.explanationSource
      delete target.explanationTask
      delete target.originalExplanation
    }
    target.contentVersion = nextContentVersion
    target.manualOverride = {
      answer: trimmedAnswer,
      contentVersion: nextContentVersion,
      confirmedAt: now,
      ...(newExplanation?.trim() ? { explanation: newExplanation.trim() } : {}),
    }
    target.answerNeedsReview = undefined
    target.answerSource = 'source'
    target.verification = {
      ...(target.verification ?? { status: 'verified' }),
      status: 'verified',
      manuallyConfirmed: true,
      issues: [],
    }
    savedSet.updatedAt = now
    if (savedSet.bankSync) savedSet.bankSync = { ...savedSet.bankSync, pending: true }
    await setsStore.put(cloneForDb(savedSet))

    const allAttempts = (await attemptsStore.index('studySetId').getAll(studySetId)).sort((a, b) => a.createdAt - b.createdAt)
    let updatedCurrentAttempt: Attempt | undefined
    let latestAction: 'none' | 'recompute' | 'mark_corrected_review' = 'none'
    let latestAffectedAttempt: Attempt | undefined
    let latestResult: GradedQuestion | undefined
    const regradedAttempts: { attemptId: string; status: GradeStatus; score: number; scoreProtected?: boolean }[] = []

    for (const attempt of allAttempts) {
      const idx = attempt.results.findIndex((item) => item.question.id === questionId)
      if (idx < 0) continue
      const before = attempt.results[idx]
      const { result: nextResult, mistakeAction } = regradeWithScoreProtection(before, target, now)
      attempt.results[idx] = nextResult
      attempt.score = Math.max(attempt.score, summarizeScore(attempt.results))
      await attemptsStore.put(cloneForDb(attempt))
      if (!isUnansweredResult(nextResult) && !isAnswerUnverified(nextResult.question)) {
        regradedAttempts.push({
          attemptId: attempt.id,
          status: nextResult.status,
          score: nextResult.score,
          ...(nextResult.correction?.scoreProtected ? { scoreProtected: true } : {}),
        })
      }
      if (currentAttemptId && attempt.id === currentAttemptId) updatedCurrentAttempt = cloneForDb(attempt)
      latestAffectedAttempt = attempt
      latestResult = nextResult
      if (mistakeAction !== 'none') latestAction = mistakeAction
    }

    if (latestAffectedAttempt && latestResult) {
      const statId = createReviewStatId(studySetId, questionId)
      const existingStat = await statsStore.get(statId)
      let attemptsCount = 0
      let correctCount = 0
      let reviewCount = 0
      let wrongCount = 0
      let correctStreak = 0
      let lastStatus: GradeStatus = latestResult.status
      let lastScore = latestResult.score
      let lastAttemptAt = latestAffectedAttempt.createdAt
      let deferred: true | undefined
      for (const attempt of allAttempts) {
        const res = attempt.results.find((item) => item.question.id === questionId)
        if (!res || isUnansweredResult(res) || isAnswerUnverified(res.question)) continue
        attemptsCount += 1
        if (res.status === 'correct') {
          correctCount += 1
          correctStreak += 1
        } else if (res.status === 'wrong') {
          wrongCount += 1
          correctStreak = 0
        } else {
          reviewCount += 1
          correctStreak = 0
        }
        lastStatus = res.status
        lastScore = res.score
        lastAttemptAt = attempt.createdAt
        deferred = res.status === 'review' && res.detail === DEFERRED_BY_USER ? true : undefined
      }
      if (attemptsCount > 0) {
        const rebuiltStat: QuestionReviewStat = {
          ...(existingStat?.followUp ? { followUp: existingStat.followUp } : {}),
          id: statId,
          studySetId,
          questionId,
          attempts: attemptsCount,
          correctCount,
          reviewCount,
          wrongCount,
          correctStreak,
          lastStatus,
          lastScore,
          ...(deferred ? { deferred: true } : {}),
          lastAttemptAt,
          updatedAt: now,
        }
        await statsStore.put(rebuiltStat)
      }
      const mId = mistakeId(studySetId, questionId)
      const existingMistake = await mistakesStore.get(mId)
      if (latestAction === 'recompute') {
        const rebuilt = replayMistake(allAttempts, latestAffectedAttempt, questionId)
        if (rebuilt) {
          await mistakesStore.put(cloneForDb({
            ...rebuilt,
            reason: existingMistake?.reason ?? rebuilt.reason,
            note: existingMistake?.note ?? rebuilt.note,
            ...(rebuilt.variantAttempts ? {} : existingMistake?.variantAttempts ? { variantAttempts: existingMistake.variantAttempts } : {}),
            ...(rebuilt.variantPassed ? {} : existingMistake?.variantPassed ? { variantPassed: existingMistake.variantPassed } : {}),
            ...(rebuilt.lastVariantAt ? {} : existingMistake?.lastVariantAt ? { lastVariantAt: existingMistake.lastVariantAt } : {}),
          }))
        } else if (existingMistake) {
          if (existingMistake.reason || existingMistake.note.trim()) {
            await mistakesStore.put(cloneForDb({
              ...existingMistake,
              wrongCount: 0,
              lastStatus: latestResult.status,
              lastScore: latestResult.score,
              resolved: true,
              resolvedAt: now,
              answerCorrected: false,
            }))
          } else {
            await mistakesStore.delete(mId)
          }
        }
      } else if (latestAction === 'mark_corrected_review') {
        // Score-protected: recompute historical wrong counts first so upgraded earlier attempts
        // are not left stale, then surface in mistakes/review with answerCorrected marker.
        const rebuilt = replayMistake(allAttempts, latestAffectedAttempt, questionId)
        const baseMarker: MistakeEntry = rebuilt
          ? {
            ...rebuilt,
            reason: existingMistake?.reason ?? rebuilt.reason,
            note: existingMistake?.note ?? rebuilt.note,
            ...(rebuilt.variantAttempts ? {} : existingMistake?.variantAttempts ? { variantAttempts: existingMistake.variantAttempts } : {}),
            ...(rebuilt.variantPassed ? {} : existingMistake?.variantPassed ? { variantPassed: existingMistake.variantPassed } : {}),
            ...(rebuilt.lastVariantAt ? {} : existingMistake?.lastVariantAt ? { lastVariantAt: existingMistake.lastVariantAt } : {}),
          }
          : existingMistake
            ? { ...existingMistake, wrongCount: 0, lastStatus: latestResult.status, lastScore: latestResult.score }
            : {
              id: mId,
              studySetId,
              questionId,
              wrongCount: 0,
              firstWrongAt: now,
              lastWrongAt: now,
              lastAnswer: latestResult.userAnswer,
              lastStatus: latestResult.status,
              lastScore: latestResult.score,
              note: '',
              correctStreak: 0,
              resolved: false,
            }
        await mistakesStore.put(cloneForDb({
          ...baseMarker,
          resolved: false,
          resolvedAt: undefined,
          answerCorrected: true,
        }))
      }

      if (isAttachedVariant(target) && target.derivedFrom && latestAction === 'recompute') {
        const parentId = target.derivedFrom
        const parentMistakeId = mistakeId(studySetId, parentId)
        const existingParentMistake = await mistakesStore.get(parentMistakeId)
        const rebuiltParent = replayMistake(allAttempts, latestAffectedAttempt, parentId)
        if (rebuiltParent) {
          await mistakesStore.put(cloneForDb({
            ...rebuiltParent,
            reason: existingParentMistake?.reason ?? rebuiltParent.reason,
            note: existingParentMistake?.note ?? rebuiltParent.note,
          }))
        } else if (existingParentMistake) {
          if (existingParentMistake.reason || existingParentMistake.note.trim()) {
            await mistakesStore.put(cloneForDb({
              ...existingParentMistake,
              wrongCount: 0,
              resolved: true,
              resolvedAt: now,
              answerCorrected: false,
            }))
          } else {
            await mistakesStore.delete(parentMistakeId)
          }
        }
      }
    }

    await tx.done
    return {
      studySet: cloneForDb(savedSet),
      updatedQuestion: cloneForDb(target),
      ...(updatedCurrentAttempt ? { updatedAttempt: updatedCurrentAttempt } : {}),
      regradedAttempts,
      answerCorrected: latestAction === 'mark_corrected_review',
    }
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted or closed. */ }
    await tx.done.catch(() => {})
    throw error
  }
}

type ReviewDb = DBSchema & {
  studySets: {
    key: string
    value: StudySet
    indexes: {
      updatedAt: number
    }
  }
  attempts: {
    key: string
    value: Attempt
    indexes: {
      studySetId: string
      createdAt: number
    }
  }
  reviewStats: {
    key: string
    value: QuestionReviewStat
    indexes: {
      studySetId: string
      updatedAt: number
    }
  }
  assets: {
    key: string
    value: StoredAsset
    indexes: {
      studySetId: string
    }
  }
  knowledgeStats: {
    key: string
    value: KnowledgeStat
    indexes: {
      studySetId: string
    }
  }
  mistakes: {
    key: string
    value: MistakeEntry
    indexes: {
      studySetId: string
    }
  }
  snapshots: {
    key: string
    value: MasterySnapshot
    indexes: {
      studySetId: string
    }
  }
  learningEvents: {
    key: string
    value: LearningEvent
    indexes: {
      studySetId: string
      synced: number
    }
  }
}

let dbPromise: Promise<IDBPDatabase<ReviewDb>> | null = null
const studySetRecordStores = ['attempts', 'reviewStats', 'assets', 'knowledgeStats', 'mistakes', 'snapshots', 'learningEvents'] as const

// Starting practice saves even an unchanged bank. Its save time and a completed
// upload can change while the user waits for AI. Check the revision separately.
export function assertStudySetUnchanged(saved: StudySet | undefined, expected: StudySet) {
  const content = (bank: StudySet) => JSON.stringify({ ...bank, updatedAt: 0, bankSync: undefined })
  if (!saved || content(saved) !== content(expected)) {
    throw new Error('此题库在其他窗口有变动，请刷新后重新打开。')
  }
}

export async function saveStudySet(studySet: StudySet, expected?: StudySet): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('studySets', 'readwrite')
  const saved = await tx.store.get(studySet.id)
  const next = cloneForDb(studySet)
  if (expected) assertStudySetUnchanged(saved, expected)
  if (saved && (saved.bankVersion ?? 1) > (next.bankVersion ?? 1)) {
    await tx.done
    throw new Error('此题库已更新到新版本，请重新打开最新版本后再保存。')
  }
  if (saved?.bankSync?.revision !== next.bankSync?.revision) {
    await tx.done
    throw new Error('此题库在其他窗口有变动，请刷新后重新打开。')
  }
  if (saved?.bankSync) {
    // "保存并练习" also saves an unchanged bank. Starting practice must not
    // create a new revision on every device or conflict with a real edit.
    const edited = next.updatedAt !== saved.updatedAt && (next.title !== saved.title ||
      (next.group ?? '') !== (saved.group ?? '') ||
      JSON.stringify(next.questions) !== JSON.stringify(saved.questions) ||
      JSON.stringify(next.knowledge) !== JSON.stringify(saved.knowledge))
    next.bankSync = { ...saved.bankSync, pending: saved.bankSync.pending || edited }
  }
  if (saved?.docxFigureRecovery && !next.docxFigureRecovery) applyDocxFigureSnapshot(next, saved)
  if (saved?.docxSectionsRecovered && !next.docxSectionsRecovered) applyDocxSectionSnapshot(next, saved)
  if (saved?.docxChoicesRecovered && !next.docxChoicesRecovered) applyDocxChoiceSnapshot(next, saved)
  if (saved?.aiOrganization) {
    if (saved.aiOrganization.status === 'complete' &&
      (saved.aiOrganization.requestId !== studySet.aiOrganization?.requestId || studySet.aiOrganization?.status !== 'complete')) {
      applyOrganizationSnapshot(next, saved)
    } else {
      if (saved.aiOrganization.explanationsMerged && !next.aiOrganization?.explanationsMerged) {
        applyOrganizationExplanations(next, saved)
      }
    }
    next.aiOrganization = saved.aiOrganization
  }
  if (saved?.aiSupplemented !== undefined && !next.aiSupplemented) {
    applyOrganizationSnapshot(next, saved)
    next.aiSupplemented = saved.aiSupplemented
  }
  await tx.store.put(next)
  await tx.done
}

export async function getStoredStudySet(id: string): Promise<StudySet | undefined> {
  return (await getDb()).get('studySets', id)
}

export async function updateOrganizingStudySet(
  id: string,
  requestId: string,
  update: (set: StudySet) => void,
  assets: StudyAsset[] = [],
): Promise<StudySet | undefined> {
  return updateStudySetWithAssets(id, (set) => {
    const organization = set.aiOrganization
    if (organization?.requestId !== requestId || !['queued', 'processing'].includes(organization.status)) return false
    update(set)
    return true
  }, assets)
}

export async function updateBankSupplement(
  id: string,
  update: (set: StudySet) => void,
  explicit = false,
): Promise<StudySet | undefined> {
  return updateStudySetWithAssets(id, (set) => {
    if ((!explicit && set.aiReviewDisabled) || set.aiOrganization?.status === 'queued' ||
      set.aiOrganization?.status === 'processing') return false
    update(set)
    return true
  }, [], true)
}

export async function updateCompletedOrganization(
  id: string,
  requestId: string,
  jobId: string,
  update: (set: StudySet) => void,
): Promise<StudySet | undefined> {
  return updateStudySetWithAssets(id, (set) => {
    const organization = set.aiOrganization
    if (organization?.status !== 'complete' || organization.requestId !== requestId ||
      organization.jobId !== jobId || organization.explanationsMerged) return false
    update(set)
    organization.explanationsMerged = true
    return true
  }, [], true)
}

export async function updateDocxFigureLayout(
  id: string,
  update: (set: StudySet) => void,
  assets: StudyAsset[],
): Promise<StudySet | undefined> {
  return updateStudySetWithAssets(id, (set) => {
    if (set.docxFigureRecovery) return false
    update(set)
    return true
  }, assets, true)
}

export async function updateDocxQuestionLayout(
  id: string,
  sourceAssetId: string,
  update: (set: StudySet) => void,
): Promise<StudySet | undefined> {
  return updateStudySetWithAssets(id, (set) => {
    if (set.sourceAssetId !== sourceAssetId || (set.docxSectionsRecovered && set.docxChoicesRecovered)) return false
    update(set)
    set.docxSectionsRecovered = true
    set.docxChoicesRecovered = true
    return true
  }, [], true)
}

/** Re-read the bank and its immutable DOCX in one transaction. Only stage images for accepted rows. */
export async function updateSourceBank(
  source: StudyAsset,
  signal: AbortSignal,
  update: (set: StudySet) => StudyAsset[] | undefined,
  candidates: readonly StudyAsset[] = [],
) {
  const staged: StudyAsset[] = []
  return updateStudySetWithAssets(source.studySetId, set => {
    if (signal.aborted || set.sourceAssetId !== source.id) return false
    const assets = update(set)
    if (!assets || assets.some(a => a.studySetId !== set.id || a.id === source.id)) return false
    staged.push(...assets)
    set.updatedAt = Date.now()
    return true
  }, staged, false, { source, signal }, candidates)
}

/** Compare the exact question and its immutable source before writing a single local repair. */
export async function updateSourceQuestion(
  source: StudyAsset,
  before: ParsedQuestion,
  after: ParsedQuestion,
  assets: StudyAsset[],
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateStudySetWithAssets(source.studySetId, set => {
    const index = set.questions.findIndex(row => row.id === before.id)
    if (!isCurrent() || signal.aborted || set.sourceAssetId !== source.id || index === -1 ||
      before.id !== after.id || JSON.stringify(set.questions[index]) !== JSON.stringify(before) ||
      assets.some(a => a.studySetId !== set.id || a.id === source.id)) return false
    set.questions[index] = after
    const available = new Set([...(set.unassignedFigureAssetIds ?? []), ...questionFigureIds(before)])
    for (const q of set.questions) for (const id of questionFigureIds(q)) available.delete(id)
    set.unassignedFigureAssetIds = available.size ? [...available] : undefined
    set.updatedAt = Date.now()
    return true
  }, assets, false, { source, signal })
}

async function updateStudySetWithAssets(
  id: string,
  update: (set: StudySet) => boolean,
  assets: StudyAsset[],
  returnExisting = false,
  guard?: { source: StudyAsset; signal: AbortSignal },
  candidates: readonly StudyAsset[] = assets,
): Promise<StudySet | undefined> {
  const db = await getDb()
  const ready = new Map((await packAssets(candidates)).map(asset => [asset.id, asset]))
  const tx = db.transaction(['studySets', 'assets'], 'readwrite')
  const sets = tx.objectStore('studySets')
  const abort = () => { try { tx.abort() } catch { /* Commit already completed. */ } }
  guard?.signal.addEventListener('abort', abort, { once: true })
  try {
    const set = await sets.get(id)
    if (guard) {
      const file = await tx.objectStore('assets').get(guard.source.id)
      if (!file || file.studySetId !== id || file.createdAt !== guard.source.createdAt ||
        assetSize(file) !== guard.source.blob.size || guard.signal.aborted) {
        await tx.done
        return
      }
    }
    if (!set || !update(set)) {
      await tx.done
      return returnExisting ? set : undefined
    }
    if (set.bankSync) set.bankSync.pending = true
    await sets.put(cloneForDb(set))
    const store = tx.objectStore('assets')
    for (const asset of assets) {
      const file = ready.get(asset.id) ?? asset
      await (guard ? store.add(file) : store.put(file))
    }
    await tx.done
    return set
  } catch (error) {
    try { tx.abort() } catch { /* Already aborted or closed. */ }
    await tx.done.catch(() => {})
    throw error
  } finally {
    guard?.signal.removeEventListener('abort', abort)
  }
}

export async function retryOrganizingStudySet(
  id: string, failedRequestId: string, newRequestId: string,
): Promise<StudySet | undefined> {
  const db = await getDb()
  const tx = db.transaction('studySets', 'readwrite')
  const set = await tx.store.get(id)
  const failed = set?.aiOrganization
  if (!set?.sourceAssetId || (failed?.status !== 'failed' && !failed?.resumeFromFile) || failed.requestId !== failedRequestId) {
    await tx.done
    return
  }

  set.aiOrganization = failed.retrySameRequest || failed.resumeFromFile
    ? {
      status: 'queued', requestId: failed.requestId, jobId: failed.jobId, resumeFromFile: failed.resumeFromFile,
      completedBatches: failed.completedBatches, totalBatches: failed.totalBatches,
    }
    : { status: 'queued', requestId: newRequestId }
  await tx.store.put(cloneForDb(set))
  await tx.done
  return set
}

type CheckReplacement = (current: StudySet | undefined) => void

export async function saveImportedStudySet(
  studySet: StudySet, assets: readonly StudyAsset[], signal?: AbortSignal, checkReplacement?: CheckReplacement,
): Promise<void> {
  if (assets.some((asset) => asset.studySetId !== studySet.id)) throw new Error('导入图片所属的题库不一致')
  await commitAssets(assets, { set: cloneForDb(studySet), signal, checkReplacement })
}

async function commitAssets(
  assets: readonly StudyAsset[], bank?: { set: StudySet; signal?: AbortSignal; checkReplacement?: CheckReplacement },
) {
  const db = await getDb()
  const signal = bank?.signal
  await writeAssetBatch(assets, async files => {
    const tx = db.transaction(bank ? ['studySets', 'assets'] : ['assets'], 'readwrite')
    const abort = () => { try { tx.abort() } catch { /* Already committed or aborted. */ } }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (bank) {
        const sets = tx.objectStore('studySets')
        // A failed File write may have been followed by a concurrent edit before the bytes were ready.
        if (bank.checkReplacement) bank.checkReplacement(await sets.get(bank.set.id))
        await (bank.checkReplacement ? sets.put(bank.set) : sets.add(bank.set))
      }
      // WebKit may never finish aborting a rejected Blob while an earlier request is pending.
      // Issue writes in order so the rollback cannot block the replacement transaction.
      const store = tx.objectStore('assets')
      for (const file of files) await (bank ? store.add(file) : store.put(file))
      await tx.done
    } catch (error) {
      abort()
      await tx.done.catch(() => {})
      throw error
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }, signal)
}

export async function listStudySets(): Promise<StudySet[]> {
  const db = await getDb()
  const sets = await db.getAllFromIndex('studySets', 'updatedAt')
  return sets.map((set) => ({ ...set, questions: set.questions.map(restoreQuestionType) })).sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function deleteStudySet(studySetId: string): Promise<void> {
  const db = await getDb()
  const tx = db.transaction(['studySets', ...studySetRecordStores], 'readwrite')
  await Promise.all([
    tx.done,
    tx.objectStore('studySets').delete(studySetId),
    ...studySetRecordStores.map(async (name) => {
      const store = tx.objectStore(name)
      const keys = await store.index('studySetId').getAllKeys(studySetId)
      await Promise.all(keys.map((key) => store.delete(key)))
    }),
  ])
}

export async function saveAttempt(attempt: Attempt): Promise<void> {
  const db = await getDb()
  await db.put('attempts', cloneForDb(attempt))
}

export async function recordReviewStats(
  studySetId: string,
  results: GradedQuestion[],
  attemptedAt = Date.now(),
): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('reviewStats', 'readwrite')
  const store = tx.objectStore('reviewStats')

  for (const result of results) {
    if (isUnansweredResult(result) || isAnswerUnverified(result.question)) continue
    const id = createReviewStatId(studySetId, result.question.id)
    const previous = await store.get(id)
    const isCorrect = result.status === 'correct'
    const isReview = result.status === 'partial' || result.status === 'review'
    const isWrong = result.status === 'wrong'

    const next: QuestionReviewStat = {
      ...(previous?.followUp && { followUp: previous.followUp }),
      id,
      studySetId,
      questionId: result.question.id,
      attempts: (previous?.attempts ?? 0) + 1,
      correctCount: (previous?.correctCount ?? 0) + (isCorrect ? 1 : 0),
      reviewCount: (previous?.reviewCount ?? 0) + (isReview ? 1 : 0),
      wrongCount: (previous?.wrongCount ?? 0) + (isWrong ? 1 : 0),
      correctStreak: isCorrect ? (previous?.correctStreak ?? 0) + 1 : 0,
      lastStatus: result.status,
      lastScore: result.score,
      lastAttemptAt: attemptedAt,
      updatedAt: attemptedAt,
    }

    await store.put(next)
  }

  await tx.done
}

// Read and merge inside a single transaction so a late player notification
// cannot overwrite a new submission or resurrect a deleted question record.
export async function recordFollowUp(studySetId: string, questionId: string, event: ReviewEvent) {
  const db = await getDb()
  const tx = db.transaction('reviewStats', 'readwrite')
  const stat = await tx.store.get(createReviewStatId(studySetId, questionId))
  if (!stat) throw new Error('原练习记录已移除。')
  const next = followUp(stat, event, Date.now())
  await tx.store.put(next)
  await tx.done
  return next
}

export async function listAttempts(studySetId: string): Promise<Attempt[]> {
  const db = await getDb()
  const attempts = await db.getAllFromIndex('attempts', 'studySetId', studySetId)
  return attempts.sort((a, b) => b.createdAt - a.createdAt)
}

export async function listReviewStats(studySetId: string): Promise<QuestionReviewStat[]> {
  const db = await getDb()
  const stats = await db.getAllFromIndex('reviewStats', 'studySetId', studySetId)
  return stats.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function saveStudyAssets(assets: StudyAsset[]): Promise<void> {
  if (assets.length) await commitAssets(assets)
}

export async function getStudyImage(studySetId: string, id: string): Promise<Blob | undefined> {
  const asset = await (await getDb()).get('assets', id)
  if (asset?.studySetId === studySetId && asset.mimeType.startsWith('image/')) return unpackAsset(asset).blob
}

export async function listStudyAssets(studySetId: string): Promise<StudyAsset[]> {
  const db = await getDb()
  return (await db.getAllFromIndex('assets', 'studySetId', studySetId)).map(unpackAsset)
}

export async function deleteStudyAssets(studySetId: string): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('assets', 'readwrite')
  const index = tx.objectStore('assets').index('studySetId')
  let cursor = await index.openCursor(studySetId)

  while (cursor) {
    await cursor.delete()
    cursor = await cursor.continue()
  }

  await tx.done
}

export async function listKnowledgeStats(studySetId: string): Promise<KnowledgeStat[]> {
  const db = await getDb()
  return db.getAllFromIndex('knowledgeStats', 'studySetId', studySetId)
}

export async function saveKnowledgeStat(stat: KnowledgeStat): Promise<void> {
  const db = await getDb()
  await db.put('knowledgeStats', cloneForDb(stat))
}

export async function listMistakes(studySetId: string): Promise<MistakeEntry[]> {
  const db = await getDb()
  return db.getAllFromIndex('mistakes', 'studySetId', studySetId)
}

export async function saveMistakes(entries: MistakeEntry[]): Promise<void> {
  if (!entries.length) return
  const db = await getDb()
  const tx = db.transaction('mistakes', 'readwrite')
  await Promise.all(entries.map((entry) => tx.objectStore('mistakes').put(cloneForDb(entry))))
  await tx.done
}

export async function deleteMistake(id: string): Promise<void> {
  const db = await getDb()
  await db.delete('mistakes', id)
}

export async function listSnapshots(studySetId: string): Promise<MasterySnapshot[]> {
  const db = await getDb()
  const snapshots = await db.getAllFromIndex('snapshots', 'studySetId', studySetId)
  return snapshots.sort((a, b) => a.at - b.at)
}

export async function saveSnapshot(snapshot: MasterySnapshot): Promise<void> {
  const db = await getDb()
  await db.put('snapshots', cloneForDb(snapshot))
}

export function createKnowledgeStatId(studySetId: string, knowledgeId: string): string {
  return `${studySetId}::${knowledgeId}`
}

export async function clearStudySets(): Promise<void> {
  const db = await getDb()
  const tx = db.transaction(['studySets', ...studySetRecordStores], 'readwrite')
  await Promise.all([
    tx.done,
    tx.objectStore('studySets').clear(),
    ...studySetRecordStores.map((name) => tx.objectStore(name).clear()),
  ])
}

export async function getDb(): Promise<IDBPDatabase<ReviewDb>> {
  const name = studyStorageKey('review-slide-tool')
  dbPromise ??= openDB<ReviewDb>(name, 6, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('studySets')) {
        const studySets = db.createObjectStore('studySets', { keyPath: 'id' })
        studySets.createIndex('updatedAt', 'updatedAt')
      }

      if (!db.objectStoreNames.contains('attempts')) {
        const attempts = db.createObjectStore('attempts', { keyPath: 'id' })
        attempts.createIndex('studySetId', 'studySetId')
        attempts.createIndex('createdAt', 'createdAt')
      }

      if (!db.objectStoreNames.contains('reviewStats')) {
        const reviewStats = db.createObjectStore('reviewStats', { keyPath: 'id' })
        reviewStats.createIndex('studySetId', 'studySetId')
        reviewStats.createIndex('updatedAt', 'updatedAt')
      }

      if (!db.objectStoreNames.contains('assets')) {
        const assets = db.createObjectStore('assets', { keyPath: 'id' })
        assets.createIndex('studySetId', 'studySetId')
      }

      if (!db.objectStoreNames.contains('knowledgeStats')) {
        const knowledgeStats = db.createObjectStore('knowledgeStats', { keyPath: 'id' })
        knowledgeStats.createIndex('studySetId', 'studySetId')
      }

      if (!db.objectStoreNames.contains('mistakes')) {
        const mistakes = db.createObjectStore('mistakes', { keyPath: 'id' })
        mistakes.createIndex('studySetId', 'studySetId')
      }

      if (!db.objectStoreNames.contains('snapshots')) {
        const snapshots = db.createObjectStore('snapshots', { keyPath: 'id' })
        snapshots.createIndex('studySetId', 'studySetId')
      }

      if (!db.objectStoreNames.contains('learningEvents')) {
        const learningEvents = db.createObjectStore('learningEvents', { keyPath: 'eventId' })
        learningEvents.createIndex('studySetId', 'studySetId')
        learningEvents.createIndex('synced', 'synced')
      }
    },
  })

  return dbPromise
}

function createReviewStatId(studySetId: string, questionId: string): string {
  return `${studySetId}::${questionId}`
}

function cloneForDb<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
