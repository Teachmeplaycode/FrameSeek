export const READING_WRITING_QUESTION_TYPES = ['reading', 'writing', 'passage_cloze', 'translation', 'vocabulary'] as const
export const MATH_QUESTION_TYPES = ['calculation', 'drawing', 'proof'] as const
export const PRACTICE_QUESTION_TYPES = ['choice', 'true_false', 'blank', 'short', 'code', ...MATH_QUESTION_TYPES, ...READING_WRITING_QUESTION_TYPES] as const
export const QUESTION_TYPES = [...PRACTICE_QUESTION_TYPES, 'cloze'] as const

export type QuestionType = (typeof QUESTION_TYPES)[number]

export type ReadingWritingQuestionType = (typeof READING_WRITING_QUESTION_TYPES)[number]
export type MathQuestionType = (typeof MATH_QUESTION_TYPES)[number]
export type AnswerLanguage = 'en' | 'zh'
export type MathResponse = [reserved: '', working: string, image: string]

export type QuestionOption = {
  label: string
  text: string
}

export type OcrBox = {
  x: number
  y: number
  width: number
  height: number
}

export type OcrLine = {
  id: string
  text: string
  confidence: number
  box: OcrBox
}

export type OcrEngineKind = 'pdf_text' | 'pdf_text_low_quality' | 'rapidocr' | 'vision' | 'paddle' | 'browser_onnx' | 'manual' | 'pending' | 'failed'

export type OcrReviewState = 'confirmed' | 'needs_review' | 'ignored'

export type OcrQuestionCandidate = {
  explanation?: string
  figureAssetIds?: string[]
  explanationFigureAssetIds?: string[]
  hasPromptFigure?: boolean
  hidePreview?: boolean
  id: string
  pageNumber: number
  type: QuestionType
  stem: string
  options: QuestionOption[]
  answer: string
  raw: string
  confidence: number
  warnings: string[]
  ignored: boolean
  reviewState: OcrReviewState
  engine: OcrEngineKind
  visual: QuestionVisual
}

export type OcrPage = {
  pageNumber: number
  assetId: string
  width: number
  height: number
  engine?: OcrEngineKind
  pageReviewState?: OcrReviewState
  candidateCount?: number
  error?: string
  lines: OcrLine[]
  candidates?: OcrQuestionCandidate[]
}

export type OcrSourceKind = 'pdf' | 'image' | 'text'

export type OcrImportMode = 'auto' | 'manual_text'

export type OcrJobStatus = 'processing' | 'complete' | 'failed'

export type QuestionVisual = {
  /** A source crop accompanies editable fields, not a handwritten image-only prompt. */
  structured?: boolean
  textOnly?: boolean
  hidePreview?: boolean
  figureBox?: OcrBox
  source: 'ocr' | 'synthetic_text' | 'manual'
  assetId: string
  pageNumber: number
  pageWidth: number
  pageHeight: number
  box: OcrBox
  lineIds: string[]
  confidence: number
  engine?: OcrEngineKind
}

export type QuestionReference = { title: string; url: string }

export type QuestionOriginKind = 'authoritative' | 'source_variant' | 'ai_generated' | 'user_original'

export type QuestionVerificationStatus = 'verified' | 'auto_fixed' | 'basic_checked' | 'needs_review'

export type QuestionVerification = {
  status: QuestionVerificationStatus
  blindSolved?: boolean
  blindMatch?: boolean
  blindAnswer?: string
  selfSufficient?: boolean
  mathChecked?: boolean
  mathOk?: boolean
  codeChecked?: boolean
  codeOk?: boolean
  groundingChecked?: boolean
  groundingOk?: boolean
  repaired?: boolean
  manuallyConfirmed?: boolean
  issues?: string[]
  initialIssues?: string[]
}

export type VerificationSummary = {
  verified: number
  autoFixed: number
  needsReview: number
  basicChecked?: number
}

export type ManualAnswerOverride = {
  answer: string
  contentVersion: number
  confirmedAt: number
  explanation?: string
}

