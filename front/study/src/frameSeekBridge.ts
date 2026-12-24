import { withoutFencedCode } from './services/parser/markdownFences'
import { questionFigureIds } from './services/questions/questionFigureFields'
import type { previewBackup } from './services/db/bankSync'
import { getStoredStudySet, saveImportedStudySet } from './services/db/indexedDb'
import { accountBanksEnabled, getStudyScope, publicStudySignedIn } from './services/studyIdentity'
import { formatModuleLoadError } from './services/moduleLoadError'
import { CHANNEL, postStudyMessage } from './services/hostMessages'
import { stepText } from './services/importers/importStep'
import { takeFiles } from './services/importers/intake'
import { onMounted, onUnmounted, shallowRef, watch, type Ref } from 'vue'
import { aiRequest } from './services/importers/aiImporter'
import { isPracticeQuestion } from './services/questions/questionTypes'
import { annotatedAnswerMarker, hasAnnotatedSections, specializedPromptType } from './services/parser/annotatedQuestions'
import { parseQuestions } from './services/parser/questionParser'
import type { useReviewStore } from './stores/review'
import type { AiSettings, ImportedText, ParsedQuestion, StudySet } from './types'

export { requestStudyLogin } from './services/hostMessages'

function canSync(scope: string | undefined) {
  return scope !== undefined && scope === getStudyScope() && (!scope || publicStudySignedIn())
}

