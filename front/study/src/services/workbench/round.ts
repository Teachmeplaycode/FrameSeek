import type { useReviewStore } from '../../stores/review'
import { cloneStudySet } from '../../stores/reviewHelpers'
import { getStoredStudySet, saveImportedStudySet, saveStudySet } from '../db/indexedDb'
import { applyInPlaceRevision } from '../questions/revisionVersioning'
import { practiceBank } from './history'
import { submittedQuestion } from './submission'
import { gradeQuestion, applyLanguageReview } from '../grading/grader'
import { practiceAnswer, validFeedback, validWork, validWorkbench, type Work, type Workbench } from './spec'

type Store = ReturnType<typeof useReviewStore>

// Only the question belongs in the library. Old photos, file edits and other
// answers are restored into the standard quiz draft, never a bank revision.
export async function practiceInQuiz(store: Store, sheet: Workbench, work: Work, signal: AbortSignal) {
  if (!validWorkbench(sheet) || !validWork(work, sheet)) throw Error('这道题暂时无法载入。')
  const original = store.currentSet
  const round = store.quizQuestions
  const active = !!(original && round.length && !store.results.length)
  const current = () => !signal.aborted && !store.submitting && !store.importing && !store.station
  if (!current()) return
  const bank = practiceBank(sheet)
  let question = bank.questions[0]!

  if (active) {
    const sameRound = () => current() && store.currentSet === original && store.quizQuestions === round
      && store.slideIndex === 3 && !store.results.length
    const matches = (q: typeof question) => q.stem === sheet.task && JSON.stringify(q.workbench) === JSON.stringify(sheet)
    const existing = round.findIndex(matches)
    if (existing >= 0) {
      // Choosing a question twice must never replace its current answer.
      if (sameRound()) store.jumpToQuestion(existing)
      return
    }
    const previous = await getStoredStudySet(original.id)
    if (!sameRound()) return
    if (!previous || (previous.bankVersion ?? 1) !== (original.bankVersion ?? 1)) {
      throw Error('题库已有变动，请重新打开后再添加。')
    }
    const saved = previous.questions.find(q => q.enabled && !q.ignored && !q.archived && matches(q))
    if (saved) {
      question = saved
    } else {
      // Compare against the stored bank inside the write transaction. Retain
      // the frozen questions in the current round and preserve rollback history.
      const updated = applyInPlaceRevision(previous, [...previous.questions, question], undefined,
        { revisionSummary: '在做题时添加了 1 道题' })
      await saveStudySet(updated, previous)
      const persisted = await getStoredStudySet(previous.id) ?? updated
      store.recentSets = [persisted, ...store.recentSets.filter(s => s.id !== persisted.id)]
      if (!sameRound()) return
      question = updated.questions.at(-1)!
      store.currentSet = cloneStudySet(persisted)
    }
    store.quizQuestions.push({ ...question, sourceType: question.type })
    store.jumpToQuestion(round.length - 1)
  } else {
    await saveImportedStudySet(bank, [])
    store.recentSets = [bank, ...store.recentSets.filter(s => s.id !== bank.id)]
    if (!current() || store.currentSet !== original || store.quizQuestions !== round || store.slideIndex !== 2) return
    await store.loadStudySet(bank, 'restore-draft')
    if (!current() || store.currentSet?.id !== bank.id || store.slideIndex !== 2) return
    store.startQuiz([question])
  }
  if (work.some(row => row.length)) {
    store.setAnswer(question.id, practiceAnswer(sheet, work), { practice: work })
  }
  void store.loadSetSummaries()
}

// Reconstruct the result from this draft only. A changed answer invalidates
// its saved review synchronously, before the next draft is written.
export function restoreQuizReviews(store: Store) {
  for (const question of store.quizQuestions) {
    const workspace = store.answerWorkspaces[question.id]
    const review = workspace?.practiceReview
    const sheet = question.workbench
    if (!validWorkbench(sheet) || !validWork(workspace?.practice, sheet) || !validFeedback(review)) continue
    const answer = practiceAnswer(sheet, workspace.practice)
    if (JSON.stringify(answer) !== JSON.stringify(store.answers[question.id])) continue
    const result = gradeQuestion(submittedQuestion(question, workspace.practice), answer)
    applyLanguageReview(result, review)
    store.instantChecks[question.id] = store.withHintPenalty(result)
  }
}