export type AnswerCorrectionRecord = {
  previousAnswer: string
  correctedAnswer: string
  previousStatus: GradeStatus
  previousScore: number
  correctedAt: number
  scoreProtected?: boolean
}

export type AnswerLayout = {
  components: ('paper' | 'table' | 'timeline' | 'drawing')[]
  refs?: ('stem' | `figure:${number}`)[]
  placement?: 'top' | 'side'
}

// Only the canonical user answer is submitted. Workspace state is saved in the
// active draft so layout choices and scratch work cannot affect old attempts.
export type AnswerWorkspace = {
  practice?: import('./services/workbench/spec').Work
  practiceView?: import('./services/workbench/spec').PracticeView
  practiceReview?: LanguageReview
  dynamicSheet?: import('./services/workbench/spec').Workbench
  dynamicTriedKinds?: string[]
  table?: string[][]
  notes?: string
  notesImage?: string
  timeline?: string[][]
  sketch?: string
  scratchTable?: string[][]
  scratchTool?: 'notes' | 'timeline' | 'drawing' | 'table'
  conditions?: 'top' | 'side' | 'flow'
  code?: { input: string; mode: 'custom' | 'samples'; tab: 'problem' | 'code' }
}

export type ParsedQuestion = {
  workbench?: import('./services/workbench/spec').Workbench
  sourceVideoId?: string
  // Ranges refer to UTF-16 offsets in the LF-normalized cited revision.
  noteSource?: { rootId: string; documentId: string; revision: string; ranges: [number, number][]; studyScope?: string }
  answerLayout?: AnswerLayout
  id: string
  type: QuestionType
  suggestedType?: QuestionType
  stem: string
  passage?: string
  readingEvidence?: string
  options: QuestionOption[]
  answer: string
  explanation?: string
  /** Preserved source text when an incomplete printed explanation was supplemented. */
  originalExplanation?: string
  explanationSource?: 'ai'
  explanationTask?: { version: string; attempts: number; status: 'pending' | 'retry' | 'review' | 'complete'; reason?: string }
  explanationEdited?: boolean
  answerLanguage?: AnswerLanguage
  reference?: QuestionReference
  answerSource?: 'source' | 'ai' | 'missing'
  answerNeedsReview?: boolean
  optionNeedsReview?: boolean
  suggestedAnswer?: string
  suggestedOptions?: QuestionOption[]
  answerRepairNote?: string
  sourceLabel?: string
  originKind?: QuestionOriginKind
  sourceKind?: 'personal_pool' | 'anki_pack' | 'open_dataset' | 'public_api'
  sourcePackId?: string
  sourceQuestionId?: string
  sourceTag?: string
  sourceLicense?: string
  sourceSection?: string
  blankAnswers?: string[][]
  programming?: ProgrammingQuestion
  knowledgeIds?: string[]
  raw: string
  confidence: number
  warnings: string[]
  verification?: QuestionVerification
  /** Independent user-confirmed answer override; takes precedence over AI on the same contentVersion. */
  manualOverride?: ManualAnswerOverride
  /** Monotonic per-question content version for light in-place edits (default 1). */
  contentVersion?: number
  /** Parent question ID when rewritten semantically or spawned as a variant. */
  derivedFrom?: string
  /** Soft-deleted questions retained for historical attempt/mistake traceability. */
  archived?: boolean
  enabled: boolean
  ignored?: boolean
  ocrReviewState?: OcrReviewState
  visual?: QuestionVisual
  figureAssetIds?: string[]
  explanationFigureAssetIds?: string[]
}

export type StudySetAiOrganization = {
  status: 'queued' | 'processing' | 'complete' | 'failed'
  requestId: string
  jobId?: string
  stage?: string
  completedBatches?: number
  totalBatches?: number
  suggestedCount?: number
  explanationsMerged?: boolean
  warning?: string
  error?: string
  retrySameRequest?: boolean
  resumeFromFile?: boolean
  incompleteBatches?: number[]
  recoveredIds?: string[]
}

