import { readLocal, writeLocal } from './browserStorage'

const KEY = 'review.ui-prefs'

export type QuizNavStyle = 'auto' | 'numbers' | 'list'
export const QUIZ_NAV_LIST_LIMIT = 12

export function resolveQuizNav(style: QuizNavStyle, total: number): 'numbers' | 'list' {
  if (style !== 'auto') return style
  return total <= QUIZ_NAV_LIST_LIMIT ? 'list' : 'numbers'
}

/** instant: grade each question right away; submit: grade at submit with silent background pre-grading. */
export type QuizGradingMode = 'instant' | 'submit'
export type UiPrefs = {
  quizNav: QuizNavStyle
  /** Jump to the next question right after picking a single-choice or true/false answer. */
  autoAdvance: boolean
  /** Instant per-question grading vs batch submit with background pre-grading. */
  gradingMode: QuizGradingMode
}

export function readUiPrefs(): UiPrefs {
  try {
    const saved = JSON.parse(readLocal(KEY) ?? 'null') as Partial<UiPrefs> | null
    const storedView: unknown = saved?.quizNav
    const quizNav = storedView === 'strip' ? 'list' : storedView
    if (storedView === 'strip') writeLocal(KEY, JSON.stringify({ ...saved, quizNav }))
    const gradingMode = saved?.gradingMode === 'instant' || saved?.gradingMode === 'submit' ? saved.gradingMode : 'submit'
    return {
      quizNav: quizNav === 'numbers' || quizNav === 'list' ? quizNav : 'auto',
      autoAdvance: saved?.autoAdvance ?? true,
      gradingMode,
    }
  } catch {
    return { quizNav: 'auto', autoAdvance: true, gradingMode: 'submit' }
  }
}

export function writeUiPrefs(prefs: UiPrefs) {
  writeLocal(KEY, JSON.stringify(prefs))
}