const PUBLIC_COMMANDS = new Set([
  'preview-bank', 'restore-bank', 'discard-bank', 'set-bank-sync',
  'navigate', 'open-set', 'open-library', 'open-import', 'open-composer', 'public-import', 'cancel-public-import', 'set-ai-import',
])
const MATERIAL_LIMIT = 12_000
const UPLOAD_TEXT_LIMIT = 36_000
const UPLOAD_TITLE_LIMIT = 180
const STUDY_VIEWS = ['knowledge', 'practice', 'quiz', 'mistakes', 'memory'] as const
const HOST_SETTINGS_TAB: Record<string, string> = {
  api: 'model',
  ollama: 'env',
  judge: 'env',
  usage: 'routing',
  interface: 'runtime',
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NUMBERED_STEM = /^(?:#{1,6}\s*)?(?:\d+[.．、)]|[（(]\d+[）)]|[①-⑳]|[一二三四五六七八九十]+[、.．])\s*/
const QUESTION_SECTION = /^(?:#{1,6}\s*)?(?:(?:[一二三四五六七八九十]+|\d+)[、.．)]\s*)?(?:.*(?:练习题|测试题|试题|试卷|题库)|(?:单选|多选|单项选择|多项选择|选择|填空|判断|问答|简答|编程|论述|计算|作图|证明)题|(?:practice|review) questions|quiz|exam)\s*(?:[（(][^）)]*[）)])?\s*[:：]?$/i
const QUESTION_PROMPT = /[?？]|_{2,}|[（(]\s*[)）]|^(?:请(?:问|回答|说明|写出)|简述|阐述|解释|举例|列举|分析|比较|选择|判断|填入|写出|指出|翻译|试论|论述|根据.*回答|(?:what|which|who|why|when|where|how|describe|explain|identify|compare|list|calculate|prove|solve)\b)/i
type ReviewStore = ReturnType<typeof useReviewStore>
type StudyView = (typeof STUDY_VIEWS)[number]
export type HostSection = 'practice' | 'knowledge' | 'mistakes'

function sectionFromStore(store: ReviewStore): HostSection | null {
  if (store.station === 'mistakes' || store.station === 'recite' || store.station === 'memory') return 'mistakes'
  if (store.station === 'graph' || store.station === 'tutorial') return 'knowledge'
  if ((!store.station && store.slideIndex >= 1) || store.station === 'import') return 'practice'
  return null
}
type PracticeSnapshot = {
  station: ReviewStore['station']
  focusKnowledgeId: string | null
  slideIndex: number
  unlockedIndex: number
  setId: string | null
  quizConfig: ReviewStore['quizConfig']
  quizQuestions: ReviewStore['quizQuestions']
  activeQuestionIndex: number
  answers: ReviewStore['answers']
  answerWorkspaces: ReviewStore['answerWorkspaces']
  instantChecks: ReviewStore['instantChecks']
  results: ReviewStore['results']
  latestAttempt: ReviewStore['latestAttempt']
  attemptId: string
  codeSubmissions: ReviewStore['codeSubmissions']
  codeReviews: ReviewStore['codeReviews']
  codeLanguages: ReviewStore['codeLanguages']
  hintUsage: ReviewStore['hintUsage']
}

function capturePracticeSnapshot(store: ReviewStore): PracticeSnapshot {
  return {
    station: store.station,
    focusKnowledgeId: store.focusKnowledgeId ?? null,
    slideIndex: store.slideIndex,
    unlockedIndex: store.unlockedIndex,
    setId: store.currentSet?.id ?? null,
    quizConfig: { ...store.quizConfig },
    quizQuestions: [...store.quizQuestions],
    activeQuestionIndex: store.activeQuestionIndex,
    answers: { ...store.answers },
    answerWorkspaces: { ...store.answerWorkspaces },
    instantChecks: { ...store.instantChecks },
    results: [...store.results],
    latestAttempt: store.latestAttempt,
    attemptId: store.attemptId,
    codeSubmissions: { ...store.codeSubmissions },
    codeReviews: { ...store.codeReviews },
    codeLanguages: { ...store.codeLanguages },
    hintUsage: { ...store.hintUsage },
  }
}

function restorePracticeSnapshot(store: ReviewStore, snapshot: PracticeSnapshot) {
  store.quizConfig = { ...snapshot.quizConfig }
  store.quizQuestions = [...snapshot.quizQuestions]
  store.activeQuestionIndex = snapshot.activeQuestionIndex
  store.answers = { ...snapshot.answers }
  store.answerWorkspaces = { ...snapshot.answerWorkspaces }
  store.instantChecks = { ...snapshot.instantChecks }
  store.results = [...snapshot.results]
  store.latestAttempt = snapshot.latestAttempt
  store.attemptId = snapshot.attemptId
  store.codeSubmissions = { ...snapshot.codeSubmissions }
  store.codeReviews = { ...snapshot.codeReviews }
  store.codeLanguages = { ...snapshot.codeLanguages }
  store.hintUsage = { ...snapshot.hintUsage }
  store.unlockedIndex = Math.max(store.unlockedIndex, snapshot.unlockedIndex)
}

export type StudySourceMode = 'material_only' | 'prefer_authoritative'
export type QuizPreferences = { sources: string[]; types: string[]; model: string; count: string; sourceMode?: StudySourceMode; dynamicUi?: boolean }

export type QuizSettings = {
  preferences: QuizPreferences
  sourceOptions: { id: string; title: string }[]
  models: { id: string; label: string; model: string; configured: boolean }[]
}

function currentMaterial(set: StudySet | null) {
  if (!set || (!set.questions.length && !set.knowledge?.length)) return null
  const points = (set.knowledge || []).slice(0, 40).map((point) =>
    [point.title, point.summary, ...(point.keyPoints || [])].filter(Boolean).join('：'),
  )
  const questions = set.questions.filter((question) => isPracticeQuestion(question, set.origin)).slice(0, 30).map((question) => [
    question.stem,
    ...question.options.map((option) => `${option.label}. ${option.text}`),
    question.answer && `参考答案：${question.answer}`,
    question.explanation,
  ].filter(Boolean).join('\n'))
  const text = [set.sourceFile && `资料：${set.sourceFile}`, ...points, ...questions].filter(Boolean).join('\n\n').slice(0, MATERIAL_LIMIT)
  return { setId: set.id, title: set.title, text }
}

async function navigate(store: ReviewStore, view: Exclude<StudyView, 'quiz'>, studySetId?: string, questionId?: string, allowWhilePublicImporting = false) {
  if (view === 'practice') {
    store.goTo(store.slideIndex)
    return
  }
  const canLoadSet = !(store.importing && !allowWhilePublicImporting) && !store.submitting
  if (studySetId && store.currentSet?.id !== studySetId && canLoadSet) {
    const requested = store.recentSets.find((set) => set.id === studySetId) ?? await getStoredStudySet(studySetId)
    if (requested) await store.loadStudySet(requested, 'preserve-draft')
  }
  if (!store.currentSet) {
    const candidate = view === 'knowledge'
      ? store.recentSets.find((set) => Boolean(set.knowledge?.length))
      : (view === 'mistakes' && store.recentSets.find((set) => Boolean(store.setSummaries[set.id]?.mistakes))) || store.recentSets[0]
    if (candidate && canLoadSet) await store.loadStudySet(candidate)
  }
  if (view === 'mistakes') {
    store.focusMistakeQuestionId = questionId ?? null
  }
  if (store.currentSet && (view !== 'knowledge' || store.hasKnowledge)) {
    store.openStation(view === 'knowledge' ? 'graph' : view)
  } else {
    store.openLibrary()
  }
}

function isQuizPayload(payload: unknown): payload is ImportedText & { questions: ParsedQuestion[] } {
  if (!payload || typeof payload !== 'object') return false
  const candidate = payload as Partial<ImportedText>
  return typeof candidate.title === 'string' && typeof candidate.sourceFile === 'string'
    && Array.isArray(candidate.questions) && candidate.questions.length > 0
}

// The host forwards the revision snapshot to the question service. Directory and
// document IDs, revisions and selected ranges belong only to the local library.
function withoutNoteSource({ noteSource: _local, sourceVideoId: _video, ...question }: ParsedQuestion) {
  return question
}

// The wire format is JSON. Reordering object keys must not break a citation,
// while a change to any value (including the order of options) must invalidate it.
function questionSnapshot(question: ParsedQuestion) {
  return JSON.stringify(withoutNoteSource(question), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value)
}

function uniqueQuestions(rows: ParsedQuestion[]) {
  const byId = new Map<string, ParsedQuestion | null>()
  for (const row of rows) byId.set(row.id, byId.has(row.id) ? null : row)
  return byId
}

function restoreNoteSources(incoming: ParsedQuestion[], previous: ParsedQuestion[]) {
  // The service keeps IDs only for unchanged questions. New and rewritten rows
  // use fresh IDs and can have their own material reference supplied by the host.
  const originals = uniqueQuestions(previous)
  const current = uniqueQuestions(incoming)
  return incoming.map(row => {
    if (!row.id || !current.get(row.id)) return withoutNoteSource(row)
    if (!originals.has(row.id)) return row
    const original = originals.get(row.id)
    if (!original || questionSnapshot(row) !== questionSnapshot(original)) return withoutNoteSource(row)
    return original
  })
}

function isStructuredQuestion(question: ParsedQuestion, hasSection: boolean) {
  if (question.sourceSection && question.stem.trim()) return true
  if (hasSection && question.figureAssetIds?.length && /^\d{1,3}$/.test(question.raw.trim()) && /（题目见原图）$/.test(question.stem)) return true
  const prose = withoutFencedCode(question.raw)
  const [firstLine = '', ...lines] = prose.trim().split('\n')
  const stem = firstLine.replace(NUMBERED_STEM, '').trim() || question.stem
  const numbered = NUMBERED_STEM.test(firstLine)
  const prompt = QUESTION_PROMPT.test(stem) || Boolean(specializedPromptType(stem))
  const labels = new Set(Array.from(prose.matchAll(/(?:^|\s)([A-H])\s*[.．、)]/gi), (match) => match[1].toUpperCase()))
  const options = new Set(question.options.filter((option) => option.text.trim()).map((option) => option.label.trim().toUpperCase())
    .filter((label) => labels.has(label)))
  const hasOptions = options.has('A') && options.has('B')
  const explicitAnswer = Boolean(question.answer.trim()) && lines.some((line) => annotatedAnswerMarker.test(line))
  return (hasOptions && (numbered || prompt))
    || (explicitAnswer && (prompt || (numbered && question.type === 'true_false')))
    || (hasSection && numbered && prompt)
}

async function existingQuestionBank(imported: ImportedText): Promise<ImportedText | undefined> {
  if (imported.questions?.length && !imported.figureAssets?.length) return imported
  const hasSection = withoutFencedCode(imported.text).split('\n').some((line) => QUESTION_SECTION.test(line.trim()))
    || hasAnnotatedSections(imported.text)
  if (imported.questions?.length && imported.figureAssets?.length) {
    const questions = imported.questions.filter((question) => isStructuredQuestion(question, hasSection))
    if (!questions.length) return undefined
    const attached = new Set(questions.flatMap(questionFigureIds))
    const unassignedFigureAssetIds = imported.figureAssets.filter(({ id }) => !attached.has(id)).map(({ id }) => id)
    return { ...imported, questions, unassignedFigureAssetIds }
  }
  const ocr = imported.ocr
  if (ocr) {
    const { buildQuestionsFromImport } = await import('./services/importers/importedQuestions')
    const questions = buildQuestionsFromImport(imported)
    const recognized = questions.some(question => question.enabled && isStructuredQuestion(question, hasSection))
    // A blank scan may still be a valid exercise. Offer its actual source page
    // for review, without pretending that a numbered handout is a question bank.
    const imageOnly = !imported.text.trim() && questions.some(question =>
      question.enabled && ocr.assets.some(asset => asset.id === question.visual?.assetId))
    return recognized || imageOnly ? { ...imported, questions } : undefined
  }
  const questions = parseQuestions(imported.text).filter((question) => isStructuredQuestion(question, hasSection))
  return questions.length ? { ...imported, questions } : undefined
}

/** `ownBar`: the app shows the only bar there is room for, so the host puts its own away. */
export function useFrameSeekBridge(store: ReviewStore, ownBar: Readonly<Ref<boolean>> = shallowRef(false)) {
  const embedded = window.parent !== window
  const initialScope = getStudyScope()
  let publicRequest = ''
  let cancelledPublicRequest = ''
  let preview: Awaited<ReturnType<typeof previewBackup>> | null = null
  const chatRepairs = new Map<string, string>()
  let ready = false
  let disposed = false
  let queue = Promise.resolve()
  let savedPractice: PracticeSnapshot | null = null
  let inExternalView = false
  const controller = new AbortController()
  const quizSettings = shallowRef<QuizSettings | null>(null)

  const send = (message: Record<string, unknown>) => {
    if (!disposed && getStudyScope() === initialScope) postStudyMessage(message)
  }

  const quizExpanded = shallowRef(false)
  const quizCompact = shallowRef(false)
  const sendNavigation = () => send({ type: 'quiz-navigation', compact: quizCompact.value || ownBar.value, quiz: quizCompact.value })
  watch([quizCompact, ownBar], sendNavigation)
  const hostSection = shallowRef<HostSection>('practice')
  // The host says which page to open. Until that page is there, none is shown: a page put in front of it would
  // take a tap and then be taken away again.
  const placed = shallowRef(!embedded)
  let syncingFromHost = false
  watch(quizExpanded, expanded => send({ type: 'quiz-focus', expanded }))

  const finishQuizSettings = (preferences?: QuizPreferences) => {
    if (!quizSettings.value) return
    const result = preferences && { ...preferences, sources: [...preferences.sources], types: [...preferences.types] }
    quizSettings.value = null
    delete document.documentElement.dataset.frameseekQuizSettings
    store.settingsOpen = false
    send({ type: 'quiz-settings-result', ...(result ? { preferences: result } : {}) })
  }

  const closeQuizSettings = () => finishQuizSettings()
  const notifyQuizModelSettingsSaved = () => {
    if (quizSettings.value) send({ type: 'quiz-model-settings-saved' })
  }

  const readMaterial = async (requestId: string, file: unknown, combine: boolean) => {
    try {
      if (!(file instanceof File)) throw new Error('未收到学习资料文件，请重新选择。')
      const localBank = !store.aiImportEnabled && !combine
      const [{ importStudyFile }, { isAnnotatedWordBank }] = await Promise.all([
        import('./services/importers/fileImporter'),
        import('./services/importers/importedQuestions'),
      ])
      const initial = await importStudyFile(file, { textOcrEnabled: false, textOnly: !localBank }, controller.signal)
      const imported = await store.collectOcrImport(initial, controller.signal)
      const raw = imported.text.trim()
      // A text-only classification would discard image-only pages of a mixed bank.
      const scanned = imported.ocr?.pages.some(page =>
        !raw || (page.engine && page.engine !== 'pdf_text') || page.candidates?.some(c => c.engine !== 'pdf_text'))
      const quiz = localBank || (!combine && scanned) ? await existingQuestionBank(imported) : undefined
      const text = raw.slice(0, UPLOAD_TEXT_LIMIT).trimEnd()
      if (!text && !quiz) throw new Error('没有读取到文字或题目，请上传带文字的 PDF、DOC、DOCX、Markdown 或 TXT。')
      const title = (imported.title.trim() || '学习资料').slice(0, UPLOAD_TITLE_LIMIT)
      // Give the classifier a view of the whole source, including answer sections at the end.
      const inspectionText = raw.length <= 6000 ? raw : [
        raw.slice(0, 2000), raw.slice(Math.floor(raw.length / 2) - 1000, Math.floor(raw.length / 2) + 1000), raw.slice(-2000),
      ].join('\n…\n')
      send({ type: 'material-result', requestId, ok: true, material: { title, text },
        ...(!combine && !localBank && !quiz ? (isAnnotatedWordBank(imported) ? { annotatedBank: true } : { inspectionText }) : {}),
        ...(quiz ? { quiz } : {}) })
    } catch (error) {
      send({ type: 'material-result', requestId, ok: false, error: error instanceof Error ? error.message : '无法读取学习资料' })
    }
  }

  const receive = (event: MessageEvent) => {
    if (!ready || event.origin !== window.location.origin || event.source !== window.parent || event.data?.channel !== CHANNEL) return
    const scope = getStudyScope()
    if (scope === undefined || scope !== initialScope || event.data.study_scope !== (scope || undefined)) return
    const message = event.data
    if (message.type === 'exit-quiz-focus') {
      quizExpanded.value = false
      return
    }
    if (message.type === 'theme') {
      if (message.theme === 'light' || message.theme === 'dark') document.documentElement.dataset.frameseekTheme = message.theme
      return
    }
    // Web imports stay in this account's frame. Never pass raw bank text back to
    // the parent or accept desktop agent operations and model configuration.
    if (scope && !PUBLIC_COMMANDS.has(message.type)) return
    if (scope && message.type === 'set-bank-sync') {
      if (accountBanksEnabled() && !store.importing && typeof message.enabled === 'boolean') store.syncNewBanks = message.enabled
      return
    }
    if (scope && message.type === 'set-ai-import') {
      if (publicStudySignedIn() && typeof message.enabled === 'boolean') store.aiImportEnabled = message.enabled
      return
    }
    if (scope && message.type === 'cancel-public-import') {
      if (publicRequest && publicRequest === message.requestId) {
        cancelledPublicRequest = publicRequest
        store.cancelFileImports()
      }
      return
    }
    if (message.type === 'host-settings-updated') {
      void aiRequest<AiSettings>('/settings').then((settings) => {
        if (!disposed) store.aiSettings = settings
      }).catch(() => {})
      void store.refreshAssistStatus()
      return
    }
    if (message.type === 'open-quiz-settings') {
      const { preferences, sourceOptions, models } = message
      if (!Array.isArray(preferences?.sources) || !Array.isArray(preferences.types) || typeof preferences.model !== 'string'
        || typeof preferences.count !== 'string' || !Array.isArray(sourceOptions) || !Array.isArray(models)) return
      quizSettings.value = { preferences, sourceOptions, models }
      document.documentElement.dataset.frameseekQuizSettings = ''
      store.openSettings('study')
      send({ type: 'quiz-settings-opened' })
      return
    }
    if (message.type === 'update-quiz-settings' && quizSettings.value) {
      const { sourceOptions, models } = message
      if (Array.isArray(sourceOptions) && Array.isArray(models)) {
        quizSettings.value = { ...quizSettings.value, sourceOptions, models }
      }
      return
    }
    if (message.type === 'close-quiz-settings') {
      closeQuizSettings()
      return
    }
    const requestId = typeof message.requestId === 'string' && message.requestId.length <= 128 ? message.requestId : ''
    if (message.type === 'read-material' && requestId) {
      void readMaterial(requestId, message.file, message.combine === true)
      return
    }
    if (scope && message.type === 'public-import' && requestId) {
      void (async () => {
        let quiet = () => {}
        try {
          if (disposed || getStudyScope() !== scope) return
          const { mode, file } = message
          if (!(file instanceof File) || (mode !== 'questions' && mode !== 'material')) throw new Error('请重新选择学习资料。')
          if (publicRequest || store.importing || store.submitting) throw new Error('请等待当前任务完成后再导入。')
          const generating = mode === 'material'
          if (generating && !publicStudySignedIn()) throw new Error('请先登录帧寻再出题。')
          const useAi = generating || (publicStudySignedIn() && store.aiImportEnabled && message.useAi === true)
          const instruction = generating && typeof message.instruction === 'string' ? message.instruction.trim().slice(0, 500) : ''
          if ((message.noteSource !== undefined || message.noteSelection !== undefined) && !generating) throw new Error('笔记仅可用于资料出题。')
          publicRequest = requestId
          cancelledPublicRequest = ''
          let noteSource: ParsedQuestion['noteSource'] | undefined
          let noteSelection: import('./services/importers/noteExercise').NoteSelection | undefined
          if (message.noteSource !== undefined || message.noteSelection !== undefined) {
            const { hostedNoteSource, hostedSelection } = await import('./services/importers/noteExercise')
            if (disposed || getStudyScope() !== scope) return
            if (cancelledPublicRequest === requestId) throw new Error('已取消导入。')
            noteSource = message.noteSource === undefined ? undefined : hostedNoteSource(message.noteSource, scope, file)
            noteSelection = message.noteSelection === undefined ? undefined : hostedSelection(message.noteSelection, scope, file)
          }
          if (noteSource && noteSelection) throw new Error('笔记来源重复，请重新选择。')
          // Each word of progress also tells the chat that the import is alive.
          quiet = watch(() => store.importing && store.importBatch[0]?.step, (step) => {
            if (step) send({ type: 'public-import-progress', requestId, text: stepText(step) })
          })
          await store.importFiles([file], {
            mode, useAi, fromChat: true, ...(instruction ? { instruction } : {}), ...(noteSource && { noteSource }), ...(noteSelection && { noteSelection }),
          })
          if (disposed || getStudyScope() !== scope) return
          const item = store.importBatch[0]
          const set = (store.currentSet?.id === item?.studySetId ? store.currentSet : null)
            ?? store.recentSets.find((row) => row.id === item?.studySetId)
          if (item?.status !== 'complete' || !set) {
            throw new Error(item?.error || store.error || (item?.status === 'cancelled' ? '已取消导入。' : '导入失败，请重试。'))
          }
          const backgroundSaved = store.currentSet?.id !== set.id || syncingFromHost || inExternalView
          if (!backgroundSaved) {
            savedPractice = null
            inExternalView = false
          }
          const repairNote = store.publicRepairNotes[set.id] || ''
          if (useAi && !set.aiReviewDisabled) chatRepairs.set(set.id, repairNote)
          send({ type: 'public-import-result', requestId, ok: true, setId: set.id, title: set.title,
            ...(set.bankSync && { syncNote: '已保存到本机，整理完成后同步。' }),
            count: set.questions.length, ...(repairNote && { repairNote }), warnings: [...(item.importWarnings ?? [])],
            ...(backgroundSaved ? { backgroundSaved: true } : {}) })
        } catch (error) {
          send({ type: 'public-import-result', requestId, ok: false, error: formatModuleLoadError(error, '导入失败，请重试。') })
        } finally {
          quiet()
          if (publicRequest === requestId) {
            publicRequest = ''
            cancelledPublicRequest = ''
          }
        }
      })()
      return
    }
    queue = queue.then(async () => {
      if (disposed || getStudyScope() !== scope) return
      syncingFromHost = true
      store.hostNavigating = true
      try {
        if (message.type === 'navigate' && STUDY_VIEWS.includes(message.view)) {
          hostSection.value = message.view === 'knowledge'
            ? 'knowledge'
            : (message.view === 'mistakes' || message.view === 'memory')
              ? 'mistakes'
              : 'practice'
          if (message.view === 'quiz') {
            if (inExternalView) {
              const snapshot = savedPractice
              savedPractice = null
              inExternalView = false
              if (snapshot && !snapshot.station && (snapshot.slideIndex === 2 || snapshot.slideIndex === 3)) {
                const switchedSet = Boolean(snapshot.setId && store.currentSet?.id !== snapshot.setId)
                if (switchedSet && snapshot.setId && !(store.importing && !publicRequest) && !store.submitting) {
                  const target = store.recentSets.find((item) => item.id === snapshot.setId)
                    ?? await getStoredStudySet(snapshot.setId)
                  if (target) await store.loadStudySet(target, 'preserve-draft')
                }
                if (switchedSet && store.currentSet?.id === snapshot.setId) {
                  restorePracticeSnapshot(store, snapshot)
                }
                store.goTo(snapshot.slideIndex)
                return
              }
            }
            if (!store.currentSet) {
              const candidate = store.recentSets.find((set) => Boolean(set.questions.length)) ?? store.recentSets[0]
              if (candidate && !(store.importing && !publicRequest) && !store.submitting) await store.loadStudySet(candidate)
            }
            if (store.station || store.slideIndex < 2 || store.slideIndex >= 4) store.openPractice()
            return
          }
          if (message.view === 'practice') {
            if (inExternalView) {
              const snapshot = savedPractice
              savedPractice = null
              inExternalView = false
              if (snapshot) {
                const switchedSet = Boolean(snapshot.setId && store.currentSet?.id !== snapshot.setId)
                if (switchedSet && snapshot.setId && !(store.importing && !publicRequest) && !store.submitting) {
                  const target = store.recentSets.find((item) => item.id === snapshot.setId)
                    ?? await getStoredStudySet(snapshot.setId)
                  if (target) await store.loadStudySet(target, 'preserve-draft')
                }
                if (switchedSet && store.currentSet?.id === snapshot.setId) {
                  restorePracticeSnapshot(store, snapshot)
                }
                if (snapshot.station) {
                  store.openStation(snapshot.station, snapshot.focusKnowledgeId)
                } else {
                  store.goTo(snapshot.slideIndex)
                }
              } else {
                store.goTo(store.slideIndex)
              }
            }
            return
          }
          if (!inExternalView) {
            savedPractice = capturePracticeSnapshot(store)
            inExternalView = true
          }
          const requestedSetId = typeof message.studySetId === 'string' && message.studySetId.trim()
            ? message.studySetId.trim()
            : undefined
          const requestedQuestionId = typeof message.questionId === 'string' && message.questionId.trim()
            ? message.questionId.trim()
            : undefined
          await navigate(store, message.view, requestedSetId, requestedQuestionId, Boolean(publicRequest))
          return
        }
        if (!requestId) return
      if (['preview-bank', 'restore-bank', 'discard-bank'].includes(message.type)) {
        try {
          if (!canSync(scope)) throw new Error('请先登录当前学习空间。')
          if (message.type === 'preview-bank') {
            preview = null
            const { previewBackup } = await import('./services/db/bankSync')
            const parsed = await previewBackup(message.file, store.recentSets)
            if (disposed || !canSync(scope)) return
            preview = parsed
            const { studySet, assets } = preview
            send({ type: 'open-result', requestId, ok: true, previewId: studySet.id, title: studySet.title,
              count: studySet.questions.length, images: assets.length, points: studySet.knowledge?.length ?? 0 })
            return
          }
          if (!preview || message.previewId !== preview.studySet.id) throw new Error('题库预览已失效，请重新打开备份。')
          const { studySet, assets } = preview
          preview = null
          if (message.type === 'discard-bank') {
            send({ type: 'open-result', requestId, ok: true })
            return
          }
          if (store.importing || store.submitting) throw new Error('请等待当前任务结束后再导入。')
          await saveImportedStudySet(studySet, assets)
          if (disposed || !canSync(scope)) return
          store.recentSets = [studySet, ...store.recentSets]
          void store.loadSetSummaries()
          send({ type: 'open-result', requestId, ok: true, setId: studySet.id, title: studySet.title, count: studySet.questions.length })
        } catch (cause) {
          send({ type: 'open-result', requestId, ok: false, error: cause instanceof Error ? cause.message : '无法读取题库备份。' })
        }
        return
      }
      if (message.type === 'revision-source') {
        try {
          const set = await getStoredStudySet(message.setId)
          if (!set?.questions.length) throw new Error('上一套题库已移除，请选择资料后重新出题。')
          send({ type: 'revision-result', requestId, ok: true,
            bank: { title: set.title, questions: set.questions.map(withoutNoteSource), knowledge: set.knowledge ?? [] } })
        } catch (error) {
          send({ type: 'revision-result', requestId, ok: false, error: error instanceof Error ? error.message : '无法读取上一套题库' })
        }
        return
      }
      if (message.type === 'open-import' || message.type === 'open-library') {
        savedPractice = null
        inExternalView = false
        if (scope && message.type === 'open-import') {
          store.importMode = message.mode === 'material' && publicStudySignedIn() ? 'material' : 'questions'
        }
        store.openStation(message.type === 'open-library' ? 'library' : 'import')
        send({ type: 'open-result', requestId, ok: true })
        const files = Array.isArray(message.files) ? message.files.filter((file: unknown): file is File => file instanceof File) : []
        // As if they had been put into the box on the page: the bank opens by itself when it is done.
        if (message.type === 'open-import' && files.length) takeFiles(store, files)
        return
      }
      if (message.type === 'open-composer') {
        savedPractice = null
        inExternalView = false
        store.station = null
        store.composerRequested = true
        store.unlockTo(2)
        send({ type: 'open-result', requestId, ok: true })
        return
      }
      if (message.type === 'open-set') {
        try {
          const set = store.recentSets.find((item) => item.id === message.setId)
            ?? await getStoredStudySet(message.setId)
          if (disposed || getStudyScope() !== scope) return
          if (!set && message.allowMissing) {
            send({ type: 'open-result', requestId, ok: true, missing: true })
            return
          }
          if (!set) throw new Error('找不到这套题库。')
          if (store.importing || store.submitting) throw new Error('请等待当前学习任务结束，再打开题库。')
          const { questionId, action } = message
          if (questionId && !set.questions.some(row => row.id === questionId)) throw new Error('原题已移除，请重新选择。')
          if (action === 'retry' && !questionId) throw new Error('请先选择要再练的题目。')
          // loadStudySet('preserve-draft') still resets the in-memory quiz.
          // A search or the mistake station may also have parked it in savedPractice.
          const versionChanged = store.currentSet?.id === set.id
            && (store.currentSet.bankVersion ?? 1) !== (set.bankVersion ?? 1)
          const replacing = action === 'retry' || store.currentSet?.id !== set.id || versionChanged
          const losesLive = replacing && store.quizQuestions.length && !store.results.length
          const losesParked = savedPractice?.quizQuestions.length && !savedPractice.results.length &&
            (replacing || savedPractice.setId !== store.currentSet?.id)
          if (losesLive || losesParked) {
            const operation = action === 'retry' ? '开始单题再练' : '切换题库'
            if (!window.confirm(operation + '将替换未交卷的练习。取消可继续原来的作答，确定继续吗？')) {
              // Reopen the practice frame without loading, writing or discarding
              // anything. Its normal navigate('practice') restores a parked quiz.
              send({ type: 'open-result', requestId, ok: true, cancelled: true })
              return
            }
            if (disposed || getStudyScope() !== scope) return
          }
          if (store.currentSet?.id !== set.id || (store.currentSet.bankVersion ?? 1) !== (set.bankVersion ?? 1)) {
            await store.loadStudySet(set, 'preserve-draft')
          }
          if (disposed || getStudyScope() !== scope) return
          if (action === 'retry' && !store.enabledQuestions.some(row => row.id === questionId)) {
            throw new Error('原题暂不可练习，请先核对题目与答案。')
          }
          if (action === 'mistake' && questionId && !store.mistakes.some(row => row.questionId === questionId)) {
            throw new Error('原错题已移除，请重新选择。')
          }
          savedPractice = null
          inExternalView = false
          const requestedVersion = typeof message.bankVersion === 'number' && Number.isInteger(message.bankVersion)
            ? message.bankVersion
            : null
          if (action === 'mistake') {
            store.viewingRevisionVersion = null
            hostSection.value = 'mistakes'
            store.focusMistakeQuestionId = questionId ?? null
            store.openStation('mistakes')
          } else if (action === 'retry') {
            store.viewingRevisionVersion = null
            hostSection.value = 'practice'
            store.practiceMistakes([questionId])
          } else if (action === 'practice') {
            store.viewingRevisionVersion = null
            hostSection.value = 'practice'
            store.openPractice()
          } else {
            hostSection.value = 'practice'
            store.focusPreviewQuestionId = questionId ?? null
            const hasHistory = requestedVersion !== null
              && requestedVersion !== (set.bankVersion ?? 1)
              && Boolean(set.revisionHistory?.some((entry) => entry.version === requestedVersion))
            store.viewingRevisionVersion = hasHistory ? requestedVersion : null
            store.goTo(1)
          }
          send({ type: 'open-result', requestId, ok: true })
        } catch (error) {
          send({ type: 'open-result', requestId, ok: false, error: formatModuleLoadError(error, '无法打开题库') })
        }
        return
      }
      if (message.type === 'intake-bank') {
        try {
          if (!(message.file instanceof File) || !UUID.test(message.persistId)) throw new Error('未收到题库源文件')
          const set = await store.intakeQuestionBank(message.file, controller.signal, `video_${message.persistId}`)
          const hasUnfinished = Boolean((store.quizQuestions.length && !store.results.length)
            || (savedPractice?.quizQuestions.length && !savedPractice.results.length))
          const backgroundSaved = Boolean(message.background) || hasUnfinished
          if (!backgroundSaved) {
            await store.loadStudySet(set)
            savedPractice = null
            inExternalView = false
          }
          void store.loadSetSummaries()
          send({ type: 'import-result', requestId, ok: true, setId: set.id, title: set.title, count: set.questions.length, backgroundSaved })
        } catch (error) {
          send({ type: 'import-result', requestId, ok: false, error: formatModuleLoadError(error, '无法保存题库源文件') })
        }
        return
      }
      if (message.type === 'attach-variant') {
        try {
          const parentSetId = typeof message.parentSetId === 'string' ? message.parentSetId.trim() : ''
          const parentQuestionId = typeof message.parentQuestionId === 'string' ? message.parentQuestionId.trim() : ''
          if (!parentSetId || !parentQuestionId || !isQuizPayload(message.payload)) {
            throw new Error('变式题数据不完整。')
          }
          if (store.importing || store.submitting) throw new Error('请等待当前学习任务结束，再挂载变式题。')
          const persistId = typeof message.persistId === 'string' && UUID.test(message.persistId) ? message.persistId : undefined
          const { studySet, variant } = await store.attachVariantQuestion(
            parentSetId,
            parentQuestionId,
            message.payload.questions[0],
            message.payload.figureAssets,
            persistId,
          )
          const picturedCount = variant.figureAssetIds?.length ? 1 : 0
          send({
            type: 'import-result',
            requestId,
            ok: true,
            setId: studySet.id,
            variantQuestionId: variant.id,
            picturedCount,
            bankVersion: studySet.bankVersion ?? 1,
            backgroundSaved: true,
          })
        } catch (error) {
          send({ type: 'import-result', requestId, ok: false, error: formatModuleLoadError(error, '无法挂载变式题') })
        }
        return
      }
      if (message.type !== 'import-quiz') return
      try {
        if (!isQuizPayload(message.payload)) throw new Error('出题结果不完整')
        if (store.importing || store.submitting) throw new Error('请等待当前学习任务结束，再接收题目')
        const persistId = typeof message.persistId === 'string' && UUID.test(message.persistId) ? message.persistId : requestId
        const source = message.source instanceof File && message.source.name === message.payload.sourceFile
          ? { file: message.source, organize: false, aiReviewDisabled: !store.aiImportEnabled }
          : undefined
        const previous = message.previousSetId ? await getStoredStudySet(message.previousSetId) : undefined
        if (disposed || getStudyScope() !== scope) return
        const { questions } = message.payload
        const imported = { ...message.payload, text: message.payload.text || '',
          questions: previous ? restoreNoteSources(questions, previous.questions) : questions }
        const set = await store.persistImportedFile(imported, `video_${persistId}`, source, message.previousSetId)
        const hasUnfinished = Boolean((store.quizQuestions.length && !store.results.length)
          || (savedPractice?.quizQuestions.length && !savedPractice.results.length))
        const backgroundSaved = Boolean(message.background) || hasUnfinished
        if (!backgroundSaved) {
          await store.loadStudySet(set)
          savedPractice = null
          inExternalView = false
          store.goTo(1)
        }
        void store.loadSetSummaries()
        const picturedCount = set.questions.filter(q => q.figureAssetIds?.length || (q.visual && !q.visual.hidePreview && q.visual.source !== 'synthetic_text')).length
        send({ type: 'import-result', requestId, ok: true, setId: set.id, picturedCount, backgroundSaved, bankVersion: set.bankVersion ?? 1 })
      } catch (error) {
        send({ type: 'import-result', requestId, ok: false, error: formatModuleLoadError(error, '无法保存出题结果') })
      }
      } finally {
        const currentSection = sectionFromStore(store)
        if (currentSection) hostSection.value = currentSection
        syncingFromHost = false
        store.hostNavigating = false
        placed.value = true
      }
    }).catch((error) => { store.error = formatModuleLoadError(error, '无法打开学习工作区') })
  }

  watch(() => store.recentSets.map((set) => ({
    setId: set.id, status: set.aiOrganization?.status ?? (set.questions.length ? 'complete' : undefined), count: set.questions.length,
  })).filter((set) => set.status && set.setId.startsWith('set_video_')), (banks) => {
    if (!initialScope && ready && banks.length) send({ type: 'bank-status', banks })
  })

  watch(() => store.currentSet, (set) => {
    if (!initialScope && ready) send({ type: 'material', material: currentMaterial(set) })
  })

  watch(() => store.aiImportEnabled, enabled => {
    if (initialScope && ready) send({ type: 'ai-import-changed', aiImportEnabled: enabled })
  })

  if (accountBanksEnabled()) {
    watch(() => store.syncNewBanks, enabled => {
      if (ready) send({ type: 'bank-sync-changed', syncNewBanks: enabled })
    })
    watch(() => ({ ...store.bankSyncNotes }), (notes, before) => {
      if (!ready || !accountBanksEnabled()) return
      for (const [setId, note] of Object.entries(notes)) {
        if (before[setId] !== note) send({ type: 'bank-sync-note', setId, note })
      }
    })
  }

  if (initialScope) watch(() => store.publicRepairNotes, notes => {
    if (!ready || !publicStudySignedIn()) return
    for (const [setId, previous] of chatRepairs) {
      const note = notes[setId] || ''
      if (note === previous) continue
      chatRepairs.set(setId, note)
      send({ type: 'public-repair-note', setId, note })
    }
  }, { deep: true })

  watch(() => store.station, next => {
    if (embedded) return
    const url = new URL(location.href)
    // Old bookmarks now lead into the normal round. Don't override an explicit navigation.
    if (!next || url.searchParams.get('practice') !== '1') return
    url.searchParams.delete('practice')
    history.replaceState(history.state, '', url)
  })

  watch(() => [store.station, store.slideIndex] as const, () => {
    if (!embedded || !ready || syncingFromHost) return
    const nextSection = sectionFromStore(store)
    if (nextSection && nextSection !== hostSection.value) {
      if (nextSection === 'practice') {
        savedPractice = null
        inExternalView = false
      }
      hostSection.value = nextSection
      send({ type: 'section-changed', view: nextSection })
    }
  }, { flush: 'sync' })

  watch(() => store.settingsOpen, (open) => {
    if (!open) {
      closeQuizSettings()
      return
    }
    if (embedded && !quizSettings.value) {
      const target = HOST_SETTINGS_TAB[store.settingsTab] || 'model'
      store.settingsOpen = false
      send({ type: 'open-host-settings', tab: target })
    }
  }, { flush: 'sync' })

  onMounted(async () => {
    try {
      await store.init()
      if (!disposed && !embedded && !store.station && new URLSearchParams(location.search).get('practice') === '1') {
        store.openPractice()
      }
    } catch (error) {
      store.error = error instanceof Error ? error.message : '无法读取本机题库'
    }
    if (!embedded || disposed) return
    ready = true
    window.addEventListener('message', receive)
    send({ type: 'ready', ...(initialScope ? { aiImportEnabled: store.aiImportEnabled } : {}),
      ...(accountBanksEnabled() && { syncNewBanks: store.syncNewBanks }) })
    if (quizCompact.value || ownBar.value) sendNavigation()
    if (!initialScope) send({ type: 'material', material: currentMaterial(store.currentSet) })
    setTimeout(() => { placed.value = true }, 3000) // Not a word from the host.
  })

  onUnmounted(() => {
    disposed = true
    preview = null
    if (publicRequest) store.cancelFileImports()
    controller.abort()
    if (quizSettings.value) delete document.documentElement.dataset.frameseekQuizSettings
    window.removeEventListener('message', receive)
  })

  return {
    quizExpanded,
    quizCompact,
    hostSection,
    placed,
    requestPractice: () => send({ type: 'open-practice' }),
    quizSettings,
    applyQuizSettings: (preferences: QuizPreferences) => finishQuizSettings(preferences),
    closeQuizSettings,
    notifyQuizModelSettingsSaved,
  }
}