export type QuestionRevisionOp = {
  op: 'keep' | 'revise' | 'new'
  sourceIndex?: number | null
  sourceId?: string | null
  targetIndex: number
}

export type StudySetRevisionEntry = {
  version: number
  updatedAt: number
  title: string
  summary?: string
  questions: ParsedQuestion[]
  knowledge?: KnowledgePoint[]
}

export type StudySet = {
  id: string
  /** Only present for a bank explicitly linked to this site's account. Never exported. */
  bankSync?: { revision: string; pending: boolean; preparing?: boolean }
  /** Business version incremented on each in-place revision or rollback (default 1). */
  bankVersion?: number
  lastRevisionSummary?: string
  appliedRevisionJobs?: string[]
  revisionHistory?: StudySetRevisionEntry[]
  /** Soft-deleted questions from prior revisions, excluded from active practice. */
  archivedQuestions?: ParsedQuestion[]
  title: string
  /** Optional subject/folder group tag for filtering in "我的题库" (max 40 chars). */
  group?: string
  sourceFile: string
  sourceAssetId?: string
  docxFigureRecovery?: { addedQuestionIds: string[] }
  docxSectionsRecovered?: boolean
  docxChoicesRecovered?: boolean
  aiReviewDisabled?: boolean
  aiSupplemented?: boolean
  inspectedDocument?: true
  aiOrganization?: StudySetAiOrganization
  questions: ParsedQuestion[]
  knowledge?: KnowledgePoint[]
  origin?: ImportMode
  typeReview?: QuestionTypeReview
  importWarnings?: string[]
  unassignedFigureAssetIds?: string[]
  ocr?: {
    enabled: boolean
    mode: OcrImportMode
    sourceKind: OcrSourceKind
    jobId?: string
    status?: OcrJobStatus
    processedPages?: number
    totalPages?: number
    error?: string
    pages: OcrPage[]
  }
  createdAt: number
  updatedAt: number
}

export type QuizConfig = {
  count: number
  types: QuestionType[]
  sourceSections?: string[]
  enableCloze: boolean
  clozeRatio: number
  enableDynamicUi?: boolean
  reviewMode: ReviewMode
}

export type ClozeBlank = {
  id: string
  answer: string
}

export type ClozePayload = {
  text: string
  blanks: ClozeBlank[]
}

export type QuizQuestion = ParsedQuestion & {
  sourceType: QuestionType
  cloze?: ClozePayload
  dynamicAdapted?: boolean
}

export type UserAnswer = {
  questionId: string
  value: string | string[]
}

export type CodeLanguage = 'python' | 'cpp'
export type CodeTest = { input: string; expected: string; public: boolean }
export type ProgrammingQuestion = { language: CodeLanguage; tests: CodeTest[] }
export type CodeVerdict = 'executed' | 'accepted' | 'wrong_answer' | 'compile_error' | 'runtime_error' | 'time_limit' | 'output_limit'
export type CodeRunResult = {
  autoImports?: string[]
  verdict: CodeVerdict
  passed: number
  total: number
  durationMs: number
  cases: { index: number; verdict: CodeVerdict; durationMs: number; input?: string; expected?: string | null; output?: string; stderr?: string }[]
}
export type CodeSubmission = { language: CodeLanguage; source: string; result: CodeRunResult }

export type CodeReviewItem = { text: string; status: 'met' | 'partial' | 'missing'; note: string; evidence?: string; optional?: boolean }

/** AI judgement of a programming answer without stdin/stdout tests, grounded in a real run. */
export type CodeReview = {
  verdict: 'correct' | 'partial' | 'wrong'
  score: number
  summary: string
  requirements: CodeReviewItem[]
  issues: { line: number | null; message: string }[]
  suggestion: string
  run: { verdict: CodeVerdict; stdout: string; stderr: string; durationMs: number; autoImports?: string[] } | null
  model: string
  reviewedAt: number
  /** The exact code that was judged; a review only counts while the answer still matches it. */
  source: string
  language: CodeLanguage
}

