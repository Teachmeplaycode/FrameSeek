import { freshRound } from '../services/quiz/rounds'
import { readLocal } from '../services/db/browserStorage'
import { accountBanksEnabled, publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import type {
  AnswerWorkspace,
  Attempt,
  GradedQuestion,
  AiImportJob,
  AiSettings,
  ImportMode,
  ImportBatchItem,
  KnowledgeStat,
  MasterySnapshot,
  MistakeEntry,
  RoundSummary,
  CodeLanguage,
  CodeReview,
  CodeSubmission,
  LanguageReview,
  OcrPage,
  ParsedQuestion,
  QuestionReviewStat,
  QuizConfig,
  QuizQuestion,
  QuizDraft,
  PracticeRound,
  ResultFilter,
  StudySet,
} from '../types'
import { readAssistSettings, type AssistSettings, type AssistStatus } from '../services/assist/answerAssist'
import { readUiPrefs, type UiPrefs } from '../services/db/uiPrefs'
import { PRACTICE_QUESTION_TYPES } from '../types'
import type { MaterialOptions } from '../services/importers/aiImporter'
import type { KnowledgeRun } from '../services/knowledge/publicKnowledge'

export type Station = 'graph' | 'recite' | 'mistakes' | 'library' | 'memory' | 'import' | 'tutorial'
export type SettingsTab = 'study' | 'api' | 'ollama' | 'usage' | 'judge' | 'interface'

export type FileBatchSettings = {
  instruction?: string
  noteSource?: ParsedQuestion['noteSource']
  noteSelection?: import('../services/importers/noteExercise').NoteSelection
  mode: ImportMode
  useAi: boolean
  textOcr: boolean
  material: MaterialOptions
}

export type ReviewState = {
  slideIndex: number
  unlockedIndex: number
  recentSets: StudySet[]
  currentSet: StudySet | null
  assetUrls: Record<string, string>
  reviewStats: QuestionReviewStat[]
  quizConfig: QuizConfig
  quizQuestions: QuizQuestion[]
  round: PracticeRound
  firstChecks: NonNullable<QuizDraft['firstChecks']>
  markedIds: string[]
  fullOrder: string[]
  deferred: QuizQuestion[]
  savedPractice: QuizDraft | null
  revisions: NonNullable<QuizDraft['revisions']>
  activeQuestionIndex: number
  answers: Record<string, string | string[]>
  answerWorkspaces: Record<string, AnswerWorkspace>
  instantChecks: Record<string, GradedQuestion>
  checkingQuestions: Record<string, boolean>
  prefetchedReviews: Record<string, { signature: string; review: LanguageReview }>
  prefetchingCount: number
  codeSubmissions: Record<string, CodeSubmission>
  codeReviews: Record<string, CodeReview>
  reviewingCode: string | null
  uiPrefs: UiPrefs
  codeLanguages: Record<string, CodeLanguage>
  results: GradedQuestion[]
  resultFilter: ResultFilter
  showStandardAnswers: boolean
  textOcrEnabled: boolean
  ocrPolling: boolean
  browserOcrBusy: boolean
  browserOcrMessage: string
  browserOcrDraft: OcrPage | null
  importing: boolean
  importBatch: ImportBatchItem[]
  importBatchFiles: Record<string, File>
  importBatchSettings: FileBatchSettings | null
  importCancelRequested: boolean
  aiImportEnabled: boolean
  syncNewBanks: boolean
  bankSyncNotes: Record<string, string>
  knowledgeRun: KnowledgeRun | null
  aiJob: AiImportJob | null
  submitting: boolean
  pausing: boolean
  answerReviewProgress: { completed: number; total: number } | null
  latestAttempt: Attempt | null
  draftSaveError: string
  attemptId: string
  error: string
  loadedStudySetId: string
  publicRepairQueue: { id: string; explicit: boolean }[]
  publicRepairNotes: Record<string, string>
  answerBackfillBankId: string
  station: Station | null
  importMode: ImportMode
  materialOptions: MaterialOptions
  knowledgeStats: KnowledgeStat[]
  focusKnowledgeId: string | null
  focusMistakeQuestionId: string | null
  focusPreviewQuestionId: string | null
  hintUsage: Record<string, number>
  assist: AssistSettings
  assistStatus: AssistStatus | null
  settingsOpen: boolean
  aiSettings: AiSettings | null
  settingsTab: SettingsTab
  setSummaries: Record<string, SetSummary>
  mistakes: MistakeEntry[]
  snapshots: MasterySnapshot[]
  roundSummary: RoundSummary | null
}

export type SetSummary = { sync: number; due: number; explored: number; total: number; attempted: number; mistakes: number }

export function createReviewState(): ReviewState {
  return {
    slideIndex: 0,
    unlockedIndex: 0,
    recentSets: [],
    syncNewBanks: accountBanksEnabled() && readLocal('study.syncNewBanks') !== 'false',
    bankSyncNotes: {},
    knowledgeRun: null,
    currentSet: null,
    assetUrls: {},
    reviewStats: [],
    quizConfig: {
      count: 20,
      types: [...PRACTICE_QUESTION_TYPES],
      enableCloze: false,
      clozeRatio: 0.3,
      reviewMode: 'random',
      order: 'original',
    },
    quizQuestions: [],
    round: freshRound(),
    firstChecks: {},
    markedIds: [],
    fullOrder: [],
    deferred: [],
    savedPractice: null,
    revisions: {},
    activeQuestionIndex: 0,
    answers: {},
    answerWorkspaces: {},
    instantChecks: {},
    checkingQuestions: {},
    prefetchedReviews: {},
    prefetchingCount: 0,
    codeSubmissions: {},
    codeReviews: {},
    reviewingCode: null,
    uiPrefs: readUiPrefs(),
    codeLanguages: {},
    results: [],
    resultFilter: 'all',
    showStandardAnswers: false,
    textOcrEnabled: false,
    ocrPolling: false,
    browserOcrBusy: false,
    browserOcrMessage: '',
    browserOcrDraft: null,
    importing: false,
    importBatch: [],
    importBatchFiles: {},
    importBatchSettings: null,
    importCancelRequested: false,
    aiImportEnabled: !publicStudyMode() || (publicStudySignedIn() && readLocal('study.aiImportEnabled') !== 'false'),
    aiJob: null,
    submitting: false,
    pausing: false,
    answerReviewProgress: null,
    latestAttempt: null,
    draftSaveError: '',
    attemptId: '',
    error: '',
    loadedStudySetId: '',
    publicRepairQueue: [],
    publicRepairNotes: {},
    answerBackfillBankId: '',
    station: null,
    importMode: publicStudyMode() ? 'questions' : 'material',
    materialOptions: { perPoint: 2, types: ['choice', 'true_false', 'blank', 'short'], search: false },
    knowledgeStats: [],
    focusKnowledgeId: null,
    focusMistakeQuestionId: null,
    focusPreviewQuestionId: null,
    hintUsage: {},
    assist: readAssistSettings(),
    assistStatus: null,
    settingsOpen: false,
    aiSettings: null,
    settingsTab: 'api',
    setSummaries: {},
    mistakes: [],
    snapshots: [],
    roundSummary: null,
  }
}
