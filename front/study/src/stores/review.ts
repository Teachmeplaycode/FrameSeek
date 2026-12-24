import { accountBanksEnabled, getStudyScope, publicStudyMode, publicStudySignedIn } from '../services/studyIdentity'
import { formatModuleLoadError, formatStudyModuleError, isDynamicModuleLoadError } from '../services/moduleLoadError'
import type { OnStep } from '../services/importers/importStep'
import { defineStore } from 'pinia'
import { answerTooLong, REVIEW_LIMIT } from '../services/quiz/answerLimits'
import { submittedQuestion } from '../services/workbench/submission'
import type {
  AnswerWorkspace,
  Attempt,
  CodeLanguage,
  CodeSubmission,
  GradedQuestion,
  ImportedOcrAsset,
  ImportedText,
  KnowledgeMastery,
  KnowledgePoint,
  OcrBox,
  MistakeEntry,
  RecallRating,
  WebCheck,
  ParsedQuestion,
  QuestionOption,
  QuestionType,
  QuizQuestion,
  ReviewMode,
  StudySet,
  UserAnswer,
} from '../types'
import {
  clearStudySets,
  applyManualAnswerCorrection,
  getStoredStudySet,
  deleteStudySet as deleteStoredStudySet,
  listStudyAssets,
  listAttempts,
  listReviewStats,
  saveAttempt,
  saveStudyAssets,
  saveImportedStudySet,
  retryOrganizingStudySet,
  saveStudySet,
  listStudySets,
  recordReviewStats,
  recordFollowUp,
  reviseAttemptAssessment,
  reviseAttemptLanguageReviews,
  createKnowledgeStatId,
  listKnowledgeStats,
  saveKnowledgeStat,
  deleteMistake,
  listMistakes,
  listSnapshots,
  saveMistakes,
  saveSnapshot,
  updateBankSupplement,
} from '../services/db/indexedDb'
import { applyLanguageReview, canSelfAssessResult, gradeQuestion, gradeQuiz, isManualAssessment, isScoreIncluded, isUnansweredResult, summarizeScore, usesRuleBasedScore } from '../services/grading/grader'
import { isAnswerUnverified } from '../services/questions/verificationState'
import { canonicalChoiceKey, validateIntakeQuestion } from '../services/importers/intakeQuestion'
import { PRACTICE_QUESTION_TYPES } from '../types'
import { defaultCodeLanguage, runCode } from '../services/judge/codeJudge'
import { promptNeedsImage } from '../services/importers/conditionReference'
import { cropConflict, importedAssetsToStudyAssets } from '../services/importers/ocrVisuals'
import { questionFigureFields, questionFigureIds } from '../services/questions/questionFigureFields'
import { applyDocxChoiceSnapshot, applyDocxFigureSnapshot, applyDocxSectionSnapshot } from '../services/db/organizationSnapshot'
import { createManualVisualQuestion } from '../services/questions/manualVisualQuestion'
import { withBlankReview } from '../services/questions/blankAnswers'
import { canConfirmQuestionAnswer, canConfirmSuggestedAnswer, isPracticeQuestion, needsReadingPassage, repairQuestionStructure } from '../services/questions/questionTypes'
import { isChoiceQuestion } from '../services/questions/visualQuestion'
import { isCodeReferenceOnly } from '../services/questions/codeStatement'
import { inspectOrderedChoice, orderedChoiceWarning } from '../services/questions/orderedChoice'
import { restoreLegacyWriting } from '../services/questions/legacyWriting'
import { buildQuizSession } from '../services/quiz/session'
import { aiRequest, getAiSettings, PENDING_IMPORT_KEY, startAiImport, startKnowledgeImport, waitForAiImport } from '../services/importers/aiImporter'
import { explanationComplete } from '../services/questions/choiceReasons'
import { bankPaused, retainAlignedExplanation, invalidateGenerated, explanationState, canGenerateQuestionExplanation, explanationVersion, explainBatch, applyExplanation } from '../services/importers/questionExplanation'
import { fetchAssistStatus, hintPenalty, writeAssistSettings, type AssistSettings } from '../services/assist/answerAssist'
import { scheduleRecall } from '../services/knowledge/recall'
import { ratingsFromRound } from '../services/knowledge/roundMemory'
import { applyResults, mistakeId } from '../services/mistakes/mistakeBook'
import { computeMastery, graphMetrics as computeGraphMetrics, type GraphMetrics } from '../services/knowledge/mastery'
import { clearQuizDraft, readQuizDraft, writeQuizDraft } from '../services/quiz/draft'
import { readLocal, removeLocal, writeLocal } from '../services/db/browserStorage'
import {
  clampBox,
  cloneStudySet,
  createId,
  mergeOcrPages,
  nextOptionLabel,
} from './reviewHelpers'
import * as reviewGetters from './reviewGetters'
import { createReviewState, type FileBatchSettings, type SettingsTab, type Station } from './reviewState'
import { requestCodeReview } from '../services/judge/codeReview'
import { canRequestLanguageReview, needsLanguageReview, requestLanguageReview } from '../services/judge/languageReview'
import { writeUiPrefs, type UiPrefs } from '../services/db/uiPrefs'

function answerSignature(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return JSON.stringify(value)
  return typeof value === 'string' ? value : ''
}

const PENDING_KNOWLEDGE_SET_KEY = 'review.pending-knowledge-set'
const MAX_BANK_ARCHIVE_BYTES = 50 * 1024 * 1024
const isBankArchiveFileName = (fileName: string) => /\.json$/i.test(String(fileName || '').trim())

let ocrPollTimer: ReturnType<typeof setTimeout> | null = null
let ocrPollGeneration = 0
let fileImportController: AbortController | null = null
/** What every question read from an image says about itself; anything else is a reason to look at that one. */
const readFromImage = /^(?:请对照原页核对识别(?:内容|结果和题框)|扫描识别可能漏字或缺图|未识别到标准答案)/
const retryingOrganizations = new Set<string>()
const pendingExplanations = new Map<string, Promise<string>>()