export type LanguageReview = {
  score: number
  summary: string
  referenceAnswer: string
  issues: { original: string; suggestion: string; reason: string }[]
  model: string
}

export type JudgeEnvironment = {
  docker: { available: boolean; version?: string; image?: string; imageReady?: boolean; imageCreated?: string; error?: string }
  packages: string[]
  build: { state: 'idle' | 'building' | 'done' | 'failed'; log: string[]; startedAt: number; finishedAt: number }
  reviewer: { via: 'api' | 'ollama'; model: string }
}

export type GradeStatus = 'correct' | 'partial' | 'review' | 'wrong'

export type ResultFilter = 'all' | 'wrong' | 'unanswered' | 'review' | 'correct'

export type ReviewMode = 'random' | 'mistakes_first' | 'mistakes_only'

export type GradedQuestion = {
  question: QuizQuestion
  userAnswer: string | string[]
  expectedAnswer: string
  score: number
  status: GradeStatus
  detail: string
  codeResult?: CodeRunResult
  codeLanguage?: CodeLanguage
  codeReview?: CodeReview
  languageReview?: LanguageReview
  aiFeedbackOnly?: boolean
  hintsUsed?: number
  correction?: AnswerCorrectionRecord
}

export type Attempt = {
  id: string
  studySetId: string
  answers: UserAnswer[]
  results: GradedQuestion[]
  score: number
  createdAt: number
}

export type QuestionReviewStat = {
  followUp?: {
    videos: { key: string; playedAt?: number; feedback?: 'helpful' | 'irrelevant' }[]
    retries: number
    passed: number
    lastRetry?: { seed: number; choice: number; at: number }
  }
  id: string
  studySetId: string
  questionId: string
  attempts: number
  correctCount: number
  reviewCount: number
  wrongCount: number
  correctStreak: number
  lastStatus: GradeStatus
  lastScore: number
  deferred?: boolean
  lastAttemptAt: number
  updatedAt: number
}

export type DocumentTextEdit = { before: string[]; after: string[] }

export type ImportedText = {
  sourceLayout?: { kind: 'annotated-docx'; edits?: DocumentTextEdit[] }
  title: string
  sourceFile: string
  text: string
  questions?: ParsedQuestion[]
  knowledge?: KnowledgePoint[]
  questionLinks?: Record<string, string[]>
  typeReview?: QuestionTypeReview
  importWarnings?: string[]
  revisionOps?: QuestionRevisionOp[]
  revisionSummary?: string
  ocr?: ImportedOcr
  figureAssets?: ImportedOcrAsset[]
  /** Source-only classification, including unassigned images in answer appendices. */
  solutionFigureAssetIds?: string[]
  unassignedFigureAssetIds?: string[]
}

export type ImportBatchItem = {
  id: string
  name: string
  status: 'queued' | 'processing' | 'complete' | 'failed' | 'cancelled'
  step?: import('./services/importers/importStep').ImportStep
  error?: string
  importWarnings?: string[]
  studySetId?: string
  jobId?: string
  /** The bank was shown at once, so the import page has nothing more to say about it. */
  opened?: boolean
}

export type ImportedOcrAsset = {
  id: string
  mimeType: string
  dataUrl: string
  width: number
  height: number
}

export type ImportedOcr = {
  mode: OcrImportMode
  sourceKind: OcrSourceKind
  jobId?: string
  status?: OcrJobStatus
  processedPages?: number
  totalPages?: number
  error?: string
  pages: OcrPage[]
  assets: ImportedOcrAsset[]
}

export type ImportOptions = {
  documentEdits?: DocumentTextEdit[]
  textOcrEnabled: boolean
  textOnly?: boolean
  onStep?: import('./services/importers/importStep').OnStep
}

export type AiProvider = 'deepseek' | 'openai'

export type AiSettings = {
  provider: AiProvider
  baseUrl: string
  model: string
  hasApiKey: boolean
  apiKeyPreview: string
  /** Who organises material and writes questions. */
  generator: 'api' | 'ollama'
  localTypeReview: boolean
  typeReviewProvider: 'api' | 'ollama'
  typeReviewApiModel: string
  ollamaUrl: string
  ollamaModel: string
  assistModel: string
  assistProvider: 'api' | 'ollama'
  assistApiModel: string
  typeReviewModel: string
  completionModel: string
  completionProvider: 'api' | 'ollama'
  completionApiModel: string
  /** DeepSeek thinking: none keeps imports fast; higher levels trade time for quality. */
  reasoningEffort: 'none' | 'low' | 'high' | 'max'
  /** Who judges code questions that have no stdin/stdout tests. */
  codeReviewer: 'api' | 'ollama'
  codeReviewModel: string
  reviewApiModel: string
  visionReviewer: 'api' | 'ollama'
  visionReviewModel: string
  visionReviewApiModel: string
  /** Handwritten-exam mode: run code without imports by adding the ones it uses. */
  autoImports: boolean
  /** Allow checking knowledge points against the web through DeepSeek's Search API. */
  webSearch: boolean
}

export type OllamaModel = { name: string; size: number; parameterSize: string; family: string }

export type OllamaStatus = { available: boolean; url: string; version?: string; models: OllamaModel[]; latencyMs?: number; error?: string }

export type ApiModelDetail = {
  id: string
  name: string
  contextWindow: number | null
  maxOutput: number | null
  inputModalities: string[]
  effortLevels: string[]
}

export type ApiTestResult = { ok: boolean; models?: string[]; details?: ApiModelDetail[]; modelFound?: boolean | null; latencyMs?: number; error?: string }

export type WebSource = { index: number; title: string; url: string; site: string; date: string | null }

export type WebCheck = {
  verdict: 'consistent' | 'partial' | 'conflict' | 'unknown'
  note: string
  corrections: string[]
  citations: number[]
  sources: WebSource[]
  query: string
  checkedAt: number
}

export type QuestionTypeReview = {
  reviewed: number
  classified: number
  total: number
  interrupted: boolean
}

export type AiImportJob = {
  canResume?: boolean
  errorKind?: string
  incompleteBatches?: number[]
  id: string
  status: 'processing' | 'complete' | 'failed' | 'cancelled'
  stage: string
  completedBatches: number
  totalBatches?: number
  questionCount: number
  knowledgeCount?: number
  mode?: ImportMode
  typeReview?: QuestionTypeReview
  sourceFile: string
  error: string
  result?: ImportedText
}

export type QuizDraft = {
  answerWorkspaces?: Record<string, AnswerWorkspace>
  studySetId: string
  questions: QuizQuestion[]
  answers: Record<string, string | string[]>
  codeSubmissions?: Record<string, CodeSubmission>
  codeReviews?: Record<string, CodeReview>
  codeLanguages?: Record<string, CodeLanguage>
  hintUsage?: Record<string, number>
  activeQuestionIndex: number
  config: QuizConfig
}

export type StudyAsset = {
  id: string
  studySetId: string
  mimeType: string
  width: number
  height: number
  blob: Blob
  createdAt: number
}

export type ImportMode = 'questions' | 'material' | 'knowledge'

export type KnowledgePoint = {
  id: string
  title: string
  chapter: string
  summary: string
  keyPoints: string[]
  terms: string[]
  importance: 1 | 2 | 3
  /** Ids of points that should be learned before this one. */
  prerequisites: string[]
  related: string[]
  /** Latest web check of this point, if the user ran one. */
  web?: WebCheck
}

export type RecallRating = 'again' | 'hard' | 'good' | 'easy'

/** Spaced-recall memory for one knowledge point, fed by recitation ratings. */
export type KnowledgeStat = {
  id: string
  studySetId: string
  knowledgeId: string
  reviews: number
  lapses: number
  /** Days until recall probability drops to ~90%. */
  stability: number
  difficulty: number
  lastRating: RecallRating
  lastReviewedAt: number
  dueAt: number
}

export type MasteryLevel = 'unseen' | 'weak' | 'learning' | 'solid' | 'mastered'