export const useReviewStore = defineStore('review', {
  state: createReviewState,

  getters: {
    enabledQuestions(state): ParsedQuestion[] {
      return reviewGetters.enabledQuestions(state)
    },
    totalAvailable(state): number {
      return reviewGetters.totalAvailable(state)
    },
    reviewQueueCount(state): number {
      return reviewGetters.reviewQueueCount(state)
    },
    availableQuizQuestions(state): ParsedQuestion[] {
      return reviewGetters.availableQuizQuestions(state)
    },
    answeredCount(state): number {
      return reviewGetters.answeredCount(state)
    },
    score(state): number {
      return reviewGetters.score(state)
    },
    filteredResults(state): GradedQuestion[] {
      return reviewGetters.filteredResults(state)
    },
    knowledgePoints(state): KnowledgePoint[] {
      return reviewGetters.knowledgePoints(state)
    },
    knowledgeMastery(state): Map<string, KnowledgeMastery> {
      return reviewGetters.knowledgeMastery(state)
    },
    graphMetrics(state): GraphMetrics {
      return reviewGetters.graphMetrics(state, this.knowledgeMastery)
    },
    recitationQueue(state): KnowledgePoint[] {
      return reviewGetters.recitationQueue(state, this.knowledgeMastery)
    },
    hasKnowledge(state): boolean {
      return Boolean(state.currentSet?.knowledge?.length)
    },
  },

  actions: {
    async init() {
      this.recentSets = await listStudySets()
      await this.resumeRound()
      const pendingId = readLocal(PENDING_IMPORT_KEY)
      if (!publicStudyMode() && pendingId) void this.resumeAiImport(pendingId)
      void this.refreshAssistStatus()
      void this.loadAiSettings()
      void this.loadSetSummaries()
    },

    /** Back to the round that was not handed in, with its bank and all that was written. */
    async resumeRound() {
      const draft = await readQuizDraft()
      const studySet = this.recentSets.find((item) => item.id === draft?.studySetId)
      this.keptRound = ''
      if (!draft || !studySet) return
      await this.loadStudySet(studySet, 'restore-draft')
      this.quizQuestions = draft.questions.map((question) => repairQuestionStructure(restoreLegacyWriting(question, studySet.sourceFile)))
        .filter((question) => !needsReadingPassage(question, studySet.origin))
      if (!this.quizQuestions.length) return this.goTo(1)
      this.answers = draft.answers
      this.answerWorkspaces = draft.answerWorkspaces ?? {}
      this.codeSubmissions = draft.codeSubmissions ?? {}
      this.codeReviews = draft.codeReviews ?? {}
      this.codeLanguages = draft.codeLanguages ?? {}
      this.hintUsage = draft.hintUsage ?? {}
      this.quizConfig = draft.config
      if (Object.values(this.answerWorkspaces).some(w => w.practiceReview)) {
        const { restoreQuizReviews } = await import('../services/workbench/round')
        restoreQuizReviews(this)
      }
      const activeId = draft.questions[draft.activeQuestionIndex]?.id
      this.activeQuestionIndex = Math.max(0, this.quizQuestions.findIndex((question) => question.id === activeId))
      this.unlockTo(3)
      this.persistQuizDraft()
    },

    async loadSetSummaries() {
      const sets = [...this.recentSets]
      const entries: [string, { sync: number; due: number; explored: number; total: number; attempted: number; mistakes: number; lastAttemptAt?: number }][] = []
      for (let i = 0; i < sets.length; i += 10) {
        const batch = await Promise.all(sets.slice(i, i + 10).map(async (set) => {
          const [reviewStats, knowledgeStats, mistakes] = await Promise.all([listReviewStats(set.id), listKnowledgeStats(set.id), listMistakes(set.id)])
          const points = set.knowledge ?? []
          const enabledIds = new Set(set.questions.filter((q) => isPracticeQuestion(q, set.origin)).map((q) => q.id))
          const metrics = computeGraphMetrics(points, computeMastery(points, set.questions, reviewStats, knowledgeStats), knowledgeStats)
          const lastAttemptAt = reviewStats.reduce((max, stat) => Math.max(max, stat.lastAttemptAt || 0), 0) || undefined
          return [set.id, {
            sync: metrics.sync, due: metrics.due, explored: metrics.explored, total: metrics.total,
            attempted: reviewStats.length,
            mistakes: mistakes.filter((entry) => !entry.resolved && enabledIds.has(entry.questionId)).length,
            ...(lastAttemptAt ? { lastAttemptAt } : {}),
          }] as [string, { sync: number; due: number; explored: number; total: number; attempted: number; mistakes: number; lastAttemptAt?: number }]
        }))
        entries.push(...batch)
      }
      const liveIds = new Set(this.recentSets.map((s) => s.id))
      this.setSummaries = Object.fromEntries(entries.filter(([id]) => liveIds.has(id)))
    },

    clearDailyTask() {
      this.dailyTaskQueue = null
    },

    async startDailyTask(mode: 'mistakes' | 'recite', bankIds: string[]) {
      const unique = [...new Set(bankIds.filter(Boolean))]
      if (!unique.length) return
      this.dailyTaskQueue = { mode, bankIds: unique }
      await this.advanceDailyTask()
    },

    async advanceDailyTask() {
      const queue = this.dailyTaskQueue
      if (!queue) return
      while (queue.bankIds.length) {
        const nextId = queue.bankIds.shift()!
        const set = this.recentSets.find((item) => item.id === nextId)
        if (!set) continue
        if (this.currentSet?.id !== set.id || (this.currentSet.bankVersion ?? 1) !== (set.bankVersion ?? 1)) {
          await this.loadStudySet(set)
        }
        this.viewingRevisionVersion = null
        if (queue.mode === 'mistakes') {
          const enabledIds = new Set(this.enabledQuestions.map((q) => q.id))
          const mistakeIds = this.mistakes.filter((m) => !m.resolved).map((m) => m.questionId).filter((id) => enabledIds.has(id))
          if (mistakeIds.length) {
            this.practiceMistakes(mistakeIds)
            if (!queue.bankIds.length) this.dailyTaskQueue = null
            return
          }
          continue
        }
        if (this.hasKnowledge) {
          if (this.graphMetrics.due === 0 && queue.bankIds.length) continue
          this.openStation('recite')
          if (this.graphMetrics.due > 20) queue.bankIds.unshift(nextId)
          if (!queue.bankIds.length) this.dailyTaskQueue = null
          return
        }
      }
      this.dailyTaskQueue = null
    },

    /** One entry point for practice: resume a running round, otherwise open the setup. */
    openPractice() {
      if (!this.currentSet) return this.unlockTo(2)
      if (this.quizQuestions.length && !this.results.length) {
        this.unlockTo(3)
        return
      }
      if (this.keptRound === this.currentSet.id) {
        void this.resumeRound().catch(() => { this.error = '没有打开上一轮练习，请刷新后重试。' })
        return
      }
      if (this.currentSet.inspectedDocument && this.currentSet.aiOrganization?.status !== 'complete') {
        this.goTo(1)
        return
      }
      // Asking to practise is the word a photo's questions wait for; the doubtful ones go on waiting.
      if (!this.enabledQuestions.length && this.acceptCleanOcr()) void this.saveCurrentSet().catch(() => { this.error = '确认结果暂未保存，请重试保存。' })
      if (!this.enabledQuestions.length && this.currentSet.questions.some((question) => !question.ignored)) {
        this.goTo(1)
        return
      }
      this.unlockedIndex = Math.max(this.unlockedIndex, 2)
      this.goTo(2)
    },

    goTo(index: number) {
      if (index < 0 || index > this.unlockedIndex) return
      this.station = null
      this.slideIndex = index
    },

    unlockTo(index: number) {
      this.unlockedIndex = Math.max(this.unlockedIndex, index)
      this.station = null
      this.slideIndex = index
    },

    openStation(station: Station, focusId: string | null = null) {
      if (!this.currentSet && station !== 'library' && station !== 'import') return
      this.station = station
      this.focusKnowledgeId = focusId
      window.scrollTo?.(0, 0)
    },

    openLibrary() {
      this.openStation('library')
    },

    async exportStudySet(setId?: string): Promise<string> {
      const targetId = setId || this.currentSet?.id
      const target = targetId
        ? (this.currentSet?.id === targetId ? this.currentSet : this.recentSets.find((s) => s.id === targetId))
        : null
      if (!target) throw new Error('未找到可导出的题库')
      const assets = await listStudyAssets(target.id)
      const { downloadStudyBankArchive } = await import('../services/db/bankArchive')
      return downloadStudyBankArchive(target, assets)
    },

    async persistBankArchive(file: File, useAi: boolean, signal?: AbortSignal): Promise<StudySet> {
      const text = await file.text()
      const { parseStudyBankArchive } = await import('../services/db/bankArchive')
      const { studySet, assets } = parseStudyBankArchive(text, file.name)
      if (!useAi || publicStudyMode()) studySet.aiReviewDisabled = true
      if (accountBanksEnabled() && this.syncNewBanks) studySet.bankSync = { revision: '', pending: true }
      await saveImportedStudySet(studySet, assets, signal)
      this.recentSets = [studySet, ...this.recentSets.filter((s) => s.id !== studySet.id)]
      return studySet
    },

    async importBankArchiveFile(file: File): Promise<StudySet> {
      if (this.importing || this.submitting) throw new Error('请等待当前任务完成后再导入题库')
      if (file.size > MAX_BANK_ARCHIVE_BYTES) throw new Error('题库文件不能超过 50MB')
      this.importing = true
      this.error = ''
      try {
        const studySet = await this.persistBankArchive(file, this.aiImportEnabled)
        this.quizConfig.reviewMode = 'random'
        await this.loadStudySet(studySet)
        void this.loadSetSummaries()
        return studySet
      } finally {
        this.importing = false
      }
    },

    async importFiles(files: File[], options?: Pick<FileBatchSettings, 'mode' | 'useAi' | 'instruction' | 'noteSource' | 'noteSelection' | 'fromChat'>) {
      if (!files.length || this.importing || this.submitting) return
      const batchId = createId('import')
      this.importBatch = files.map((file, index) => ({ id: `${batchId}_${index}`, name: file.name, status: 'queued' }))
      this.importBatchFiles = Object.fromEntries(files.map((file, index) => [this.importBatch[index].id, file]))
      this.importBatchSettings = {
        mode: options?.mode ?? this.importMode,
        useAi: options?.useAi ?? this.aiImportEnabled,
        instruction: options?.instruction,
        noteSource: options?.noteSource,
        noteSelection: options?.noteSelection,
        fromChat: options?.fromChat,
        textOcr: this.textOcrEnabled,
        material: { ...this.materialOptions, types: [...this.materialOptions.types] },
      }
      if (!this.materialOptions.types.includes('reading')) this.materialOptions.search = false
      await this.processFileImports(this.importBatchSettings)
    },

    async retryFailedImports() {
      if (this.importing || this.submitting || !this.importBatchSettings) return
      const failed = this.importBatch.filter((item) => item.status === 'failed' && this.importBatchFiles[item.id])
      if (!failed.length) return
      for (const item of failed) {
        item.status = 'queued'
        item.error = undefined
      }
      await this.processFileImports(this.importBatchSettings)
    },

    cancelFileImports() {
      if (!fileImportController) return
      this.importCancelRequested = true
      fileImportController.abort()
    },

    async processFileImports(settings: FileBatchSettings) {
      const controller = new AbortController()
      const { signal } = controller
      fileImportController = controller
      this.importing = true
      this.importCancelRequested = false
      this.error = ''
      const multiFile = this.importBatch.length > 1
      let singleResult: StudySet | undefined
      try {
        for (const item of this.importBatch) {
          if (item.status !== 'queued') continue
          if (signal.aborted) {
            item.status = 'cancelled'
            delete this.importBatchFiles[item.id]
            continue
          }
          item.status = 'processing'
          this.aiJob = null
          const onStep: OnStep = (step) => { item.step = step }
          try {
            const file = this.importBatchFiles[item.id]
            const isArchive = isBankArchiveFileName(file.name)
            const maxFileBytes = isArchive ? MAX_BANK_ARCHIVE_BYTES : 25 * 1024 * 1024
            if (file.size > maxFileBytes) throw new Error(isArchive ? '题库文件不能超过 50MB' : '文件不能超过 25MB')
            const { noteSource, noteSelection } = settings
            const noteIsCurrent = () => Boolean(noteSource?.studyScope && noteSource.studyScope === getStudyScope() && publicStudySignedIn())
            if (noteSelection && (!publicStudyMode() || settings.mode !== 'material' || multiFile || isArchive)) {
              throw new Error('请从当前账号的笔记创建练习。')
            }
            if (noteSource && (!noteIsCurrent() || settings.mode !== 'material' || multiFile || isArchive)) {
              throw new Error('笔记所属账号或出题范围已变化，请重新选择笔记。')
            }
            let set: StudySet
            if (isArchive) {
              set = await this.persistBankArchive(file, settings.useAi, signal)
            } else if (publicStudyMode()) {
              const imported = noteSelection
                ? await (await import('../services/importers/noteExercise')).importHostedNotes(file, noteSelection, settings.instruction, signal)
                : await (await import('../services/importers/publicImport')).importPublicFile(file, settings.mode, settings.mode === 'material' || settings.useAi, signal, settings.instruction, onStep)
              signal.throwIfAborted()
              onStep({ stage: 'save' })
              if (noteSource) {
                if (!noteIsCurrent()) throw new Error('学习账号已切换。')
                // Older hosts sent no per-section evidence. Preserve all selected
                // ranges so the learner can choose which passage to reopen.
                imported.questions = imported.questions?.map(row => ({ ...row, noteSource }))
              }
              const repair = settings.useAi && this.aiImportEnabled && publicStudySignedIn() && !noteSource && !noteSelection
              // A note must be reopened through its authorized revision. Do not
              // retain the selected text as another file in the question bank.
              set = await this.persistImportedFile(imported, undefined, {
                ...(!noteSource && !noteSelection && { file }), organize: false, aiReviewDisabled: !repair,
              }, undefined, signal)
              if (repair) this.publicRepairQueue.push({ id: set.id, explicit: false })
            } else if (settings.mode === 'questions' && settings.useAi) {
              set = await this.intakeQuestionBank(file, signal)
            } else if (settings.useAi) {
              if (!item.jobId) {
                this.aiJob = await startAiImport(file, settings.mode, settings.mode === 'material' ? settings.material : undefined)
                item.jobId = this.aiJob.id
              } else {
                writeLocal(PENDING_IMPORT_KEY, item.jobId)
              }
              signal.throwIfAborted()
              const imported = await waitForAiImport(item.jobId, (job) => { this.aiJob = job }, signal)
              signal.throwIfAborted()
              set = await this.persistImportedFile(imported, item.jobId, undefined, undefined, signal)
            } else {
              const { importStudyFile } = await import('../services/importers/fileImporter')
              let imported = await importStudyFile(file, { textOcrEnabled: settings.textOcr, onStep }, signal)
              if (multiFile) imported = await this.collectOcrImport(imported, signal)
              signal.throwIfAborted()
              set = await this.persistImportedFile(imported, item.jobId,
                {
                  ...(settings.mode === 'questions' ? { file } : {}),
                  organize: false,
                  aiReviewDisabled: true,
                }, undefined, signal)
            }
            item.studySetId = set.id
            item.importWarnings = set.importWarnings
            item.status = 'complete'
            delete this.importBatchFiles[item.id]
            if (item.jobId && readLocal(PENDING_IMPORT_KEY) === item.jobId) removeLocal(PENDING_IMPORT_KEY)
            if (!multiFile) singleResult = set
          } catch (cause) {
            if (signal.aborted) {
              item.status = 'cancelled'
              delete this.importBatchFiles[item.id]
              if (item.jobId) {
                await this.cancelAiImport(item.jobId)
                if (readLocal(PENDING_IMPORT_KEY) === item.jobId) removeLocal(PENDING_IMPORT_KEY)
              }
            } else {
              item.status = 'failed'
              item.error = formatModuleLoadError(cause, '导入没有完成，请重试。')
              if (this.aiJob?.status === 'failed' || this.aiJob?.status === 'cancelled' || (cause instanceof Error && 'status' in cause && cause.status === 404)) {
                item.jobId = undefined
              }
            }
          } finally {
            item.step = undefined
          }
        }
        if (singleResult) {
          // Somebody who has gone on to another page stays there. The chat shows a result of its own, so a running round
          // is left alone. But whoever waits on the import page sees what became of the file, whatever else is unfinished.
          const elsewhere = this.station ? this.station !== 'import' : this.slideIndex >= 2
          const activeQuiz = Boolean(this.quizQuestions.length && !this.results.length)
          if (!this.hostNavigating && !elsewhere && !(settings.fromChat && activeQuiz) && await this.openBeside(singleResult)) {
            this.setReviewMode('random')
            this.importBatch[0].opened = true
          }
        }
        void this.loadSetSummaries()
      } catch (error) {
        this.error = formatModuleLoadError(error, '打开导入结果失败')
      } finally {
        // Note retries must return to the host to revalidate revisions.
        if (settings.noteSelection || settings.noteSource) {
          this.importBatchFiles = {}
          this.importBatchSettings = null
        }
        fileImportController = null
        this.importing = false
        this.importCancelRequested = false
      }
    },

    /** Opens a bank. A round that was not handed in is kept (`keptRound`); where there is no room for that, nothing is opened. */
    async openBeside(set: StudySet) {
      if (this.quizQuestions.length && !this.results.length) {
        await this.persistQuizDraft(true)
        if (this.draftSaveError) return false
      }
      const round = (await readQuizDraft())?.studySetId
      this.keptRound = this.recentSets.find((item) => item.id === round)?.id ?? ''
      await this.loadStudySet(set)
      return true
    },

    async intakeQuestionBank(file: File, signal?: AbortSignal, persistId?: string) {
      signal?.throwIfAborted()
      if (file.size > 25 * 1024 * 1024) throw new Error('文件不能超过 25MB')
      if (publicStudyMode()) {
        const repair = publicStudySignedIn() && this.aiImportEnabled
        const { importPublicFile } = await import('../services/importers/publicImport')
        const imported = await importPublicFile(file, 'questions', repair, signal)
        signal?.throwIfAborted()
        const set = await this.persistImportedFile(imported, persistId, { file, organize: false, aiReviewDisabled: !repair }, undefined, signal)
        if (repair) this.publicRepairQueue.push({ id: set.id, explicit: false })
        return set
      }
      // Annotated Word banks can be used immediately, including on machines without a model.
      // Keep the existing full inspection pipeline for unstructured or ambiguous documents.
      if (/\.docx?$/i.test(file.name)) {
        const [{ importStudyFile }, { isAnnotatedWordBank }] = await Promise.all([
          import('../services/importers/fileImporter'),
          import('../services/importers/importedQuestions'),
        ])
        const imported = await importStudyFile(file, { textOcrEnabled: false }, signal).catch(error => {
          // DOCX has an independent server reader. A legacy DOC requires the local decoder,
          // and stale-deploy chunk errors should surface a reload hint instead of silently degrading.
          if (isDynamicModuleLoadError(error) || /\.doc$/i.test(file.name)) throw error
          return undefined
        })
        signal?.throwIfAborted()
        if (imported && isAnnotatedWordBank(imported)) {
          return this.persistImportedFile(imported, persistId, { file, organize: false }, undefined, signal)
        }
      }
      return this.persistImportedFile({
        title: file.name.replace(/\.[^.]+$/, '') || file.name,
        sourceFile: file.name,
        text: '',
        questions: [],
      }, persistId, { file, organize: true }, undefined, signal)
    },

    async retryAiOrganization(setId: string) {
      const saved = this.recentSets.find((set) => set.id === setId)
      if (!saved?.sourceAssetId || (saved.aiOrganization?.status !== 'failed' && !saved.aiOrganization?.resumeFromFile) || retryingOrganizations.has(setId)) return
      retryingOrganizations.add(setId)
      try {
        const updated = await retryOrganizingStudySet(setId, saved.aiOrganization.requestId, crypto.randomUUID())
        if (!updated?.aiOrganization) return
        const { aiOrganization } = updated
        this.recentSets = this.recentSets.map((set) => set.id === setId ? { ...set, aiOrganization } : set)
        if (this.currentSet?.id === setId) this.currentSet.aiOrganization = aiOrganization
      } catch (error) {
        this.error = error instanceof Error ? error.message : 'AI 整理重试保存失败'
      } finally {
        retryingOrganizations.delete(setId)
      }
    },

    async resumeAiImport(id = readLocal(PENDING_IMPORT_KEY)) {
      if (!id || this.importing) return
      this.importing = true
      this.error = ''
      try {
        const imported = await waitForAiImport(id, (job) => { this.aiJob = job })
        if (imported.questionLinks && !imported.questions) await this.applyKnowledgeResult(imported, readLocal(PENDING_KNOWLEDGE_SET_KEY))
        else {
          const set = await this.persistImportedFile(imported, id)
          this.quizConfig.reviewMode = 'random'
          await this.loadStudySet(set)
          void this.loadSetSummaries()
        }
        removeLocal(PENDING_IMPORT_KEY)
      } catch (error) {
        this.error = error instanceof Error ? error.message : '恢复导入失败'
      } finally {
        this.importing = false
      }
    },

    async cancelAiImport(jobId?: string) {
      const id = jobId ?? this.aiJob?.id ?? readLocal(PENDING_IMPORT_KEY)
      if (!id) return
      try {
        await aiRequest(`/imports/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
      } catch (error) {
        this.error = error instanceof Error ? error.message : '取消失败'
      }
    },

    async collectOcrImport(imported: ImportedText, signal: AbortSignal): Promise<ImportedText> {
      let ocr = imported.ocr
      if (!ocr?.jobId || ocr.status !== 'processing') return imported
      const jobId = ocr.jobId
      const assets = new Map(ocr.assets.map((asset) => [asset.id, asset]))
      const figures = new Map(imported.figureAssets?.map(asset => [asset.id, asset]))
      const warnings = new Set(imported.importWarnings)
      const unassigned = new Set(imported.unassignedFigureAssetIds)
      let text = imported.text
      const { fetchOcrUpdate } = await import('../services/importers/fileImporter')
      while (ocr.status === 'processing') {
        signal.throwIfAborted()
        const progress = await fetchOcrUpdate(jobId, ocr.processedPages ?? 0, signal)
        if (!progress.ocr) throw new Error('OCR 服务未返回页面')
        for (const asset of progress.ocr.assets) assets.set(asset.id, asset)
        for (const asset of progress.figureAssets ?? []) figures.set(asset.id, asset)
        for (const id of progress.unassignedFigureAssetIds ?? []) unassigned.add(id)
        for (const line of progress.importWarnings ?? []) warnings.add(line)
        ocr = { ...progress.ocr, pages: mergeOcrPages(ocr.pages, progress.ocr.pages) }
        text = progress.text || text
        if (ocr.status === 'processing') await new Promise((resolve) => setTimeout(resolve, 650))
      }
      if (ocr.status === 'failed') throw new Error(ocr.error || 'OCR 扫描失败')
      return { ...imported, text, ocr: { ...ocr, assets: [...assets.values()] },
        ...(figures.size && { figureAssets: [...figures.values()] }),
        ...(warnings.size && { importWarnings: [...warnings] }),
        ...(unassigned.size && { unassignedFigureAssetIds: [...unassigned] }) }
    },

    async persistImportedFile(
      imported: ImportedText, jobId?: string, source?: { file?: File; organize: boolean; aiReviewDisabled?: boolean },
      previousSetId?: string, signal?: AbortSignal,
    ): Promise<StudySet> {
      const now = Date.now()
      const knowledge = imported.knowledge?.length ? imported.knowledge : undefined
      const figureAssets = imported.figureAssets ?? []

      if (previousSetId) {
        const previous = (await getStoredStudySet(previousSetId))
          ?? this.recentSets.find((set) => set.id === previousSetId)
        if (previous) {
          if (jobId && previous.appliedRevisionJobs?.includes(jobId)) {
            this.recentSets = [previous, ...this.recentSets.filter((set) => set.id !== previous.id)]
            return previous
          }
          const existingAssets = await listStudyAssets(previous.id)
          const existingAssetIds = new Set(existingAssets.map((asset) => asset.id))
          const newFigureMap = new Map<string, string>()
          const incomingAssets = [...(imported.ocr?.assets ?? []), ...figureAssets]
          const remappedIncoming = incomingAssets.map((asset) => {
            const targetId = existingAssetIds.has(asset.id) ? createId('figure') : asset.id
            newFigureMap.set(asset.id, targetId)
            return targetId === asset.id ? asset : { ...asset, id: targetId }
          })
          const newAssets = importedAssetsToStudyAssets(remappedIncoming, previous.id, now)
          const knownFigures = new Set([...existingAssetIds, ...newFigureMap.values()])
          const missingCarry = (imported.questions ?? [])
            .flatMap(questionFigureIds)
            .filter((ref) => !newFigureMap.has(ref) && !existingAssetIds.has(ref))
          if (missingCarry.length) {
            throw new Error('上一版题图缺失，请重新打开原题库检查。')
          }
          const { buildQuestionsFromImport } = await import('../services/importers/importedQuestions')
          const { applyInPlaceRevision } = await import('../services/questions/revisionVersioning')
          const normalizedIncoming = buildQuestionsFromImport(
            imported,
            (ref) => newFigureMap.get(ref) ?? (existingAssetIds.has(ref) ? ref : undefined),
          )
          if (!normalizedIncoming.length && !knowledge) {
            throw new Error('没有识别到题目，请检查文件内容或使用 AI 整理')
          }
          if (source && !source.aiReviewDisabled) {
            for (const question of normalizedIncoming) validateIntakeQuestion(question)
          }
          const assignedFigures = new Set(normalizedIncoming.flatMap(questionFigureIds))
          const unassignedFigures = [...knownFigures].filter((fid) =>
            fid !== previous.sourceAssetId && !assignedFigures.has(fid) && newFigureMap.has(fid),
          )
          const updated = applyInPlaceRevision(previous, normalizedIncoming, imported.revisionOps, {
            title: imported.title,
            knowledge: knowledge ?? previous.knowledge,
            importWarnings: imported.importWarnings,
            unassignedFigureAssetIds: unassignedFigures.length ? unassignedFigures : previous.unassignedFigureAssetIds,
            revisionSummary: imported.revisionSummary,
            jobId,
            now,
          })
          if (newAssets.length) await saveStudyAssets(newAssets)
          await saveStudySet(updated, previous)
          const persisted = (await getStoredStudySet(updated.id)) ?? (updated.bankSync ? { ...updated, bankSync: { ...updated.bankSync, pending: true } } : updated)
          this.recentSets = [persisted, ...this.recentSets.filter((set) => set.id !== persisted.id)]
          return persisted
        }
      }

      const id = jobId ? `set_${jobId}` : createId('set')
      const existing = this.recentSets.find((set) => set.id === id)
      if (existing) return existing
      const sourceAssetId = source?.file ? `${id}_source` : undefined
      const isDocx = /\.docx$/i.test(imported.sourceFile)
      const figureIds = new Set(figureAssets.map(({ id }) => id))
      const assets = importedAssetsToStudyAssets([...(imported.ocr?.assets ?? []), ...figureAssets], id, now)
      // Fallback cross-bank figure copy when previousSetId was not found in local storage.
      const copies = new Map<string, string>()
      if (previousSetId) {
        const carry = new Set((imported.questions ?? []).flatMap(questionFigureIds).filter((ref) => !figureIds.has(ref)))
        if (carry.size) {
          for (const original of await listStudyAssets(previousSetId)) {
            if (!carry.has(original.id)) continue
            const copyId = createId('figure')
            copies.set(original.id, copyId)
            figureIds.add(copyId)
            assets.push({ ...original, id: copyId, studySetId: id, createdAt: now })
          }
          if (copies.size !== carry.size) throw new Error('上一版题图缺失，请重新打开原题库检查。')
        }
      }
      const { buildQuestionsFromImport } = await import('../services/importers/importedQuestions')
      const questions = buildQuestionsFromImport(imported, ref => figureIds.has(ref) ? ref : copies.get(ref))
      if (!questions.length && !knowledge && !imported.ocr?.pages.length && !source?.organize) {
        throw new Error('没有识别到题目，请检查文件内容或使用 AI 整理')
      }
      if (source && !source.aiReviewDisabled) {
        for (const question of questions) validateIntakeQuestion(question)
      }
      const assignedFigures = new Set(questions.flatMap(questionFigureIds))
      const unassignedFigures = [...figureIds].filter((id) => !assignedFigures.has(id))
      const studySet: StudySet = {
        id,
        bankVersion: 1,
        ...(source?.file && accountBanksEnabled() && this.syncNewBanks && {
          bankSync: { revision: '', pending: true, ...(source.aiReviewDisabled === false && { preparing: true }) },
        }),
        title: imported.title,
        sourceFile: imported.sourceFile,
        ...(sourceAssetId ? { sourceAssetId } : {}),
        ...(isDocx && figureAssets.length ? { docxFigureRecovery: { addedQuestionIds: [] } } : {}),
        ...(isDocx && questions.some((question) => question.sourceSection) ? { docxSectionsRecovered: true, docxChoicesRecovered: true } : {}),
        ...(source?.aiReviewDisabled ? { aiReviewDisabled: true } : {}),
        ...(source?.organize ? { inspectedDocument: true as const, aiOrganization: { status: 'queued' as const, requestId: crypto.randomUUID() } } : {}),
        questions,
        knowledge,
        origin: knowledge ? 'material' : 'questions',
        typeReview: imported.typeReview,
        importWarnings: imported.importWarnings?.length ? imported.importWarnings : undefined,
        ...(unassignedFigures.length ? { unassignedFigureAssetIds: unassignedFigures } : {}),
        ocr: imported.ocr
          ? {
            enabled: true,
            mode: imported.ocr.mode,
            sourceKind: imported.ocr.sourceKind,
            jobId: imported.ocr.jobId,
            status: imported.ocr.status,
            processedPages: imported.ocr.processedPages,
            totalPages: imported.ocr.totalPages,
            error: imported.ocr.error,
            pages: imported.ocr.pages,
          }
          : undefined,
        createdAt: now,
        updatedAt: now,
      }
      if (source?.file && sourceAssetId) assets.push({
        id: sourceAssetId,
        studySetId: id,
        mimeType: source.file.type || 'application/octet-stream',
        width: 0,
        height: 0,
        blob: source.file,
        createdAt: now,
      })
      await saveImportedStudySet(studySet, assets, signal)
      this.recentSets = [studySet, ...this.recentSets]
      return studySet
    },

    async rollbackStudySetVersion(targetVersion: number): Promise<StudySet> {
      if (!this.currentSet) throw new Error('当前没有打开题库。')
      const current = (await getStoredStudySet(this.currentSet.id)) ?? this.currentSet
      const { rollbackStudySetSnapshot } = await import('../services/questions/revisionVersioning')
      const restored = rollbackStudySetSnapshot(current, targetVersion)
      await saveStudySet(restored, current)
      const persisted = (await getStoredStudySet(restored.id)) ?? (restored.bankSync ? { ...restored, bankSync: { ...restored.bankSync, pending: true } } : restored)
      this.recentSets = [persisted, ...this.recentSets.filter((set) => set.id !== persisted.id)]
      this.viewingRevisionVersion = null
      await this.loadStudySet(persisted, 'refresh-bank')
      void this.loadSetSummaries()
      return persisted
    },

    async loadStudySet(studySet: StudySet, mode: 'open' | 'preserve-draft' | 'restore-draft' | 'refresh-bank' = 'open') {
      this.stopOcrPolling()
      this.browserOcrDraft = null
      this.browserOcrMessage = ''
      this.viewingRevisionVersion = null
      if (mode === 'open' && !this.keptRound) void clearQuizDraft()
      this.quizQuestions = []
      this.results = []
      this.latestAttempt = null
      this.attemptId = ''
      this.answers = {}
      this.answerWorkspaces = {}
      this.codeSubmissions = {}
      this.codeReviews = {}
      this.codeLanguages = {}
      this.hintUsage = {}
      this.unlockedIndex = 1
      this.loadedStudySetId = ''
      if (this.currentSet?.id !== studySet.id) delete this.quizConfig.sourceSections
      this.currentSet = cloneStudySet(studySet)
      const activeSet = this.currentSet
      const questions = activeSet.questions.map((question) =>
        retainAlignedExplanation(question, repairQuestionStructure(restoreLegacyWriting(question, studySet.sourceFile))))
      const repaired = questions.some((question, index) => question !== activeSet.questions[index])
      if (repaired) {
        activeSet.questions = questions
        this.recentSets = this.recentSets.map((set) => set.id === studySet.id ? { ...set, questions } : set)
      }
      this.quizConfig.count = Math.min(20, Math.max(1, studySet.questions.length))
      // During startup init() picks the destination after validating the draft.
      // Visiting preview or graph here would load their assets even for a resumed quiz.
      const navigate = mode !== 'restore-draft' && mode !== 'refresh-bank'
      if (navigate) this.unlockTo(1)
      const { station, slideIndex } = this
      if (repaired) await saveStudySet(activeSet)
      if (!studySet.inspectedDocument && studySet.sourceAssetId && !studySet.docxFigureRecovery && /\.docx$/i.test(studySet.sourceFile) &&
        (studySet.unassignedFigureAssetIds?.length || studySet.questions.some((question) => questionFigureIds(question).length))) {
        const { restoreStoredDocxFigures } = await import('../services/importers/restoreStoredDocxFigures')
        const saved = await restoreStoredDocxFigures(studySet).catch(() => undefined)
        if (saved) {
          this.recentSets = this.recentSets.map((set) => set.id === saved.id ? saved : set)
          if (this.currentSet === activeSet) {
            applyDocxFigureSnapshot(activeSet, saved)
            if (activeSet.questions.length > studySet.questions.length) void this.loadSetSummaries()
          }
        }
      }
      if (this.currentSet !== activeSet) return
      if (!activeSet.inspectedDocument && activeSet.sourceAssetId && /\.docx$/i.test(activeSet.sourceFile) &&
        (!activeSet.docxSectionsRecovered || !activeSet.docxChoicesRecovered)) {
        const { restoreStoredDocxQuestions } = await import('../services/importers/restoreStoredDocxQuestions')
        const saved = await restoreStoredDocxQuestions(activeSet).catch(() => undefined)
        if (saved) {
          this.recentSets = this.recentSets.map((set) => set.id === saved.id ? saved : set)
          if (this.currentSet === activeSet) {
            applyDocxSectionSnapshot(activeSet, saved)
            applyDocxChoiceSnapshot(activeSet, saved)
          }
        }
      }
      if (this.currentSet !== activeSet) return
      const { restoreStoredWordKeys } = await import('../services/importers/exportedWordRecovery')
      const recovered = await restoreStoredWordKeys(activeSet, () => this.currentSet === activeSet).catch(() => undefined)
      if (this.currentSet !== activeSet) return
      if (recovered) {
        this.recentSets = this.recentSets.map(set => set.id === recovered.id ? recovered : set)
        activeSet.questions = recovered.questions
        activeSet.aiSupplemented = recovered.aiSupplemented
        activeSet.updatedAt = recovered.updatedAt
        void this.loadSetSummaries()
      }
      this.loadedStudySetId = activeSet.id
      this.reviewStats = await listReviewStats(studySet.id)
      this.knowledgeStats = await listKnowledgeStats(studySet.id)
      ;[this.mistakes, this.snapshots] = await Promise.all([listMistakes(studySet.id), listSnapshots(studySet.id)])
      const [latest] = await listAttempts(studySet.id)
      if (this.currentSet?.id !== studySet.id) return
      this.latestAttempt = latest ?? null
      this.roundSummary = null
      // Whoever has already gone on to another page stays there.
      if (navigate && studySet.knowledge?.length && this.station === station && this.slideIndex === slideIndex) this.openStation('graph')
      await this.loadAssetUrls(studySet.id)
      this.clampQuizCount()
      if (this.currentSet?.id === studySet.id && studySet.ocr?.jobId && studySet.ocr.status === 'processing') {
        this.startOcrPolling(studySet.ocr.jobId)
      }
    },

    async clearRecentSets() {
      await clearQuizDraft()
      await clearStudySets()
      if (publicStudyMode()) await import('../services/knowledge/publicKnowledge').then(m => m.forgetKnowledgeDraft())
      this.recentSets = []
      this.setSummaries = {}
      this.dailyTaskQueue = null
      this.keptRound = ''
      this.resetActiveStudySet()
    },

    async renameStudySet(id: string, title: string, group?: string) {
      if (this.importing || this.submitting) throw new Error('请等待当前操作结束后再改名')
      const name = title.trim()
      if (!name || name.length > 120) throw new Error('题库名称需为 1 至 120 个字符')
      const set = this.currentSet?.id === id ? this.currentSet : this.recentSets.find((item) => item.id === id)
      if (!set) throw new Error('题库已不存在')
      const nextGroup = group === undefined ? set.group : (group.trim().slice(0, 40) || undefined)
      const updatedAt = Date.now()
      const nextSet: StudySet = { ...set, title: name, updatedAt }
      if (nextGroup) nextSet.group = nextGroup
      else delete nextSet.group
      await saveStudySet(nextSet)
      if (this.currentSet?.id === id) {
        Object.assign(this.currentSet, { title: name, updatedAt })
        if (nextGroup) this.currentSet.group = nextGroup
        else delete this.currentSet.group
      }
      this.recentSets = await listStudySets()
    },

    async deleteStudySet(id: string) {
      if (this.importing || this.submitting) throw new Error('请等待当前操作结束后再删除')
      const activeOcr = this.currentSet?.id === id ? this.currentSet.ocr : undefined
      if (activeOcr?.status === 'processing') this.stopOcrPolling()
      try {
        await deleteStoredStudySet(id)
      } catch (cause) {
        if (this.currentSet?.id === id && activeOcr?.status === 'processing' && activeOcr.jobId) this.startOcrPolling(activeOcr.jobId)
        throw cause
      }
      await clearQuizDraft(id)
      if (this.keptRound === id) this.keptRound = ''
      if (publicStudyMode()) await import('../services/knowledge/publicKnowledge').then(m => m.forgetKnowledgeDraft(id))
      if (this.currentSet?.id === id) this.resetActiveStudySet()
      this.recentSets = this.recentSets.filter((set) => set.id !== id)
      delete this.setSummaries[id]
      if (this.dailyTaskQueue) {
        this.dailyTaskQueue.bankIds = this.dailyTaskQueue.bankIds.filter((bankId) => bankId !== id)
        if (!this.dailyTaskQueue.bankIds.length) this.dailyTaskQueue = null
      }
      this.openLibrary()
    },

    resetActiveStudySet() {
      this.stopOcrPolling()
      this.loadedStudySetId = ''
      this.currentSet = null
      this.replaceAssetUrls({})
      this.reviewStats = []
      this.knowledgeStats = []
      this.mistakes = []
      this.snapshots = []
      this.roundSummary = null
      this.station = null
      this.focusKnowledgeId = null
      this.attemptId = ''
      this.latestAttempt = null
      this.hintUsage = {}
      this.quizQuestions = []
      this.answers = {}
      this.answerWorkspaces = {}
      this.codeSubmissions = {}
      this.codeReviews = {}
      this.codeLanguages = {}
      this.results = []
      this.resultFilter = 'all'
      this.showStandardAnswers = false
      this.browserOcrDraft = null
      this.browserOcrMessage = ''
      this.slideIndex = 0
      this.unlockedIndex = 0
    },

    updateQuestion(id: string, patch: Partial<ParsedQuestion>) {
      const question = this.currentSet?.questions.find((item) => item.id === id)
      if (!question) return
      const previousVersion = explanationVersion(question)
      const substantiveEdit = (
        patch.stem !== undefined
        || patch.answer !== undefined
        || patch.options !== undefined
        || patch.passage !== undefined
        || patch.blankAnswers !== undefined
        || patch.type !== undefined
      )
      if (patch.answer !== undefined && !patch.blankAnswers) question.blankAnswers = undefined
      if (patch.type !== undefined) question.suggestedType = undefined
      const wasBlank = question.type === 'blank'
      Object.assign(question, patch)
      if (question.workbench) {
        if (question.type !== 'short' || question.options.length || question.passage || question.figureAssetIds?.length) delete question.workbench
        else if (patch.stem !== undefined) question.workbench = { ...question.workbench, task: question.stem }
      }
      if (substantiveEdit && question.type === 'choice') Object.assign(question, inspectOrderedChoice(question))
      if (patch.explanation !== undefined) {
        question.explanationEdited = patch.explanationSource !== 'ai'
        delete question.explanationTask
      }
      if (explanationVersion(question) !== previousVersion) {
        if (patch.explanation === undefined) invalidateGenerated(question, true)
        // Trying a manual choice key and clearing it should bring back the same suggestion.
        if (substantiveEdit && (wasBlank || patch.stem !== undefined || patch.options !== undefined ||
          patch.passage !== undefined || patch.type !== undefined || patch.blankAnswers !== undefined)) {
          delete question.suggestedAnswer
          delete question.suggestedOptions
          delete question.answerRepairNote
        }
      }
      if (substantiveEdit && (wasBlank || question.type === 'blank')) {
        Object.assign(question, withBlankReview(question))
      }
      if (substantiveEdit && patch.verification === undefined && question.verification) {
        delete question.verification
      }
      if (patch.enabled !== undefined && patch.enabled) {
        question.ignored = false
        if (question.ocrReviewState === 'ignored') question.ocrReviewState = question.visual ? 'needs_review' : undefined
      }
      question.confidence = Math.max(question.confidence, 0.7)
      this.touchCurrentSet()
    },

    confirmQuestionAnswer(id: string, useSuggestion = false) {
      const question = this.currentSet?.questions.find((item) => item.id === id)
      if (!question || !(question.answerNeedsReview || question.optionNeedsReview || question.verification?.status === 'needs_review')) return
      if (useSuggestion) {
        if (!question.suggestedAnswer || !canConfirmSuggestedAnswer(question)) return
        if (question.suggestedOptions) question.options = question.suggestedOptions.map((option) => ({ ...option }))
        question.answer = question.suggestedAnswer
        if (question.type === 'blank') delete question.blankAnswers
        question.answerSource = 'ai'
        const reason = question.answerRepairNote?.trim()
        if (reason && !question.explanation?.trim()) {
          question.explanation = reason
          question.explanationSource = 'ai'
        }
      } else {
        if (!canConfirmQuestionAnswer(question)) return
        if (question.answerSource === 'missing') delete question.answerSource
      }
      // A task created while the key was missing does not describe the accepted rationale.
      delete question.explanationTask
      if (question.type === 'blank') Object.assign(question, repairQuestionStructure(question))
      const verificationIssues = new Set(question.verification?.issues ?? [])
      if (question.verification?.status === 'needs_review') {
        question.verification = {
          ...question.verification,
          status: 'verified',
          manuallyConfirmed: true,
          issues: [],
        }
        question.confidence = Math.max(question.confidence, 0.85)
      }
      delete question.answerNeedsReview
      delete question.optionNeedsReview
      delete question.suggestedAnswer
      delete question.suggestedOptions
      delete question.answerRepairNote
      question.warnings = question.warnings.filter((warning) =>
        !verificationIssues.has(warning)
        && !['答案与选项不匹配', '选择项不完整或重复', '选项格式无效'].some((prefix) => warning.startsWith(prefix))
        && warning !== orderedChoiceWarning && warning !== '未确定标准答案，提交后需自评' && warning !== '未识别到标准答案'
        && warning !== '独立盲解或素材溯源复核未完成，请人工核对答案与条件',
      )
      if (isChoiceQuestion(question)) question.answer = canonicalChoiceKey(question.answer)
      this.touchCurrentSet()
      this.clampQuizCount()
      if (useSuggestion) {
        const confirmedSet = this.currentSet
        void this.saveCurrentSet().catch(() => {
          if (this.currentSet === confirmedSet) this.error = '确认结果暂未保存，请重试保存。'
        })
      }
    },

    ocrConfirmationBlock(question: ParsedQuestion) {
      const visual = question.visual
      if (!visual || !this.assetUrls[visual.assetId]) return '原页图像缺失，请重新导入。'
      if (visual.textOnly && !question.figureAssetIds?.length && promptNeedsImage(question)) {
        return '题框未包含题干引用的图表，请重新框选完整条件。'
      }
      const page = this.currentSet?.ocr?.pages.find(item => item.assetId === visual.assetId)
      if (!page) return '' // An exported archive retains the crop but not the OCR job.
      const other = this.currentSet!.questions.flatMap(q => q.id !== question.id && !q.ignored && q.visual ? [q.visual] : [])
      return cropConflict(visual, page, other)
    },

    confirmOcrQuestion(id: string) {
      this.confirmOcrQuestions([id])
    },

    /** Questions read from a photo or a scan that nothing speaks against: they wait only because they were read. */
    cleanOcrQuestions(): ParsedQuestion[] {
      return (this.currentSet?.questions ?? []).filter(question => question.ocrReviewState === 'needs_review' && !question.ignored
        && !question.visual?.hidePreview && question.warnings.every(reason => readFromImage.test(reason)) && !this.ocrConfirmationBlock(question))
    },

    /** Takes them all in at once; returns how many. */
    acceptCleanOcr(): number {
      const ids = this.cleanOcrQuestions().map(question => question.id)
      this.confirmOcrQuestions(ids)
      return ids.length
    },

    confirmOcrQuestions(ids: string[]) {
      const set = this.currentSet
      if (!set) return
      const wanted = new Set(ids)
      const questions = set.questions.filter(question => wanted.has(question.id) && !question.ignored
        && question.ocrReviewState === 'needs_review' && !this.ocrConfirmationBlock(question))
      if (!questions.length) return
      for (const question of questions) {
        question.ocrReviewState = 'confirmed'
        question.warnings = question.warnings.filter(reason =>
          !/^(?:请对照原页核对|请对照原页确认|题框|题干提到图表|未能分出单题|标答和题干同行)/.test(reason))
      }
      const touched = new Set(questions.map(question => question.visual?.assetId))
      for (const page of set.ocr?.pages ?? []) {
        if (!touched.has(page.assetId)) continue
        const pending = set.questions.some(q => q.visual?.assetId === page.assetId && !q.ignored && q.ocrReviewState === 'needs_review')
        page.pageReviewState = pending ? 'needs_review' : 'confirmed'
      }
      this.touchCurrentSet()
      this.clampQuizCount()
    },

    updateQuestionVisual(id: string, box: OcrBox) {
      const question = this.currentSet?.questions.find((item) => item.id === id)
      if (!question?.visual) return
      question.visual = {
        ...question.visual,
        hidePreview: false,
        textOnly: false,
        source: 'manual',
        box: clampBox(box),
        engine: 'manual',
      }
      question.confidence = Math.max(question.confidence, 0.75)
      question.ocrReviewState = question.ignored ? 'ignored' : 'needs_review'
      invalidateGenerated(question, true)
      this.touchCurrentSet()
      this.clampQuizCount()
    },

    addManualQuestionBox(pageNumber: number, box: OcrBox): string {
      if (!this.currentSet?.ocr) return ''
      const page = this.currentSet.ocr.pages.find((item) => item.pageNumber === pageNumber)
      if (!page) return ''

      const questions = this.currentSet.questions
      const pageQuestions = questions.filter((question) => question.visual?.pageNumber === pageNumber)
      const id = createId('q_manual')
      const question = createManualVisualQuestion(id, page, clampBox(box), pageQuestions.length + 1)

      const lastPageQuestionIndex = questions.reduce((lastIndex, item, index) => (
        item.visual?.pageNumber === pageNumber ? index : lastIndex
      ), -1)
      questions.splice(lastPageQuestionIndex + 1 || questions.length, 0, question)

      page.candidateCount = questions.filter((item) => item.visual?.pageNumber === pageNumber && !item.ignored).length
      page.pageReviewState = question.ocrReviewState
      this.touchCurrentSet()
      this.clampQuizCount()
      return id
    },

    setQuestionIgnored(id: string, ignored: boolean) {
      const question = this.currentSet?.questions.find((item) => item.id === id)
      if (!question) return
      question.ignored = ignored
      question.enabled = !ignored
      question.ocrReviewState = question.visual ? (ignored ? 'ignored' : 'needs_review') : undefined
      this.touchCurrentSet()
      this.clampQuizCount()
    },

    setPageIgnored(pageNumber: number, ignored: boolean) {
      const questions = this.currentSet?.questions.filter((question) => question.visual?.pageNumber === pageNumber)
      if (!questions?.length) return
      questions.forEach((question) => {
        question.ignored = ignored
        question.enabled = !ignored
        question.ocrReviewState = ignored ? 'ignored' : 'needs_review'
      })

      const page = this.currentSet?.ocr?.pages.find((item) => item.pageNumber === pageNumber)
      if (page) {
        page.pageReviewState = ignored ? 'ignored' : 'needs_review'
      }

      this.touchCurrentSet()
      this.clampQuizCount()
    },

    updateOption(questionId: string, optionIndex: number, patch: Partial<QuestionOption>) {
      const question = this.currentSet?.questions.find((item) => item.id === questionId)
      const option = question?.options[optionIndex]
      if (!option) return
      this.updateQuestion(questionId, { options: question.options.map((o, i) => i === optionIndex ? { ...o, ...patch } : o) })
    },

    addOption(questionId: string) {
      const question = this.currentSet?.questions.find((item) => item.id === questionId)
      if (!question) return
      this.updateQuestion(questionId, { options: [...question.options, { label: nextOptionLabel(question.options), text: '' }] })
    },

    removeOption(questionId: string, optionIndex: number) {
      const question = this.currentSet?.questions.find((item) => item.id === questionId)
      if (!question) return
      this.updateQuestion(questionId, { options: question.options.filter((_, i) => i !== optionIndex) })
    },

    splitQuestion(id: string) {
      const questions = this.currentSet?.questions
      if (!questions) return

      const index = questions.findIndex((question) => question.id === id)
      const question = questions[index]
      if (!question) return

      const pieces = question.answer.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean)
      if (pieces.length < 2) return

      question.answer = pieces[0]
      questions.splice(index + 1, 0, {
        ...structuredClone(question),
        id: createId('q'),
        answer: pieces.slice(1).join('\n\n'),
        raw: pieces.slice(1).join('\n\n'),
        confidence: 0.55,
        warnings: ['由拆分生成，请检查题干和答案'],
      })
      this.touchCurrentSet()
    },

    mergeWithNext(id: string) {
      const questions = this.currentSet?.questions
      if (!questions) return

      const index = questions.findIndex((question) => question.id === id)
      const current = questions[index]
      const next = questions[index + 1]
      if (!current || !next) return

      current.answer = [current.answer, next.answer].filter(Boolean).join('\n\n')
      current.raw = [current.raw, next.raw].filter(Boolean).join('\n\n')
      current.warnings = Array.from(new Set([...current.warnings, '已与下一题合并']))
      for (const field of questionFigureFields) {
        const ids = next[field]
        if (ids?.length) current[field] = [...new Set([...(current[field] ?? []), ...ids])]
      }
      questions.splice(index + 1, 1)
      this.touchCurrentSet()
    },

    moveQuestion(id: string, targetIndex: number) {
      const questions = this.currentSet?.questions
      if (!questions) return

      const fromIndex = questions.findIndex((question) => question.id === id)
      if (fromIndex < 0) return

      const [question] = questions.splice(fromIndex, 1)
      const nextIndex = Math.max(0, Math.min(targetIndex, questions.length))
      questions.splice(nextIndex, 0, question)
      this.touchCurrentSet()
    },

    setAllQuestionsEnabled(enabled: boolean) {
      const questions = this.currentSet?.questions
      if (!questions) return
      questions.forEach((question) => {
        question.enabled = enabled && !question.ignored
      })
      this.touchCurrentSet()
    },

    disableLowConfidence(threshold = 0.65) {
      const questions = this.currentSet?.questions
      if (!questions) return
      questions.forEach((question) => {
        if (question.confidence < threshold) {
          question.enabled = false
          question.ignored = true
          question.ocrReviewState = 'ignored'
        }
      })
      this.touchCurrentSet()
    },

    setMissingAnswerType(type: QuestionType) {
      const questions = this.currentSet?.questions
      if (!questions) return
      questions.forEach((question) => {
        if (!question.answer.trim()) {
          question.type = type
          if (type !== 'short') delete question.workbench
          question.confidence = Math.max(question.confidence, 0.7)
        }
      })
      this.touchCurrentSet()
    },

    async saveCurrentSet() {
      if (!this.currentSet) return
      this.currentSet.updatedAt = Date.now()
      await saveStudySet(this.currentSet)
      this.recentSets = await listStudySets()
    },

    startOcrPolling(jobId: string) {
      this.stopOcrPolling()
      const generation = ocrPollGeneration
      this.ocrPolling = true

      const tick = async () => {
        const done = await this.pollOcrJob(jobId).catch((error: unknown) => {
          if (generation === ocrPollGeneration && this.currentSet?.ocr?.jobId === jobId) {
            this.currentSet.ocr.status = 'failed'
            this.currentSet.ocr.error = error instanceof Error ? error.message : 'OCR 轮询失败'
            this.touchCurrentSet()
          }
          return true
        })

        if (generation !== ocrPollGeneration) return
        if (done || this.currentSet?.ocr?.jobId !== jobId) {
          this.ocrPolling = false
          ocrPollTimer = null
          return
        }

        ocrPollTimer = setTimeout(tick, 1400)
      }

      ocrPollTimer = setTimeout(tick, 650)
    },

    stopOcrPolling() {
      ocrPollGeneration += 1
      if (ocrPollTimer) {
        clearTimeout(ocrPollTimer)
        ocrPollTimer = null
      }
      this.ocrPolling = false
    },

    async pollOcrJob(jobId: string): Promise<boolean> {
      if (!this.currentSet?.ocr || this.currentSet.ocr.jobId !== jobId) return true

      const set = this.currentSet
      const { fetchOcrUpdate } = await import('../services/importers/fileImporter')
      const imported = await fetchOcrUpdate(jobId, set.ocr?.processedPages ?? 0)
      if (!this.ocrPolling || this.currentSet !== set) return true
      await this.mergeOcrUpdate(imported)
      return imported.ocr?.status !== 'processing'
    },

    async mergeOcrUpdate(imported: ImportedText) {
      const set = this.currentSet
      const currentOcr = set?.ocr
      if (!set || !currentOcr || !imported.ocr) return

      const existingPages = currentOcr.pages
      const newlyRecognizedPages = imported.ocr.pages.filter(page => {
        if (page.engine === 'pending') return false
        const previous = existingPages.find(item => item.pageNumber === page.pageNumber)
        return !previous || previous.engine === 'pending' || (!previous.lines.length && !previous.candidates?.length &&
          !set.questions.some(q => q.visual?.pageNumber === page.pageNumber))
      })
      const assets = [...imported.ocr.assets, ...(imported.figureAssets ?? [])]
      if (assets.length) await saveStudyAssets(importedAssetsToStudyAssets(assets, set.id, Date.now()))
      if (this.currentSet !== set || !this.ocrPolling) return

      set.ocr = {
        ...currentOcr,
        jobId: imported.ocr.jobId ?? currentOcr.jobId,
        status: imported.ocr.status,
        processedPages: imported.ocr.processedPages,
        totalPages: imported.ocr.totalPages,
        error: imported.ocr.error,
        pages: mergeOcrPages(existingPages, imported.ocr.pages),
      }

      if (newlyRecognizedPages.length) {
        const { buildQuestionsFromImport } = await import('../services/importers/importedQuestions')
        const available = new Set([...(imported.figureAssets ?? []).map(asset => asset.id), ...Object.keys(this.assetUrls)])
        const questions = buildQuestionsFromImport({ ...imported, ocr: { ...imported.ocr, pages: newlyRecognizedPages } },
          ref => available.has(ref) ? ref : undefined, Object.keys(this.assetUrls))
        set.questions.push(...questions)
        this.quizConfig.count = Math.min(20, Math.max(1, this.enabledQuestions.length))
      }

      const knownFigures = new Set([...(set.unassignedFigureAssetIds ?? []), ...(imported.figureAssets ?? []).map(asset => asset.id)])
      for (const id of set.questions.flatMap(questionFigureIds)) knownFigures.delete(id)
      if (knownFigures.size || set.unassignedFigureAssetIds) set.unassignedFigureAssetIds = [...knownFigures]
      if (imported.importWarnings?.length) set.importWarnings = [...new Set([...(set.importWarnings ?? []), ...imported.importWarnings])]
      await this.saveCurrentSet()
      if (assets.length && this.currentSet === set) await this.loadAssetUrls(set.id)
    },

    async requestBrowserRescan(pageNumber: number) {
      if (!this.currentSet?.ocr) return
      const page = this.currentSet.ocr.pages.find((item) => item.pageNumber === pageNumber)
      if (!page) return
      const assetUrl = this.assetUrls[page.assetId]
      if (!assetUrl) {
        this.browserOcrMessage = '当前页图像尚未加载，稍后再试。'
        return
      }

      this.browserOcrBusy = true
      this.browserOcrMessage = '正在准备浏览器 OCR 重扫...'
      this.browserOcrDraft = null

      try {
        const { rescanPageWithBrowserOcr } = await import('../services/importers/browserOcr')
        const draft = await rescanPageWithBrowserOcr(page, assetUrl)
        this.browserOcrDraft = {
          ...draft,
          engine: 'browser_onnx',
          pageReviewState: draft.pageReviewState ?? 'needs_review',
        }
        this.browserOcrMessage = `浏览器 OCR 已生成第 ${pageNumber} 页结果，确认后可采用。`
      } catch (error) {
        this.browserOcrMessage = error instanceof Error ? error.message : '浏览器 OCR 重扫失败。'
      } finally {
        this.browserOcrBusy = false
      }
    },

    async adoptBrowserOcrDraft() {
      if (!this.currentSet?.ocr || !this.browserOcrDraft) return
      const draft = this.browserOcrDraft
      this.currentSet.ocr.pages = mergeOcrPages(
        this.currentSet.ocr.pages.filter((page) => page.pageNumber !== draft.pageNumber),
        [draft],
      )
      const { buildQuestionsFromOcrPages } = await import('../services/importers/importedQuestions')
      this.currentSet.questions = [
        ...this.currentSet.questions.filter((question) => question.visual?.pageNumber !== draft.pageNumber),
        ...buildQuestionsFromOcrPages([draft], 'ocr'),
      ]
      this.browserOcrDraft = null
      this.browserOcrMessage = `已采用第 ${draft.pageNumber} 页的浏览器 OCR 结果。`
      this.quizConfig.count = Math.min(20, Math.max(1, this.enabledQuestions.length))
      this.touchCurrentSet()
      await this.saveCurrentSet()
    },

    async loadAssetUrls(studySetId: string) {
      const assets = await listStudyAssets(studySetId)
      if (this.currentSet?.id !== studySetId) return
      const urls = typeof URL.createObjectURL === 'function'
        ? Object.fromEntries(assets.filter((asset) => asset.id !== this.currentSet?.sourceAssetId)
          .map((asset) => [asset.id, URL.createObjectURL(asset.blob)]))
        : {}
      this.replaceAssetUrls(urls)
    },

    replaceAssetUrls(urls: Record<string, string>) {
      if (typeof URL.revokeObjectURL === 'function') {
        Object.values(this.assetUrls).forEach((url) => URL.revokeObjectURL(url))
      }
      this.assetUrls = urls
    },

    async finishPreview() {
      await this.saveCurrentSet()
      this.unlockTo(2)
    },

    setQuizTypes(types: QuestionType[]) {
      this.quizConfig.types = types
      delete this.quizConfig.sourceSections
      this.clampQuizCount()
    },

    setQuizSourceSections(sections: string[]) {
      this.quizConfig.sourceSections = sections
      this.clampQuizCount()
    },

    setReviewMode(mode: ReviewMode) {
      this.quizConfig.reviewMode = mode
      this.clampQuizCount()
    },

    clampQuizCount() {
      const max = this.availableQuizQuestions.length
      if (max <= 0) return
      this.quizConfig.count = Math.max(1, Math.min(this.quizConfig.count, max))
    },

    startQuiz(pool?: ParsedQuestion[]) {
      if (!this.currentSet || this.submitting) return
      this.clampQuizCount()
      const origin = this.currentSet.origin
      const questions = pool?.filter((question) => isPracticeQuestion(question, origin)) ?? this.enabledQuestions
      const config = pool
        ? {
            ...this.quizConfig,
            count: questions.length,
            reviewMode: 'mistakes_first' as const,
            types: [...PRACTICE_QUESTION_TYPES],
            sourceSections: undefined,
          }
        : this.quizConfig
      const openMistakes = new Set(this.mistakes.filter((entry) => !entry.resolved).map((entry) => entry.questionId))
      const quizQuestions = buildQuizSession(questions, config, this.reviewStats, openMistakes)
      if (!quizQuestions.length) return
      this.keptRound = '' // There is one draft: from here on it is this round's.
      this.quizQuestions = quizQuestions
      this.answers = {}
      this.answerWorkspaces = {}
      this.instantChecks = {}
      this.checkingQuestions = {}
      this.prefetchedReviews = {}
      this.prefetchingCount = 0
      this.codeSubmissions = {}
      this.codeReviews = {}
      this.codeLanguages = {}
      this.hintUsage = {}
      this.results = []
      this.resultFilter = 'all'
      this.showStandardAnswers = false
      this.activeQuestionIndex = 0
      this.unlockedIndex = 3
      this.unlockTo(3)
      this.persistQuizDraft()
    },

    updateWorkspace(questionId: string, patch: Partial<AnswerWorkspace>) {
      if (this.submitting || !this.quizQuestions.some((question) => question.id === questionId)) return
      this.answerWorkspaces[questionId] = { ...this.answerWorkspaces[questionId], ...patch }
      return this.persistQuizDraft()
    },

    applyDynamicWorkbench(questionId: string, sheet: import('../services/workbench/spec').Workbench, triedKinds?: string[]) {
      if (this.submitting) return
      const index = this.quizQuestions.findIndex((question) => question.id === questionId)
      if (index < 0) return
      const current = this.quizQuestions[index]!
      const prevWorkspace = this.answerWorkspaces[questionId] ?? {}
      const sameSheet = prevWorkspace.dynamicSheet && JSON.stringify(prevWorkspace.dynamicSheet) === JSON.stringify(sheet)
      this.quizQuestions.splice(index, 1, { ...current, workbench: sheet, dynamicAdapted: true })
      const nextWorkspace: AnswerWorkspace = {
        ...prevWorkspace,
        dynamicSheet: sheet,
        ...(triedKinds?.length ? { dynamicTriedKinds: triedKinds } : {}),
        ...(sameSheet ? {} : { practice: undefined, practiceView: undefined, practiceReview: undefined }),
      }
      this.answerWorkspaces[questionId] = nextWorkspace
      if (!sameSheet || !current.dynamicAdapted) {
        delete this.answers[questionId]
        delete this.instantChecks[questionId]
        delete this.prefetchedReviews[questionId]
      }
      return this.persistQuizDraft()
    },

    restoreOriginalQuestion(questionId: string) {
      if (this.submitting) return
      const index = this.quizQuestions.findIndex((question) => question.id === questionId)
      if (index < 0) return
      const current = this.quizQuestions[index]!
      if (!current.dynamicAdapted) return
      const { workbench: _w, dynamicAdapted: _d, ...rest } = current
      this.quizQuestions.splice(index, 1, rest)
      const prevWorkspace = this.answerWorkspaces[questionId]
      if (prevWorkspace) {
        const { practice: _p, practiceView: _v, practiceReview: _r, ...kept } = prevWorkspace
        this.answerWorkspaces[questionId] = kept
      }
      delete this.answers[questionId]
      delete this.instantChecks[questionId]
      delete this.prefetchedReviews[questionId]
      return this.persistQuizDraft()
    },

    setAnswer(questionId: string, value: string | string[], workspace?: Partial<AnswerWorkspace>) {
      if (this.submitting) return
      if (workspace) this.answerWorkspaces[questionId] = { ...this.answerWorkspaces[questionId], ...workspace }
      this.answers[questionId] = value
      if (this.answerWorkspaces[questionId]) delete this.answerWorkspaces[questionId].practiceReview
      delete this.instantChecks[questionId]
      const sig = answerSignature(value)
      if (this.prefetchedReviews[questionId]?.signature !== sig) delete this.prefetchedReviews[questionId]
      if (this.codeSubmissions[questionId]?.source !== value) delete this.codeSubmissions[questionId]
      return this.persistQuizDraft()
    },

    codeLanguageFor(question: QuizQuestion): CodeLanguage {
      return this.codeLanguages[question.id] ?? defaultCodeLanguage(question)
    },

    setCodeLanguage(questionId: string, language: CodeLanguage) {
      if (this.submitting) return
      this.codeLanguages[questionId] = language
      delete this.codeSubmissions[questionId]
      this.persistQuizDraft()
    },

    recordCodeSubmission(question: QuizQuestion, submission: CodeSubmission) {
      if (isCodeReferenceOnly(question) || !this.quizQuestions.includes(question) || this.answers[question.id] !== submission.source || this.codeLanguageFor(question) !== submission.language) return
      this.codeSubmissions[question.id] = submission
      this.persistQuizDraft()
    },

    jumpToQuestion(index: number) {
      const clamped = Math.max(0, Math.min(index, this.quizQuestions.length - 1))
      const leaving = this.quizQuestions[this.activeQuestionIndex]
      if (leaving && clamped !== this.activeQuestionIndex && this.uiPrefs.gradingMode === 'submit') {
        void this.prefetchQuestionReview(leaving.id)
      }
      this.activeQuestionIndex = clamped
      this.persistQuizDraft()
    },

    nextQuestion() {
      this.jumpToQuestion(this.activeQuestionIndex + 1)
    },

    previousQuestion() {
      this.jumpToQuestion(this.activeQuestionIndex - 1)
    },

    syncLiveQuestion(question: QuizQuestion): QuizQuestion {
      const live = this.currentSet?.questions.find((item) => item.id === question.id)
      if (!live || explanationVersion(live) !== explanationVersion(question)) return question
      if (!explanationComplete(question) && explanationComplete(live)) {
        question.originalExplanation = live.originalExplanation
        question.explanationTask = live.explanationTask
        question.explanation = live.explanation
        question.explanationSource = live.explanationSource
      }
      if (!question.explanationFigureAssetIds?.length && live.explanationFigureAssetIds?.length) {
        question.explanationFigureAssetIds = [...live.explanationFigureAssetIds]
      }
      return question
    },

    async ensureQuestionExplanation(questionId: string, explicit = true): Promise<string> {
      const studySet = this.currentSet
      const quizQuestion = this.quizQuestions.find((item) => item.id === questionId)
      const bankQuestion = studySet?.questions.find((item) => item.id === questionId)
      const target = bankQuestion ?? quizQuestion
      if (!target) return ''
      if (!explicit && (publicStudyMode() || studySet?.aiReviewDisabled || (studySet && bankPaused(studySet.id))
        || explanationState(target, studySet?.origin).attempts >= 3)) return ''
      invalidateGenerated(target)
      if (quizQuestion) this.syncLiveQuestion(quizQuestion)
      if (explanationComplete(target)) return target.explanation!.trim()
      if (!canGenerateQuestionExplanation(target, studySet?.origin)) return ''
      const version = explanationVersion(target)
      const key = JSON.stringify([studySet?.id, questionId, version])
      const inFlight = pendingExplanations.get(key)
      if (inFlight) return inFlight
      const task = (async () => {
        const [result] = await explainBatch(studySet?.id ?? '', [target], this.assetUrls)
        if (studySet !== this.currentSet || explanationVersion(target) !== version || explanationComplete(target)) return ''
        if (studySet && !studySet.questions.includes(target)) return ''
        applyExplanation(target, result, studySet?.origin)
        if (studySet) {
          await updateBankSupplement(studySet.id, bank => {
            const item = bank.questions.find(q => q.id === questionId)
            if (item) applyExplanation(item, result, bank.origin)
          }, explicit).catch(() => undefined)
        }
        if (studySet !== this.currentSet) return ''
        const copies = [quizQuestion, this.instantChecks[questionId]?.question,
          this.results.find(r => r.question.id === questionId)?.question]
        for (const q of copies) if (q && explanationVersion(q) === version) applyExplanation(q, result, studySet?.origin)
        if (!result.text && explicit) throw new Error(result.reason || '未得到完整解析，请重试')
        return result.text || ''
      })().finally(() => {
        if (pendingExplanations.get(key) === task) pendingExplanations.delete(key)
      })
      pendingExplanations.set(key, task)
      return task
    },

    async prefetchQuestionReview(questionId: string) {
      if (publicStudyMode()) return
      if (this.submitting || this.uiPrefs.gradingMode !== 'submit') return
      const questions = this.quizQuestions
      const question = questions.find((item) => item.id === questionId)
      if (!question || question.type === 'code' || question.workbench) return
      this.syncLiveQuestion(question)
      const userAnswer = this.answers[questionId]
      if (userAnswer === undefined || answerTooLong(question, userAnswer)) return
      const grade = gradeQuestion(question, userAnswer, this.codeSubmissions[questionId], this.codeReviews[questionId])
      if (usesRuleBasedScore(grade)) {
        if (canGenerateQuestionExplanation(question, this.currentSet?.origin)) {
          this.prefetchingCount += 1
          try {
            await this.ensureQuestionExplanation(questionId, false)
          } catch {
            // Silent background explanation fill ignores transient errors.
          } finally {
            this.prefetchingCount = Math.max(0, this.prefetchingCount - 1)
          }
        }
        return
      }
      if (!needsLanguageReview(grade)) return
      const sig = answerSignature(userAnswer)
      if (this.prefetchedReviews[questionId]?.signature === sig) return
      this.prefetchingCount += 1
      try {
        const visual = question.visual
        const review = await requestLanguageReview(grade, visual ? this.assetUrls[visual.assetId] : undefined)
        if (this.quizQuestions !== questions) return
        if (answerSignature(this.answers[questionId]) !== sig) return
        this.prefetchedReviews[questionId] = { signature: sig, review }
      } catch {
        // Silent background pre-grading ignores transient failures; submit will retry if still needed.
      } finally {
        this.prefetchingCount = Math.max(0, this.prefetchingCount - 1)
      }
    },

    async checkQuestionNow(questionId: string, options?: { includeAiFeedback?: boolean }) {
      if (this.submitting) return
      const questions = this.quizQuestions
      const question = questions.find((item) => item.id === questionId)
      if (!question || isCodeReferenceOnly(question)) return
      this.syncLiveQuestion(question)
      const userAnswer = this.answers[questionId]
      if (userAnswer === undefined || answerTooLong(question, userAnswer)) return
      const sig = answerSignature(userAnswer)
      const submitted = submittedQuestion(question, this.answerWorkspaces[questionId]?.practice)
      const grade = gradeQuestion(submitted, userAnswer, this.codeSubmissions[questionId], this.codeReviews[questionId])
      const prefetched = this.prefetchedReviews[questionId]
      if (prefetched && prefetched.signature === sig) {
        applyLanguageReview(grade, prefetched.review, usesRuleBasedScore(grade))
      }
      this.instantChecks[questionId] = this.withHintPenalty({ ...grade })
      if (publicStudyMode() && (!publicStudySignedIn() || (!options?.includeAiFeedback && (question.type === 'choice' || question.type === 'true_false')))) return

      // Rule-scored objective questions directly reuse (or generate & cache) the bank's concept explanation
      // instead of asking the grader model for a redundant "chose B, full marks" sentence.
      if (usesRuleBasedScore(grade)) {
        const hasExplanation = explanationComplete(question)
        if (hasExplanation) return
        if (!options?.includeAiFeedback && grade.status === 'correct') return
        if (this.checkingQuestions[questionId]) return
        this.checkingQuestions[questionId] = true
        try {
          if (canGenerateQuestionExplanation(question, this.currentSet?.origin)) {
            await this.ensureQuestionExplanation(questionId, Boolean(options?.includeAiFeedback))
            return
          }
          if (options?.includeAiFeedback && canRequestLanguageReview(grade)) {
            const visual = question.visual
            const review = await requestLanguageReview(grade, visual ? this.assetUrls[visual.assetId] : undefined)
            if (this.quizQuestions !== questions || answerSignature(this.answers[questionId]) !== sig) return
            applyLanguageReview(grade, review, true)
            this.prefetchedReviews[questionId] = { signature: sig, review }
            this.instantChecks[questionId] = this.withHintPenalty({ ...grade })
          }
        } catch (error) {
          if (this.quizQuestions !== questions || answerSignature(this.answers[questionId]) !== sig) return
          const message = formatStudyModuleError(error, '解析服务暂时不可用')
          this.instantChecks[questionId] = this.withHintPenalty({ ...grade, detail: `解析生成未完成：${message}` })
        } finally {
          delete this.checkingQuestions[questionId]
        }
        return
      }

      const shouldRequestAi = needsLanguageReview(grade) || (Boolean(options?.includeAiFeedback) && canRequestLanguageReview(grade))
      if (!shouldRequestAi) return
      if (this.checkingQuestions[questionId]) return
      this.checkingQuestions[questionId] = true
      try {
        const visual = question.visual
        const review = await requestLanguageReview(grade, visual ? this.assetUrls[visual.assetId] : undefined)
        if (this.quizQuestions !== questions || answerSignature(this.answers[questionId]) !== sig) return
        applyLanguageReview(grade, review, usesRuleBasedScore(grade))
        this.prefetchedReviews[questionId] = { signature: sig, review }
        this.instantChecks[questionId] = this.withHintPenalty({ ...grade })
        if (question.workbench) this.updateWorkspace(questionId, { practiceReview: review })
      } catch (error) {
        if (this.quizQuestions !== questions || answerSignature(this.answers[questionId]) !== sig) return
        const message = formatStudyModuleError(error, '判题服务暂时不可用')
        this.instantChecks[questionId] = this.withHintPenalty({ ...grade, detail: `AI 判题未完成：${message}` })
      } finally {
        delete this.checkingQuestions[questionId]
      }
    },

    async requestReviewForResult(questionId: string) {
      if (this.submitting || this.checkingQuestions[questionId]) return
      const index = this.results.findIndex((item) => item.question.id === questionId)
      if (index < 0) return
      const target = this.results[index]
      this.syncLiveQuestion(target.question)
      const currentAttemptId = this.attemptId
      if (usesRuleBasedScore(target) && canGenerateQuestionExplanation(target.question, this.currentSet?.origin)) {
        this.checkingQuestions[questionId] = true
        try {
          await this.ensureQuestionExplanation(questionId)
        } catch (error) {
          if (this.attemptId === currentAttemptId) {
            const message = formatStudyModuleError(error, '解析服务暂时不可用')
            target.detail = `解析生成未完成：${message}`
            this.results = [...this.results]
          }
        } finally {
          delete this.checkingQuestions[questionId]
        }
        return
      }
      if (!canRequestLanguageReview(target)) return
      this.checkingQuestions[questionId] = true
      try {
        const keepScore = usesRuleBasedScore(target) || (target.status !== 'review' && isScoreIncluded(target))
        const savedScore = keepScore ? target.score / hintPenalty(target.hintsUsed ?? 0) : undefined
        const visual = target.question.visual
        const review = await requestLanguageReview(target, visual ? this.assetUrls[visual.assetId] : undefined, savedScore)
        if (this.attemptId !== currentAttemptId) return
        applyLanguageReview(target, review, keepScore)
        if (!keepScore && target.hintsUsed) {
          target.score *= hintPenalty(target.hintsUsed)
          target.detail += ` · 使用 ${target.hintsUsed} 次提示`
        }
        if (target.correction && target.score + 1e-9 < target.correction.previousScore) {
          target.score = target.correction.previousScore
          target.status = target.correction.previousStatus
          target.correction = { ...target.correction, scoreProtected: true }
          target.detail = `${target.detail}（已保留更正前成绩）`
        }
        this.results = [...this.results]
        if (this.latestAttempt && this.latestAttempt.id === currentAttemptId) {
          const studySetId = this.latestAttempt.studySetId
          const prior = this.latestAttempt.results.find((item) => item.question.id === questionId)
          await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(studySetId)).catch(() => {})
          await reviseAttemptLanguageReviews({ ...this.latestAttempt, results: this.results })
          const [attempts, stats, mistakes] = await Promise.all([
            listAttempts(studySetId), listReviewStats(studySetId), listMistakes(studySetId),
          ])
          const saved = attempts.find((item) => item.id === currentAttemptId)
          const savedResult = saved?.results.find((item) => item.question.id === questionId)
          if (
            savedResult
            && savedResult.languageReview
            && (!prior || savedResult.status !== prior.status || Math.abs(savedResult.score - prior.score) > 1e-9 || !prior.languageReview)
          ) {
            void import('../services/db/learningEvents')
              .then((mod) => mod.recordLocalLearningEvents([{
                studySetId,
                questionId,
                contentVersion: savedResult.question.contentVersion ?? 1,
                kind: 'self_assess',
                at: Date.now(),
                payload: {
                  attemptId: currentAttemptId,
                  status: savedResult.status,
                  score: savedResult.score,
                  ...(savedResult.question.originKind === 'source_variant' && savedResult.question.derivedFrom
                    ? { derivedFrom: savedResult.question.derivedFrom, originKind: 'source_variant' as const }
                    : {}),
                },
              }]))
              .catch(() => {})
          }
          if (this.attemptId === currentAttemptId && this.currentSet?.id === studySetId) {
            this.latestAttempt = saved ?? attempts[0] ?? { ...this.latestAttempt, results: this.results }
            this.reviewStats = stats
            this.mistakes = mistakes
            if (saved) this.results = saved.results
          }
        }
      } catch (error) {
        if (this.attemptId === currentAttemptId) {
          const message = formatStudyModuleError(error, '判题服务暂时不可用')
          target.detail = `AI 判题未完成：${message}`
          this.results = [...this.results]
        }
      } finally {
        delete this.checkingQuestions[questionId]
      }
    },

    async submitQuiz(useAi = true) {
      if (!this.currentSet || this.submitting || !this.quizQuestions.length) return
      const incomplete = this.quizQuestions.findIndex(isCodeReferenceOnly)
      if (incomplete >= 0) {
        this.jumpToQuestion(incomplete)
        this.error = '第 ' + (incomplete + 1) + ' 题的编程题面未补齐。已保留本轮作答，请补齐后再交卷。'
        return
      }
      const oversized = this.quizQuestions.findIndex((q) => answerTooLong(q, this.answers[q.id]))
      if (oversized >= 0) {
        this.jumpToQuestion(oversized)
        this.error = `第 ${oversized + 1} 题的作答超过 ${REVIEW_LIMIT} 字符送评上限。已保留全文，请精简后再交卷。`
        return
      }
      this.submitting = true
      this.error = ''
      const questions = this.quizQuestions
      const studySetId = this.currentSet.id
      const masteryBefore = new Map([...this.knowledgeMastery].map(([id, entry]) => [id, entry.mastery]))
      try {
        const createdAt = Date.now()
        for (const question of questions) this.syncLiveQuestion(question)
        const answers = Object.entries(this.answers).map<UserAnswer>(([questionId, value]) => ({
          questionId,
          value,
        }))
        const submitted = questions.map(q => submittedQuestion(q, this.answerWorkspaces[q.id]?.practice))
        const results = gradeQuiz(submitted, answers, this.codeSubmissions, this.codeReviews)
        for (const grade of results) {
          const { question, userAnswer } = grade
          if (publicStudyMode() || question.type !== 'code' || !question.programming?.tests.length || grade.codeResult || typeof userAnswer !== 'string' || !userAnswer.trim()) continue
          const language = this.codeLanguageFor(question)
          try {
            const result = await runCode(language, userAnswer, question.programming.tests)
            if (this.quizQuestions !== questions) return
            this.recordCodeSubmission(question, { language, source: userAnswer, result })
            Object.assign(grade, gradeQuestion(question, userAnswer, this.codeSubmissions[question.id], this.codeReviews[question.id]))
          } catch (cause) {
            if (this.quizQuestions !== questions) return
            grade.detail = cause instanceof Error ? cause.message : '本地判题未完成，请对照参考解自评'
          }
        }
        // On the web we only review source. Local exercises with test cases use the run above.
        for (const grade of results) {
          const { question, userAnswer } = grade
          if (question.type !== 'code' || (!publicStudyMode() && question.programming?.tests.length) || typeof userAnswer !== 'string' || !userAnswer.trim()) continue
          if ((!useAi || (publicStudyMode() && !publicStudySignedIn())) && !grade.codeReview) {
            grade.detail = '请对照参考代码自评'
            continue
          }
          if (this.codeReviews[question.id]?.source === userAnswer) continue
          try {
            await this.reviewCode(question)
            if (this.quizQuestions !== questions) return
            Object.assign(grade, gradeQuestion(question, userAnswer, this.codeSubmissions[question.id], this.codeReviews[question.id]))
          } catch (cause) {
            if (this.quizQuestions !== questions) return
            grade.detail = `AI 评判未完成：${formatStudyModuleError(cause, '请对照参考解自评')}`
          }
        }
        const isCurrent = () => this.quizQuestions === questions && this.currentSet?.id === studySetId
        for (const grade of results) {
          const sig = answerSignature(grade.userAnswer)
          const instant = this.instantChecks[grade.question.id]
          const prefetched = this.prefetchedReviews[grade.question.id]
          const cachedReview = (instant?.languageReview && answerSignature(instant.userAnswer) === sig ? instant.languageReview : undefined)
            ?? (prefetched && prefetched.signature === sig ? prefetched.review : undefined)
          if (cachedReview && !grade.languageReview && !grade.codeReview) {
            applyLanguageReview(grade, cachedReview, usesRuleBasedScore(grade))
          }
        }
        await this.reviewLanguageAnswers(results, isCurrent, false, useAi)
        if (!isCurrent()) return
        this.applyHintPenalty(results)
        this.results = results
        this.resultFilter = 'all'
        this.showStandardAnswers = true

        const attempt: Attempt = {
          id: createId('attempt'),
          studySetId,
          answers,
          results,
          score: summarizeScore(results),
          createdAt,
        }

        await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(studySetId)).catch(() => {})
        await saveAttempt(attempt)
        await recordReviewStats(studySetId, results, createdAt)
        const attemptEvents = results
          .filter((item) => !isUnansweredResult(item) && !isAnswerUnverified(item.question))
          .map((item) => ({
            studySetId,
            questionId: item.question.id,
            contentVersion: item.question.contentVersion ?? 1,
            kind: 'attempt' as const,
            at: createdAt,
            payload: {
              attemptId: attempt.id,
              status: item.status,
              score: item.score,
              userAnswer: item.userAnswer,
              ...(item.hintsUsed ? { hintsUsed: item.hintsUsed } : {}),
              ...(item.codeResult && item.question.programming?.tests.length ? { codeTested: true } : {}),
              ...(item.question.originKind === 'source_variant' && item.question.derivedFrom
                ? { derivedFrom: item.question.derivedFrom, originKind: 'source_variant' as const }
                : {}),
            },
          }))
        if (attemptEvents.length) {
          void import('../services/db/learningEvents')
            .then((mod) => mod.recordLocalLearningEvents(attemptEvents))
            .catch(() => {})
        }
        const stats = await listReviewStats(studySetId)
        if (this.quizQuestions !== questions) return
        this.attemptId = attempt.id
        this.latestAttempt = attempt
        this.reviewStats = stats
        await this.afterRound(results, masteryBefore, createdAt)
        this.unlockTo(4)
        await clearQuizDraft(studySetId)
      } catch (error) {
        this.error = error instanceof Error ? error.message : '保存作答失败，请重试'
      } finally {
        this.submitting = false
      }
    },

    async reviewLanguageAnswers(results: GradedQuestion[], isCurrent: () => boolean, historical = false, useAi = true) {
      const candidates = results.filter(item => needsLanguageReview(item) && (!publicStudyMode() || item.question.type !== 'code'))
      if (!useAi || (publicStudyMode() && !publicStudySignedIn())) {
        for (const item of candidates) item.detail = '请对照参考答案自评'
        return
      }
      if (!candidates.length) return
      this.answerReviewProgress = { completed: 0, total: candidates.length }
      try {
        for (let start = 0; start < candidates.length; start += 2) {
          if (!isCurrent()) return
          const batch = candidates.slice(start, start + 2)
          const keepScore = batch.map((result) => usesRuleBasedScore(result)
            || (historical && result.status !== 'review' && isScoreIncluded(result)))
          const reviews = await Promise.allSettled(batch.map((result, index) => {
            const visual = result.question.visual
            const savedScore = historical && keepScore[index] ? result.score / hintPenalty(result.hintsUsed ?? 0) : undefined
            return requestLanguageReview(result, visual ? this.assetUrls[visual.assetId] : undefined, savedScore)
          }))
          if (!isCurrent()) return
          reviews.forEach((review, index) => {
            const result = batch[index]
            if (review.status === 'fulfilled') {
              applyLanguageReview(result, review.value, keepScore[index])
              if (historical && !keepScore[index] && result.hintsUsed) {
                result.score *= hintPenalty(result.hintsUsed)
                result.detail += ` · 使用 ${result.hintsUsed} 次提示`
              }
              if (result.correction && result.score + 1e-9 < result.correction.previousScore) {
                result.score = result.correction.previousScore
                result.status = result.correction.previousStatus
                result.correction = { ...result.correction, scoreProtected: true }
                result.detail = `${result.detail}（已保留更正前成绩）`
              }
            } else {
              const message = formatStudyModuleError(review.reason, '判题服务暂时不可用')
              result.detail = `AI 判题未完成：${message}`
            }
          })
          this.answerReviewProgress = { completed: Math.min(start + batch.length, candidates.length), total: candidates.length }
        }
      } finally {
        this.answerReviewProgress = null
      }
    },

    async openReview(retry = false) {
      if (!this.currentSet || this.submitting) return
      if (this.results.length) this.goTo(4)
      const attempt = this.latestAttempt
      const showingAttempt = Boolean(this.results.length && this.attemptId === attempt?.id)
      if (!attempt || attempt.studySetId !== this.currentSet.id || (this.quizQuestions.length && !showingAttempt)) return
      const sourceFile = this.currentSet.sourceFile
      const results = (showingAttempt ? this.results : attempt.results).map((result) => {
        const question = restoreLegacyWriting(result.question, sourceFile)
        if (question === result.question || isManualAssessment(result)) return { ...result }
        return { ...gradeQuestion(question, result.userAnswer), hintsUsed: result.hintsUsed }
      })
      this.attemptId = attempt.id
      this.results = results
      this.resultFilter = 'all'
      this.showStandardAnswers = true
      this.unlockTo(4)
      this.error = ''
      // Restoring a saved round must not silently send a file that the learner chose to self-assess.
      const eligible = retry ? results : results.filter(result => !result.question.workbench)
      if ((publicStudyMode() && !retry) || !eligible.some(needsLanguageReview)) return
      this.submitting = true
      const isCurrent = () => this.attemptId === attempt.id && this.currentSet?.id === attempt.studySetId
      try {
        await this.reviewLanguageAnswers(eligible, isCurrent, true)
        if (!isCurrent()) return
        if (results.some((result, i) => {
          const prior = attempt.results[i]
          return result.languageReview && (!prior.languageReview || restoreLegacyWriting(prior.question, sourceFile) !== prior.question)
        })) {
          await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(attempt.studySetId)).catch(() => {})
          await reviseAttemptLanguageReviews({ ...attempt, results })
          const gradedEvents = results
            .filter((result, i) => {
              const prior = attempt.results[i]
              return result.languageReview && (!prior.languageReview || restoreLegacyWriting(prior.question, sourceFile) !== prior.question)
            })
            .map((item) => ({
              studySetId: attempt.studySetId,
              questionId: item.question.id,
              contentVersion: item.question.contentVersion ?? 1,
              kind: 'self_assess' as const,
              at: Date.now(),
              payload: {
                attemptId: attempt.id,
                status: item.status,
                score: item.score,
                ...(item.question.originKind === 'source_variant' && item.question.derivedFrom
                  ? { derivedFrom: item.question.derivedFrom, originKind: 'source_variant' as const }
                  : {}),
              },
            }))
          if (gradedEvents.length) {
            void import('../services/db/learningEvents')
              .then((mod) => mod.recordLocalLearningEvents(gradedEvents))
              .catch(() => {})
          }
          const [attempts, stats, mistakes] = await Promise.all([
            listAttempts(attempt.studySetId), listReviewStats(attempt.studySetId), listMistakes(attempt.studySetId),
          ])
          if (!isCurrent()) return
          const saved = attempts.find((item) => item.id === attempt.id)
          this.latestAttempt = attempts[0] ?? null
          this.reviewStats = stats
          this.mistakes = mistakes
          if (saved) {
            const failures = new Map(results.filter((result) => result.detail.startsWith('AI 判题未完成')).map((result) => [result.question.id, result]))
            this.results = saved.results.map((result) => failures.get(result.question.id) ?? result)
          }
        } else {
          this.results = [...results]
        }
      } catch (error) {
        if (isCurrent()) this.error = error instanceof Error ? error.message : '本轮判题结果未保存'
      } finally {
        this.submitting = false
      }
    },

    async persistQuizDraft(force = false) {
      if (!this.currentSet || !this.quizQuestions.length || (!force && this.slideIndex !== 3)) return
      const questions = this.quizQuestions
      const saved = await writeQuizDraft({
        studySetId: this.currentSet.id, questions: this.quizQuestions, answers: this.answers,
        answerWorkspaces: this.answerWorkspaces,
        codeSubmissions: this.codeSubmissions, codeReviews: this.codeReviews, codeLanguages: this.codeLanguages, hintUsage: this.hintUsage,
        activeQuestionIndex: this.activeQuestionIndex, config: this.quizConfig,
      })
      if (this.quizQuestions === questions) this.draftSaveError = saved ? '' : '浏览器存储空间不足，本轮进度暂未自动保存'
    },

    async selfAssessResult(questionId: string, status: 'correct' | 'review' | 'wrong') {
      if (this.submitting) return
      const result = this.results.find((item) => item.question.id === questionId)
      if (!result || !canSelfAssessResult(result)) return

      result.status = status
      result.score = status === 'correct' ? 1 : 0
      result.detail = status === 'correct'
        ? '已标记为掌握'
        : status === 'wrong'
          ? '已标记为未掌握'
          : '保留为待复习'
      try {
        if (this.currentSet) {
          await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(this.currentSet!.id)).catch(() => {})
        }
        await reviseAttemptAssessment(this.attemptId, questionId, status)
        if (this.currentSet) {
          const studySetId = this.currentSet.id
          void import('../services/db/learningEvents')
            .then((mod) => mod.recordLocalLearningEvents([{
              studySetId,
              questionId,
              contentVersion: result.question.contentVersion ?? 1,
              kind: 'self_assess',
              at: Date.now(),
              payload: {
                ...(this.attemptId ? { attemptId: this.attemptId } : {}),
                status,
                score: result.score,
                ...(result.question.originKind === 'source_variant' && result.question.derivedFrom
                  ? { derivedFrom: result.question.derivedFrom, originKind: 'source_variant' as const }
                  : {}),
              },
            }]))
            .catch(() => {})
          this.reviewStats = await listReviewStats(studySetId)
          const { changed } = applyResults(this.mistakes, [result], studySetId)
          await saveMistakes(changed)
          const changedIds = new Set(changed.map((entry) => entry.id))
          this.mistakes = [...this.mistakes.filter((entry) => !changedIds.has(entry.id)), ...changed]
        }
      } catch {
        this.error = '本次自评尚未保存，请重试'
      }
    },

    restartRandom() {
      this.startQuiz()
    },

    async reviewCode(question: QuizQuestion) {
      if (isCodeReferenceOnly(question)) throw new Error('编程题面未补齐，暂不判分')
      const source = this.answers[question.id]
      if (typeof source !== 'string' || !source.trim()) throw new Error('请先写代码')
      const setId = this.currentSet?.id
      const expectedRef = question.answer
      this.reviewingCode = question.id
      try {
        const review = await requestCodeReview({ language: this.codeLanguageFor(question), source, problem: question.stem, reference: expectedRef })
        const live = this.quizQuestions.find((q) => q.id === question.id)
        if (this.currentSet?.id === setId && live && live.answer === expectedRef && this.answers[question.id] === source) {
          this.codeReviews[question.id] = review
          this.persistQuizDraft()
        }
        return review
      } finally {
        if (this.reviewingCode === question.id) this.reviewingCode = null
      }
    },

    setUiPrefs(patch: Partial<UiPrefs>) {
      this.uiPrefs = { ...this.uiPrefs, ...patch }
      writeUiPrefs(this.uiPrefs)
    },

    /** A question checked on its own shows the same discounted score it will count for at submit
     *  (submit grades afresh and applies the discount there, so this copy is never discounted twice). */
    withHintPenalty(result: GradedQuestion): GradedQuestion {
      const hints = this.hintUsage[result.question.id] ?? 0
      if (!hints) return result
      return { ...result, hintsUsed: hints, score: result.score * hintPenalty(hints), detail: `${result.detail} · 使用 ${hints} 次提示` }
    },

    applyHintPenalty(results: GradedQuestion[]) {
      for (const result of results) {
        const hints = this.hintUsage[result.question.id] ?? 0
        if (!hints) continue
        result.hintsUsed = hints
        result.score *= hintPenalty(hints)
        result.detail = `${result.detail} · 使用 ${hints} 次提示`
      }
    },

    recordHint(questionId: string) {
      if (this.submitting) return
      this.hintUsage[questionId] = (this.hintUsage[questionId] ?? 0) + 1
      this.persistQuizDraft()
    },

    setAssist(patch: Partial<AssistSettings>) {
      this.assist = { ...this.assist, ...patch }
      writeAssistSettings(this.assist)
      if (patch.enabled) void this.refreshAssistStatus()
    },

    async refreshAssistStatus() {
      this.assistStatus = await fetchAssistStatus()
    },

    async loadAiSettings() {
      if (publicStudyMode()) return
      try {
        this.aiSettings = await getAiSettings()
      } catch {
        this.aiSettings = null
      }
    },

    async verifyKnowledge(id: string) {
      const point = this.currentSet?.knowledge?.find((item) => item.id === id)
      if (!point || !this.currentSet) return
      const result = await aiRequest<WebCheck>('/knowledge/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: point.title, chapter: point.chapter, summary: point.summary, keyPoints: point.keyPoints, subject: this.currentSet.title }),
      })
      point.web = result
      await this.saveCurrentSet()
    },

    openSettings(tab: SettingsTab = 'api') {
      this.settingsTab = tab
      this.settingsOpen = true
    },

    knowledgeContext(question: ParsedQuestion): string {
      const points = this.knowledgePoints.filter((point) => question.knowledgeIds?.includes(point.id))
      return points.map((point) => `${point.title}：${point.summary}`).join('\n').slice(0, 2000)
    },

    questionsForKnowledge(ids: string[]): ParsedQuestion[] {
      const wanted = new Set(ids)
      return this.enabledQuestions.filter((question) => question.knowledgeIds?.some((id) => wanted.has(id)))
    },

    practiceKnowledge(ids: string[]) {
      const pool = this.questionsForKnowledge(ids)
      if (!pool.length) {
        this.error = '这个知识点还没有关联题目'
        return
      }
      this.error = ''
      this.unlockedIndex = Math.max(this.unlockedIndex, 2)
      this.startQuiz(pool)
    },

    async recordLearningEvent(setId: string, questionId: string, event: import('../services/learning/followUp').ReviewEvent) {
      if (this.currentSet?.id !== setId || publicStudyMode()) return
      const updated = await recordFollowUp(setId, questionId, event)
      if (this.currentSet?.id !== setId) return
      this.reviewStats = this.reviewStats.map(item => item.id === updated.id ? updated : item)
      if (event.type === 'retry') void this.loadSetSummaries()
    },

    async rateRecall(knowledgeId: string, rating: RecallRating) {
      if (!this.currentSet) return
      try {
        await this.applyRecall(knowledgeId, rating)
        await this.recordSnapshot('recite')
      } catch {
        this.error = '背诵记录尚未保存，请重试'
      }
    },

    async applyRecall(knowledgeId: string, rating: RecallRating, at = Date.now()) {
      if (!this.currentSet) return
      const studySetId = this.currentSet.id
      await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(studySetId)).catch(() => {})
      const id = createKnowledgeStatId(studySetId, knowledgeId)
      const previous = this.knowledgeStats.find((stat) => stat.id === id)
      const next = scheduleRecall(previous, rating, { id, studySetId, knowledgeId }, at)
      this.knowledgeStats = [...this.knowledgeStats.filter((stat) => stat.id !== id), next]
      await saveKnowledgeStat(next)
      void import('../services/db/learningEvents')
        .then((mod) => mod.recordLocalLearningEvents([{
          studySetId,
          questionId: knowledgeId,
          contentVersion: 1,
          kind: 'recall_rating',
          at,
          payload: { knowledgeId, rating },
        }]))
        .catch(() => {})
    },

    /** Record graph-wide mastery for the trend line; consecutive recitation ratings share one point. */
    async recordSnapshot(source: 'quiz' | 'recite', at = Date.now()) {
      if (!this.currentSet || !this.hasKnowledge) return
      const metrics = this.graphMetrics
      const last = this.snapshots[this.snapshots.length - 1]
      const merge = source === 'recite' && last?.source === 'recite' && at - last.at < 30 * 60_000
      const snapshot = { id: merge ? last.id : createId('snap'), studySetId: this.currentSet.id, at, source,
        sync: metrics.sync, explored: metrics.explored, mastered: metrics.mastered, due: metrics.due }
      this.snapshots = [...(merge ? this.snapshots.slice(0, -1) : this.snapshots), snapshot]
      await saveSnapshot(snapshot)
    },

    /** After a round: feed the memory curve, update the mistake book, and summarise what changed. */
    async afterRound(results: GradedQuestion[], masteryBefore: Map<string, number | null>, at: number) {
      if (!this.currentSet) return
      const ratings = ratingsFromRound(results, this.knowledgePoints)
      for (const [knowledgeId, rating] of Object.entries(ratings)) await this.applyRecall(knowledgeId, rating, at)
      const { changed, added, resolved } = applyResults(this.mistakes, results, this.currentSet.id, at)
      await saveMistakes(changed)
      const changedIds = new Set(changed.map((entry) => entry.id))
      this.mistakes = [...this.mistakes.filter((entry) => !changedIds.has(entry.id)), ...changed]
      await this.recordSnapshot('quiz', at)
      const touched = [...new Set(results.flatMap((result) => result.question.knowledgeIds ?? []))]
        .filter((id) => this.knowledgeMastery.has(id))
      this.roundSummary = {
        at,
        knowledgeIds: touched,
        before: Object.fromEntries(touched.map((id) => [id, masteryBefore.get(id) ?? null])),
        after: Object.fromEntries(touched.map((id) => [id, this.knowledgeMastery.get(id)?.mastery ?? null])),
        ratings,
        mistakesAdded: added,
        mistakesResolved: resolved,
      }
    },

    async updateMistake(questionId: string, patch: Partial<Pick<MistakeEntry, 'reason' | 'note' | 'resolved'>>) {
      if (!this.currentSet) return
      const studySetId = this.currentSet.id
      const entry = this.mistakes.find((item) => item.questionId === questionId)
      if (!entry) return
      await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(studySetId)).catch(() => {})
      const now = Date.now()
      const next = { ...entry, ...patch }
      if (patch.resolved !== undefined) {
        next.resolvedAt = patch.resolved ? now : undefined
        next.correctStreak = 0
      }
      this.mistakes = this.mistakes.map((item) => (item.id === entry.id ? next : item))
      await saveMistakes([next])
      const payload: { reason?: MistakeEntry['reason'] | null; note?: string; resolved?: boolean } = {}
      if ('reason' in patch) payload.reason = patch.reason ?? null
      if ('note' in patch && typeof patch.note === 'string') payload.note = patch.note
      if ('resolved' in patch && typeof patch.resolved === 'boolean') payload.resolved = patch.resolved
      if (Object.keys(payload).length) {
        const qVer = this.currentSet.questions.find((q) => q.id === questionId)?.contentVersion ?? 1
        void import('../services/db/learningEvents')
          .then((mod) => mod.recordLocalLearningEvents([{
            studySetId,
            questionId,
            contentVersion: qVer,
            kind: 'mistake_meta',
            at: now,
            payload,
          }]))
          .catch(() => {})
      }
    },

    async removeMistake(questionId: string) {
      if (!this.currentSet) return
      const studySetId = this.currentSet.id
      const qVer = this.currentSet.questions.find((q) => q.id === questionId)?.contentVersion ?? 1
      await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(studySetId)).catch(() => {})
      const id = mistakeId(studySetId, questionId)
      this.mistakes = this.mistakes.filter((item) => item.id !== id)
      await deleteMistake(id)
      void import('../services/db/learningEvents')
        .then((mod) => mod.recordLocalLearningEvents([{
          studySetId,
          questionId,
          contentVersion: qVer,
          kind: 'mistake_meta',
          at: Date.now(),
          payload: { removed: true },
        }]))
        .catch(() => {})
    },

    async correctQuestionAnswer(questionId: string, newAnswer: string, newExplanation?: string) {
      if (!this.currentSet) throw new Error('当前没有打开题库。')
      const setId = this.currentSet.id
      const previousAnswer = this.currentSet.questions.find((q) => q.id === questionId)?.answer.trim() ?? ''
      const targetAttemptId = this.latestAttempt?.id
      await import('../services/db/learningEvents').then((m) => m.ensureLegacyBaseline(setId)).catch(() => {})
      const { studySet, updatedQuestion, updatedAttempt, regradedAttempts, answerCorrected } = await applyManualAnswerCorrection(
        setId,
        questionId,
        newAnswer,
        newExplanation,
        targetAttemptId,
      )
      const answerChanged = previousAnswer !== updatedQuestion.answer.trim()
      void import('../services/db/learningEvents')
        .then((mod) => mod.recordLocalLearningEvents([{
          studySetId: setId,
          questionId,
          contentVersion: updatedQuestion.contentVersion ?? 1,
          kind: 'correction',
          at: updatedQuestion.manualOverride?.confirmedAt ?? Date.now(),
          payload: {
            answer: updatedQuestion.answer,
            answerChanged,
            ...(newExplanation !== undefined ? { explanation: updatedQuestion.explanation ?? '' } : {}),
            ...(regradedAttempts?.length ? { regradedAttempts } : {}),
            ...(answerCorrected ? { answerCorrected: true } : {}),
          },
        }]))
        .catch(() => {})
      this.recentSets = [studySet, ...this.recentSets.filter((s) => s.id !== studySet.id)]
      void this.loadSetSummaries()
      if (this.currentSet?.id !== setId) return updatedQuestion

      this.currentSet.questions = this.currentSet.questions.map((q) => (q.id === questionId ? updatedQuestion : q))
      this.currentSet.updatedAt = studySet.updatedAt
      if (studySet.bankSync) this.currentSet.bankSync = studySet.bankSync

      if (answerChanged) {
        delete this.prefetchedReviews[questionId]
        delete this.codeReviews[questionId]
      }
      const updatedInQuiz = this.quizQuestions.some((q) => q.id === questionId)
      const needsClozeRebuild = this.quizQuestions.some(
        (q) => q.id === questionId && q.type === 'cloze' && Boolean(q.cloze) && q.answer.trim() !== updatedQuestion.answer.trim(),
      )
      const rebuiltCloze = needsClozeRebuild
        ? (await import('../services/quiz/cloze')).generateCloze(updatedQuestion.answer, this.quizConfig.clozeRatio)
        : undefined
      if (this.currentSet?.id !== setId) return updatedQuestion
      this.quizQuestions = this.quizQuestions.map((q) => (q.id === questionId
        ? {
          ...q,
          answer: updatedQuestion.answer,
          answerSource: updatedQuestion.answerSource,
          explanation: updatedQuestion.explanation,
          explanationSource: updatedQuestion.explanationSource,
          explanationEdited: updatedQuestion.explanationEdited,
          blankAnswers: updatedQuestion.blankAnswers,
          contentVersion: updatedQuestion.contentVersion,
          manualOverride: updatedQuestion.manualOverride,
          answerNeedsReview: undefined,
          verification: updatedQuestion.verification,
          ...(rebuiltCloze ? { cloze: rebuiltCloze } : {}),
        }
        : q))
      if (rebuiltCloze) {
        this.answers = { ...this.answers, [questionId]: Array(rebuiltCloze.blanks.length).fill('') }
      }
      if (this.instantChecks[questionId]) {
        const { regradeWithScoreProtection } = await import('../services/questions/answerCorrection')
        if (this.currentSet?.id !== setId) return updatedQuestion
        const { result: regraded } = regradeWithScoreProtection(this.instantChecks[questionId], updatedQuestion)
        this.instantChecks = { ...this.instantChecks, [questionId]: regraded }
      }
      const viewingSubmittedResults = this.results.length > 0
      if (updatedInQuiz && !viewingSubmittedResults) {
        await this.persistQuizDraft(true)
      }
      if (this.currentSet?.id !== setId) return updatedQuestion
      if (updatedAttempt) {
        if (!this.latestAttempt || this.latestAttempt.id === updatedAttempt.id) {
          this.latestAttempt = updatedAttempt
        }
        if (viewingSubmittedResults && this.attemptId === updatedAttempt.id) {
          this.results = updatedAttempt.results
        }
      } else if (viewingSubmittedResults && this.results.some((r) => r.question.id === questionId)) {
        const { regradeWithScoreProtection } = await import('../services/questions/answerCorrection')
        if (this.currentSet?.id !== setId) return updatedQuestion
        this.results = this.results.map((r) => (r.question.id === questionId ? regradeWithScoreProtection(r, updatedQuestion).result : r))
      }
      const [mistakes, reviewStats] = await Promise.all([listMistakes(setId), listReviewStats(setId)])
      if (this.currentSet?.id === setId) {
        this.mistakes = mistakes
        this.reviewStats = reviewStats
      }
      return updatedQuestion
    },

    async attachVariantQuestion(
      parentSetId: string,
      parentQuestionId: string,
      incomingVariant: ParsedQuestion,
      figureAssets: ImportedOcrAsset[] = [],
      jobId?: string,
    ): Promise<{ studySet: StudySet; variant: ParsedQuestion }> {
      const parentSet = (await getStoredStudySet(parentSetId)) ?? this.recentSets.find((s) => s.id === parentSetId)
      if (!parentSet) throw new Error('找不到原题库，无法挂载变式题。')
      const parentQuestion = parentSet.questions.find((q) => q.id === parentQuestionId)
        ?? parentSet.archivedQuestions?.find((q) => q.id === parentQuestionId)
      if (!parentQuestion) throw new Error('找不到原题，无法挂载变式题。')

      const variantJobKey = jobId ? `variant:${jobId}` : undefined
      const deterministicId = jobId ? `q_var_${jobId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}` : undefined
      if (variantJobKey && parentSet.appliedRevisionJobs?.includes(variantJobKey)) {
        const existingVariant = (deterministicId ? parentSet.questions.find((q) => q.id === deterministicId) : undefined)
          ?? [...parentSet.questions].reverse().find((q) => q.derivedFrom === parentQuestionId)
        if (existingVariant) {
          this.recentSets = [parentSet, ...this.recentSets.filter((s) => s.id !== parentSet.id)]
          if (this.currentSet?.id === parentSet.id && !(this.quizQuestions.length && !this.results.length)) {
            if (!this.currentSet.questions.some((q) => q.id === existingVariant.id)) {
              this.currentSet.questions = [...this.currentSet.questions, existingVariant]
            }
          }
          return { studySet: parentSet, variant: existingVariant }
        }
      }

      const now = Date.now()
      const existingAssets = await listStudyAssets(parentSet.id)
      const existingAssetIds = new Set(existingAssets.map((a) => a.id))
      const figureMap = new Map<string, string>()
      const remapped = figureAssets.map((asset) => {
        const targetId = existingAssetIds.has(asset.id) ? createId('figure') : asset.id
        figureMap.set(asset.id, targetId)
        return targetId === asset.id ? asset : { ...asset, id: targetId }
      })
      const newAssets = importedAssetsToStudyAssets(remapped, parentSet.id, now)
      const usedIds = new Set([
        ...parentSet.questions.map((q) => q.id),
        ...(parentSet.archivedQuestions ?? []).map((q) => q.id),
      ])
      let variantId = deterministicId && !usedIds.has(deterministicId)
        ? deterministicId
        : (incomingVariant.id && !usedIds.has(incomingVariant.id) ? incomingVariant.id : createId('q'))
      while (usedIds.has(variantId)) variantId = createId('q')
      const validParentKnowledge = new Set((parentSet.knowledge ?? []).map((k) => k.id))
      const matchedIncomingKnowledge = (incomingVariant.knowledgeIds ?? []).filter((id) => validParentKnowledge.has(id))
      const mappedKnowledgeIds = matchedIncomingKnowledge.length
        ? matchedIncomingKnowledge
        : (parentQuestion.knowledgeIds?.length ? [...parentQuestion.knowledgeIds] : undefined)
      const variant: ParsedQuestion = {
        ...cloneStudySet({ ...parentSet, questions: [incomingVariant] }).questions[0],
        id: variantId,
        derivedFrom: parentQuestionId,
        originKind: 'source_variant',
        sourceTag: incomingVariant.sourceTag || '错题变式',
        contentVersion: 1,
        enabled: true,
        archived: undefined,
        knowledgeIds: mappedKnowledgeIds,
        ...(incomingVariant.figureAssetIds?.length ? { figureAssetIds: incomingVariant.figureAssetIds.map((ref) => figureMap.get(ref) ?? ref) } : {}),
        ...(incomingVariant.explanationFigureAssetIds?.length ? { explanationFigureAssetIds: incomingVariant.explanationFigureAssetIds.map((ref) => figureMap.get(ref) ?? ref) } : {}),
      }

      const prevVersion = parentSet.bankVersion ?? 1
      const snapshot = {
        version: prevVersion,
        updatedAt: parentSet.updatedAt,
        title: parentSet.title,
        ...(parentSet.lastRevisionSummary ? { summary: parentSet.lastRevisionSummary } : {}),
        questions: cloneStudySet(parentSet).questions,
        ...(parentSet.knowledge?.length ? { knowledge: cloneStudySet(parentSet).knowledge } : {}),
      }
      const updated: StudySet = {
        ...cloneStudySet(parentSet),
        bankVersion: prevVersion + 1,
        lastRevisionSummary: '已为错题新增 1 道变式练习',
        revisionHistory: [...(parentSet.revisionHistory ?? []), snapshot].slice(-10),
        ...(variantJobKey ? { appliedRevisionJobs: [...(parentSet.appliedRevisionJobs ?? []), variantJobKey].slice(-20) } : {}),
        questions: [...cloneStudySet(parentSet).questions, variant],
        updatedAt: now,
      }
      if (newAssets.length) await saveStudyAssets(newAssets)
      await saveStudySet(updated, parentSet)
      const persisted = (await getStoredStudySet(updated.id)) ?? (updated.bankSync ? { ...updated, bankSync: { ...updated.bankSync, pending: true } } : updated)
      this.recentSets = [persisted, ...this.recentSets.filter((s) => s.id !== persisted.id)]
      if (this.currentSet?.id === persisted.id && !(this.quizQuestions.length && !this.results.length)) {
        if (!this.currentSet.questions.some((q) => q.id === variant.id)) {
          this.currentSet.questions = [...this.currentSet.questions, variant]
        }
        this.currentSet.bankVersion = persisted.bankVersion
        this.currentSet.revisionHistory = persisted.revisionHistory
        this.currentSet.updatedAt = persisted.updatedAt
        if (persisted.bankSync) this.currentSet.bankSync = persisted.bankSync
        if (newAssets.length) await this.loadAssetUrls(persisted.id)
      }
      void this.loadSetSummaries()
      return { studySet: persisted, variant }
    },

    practiceMistakes(questionIds: string[]) {
      const wanted = new Set(questionIds)
      const pool = this.enabledQuestions.filter((question) => wanted.has(question.id))
      if (!pool.length) {
        this.error = '没有可以重练的错题'
        return
      }
      this.error = ''
      this.unlockedIndex = Math.max(this.unlockedIndex, 2)
      this.startQuiz(pool)
    },

    async deriveKnowledge() {
      if (!this.currentSet || this.importing) return
      const bank = this.currentSet
      const questions = this.enabledQuestions
      if (!questions.length) return
      this.importing = true
      this.error = ''
      try {
        if (publicStudyMode()) {
          if (this.hasKnowledge) return
          const { station, slideIndex } = this
          this.knowledgeRun = { id: bank.id, total: questions.length, done: 0, topics: 0, pausing: false }
          const { derivePublicKnowledge, knowledgeRows } = await import('../services/knowledge/publicKnowledge')
          const original = await getStoredStudySet(bank.id)
          if (!original || original.knowledge?.length ||
            original.updatedAt !== this.recentSets.find(s => s.id === bank.id)?.updatedAt) {
            throw new Error('题库已有变动，请重新打开后归纳。')
          }
          const rows = knowledgeRows(questions)
          const signature = JSON.stringify(rows)
          const current = () => this.currentSet === bank && !bank.knowledge?.length &&
            signature === JSON.stringify(knowledgeRows(this.enabledQuestions))
          await derivePublicKnowledge(original, rows, this.knowledgeRun, current, async ({ knowledge, questionLinks }) => {
            const next = cloneStudySet(bank)
            next.knowledge = knowledge
            next.updatedAt = Date.now()
            for (const q of next.questions) {
              if (Object.hasOwn(questionLinks, q.id)) q.knowledgeIds = questionLinks[q.id]
              else delete q.knowledgeIds
            }
            // Commit one complete graph only if no other tab replaced this bank.
            await saveStudySet(next, original)
            this.recentSets = await listStudySets()
            if (!current()) return
            Object.assign(bank, { knowledge, questions: next.questions, updatedAt: next.updatedAt })
            if (this.station === station && this.slideIndex === slideIndex) this.openStation('graph')
          })
          return
        }
        writeLocal(PENDING_KNOWLEDGE_SET_KEY, this.currentSet.id)
        this.aiJob = await startKnowledgeImport(this.currentSet.title, questions)
        const imported = await waitForAiImport(this.aiJob.id, (job) => { this.aiJob = job })
        await this.applyKnowledgeResult(imported, this.currentSet.id)
        removeLocal(PENDING_IMPORT_KEY)
      } catch (error) {
        if (this.currentSet === bank) {
          this.error = error instanceof Error && !(error instanceof TypeError) && error.name !== 'TimeoutError'
            ? error.message : '归纳暂时中断，请检查网络后重试。'
        }
      } finally {
        this.knowledgeRun = null
        this.importing = false
      }
    },

    async applyKnowledgeResult(imported: ImportedText, studySetId: string | null) {
      removeLocal(PENDING_KNOWLEDGE_SET_KEY)
      let target = this.currentSet?.id === studySetId ? this.currentSet : null
      if (!target && studySetId) {
        const stored = this.recentSets.find((item) => item.id === studySetId)
        if (stored) {
          await this.loadStudySet(stored)
          target = this.currentSet
        }
      }
      if (!target || !imported.knowledge?.length) throw new Error('归纳结果对应的题库已不存在')
      target.knowledge = imported.knowledge
      for (const question of target.questions) {
        const ids = imported.questionLinks?.[question.id]
        if (ids?.length) question.knowledgeIds = ids
      }
      await this.saveCurrentSet()
      this.openStation('graph')
    },

    resetToImport() {
      this.stopOcrPolling()
      this.browserOcrDraft = null
      this.browserOcrMessage = ''
      this.slideIndex = 0
      this.unlockedIndex = Math.max(this.unlockedIndex, 0)
    },

    touchCurrentSet() {
      if (!this.currentSet) return
      this.currentSet.updatedAt = Date.now()
    },
  },
})