export type KnowledgeMastery = {
  knowledgeId: string
  /** 0–1 blended estimate; null until there is any evidence. */
  mastery: number | null
  quiz: number | null
  recall: number | null
  level: MasteryLevel
  questionCount: number
  attempted: number
  due: boolean
}

export type AssistMode = 'hint' | 'complete' | 'recall'

export type MistakeReason = 'concept' | 'memory' | 'reading' | 'calculation' | 'careless'

/** One question in the mistake book; it leaves the open list after consecutive correct answers. */
export type MistakeEntry = {
  id: string
  studySetId: string
  questionId: string
  wrongCount: number
  firstWrongAt: number
  lastWrongAt: number
  lastAnswer: string | string[]
  lastStatus: GradeStatus
  lastScore: number
  reason?: MistakeReason
  note: string
  correctStreak: number
  resolved: boolean
  resolvedAt?: number
  /** Flagged when reference answer was corrected after a previously-correct attempt (score protected). */
  answerCorrected?: boolean
  variantAttempts?: number
  variantPassed?: number
  lastVariantAt?: number
}

/** Graph-wide mastery at a point in time, for the trend line. */
export type MasterySnapshot = {
  id: string
  studySetId: string
  at: number
  sync: number
  explored: number
  mastered: number
  due: number
  source: 'quiz' | 'recite'
}

/** What one practice round changed, shown on the results page. */
export type RoundSummary = {
  at: number
  knowledgeIds: string[]
  before: Record<string, number | null>
  after: Record<string, number | null>
  ratings: Record<string, RecallRating>
  mistakesAdded: number
  mistakesResolved: number
}

export type LearningEventKind = 'attempt' | 'self_assess' | 'correction' | 'mistake_meta' | 'recall_rating' | 'baseline'

export type AttemptEventPayload = {
  attemptId?: string
  status: GradeStatus
  score: number
  userAnswer?: string | string[]
  derivedFrom?: string
  originKind?: QuestionOriginKind
  deferred?: boolean
  hintsUsed?: number
  codeTested?: boolean
}

export type SelfAssessEventPayload = {
  attemptId?: string
  status: GradeStatus
  score: number
  derivedFrom?: string
  originKind?: QuestionOriginKind
}

export type RegradedAttemptOutcome = {
  attemptId: string
  status: GradeStatus
  score: number
  scoreProtected?: boolean
}

export type CorrectionEventPayload = {
  answer: string
  explanation?: string
  answerChanged?: boolean
  regradedAttempts?: RegradedAttemptOutcome[]
  answerCorrected?: boolean
}

export type MistakeMetaEventPayload = {
  reason?: MistakeReason | null
  note?: string
  resolved?: boolean
  removed?: boolean
}

export type RecallRatingEventPayload = {
  knowledgeId: string
  rating: RecallRating
}

export type LegacyAttemptRecord = {
  attemptId: string
  questionId: string
  at: number
  status: GradeStatus
  score: number
  userAnswer?: string | string[]
  derivedFrom?: string
  originKind?: QuestionOriginKind
  deferred?: boolean
  hintsUsed?: number
  codeTested?: boolean
}

export type LegacyBaselinePayload = {
  reviewStats: QuestionReviewStat[]
  mistakes: MistakeEntry[]
  knowledgeStats: KnowledgeStat[]
  legacyAttempts?: LegacyAttemptRecord[]
}

export type LearningEventPayload =
  | AttemptEventPayload
  | SelfAssessEventPayload
  | CorrectionEventPayload
  | MistakeMetaEventPayload
  | RecallRatingEventPayload
  | LegacyBaselinePayload

export type LearningEvent = {
  eventId: string
  studySetId: string
  questionId: string
  contentVersion: number
  kind: LearningEventKind
  at: number
  payload: LearningEventPayload
  /** 0 = pending local upload, 1 = synced/local-baseline, 2 = permanently rejected by server. */
  synced?: 0 | 1 | 2
  /** Server-assigned monotonic sequence number once synced. */
  seq?: number
}
