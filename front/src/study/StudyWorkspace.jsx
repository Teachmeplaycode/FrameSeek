import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiUrl, createLinkJob, getLinkJob, getLinkTranscript, streamLinkJob, uploadVideo } from '../api/client'
import { IconArrowLeft, IconBook, IconClose, IconGlobe, IconHistory, IconLink, IconPlus, IconSettings, IconSparkle, IconStop, IconUpload } from '../components/Icons'
import PromptReel from '../components/PromptReel'
import StartTiles from '../components/StartTiles'
import StudyConversationTurn from './StudyConversationTurn'
import StudySourcesDialog from './StudySourcesDialog'
import { STUDY_LABELS as LABELS } from '../lib/workspaceNav'
import { samplingSpec } from '../components/SamplingOptions'
import { extractLinks, withoutLinks, MAX_IMPORT_LINKS } from '../lib/links'
import { loadSampling } from '../stages/ImportPanel'
import { loadStudyPrefs, saveStudyPrefs, subscribeStudyModelsUpdated, subscribeStudyPrefs } from '../lib/studyPrefs'
import { requestedCount, runStudyAgent } from './studyAgent'
import { sourceRef } from '../library/sources.mjs'
import { bindPracticeSelection, practiceSelection } from './notePractice.mjs'
import { requestsDocumentQuiz, isStudyQuizRequest, isVideoFile, transcriptPreview, videoEvidenceProgress } from './studyVideo'
import { bindVideoSources, localMoment, variantMaterial, videoCitation } from './reviewVideo'
import ReviewVideoDialog from './ReviewVideoDialog'
import StudyModeSwitch from './StudyModeSwitch'
import { TYPE_NAMES } from './questionTypes'
import useMobileViewport from '../lib/useMobileViewport'
import '../styles/terminal.css'
import './study-workspace.css'

const CHANNEL = 'frameseek-study'
const STUDY_FRAME = `${import.meta.env.BASE_URL}study/index.html`
const MAX_STUDY_CONVERSATIONS = 8
const STUDY_BANK_SOURCE = 'bank'
const DEFAULT_STUDY_MODEL = 'frameseek'
const MAX_FILE = 25 * 1024 * 1024
const DOCUMENTS = '.txt,.md,.markdown,.pdf,.doc,.docx,.jpg,.jpeg,.png,.webp,.bmp,.tif,.tiff'
const FILES = `video/*,.mp4,.mov,.webm,.mkv,.m4v,${DOCUMENTS},.pptx`
// Read on the server, so only for somebody who is signed in.
const NEEDS_ACCOUNT = /\.(pdf|png|jpe?g|webp|gif|bmp|tiff?)$/i
const QUESTION_KINDS = ['选择', '判断', '填空', '编程', '实操']
const DYNAMIC_KINDS = ['节点', '快捷键', '参数', '曲线', '配对', '时间轴', '终端']
// Typed into the empty terminal one after the other (components/PromptReel.jsx).
const PROMPTS = [
  { tag: '出题', text: '5 道 Blender 几何节点选择题' },
  { tag: '实操', text: '连线、调参数，动手做一遍' },
  { tag: '编程', text: '3 道 Python 题，带样例能运行' },
  { tag: '讲义', text: '按这份 PDF 的重点出一套题' },
]
const PUBLIC_PROMPTS = [{ text: '告诉我想练什么，或上传题库' }, ...PROMPTS]
const LOCAL_PROMPTS = [{ text: '粘贴视频链接，或告诉我想练什么' }, ...PROMPTS]
const DRAWINGS = {
  sheet: ['┌───────┐     {A} ━━━━━ ', '│ ━━━━━ │     {B} ━━━   ', '│ ━━━   │ ──▶ {C} ━━━━━━', '│ ━━━━━ │     {D} ━━━━  ', '└───────┘             '],
  talk: ['{>} ━━━━━━━━━            ', '   ━━━━━━━━━━━━━ {[?]}   ', '{>} ━━━━━━               ', '   ━━━━━━━━━━ {[?]}      ', '   ━━━━━━━━━━━━━━━ {[?]} '],
  cards: ['     ┌──────────────┐ ', '   ┌─┴────────────┐ │ ', ' ┌─┴────────────┐ │ │ ', ' │      {██}      │ ├─┘ ', ' └──────────────┴─┘   '],
  workbench: ['┌────┐     ┌────┐ ', '│ ━━ {o}├─▶─┤{o} ━━ │ ', '└────┘     └────┘ ', '', '[Ctrl+B]  ━{███}━ '],
  round: ['{██ ██ ██ ██ ██ ██ ██ ██}', '', '{██ ██ ██} ░░ ░░ ░░ ░░ ░░', '', '░░ ░░ ░░ ░░ ░░ ░░ ░░ ░░'],
}
const EMPTY_CONTEXT = { sources: [], material: null, topic: '', bankId: null, history: [] }

function sourceLabel(source) {
  return source?.title || '视频对话'
}

function sourceSummary(sources) {
  if (!sources.length) return ''
  if (sources.length === 1) return sourceLabel(sources[0])
  return `${sourceLabel(sources[0])} 等 ${sources.length} 段对话`
}

async function readVideo(source, sourceKey, signal, jobs, onStep, onObservation) {
  const isFile = typeof source !== 'string'
  const label = isFile ? '上传视频' : '解析视频链接'
  const update = (status, detail) => onStep({ id: sourceKey, tool: 'resolve_video', status, text: label, detail })
  const knownId = jobs.get(source)
  update('running', knownId ? '正在恢复已有解析进度' : isFile ? source.name : source)
  const options = { sampling: samplingSpec(loadSampling()), signal }
  const job = knownId ? await getLinkJob(knownId, { signal })
    : isFile ? await uploadVideo(source, { ...options, onProgress: (fraction) => update('running', `已上传 ${Math.round(fraction * 100)}%`) })
    : await createLinkJob(source, options)
  const id = job.job_id
  if (job.video.kind === 'images') throw new Error('这个链接是图文帖子。可以上传讲义或选择视频会话来出题。')
  jobs.set(source, id)
  update('done', job.video.title || '已取得视频')
  const evidence = videoEvidenceProgress(job, sourceKey, onStep, onObservation, () => {
    void getLinkTranscript(id, { signal }).then((transcript) => {
      const text = transcriptPreview(transcript)
      if (!signal.aborted && text) onObservation({ id: `${sourceKey}-speech`, text })
    }).catch(() => {}) // A missing excerpt leaves the completed ASR tool record visible.
  })
  if (evidence.incomplete()) {
    await streamLinkJob(id, job.seq || 0, evidence.receive, signal, { incomplete: evidence.incomplete })
    if (evidence.incomplete()) throw new Error('视频解析中断，重新发送可继续读取该视频。')
  }
  return { id, title: job.video.title || '视频' }
}

async function inspectDocument(material, modelSource, signal) {
  const response = await fetch(apiUrl('/api/study/documents/inspect'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ material, model_source: modelSource }), signal,
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !['bank', 'material'].includes(result?.kind)) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : '未能检查文档，请重试。')
  }
  return result.kind
}

export default function StudyWorkspace(props) {
  const { view, publicDemo, studyScope, healthStatus } = props
  // A delayed or legacy public health response must never open desktop storage.
  if (healthStatus !== 'ready' || (publicDemo && !studyScope)) {
    if (!LABELS[view]) return null
    return (
      <section className="study-workspace" aria-label={LABELS[view]}>
        <header className="study-chat__header"><h1 className="study-workspace__name">{LABELS[view]}</h1>{props.tools}</header>
        <div className="study-workspace__offline term ink">
          <div className="term__head"><span className="term__name">practice</span><span>{healthStatus === 'loading' ? '连接' : '中断'}</span></div>
          {healthStatus === 'loading' ? (
            <>
              <p className="term__note" role="status">正在确认学习空间…</p>
              <div className="term__bar" aria-hidden="true"><span /></div>
            </>
          ) : (
            <>
              <p className="term__note term__note--problem" role="alert">暂时无法确认学习空间。请刷新页面后重试。</p>
              <footer className="term__foot">
                <button type="button" className="term__run" onClick={() => window.location.reload()}><span>重新加载</span><span aria-hidden="true">↵</span></button>
              </footer>
            </>
          )}
        </div>
      </section>
    )
  }
  return <StudyFrame {...props} />
}

function StudyFrame({ view, studyTarget = null, sessions = [], conversationId, sourceId, theme, publicDemo, studyScope, signedIn, onSignIn, resume = null, onResumed, onOpenPractice, onNavigateStudy, onOpenNote, onValidateNote, onBackupBank, onOpenSettings, settingsVersion = 0, onStartVideo, quizOpenerRef, onQuizOpenerReady, tools = null }) {
  const active = Boolean(LABELS[view])
  const mobile = useMobileViewport()
  const [mounted, setMounted] = useState(active)
  const [ready, setReady] = useState(false)
  const [frameKey, setFrameKey] = useState(0)
  const [frameTimedOut, setFrameTimedOut] = useState(false)
  const [material, setMaterial] = useState(null)
  const [draft, setDraft] = useState('')
  const [file, setFile] = useState(null)
  const [webImportAi, setWebImportAi] = useState(false)
  const [syncNewBanks, setSyncNewBanks] = useState(null)
  const [webImportMode, setWebImportMode] = useState(null)
  const [sourceIds, setSourceIds] = useState([])
  const [questionTypes, setQuestionTypes] = useState(() => loadStudyPrefs().types)
  const [modelSource, setModelSource] = useState(() => loadStudyPrefs().model)
  const [sourceMode, setSourceMode] = useState(() => loadStudyPrefs().sourceMode)
  const [allowVariants, setAllowVariants] = useState(() => Boolean(loadStudyPrefs().allowVariants))
  const [dynamicUi, setDynamicUi] = useState(() => Boolean(loadStudyPrefs().dynamicUi))
  const [sourcesDialogOpen, setSourcesDialogOpen] = useState(false)
  const [models, setModels] = useState([])
  const [modelRefresh, setModelRefresh] = useState(0)
  const [count, setCount] = useState(() => loadStudyPrefs().count)
  const [settings, setSettings] = useState(null)
  const [settingsReady, setSettingsReady] = useState(false)
  const [web, setWeb] = useState(false)
  const [turns, setTurns] = useState([])
  const [context, setContext] = useState(EMPTY_CONTEXT)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [review, setReview] = useState(null)
  const [quizExpanded, setQuizExpanded] = useState(false)
  const [quizCompact, setQuizCompact] = useState(false)
  const [quizRunning, setQuizRunning] = useState(false)
  const [practiceFrameOpen, setPracticeFrameOpen] = useState(false)
  const [unsaved, setUnsaved] = useState(null)
  const [backgroundReady, setBackgroundReady] = useState(null)
  const [sendWhenReady, setSendWhenReady] = useState(false)
  const [dropping, setDropping] = useState(false)
  const [pendingPracticeRequest, setPendingPracticeRequest] = useState(null)
  const frameHost = useRef(null)
  const submitLatest = useRef(null)
  const addLatest = useRef(null)
  const iframe = useRef(null)
  const readyWindow = useRef(null)
  const upload = useRef(null)
  const uploadMode = useRef(null)
  const noteAttachment = useRef(null)
  const input = useRef(null)
  const offered = useRef('') // the request typed into the empty line just now
  const latest = useRef(null)
  const request = useRef(null)
  const quizOpening = useRef(null)
  const frameWaiters = useRef(new Set())
  const pending = useRef(new Map())
  const jobs = useRef(new Map())
  const end = useRef(null)
  const followEnd = useRef(true)

  const settingsOpen = view === 'practice' && Boolean(settings)
  const showFrame = view === 'knowledge' || view === 'mistakes' || (view === 'practice' && practiceFrameOpen) || settingsOpen
  const frameVisible = active && showFrame && !settingsOpen
  // What has been written or chosen and not sent stays through a sign-in, whichever button asked for it.
  const signIn = (control, next = null) => onSignIn?.(control, next || (file || draft.trim() ? { file, draft, mode: webImportMode } : null))
  latest.current = { onOpenPractice, onNavigateStudy, onOpenNote, onBackupBank, onOpenSettings, signIn, active, frameVisible, draft, file, sourceIds, unsaved }
  useEffect(() => {
    if (!frameVisible) setReview(null)
  }, [frameVisible])
  const focusOpen = quizExpanded && showFrame && !settingsOpen
  // On a phone a round has the screen to itself; its own ☰ brings the navigation back.
  const roundOpen = quizRunning && active && view === 'practice' && practiceFrameOpen
  useEffect(() => {
    const root = document.documentElement
    root.toggleAttribute('data-round-open', roundOpen)
    return () => root.removeAttribute('data-round-open')
  }, [roundOpen])
  const videos = useMemo(() => {
    const recent = sessions.filter((item) => item.kind !== 'images')
    return conversationId && sourceId && !sessions.some((item) => item.id === conversationId)
      ? [{ id: conversationId, title: '当前视频对话' }, ...recent] : recent
  }, [sessions, conversationId, sourceId])
  const selectedVideos = sourceIds.map((id) => videos.find((item) => item.id === id)).filter(Boolean)
  const bankTitle = material?.text ? material.title : ''
  const wantsBank = sourceIds.includes(STUDY_BANK_SOURCE) && Boolean(bankTitle)
  const selectedTitle = [sourceSummary(selectedVideos), wantsBank ? bankTitle : ''].filter(Boolean).join(' · ')
  const contextTitle = sourceSummary(context.sources) || context.material?.title || context.topic
  const sourceOptions = useMemo(() => [
    ...videos.map((item) => ({ id: item.id, title: sourceLabel(item) })),
    ...(bankTitle ? [{ id: STUDY_BANK_SOURCE, title: `题库 · ${bankTitle}` }] : []),
  ], [videos, bankTitle])
  const openSettings = () => {
    setSettingsReady(false)
    setSettings({ preferences: { sources: sourceIds, types: questionTypes, model: modelSource, count, sourceMode, dynamicUi }, sourceOptions, models })
  }
  const countNumber = Number(count)
  const validCount = publicDemo || (Number.isInteger(countNumber) && countNumber >= 1 && countNumber <= 30)
  const busy = Boolean(progress)
  const links = useMemo(() => extractLinks(draft), [draft])
  const instruction = withoutLinks(draft).trim()
  const hostedNote = publicDemo && file && noteAttachment.current?.attachment === file ? noteAttachment.current : null
  const generate = publicDemo && (file
    ? Boolean(hostedNote) || webImportMode === 'material' || (!webImportMode && requestsDocumentQuiz(instruction))
    : Boolean(instruction))
  const videoFile = isVideoFile(file)
  const watchVideo = Boolean(links.length || videoFile) && (!file || videoFile)
    && !selectedVideos.length && !wantsBank && !isStudyQuizRequest(instruction)
  const hasInput = Boolean(draft.trim() || file || selectedVideos.length || wantsBank)
  const canSubmit = hasInput && !unsaved && ((!publicDemo && watchVideo) || (ready && validCount))
  const searchByTopic = !context.sources.length && !context.material && !file && !selectedVideos.length && !wantsBank
    && Boolean(draft.trim()) && !links.length

  // The study app's own page can get lost on a poor line too. Browsers put an error page in its place; WebKit says nothing.
  const frameTries = useRef(0)
  const reloadFrame = useCallback(() => {
    readyWindow.current = null
    setReady(false)
    setFrameTimedOut(false)
    setFrameKey(key => key + 1)
  }, [])
  const askFrameAgain = useCallback((frame) => {
    if (!frame || frame !== iframe.current || frame.contentDocument?.getElementById('app') || frameTries.current > 2) return
    frameTries.current += 1
    reloadFrame()
  }, [reloadFrame])
  useEffect(() => {
    if (ready) frameTries.current = 0
    if (ready || !mounted) return undefined
    const timer = setTimeout(() => askFrameAgain(iframe.current), 4000 * (frameTries.current + 1))
    return () => clearTimeout(timer)
  }, [mounted, ready, frameKey, askFrameAgain])

  const post = useCallback((message) => {
    iframe.current?.contentWindow?.postMessage({
      channel: CHANNEL, ...message, ...(publicDemo ? { study_scope: studyScope } : {}),
    }, window.location.origin)
  }, [publicDemo, studyScope])

  const callFrame = useCallback((type, data, signal, timeout = 20_000) => {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const requestId = crypto.randomUUID()
      const complete = (error, result) => {
        pending.current.delete(requestId)
        signal.removeEventListener('abort', cancel)
        clearTimeout(timer)
        if (error && type === 'public-import') post({ type: 'cancel-public-import', requestId })
        if (error) reject(error)
        else resolve(result)
      }
      const cancel = () => complete(signal.reason)
      let timer
      // From the last sign of life on: a scan of many pages over a slow line takes minutes.
      complete.alive = () => {
        clearTimeout(timer)
        timer = setTimeout(() => complete(new Error('学习工作台响应超时，请重试。')), timeout)
      }
      complete.alive()
      signal.addEventListener('abort', cancel, { once: true })
      pending.current.set(requestId, complete)
      post({ type, requestId, ...data })
    })
  }, [post])

  // The study app may still be on its way: what was asked for waits for it instead of being refused.
  const frameReady = useCallback((signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    // A click can arrive after the ready message drained the waiters but before
    // React has rendered it. Only trust the window that acknowledged this frame.
    if (readyWindow.current && readyWindow.current === iframe.current?.contentWindow) return resolve()
    setMounted(true)
    const done = (error) => {
      clearTimeout(timer)
      frameWaiters.current.delete(done)
      signal.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve()
    }
    const cancel = () => done(signal.reason)
    const timer = setTimeout(() => done(new Error('学习工作台还没有加载好，请检查网络后重试。')), 60_000)
    signal.addEventListener('abort', cancel, { once: true })
    frameWaiters.current.add(done)
  }), [])

  useEffect(() => {
    onQuizOpenerReady?.()
  }, [onQuizOpenerReady])

  useImperativeHandle(quizOpenerRef, () => async ({ url, persistId }) => {
    if (publicDemo) throw new Error('网页版暂不支持打开视频生成的练习。')
    const artifact = /^\/api\/link-jobs\/([\w-]{1,96})\/study-quizzes\/([a-f0-9-]{36})$/i.exec(url)
    if (!artifact || artifact[2] !== persistId) throw new Error('这套练习的题库地址无效。')
    if (request.current || quizOpening.current) throw new Error('请等待当前学习任务结束，再打开题库。')
    const controller = new AbortController()
    const { signal } = controller
    quizOpening.current = controller
    try {
      await frameReady(signal)
      const local = await callFrame('open-set', { setId: `set_video_${persistId}`, allowMissing: true }, signal)
      if (local.missing) {
        const response = await fetch(apiUrl(url), { signal })
        if (!response.ok) throw new Error('无法读取这套视频练习，请重试。')
        const payload = await response.json()
        // A chat quiz is produced for the one job in its verified artifact URL.
        payload.questions = bindVideoSources(payload.questions, artifact[1], artifact[1])
        const saved = await callFrame('import-quiz', { persistId, payload, background: true }, signal)
        await callFrame('open-set', { setId: saved.setId }, signal)
      }
      signal.throwIfAborted()
      latest.current.onOpenPractice()
      setPracticeFrameOpen(true)
    } finally {
      quizOpening.current = null
    }
  }, [frameReady, publicDemo, callFrame])

  useEffect(() => () => quizOpening.current?.abort(), [view, conversationId, sourceId])

  useEffect(() => {
    if (active) setMounted(true)
  }, [active])

  useEffect(() => {
    if (!mounted || !(showFrame || (publicDemo && active)) || ready) {
      setFrameTimedOut(false)
      return undefined
    }
    const timer = setTimeout(() => setFrameTimedOut(true), 15_000)
    return () => clearTimeout(timer)
  }, [mounted, showFrame, ready, frameKey, publicDemo, active])

  useEffect(() => {
    const receive = (event) => {
      if (event.origin !== window.location.origin || event.source !== iframe.current?.contentWindow) return
      const message = event.data
      if (message?.channel !== CHANNEL) return
      if (message.type === 'backup-bank') {
        if ((publicDemo && (!signedIn || message.study_scope !== studyScope)) || !latest.current.frameVisible ||
            !(message.file instanceof File) || !/\.frameseek\.json$/i.test(message.file.name) ||
            !message.file.size || message.file.size > 50 * 1024 * 1024) return
        post({ type: 'exit-quiz-focus' })
        setQuizExpanded(false)
        latest.current.onBackupBank?.(message.file)
        return
      }
      if (message.type === 'note-variant-ready') {
        if ((publicDemo && (!signedIn || message.study_scope !== studyScope)) || !latest.current.frameVisible ||
            typeof message.setId !== 'string' || !message.setId.startsWith('set_')) return
        post({ type: 'exit-quiz-focus' })
        setQuizExpanded(false)
        setPracticeFrameOpen(false)
        setTurns(items => [...items, {
          id: crypto.randomUUID(), message: '根据笔记原题出一道独立变式',
          result: { id: message.setId, title: '笔记变式练习', count: 1, imported: false },
        }])
        latest.current.onOpenPractice?.()
        return
      }
      if (publicDemo) {
        if (message.study_scope !== studyScope) return
        if (message.type === 'request-login' && !signedIn && latest.current.active) {
          // A native modal frame would make the main site's login form inert.
          post({ type: 'exit-quiz-focus' })
          setQuizExpanded(false)
          const files = Array.isArray(message.files) ? message.files.filter((item) => item instanceof File) : null
          latest.current.signIn(null, files && {
            files, mode: message.mode === 'material' ? 'material' : 'questions', banks: message.banks === true,
            name: files.length > 1 ? `${files[0].name} 等 ${files.length} 个文件` : files[0]?.name,
          })
        }
        if (message.type === 'ready' || message.type === 'ai-import-changed') {
          setWebImportAi(signedIn && message.aiImportEnabled === true)
        }
        if (message.type === 'ready' || message.type === 'bank-sync-changed') {
          setSyncNewBanks(signedIn && typeof message.syncNewBanks === 'boolean' ? message.syncNewBanks : null)
        }
        if (message.type === 'bank-sync-note' && signedIn && typeof message.setId === 'string' && typeof message.note === 'string') {
          setTurns(items => items.map(turn => turn.result?.id === message.setId ? { ...turn, syncNote: message.note } : turn))
        }
        if (message.type === 'public-repair-note' && signedIn && typeof message.setId === 'string' && typeof message.note === 'string') {
          setTurns(items => items.map(turn => turn.result?.id === message.setId ? { ...turn, summary: message.note } : turn))
        }
        if (message.type === 'open-note') {
          const { frameVisible, onOpenNote } = latest.current
          if (!signedIn || !studyScope || !frameVisible || !onOpenNote) return
          const ref = message.noteRef
          const ranges = ref?.ranges
          if (!Array.isArray(ranges) || ranges.length !== 1 || !Array.isArray(ranges[0]) || ranges[0].length !== 2) return
          const [start, end] = ranges[0]
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end) return
          let source
          try { source = sourceRef(ref) } catch { return }
          post({ type: 'exit-quiz-focus' })
          setQuizExpanded(false)
          onOpenNote({ ...source, ranges: [[start, end]] })
          return
        }
        // The scoped web importer returns only a receipt. Keep raw materials,
        // model configuration and desktop agent commands inside their boundary.
        if (!['ready', 'quiz-focus', 'quiz-navigation', 'section-changed', 'public-import-progress', 'public-import-result', 'open-result'].includes(message.type)) return
      }
      if (message.type === 'public-import-progress') {
        const waiting = pending.current.get(message.requestId)
        if (waiting && typeof message.text === 'string') {
          waiting.alive()
          setProgress(message.text.slice(0, 40))
        }
        return
      }
      if (message.type === 'quiz-focus') setQuizExpanded(message.expanded === true)
      if (message.type === 'quiz-navigation') {
        setQuizCompact(message.compact === true)
        setQuizRunning(message.quiz === true)
      }
      if (message.type === 'ready') {
        setQuizCompact(false)
        setQuizRunning(false)
        setQuizExpanded(false)
        readyWindow.current = event.source
        setReady(true)
        for (const done of [...frameWaiters.current]) done()
      }
      if (message.type === 'quiz-settings-opened') setSettingsReady(true)
      if (message.type === 'quiz-model-settings-saved') setModelRefresh((value) => value + 1)
      if (message.type === 'quiz-settings-result') {
        const preferences = message.preferences
        if (preferences) {
          setSourceIds(preferences.sources)
          setQuestionTypes(preferences.types)
          setModelSource(preferences.model)
          setCount(preferences.count)
          if (preferences.sourceMode) setSourceMode(preferences.sourceMode)
          if (typeof preferences.dynamicUi === 'boolean') setDynamicUi(preferences.dynamicUi)
          saveStudyPrefs({
            types: preferences.types,
            model: preferences.model,
            count: preferences.count,
            ...(preferences.sourceMode ? { sourceMode: preferences.sourceMode } : {}),
            ...(typeof preferences.dynamicUi === 'boolean' ? { dynamicUi: preferences.dynamicUi } : {}),
          })
        }
        setSettings(null)
      }
      if (message.type === 'bank-status' && Array.isArray(message.banks)) {
        setTurns((turns) => turns.map((turn) => {
          if (!turn.documentId) return turn
          const bank = message.banks.find((item) => item.setId === turn.documentId)
          return bank ? { ...turn, documentStatus: bank.status, documentCount: bank.count } : turn
        }))
      }
      if (message.type === 'material') {
        const incoming = message.material
        setMaterial(typeof incoming?.title === 'string' && typeof incoming?.text === 'string'
          ? { title: incoming.title.slice(0, 180), text: incoming.text.slice(0, 16_000) }
          : null)
      }
      if (message.type === 'review-video' && !publicDemo && latest.current.frameVisible) {
        if (message.action === 'open') {
          const moment = localMoment(message.video)
          if (moment) setReview({ moment, requestId: message.requestId, nonce: crypto.randomUUID() })
        } else if (message.action === 'insert' && latest.current.onOpenNote) {
          const citation = videoCitation(message.video)
          if (!citation) return
          post({ type: 'exit-quiz-focus' })
          setQuizExpanded(false)
          latest.current.onOpenNote(message.noteRef, citation)
        }
        return
      }
      if (message.type === 'open-note' && !publicDemo && latest.current.active && latest.current.onOpenNote) {
        post({ type: 'exit-quiz-focus' })
        setQuizExpanded(false)
        latest.current.onOpenNote(message.noteRef)
        return
      }
      if (message.type === 'open-practice') {
        setPracticeFrameOpen(false)
        latest.current.onOpenPractice?.()
      }
      if (message.type === 'request-practice' && typeof message.instruction === 'string' && message.instruction.trim()) {
        const nextInstruction = message.instruction.trim().slice(0, 3000)
        const targetSetId = typeof message.setId === 'string' ? message.setId.trim() : ''
        const targetCount = Number.isInteger(message.questionCount) && message.questionCount >= 1 && message.questionCount <= 30
          ? String(message.questionCount)
          : ''
        const fresh = message.freshPractice === true
        const rawVariantOf = message.variantOf && typeof message.variantOf === 'object'
          && typeof message.variantOf.setId === 'string' && typeof message.variantOf.questionId === 'string'
          ? { setId: message.variantOf.setId.trim(), questionId: message.variantOf.questionId.trim() }
          : null
        const variantOf = rawVariantOf?.setId && rawVariantOf?.questionId ? rawVariantOf : null
        if (fresh) {
          const current = latest.current
          const customMaterial = typeof message.sourceMaterialText === 'string' && message.sourceMaterialText.trim()
            ? { title: (typeof message.practiceTopic === 'string' && message.practiceTopic.trim() ? message.practiceTopic.trim() : '错题变式').slice(0, 120), text: message.sourceMaterialText.trim().slice(0, 12_000) }
            : null
          const example = variantMaterial(message.practiceTopic) || customMaterial
          if (publicDemo || targetSetId || !current.frameVisible || !example) return
          if (request.current || quizOpening.current || current.unsaved) {
            window.alert('请先回到练习对话，完成当前任务或保存题库。')
            return
          }
          if ((current.file || current.draft.trim() || current.sourceIds.length) &&
              !window.confirm('开始新的变式练习？将替换尚未发送的资料和练习要求。')) return
          post({ type: 'exit-quiz-focus' })
          setQuizExpanded(false)
          setPendingPracticeRequest(null)
          noteAttachment.current = null
          setFile(null)
          setSourceIds([])
          // Keep old question cards available, but never feed their history
          // or bank ID into the new request.
          setContext({ ...EMPTY_CONTEXT, material: example, ...(variantOf ? { variantOf } : {}) })
          setWeb(false)
          followEnd.current = true
          setError('')
        }
        setPracticeFrameOpen(false)
        latest.current.onOpenPractice?.()
        if (targetSetId) {
          setContext((prev) => prev.bankId === targetSetId ? prev : { ...EMPTY_CONTEXT, bankId: targetSetId })
        }
        if (targetCount) {
          setCount(targetCount)
        }
        setDraft(nextInstruction)
        if (!fresh && message.autoSubmit) {
          setPendingPracticeRequest({ instruction: nextInstruction, setId: targetSetId, count: targetCount })
        } else {
          requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
        }
      }
      if (message.type === 'section-changed' && latest.current.frameVisible && ['practice', 'knowledge', 'mistakes'].includes(message.view)) {
        suppressNextNavigateRef.current = message.view
        if (message.view === 'practice') setPracticeFrameOpen(true)
        latest.current.onNavigateStudy?.(message.view, { embeddedKnowledge: message.view === 'knowledge' })
      }
      if (message.type === 'open-host-settings') {
        latest.current.onOpenSettings?.(typeof message.tab === 'string' ? message.tab : 'model')
      }
      if (['material-result', 'import-result', 'open-result', 'revision-result', 'public-import-result'].includes(message.type)) {
        const complete = pending.current.get(message.requestId)
        if (complete) complete(message.ok ? null : new Error(message.error || '学习工作台处理失败'), message)
      }
    }
    window.addEventListener('message', receive)
    return () => {
      window.removeEventListener('message', receive)
      request.current?.abort()
    }
  }, [publicDemo, signedIn, studyScope, post])

  useEffect(() => {
    const unsubPrefs = subscribeStudyPrefs((prefs) => {
      setQuestionTypes(prefs.types)
      setModelSource(prefs.model)
      setCount(prefs.count)
      setSourceMode(prefs.sourceMode)
      setAllowVariants(Boolean(prefs.allowVariants))
      setDynamicUi(Boolean(prefs.dynamicUi))
    })
    const unsubModels = subscribeStudyModelsUpdated(() => setModelRefresh((value) => value + 1))
    return () => {
      unsubPrefs()
      unsubModels()
    }
  }, [])

  useEffect(() => {
    if (ready && theme) post({ type: 'theme', theme })
  }, [ready, theme, post])

  useLayoutEffect(() => {
    const host = frameHost.current
    if (!host) return
    if (settingsOpen || focusOpen) {
      if (!host.matches(':modal')) {
        if (host.open) host.close()
        host.showModal()
      }
    } else {
      if (host.matches(':modal') || (!showFrame && host.open)) host.close()
      if (showFrame && !host.open) host.show()
      // The web frame temporarily locks its controls to revalidate the account on
      // focus. Focus it now, before the first click on an import or quiz button.
      if (publicDemo && active && showFrame) iframe.current?.focus({ preventScroll: true })
    }
  }, [mounted, publicDemo, active, view, settingsOpen, showFrame, focusOpen])

  useEffect(() => {
    if (ready && settingsOpen) post({ type: 'open-quiz-settings', ...settings })
  }, [ready, settingsOpen, settings, post])

  useEffect(() => {
    if (ready && settingsOpen) post({ type: 'update-quiz-settings', sourceOptions, models })
  }, [ready, settingsOpen, sourceOptions, models, post])

  useEffect(() => {
    if (!settingsOpen) return
    const controller = new AbortController()
    fetch(apiUrl('/api/study/models'), { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error('无法读取出题模型')
      const result = await response.json()
      if (!Array.isArray(result.models)) throw new Error('无法读取出题模型')
      if (!controller.signal.aborted) {
        setModels(result.models)
      }
    }).catch(() => {})
    return () => controller.abort()
  }, [settingsOpen, modelRefresh])

  useEffect(() => {
    if (!publicDemo && ready && settingsVersion > 0) post({ type: 'host-settings-updated' })
  }, [publicDemo, ready, settingsVersion, post])

  const consumedTargetNonce = useRef(null)
  const suppressNextNavigateRef = useRef(null)
  const pendingQuizOpenRef = useRef(false)

  useEffect(() => {
    if (view !== 'practice' || !ready || busy || unsaved || !studyTarget?.importBank ||
        studyTarget.nonce === consumedTargetNonce.current) return
    if (publicDemo && (!signedIn || !studyScope || studyTarget.studyScope !== studyScope)) return
    consumedTargetNonce.current = studyTarget.nonce
    setPracticeFrameOpen(false)
    void execute(async signal => {
      setProgress('正在检查题库备份')
      const preview = await callFrame('preview-bank', { file: studyTarget.importBank }, signal)
      const { previewId, title, count, images, points } = preview
      if (!window.confirm(`导入《${title}》？\n${count} 道题，${points} 个知识点，${images} 张图片。\n将新建独立题库，保留现有题库和作答记录。`)) {
        await callFrame('discard-bank', { previewId }, signal)
        setPracticeFrameOpen(practiceFrameOpen)
        return
      }
      setProgress('正在保存题库副本')
      const saved = await callFrame('restore-bank', { previewId }, signal)
      setTurns(items => [...items, { id: crypto.randomUUID(), message: '导入题库备份',
        result: { id: saved.setId, title: saved.title, count: saved.count, imported: true } }])
    })
  }, [view, ready, busy, unsaved, studyTarget, publicDemo, signedIn, studyScope, callFrame, practiceFrameOpen])

  // The editor passes an in-memory selection. Never upload on navigation,
  // combine it with a prior bank, or re-send a previous note after a tab switch.
  useEffect(() => {
    if (view !== 'practice' || !studyTarget?.note || busy || unsaved ||
        studyTarget.nonce === consumedTargetNonce.current) return
    if (publicDemo && (!signedIn || !onOpenNote || !studyScope || studyTarget.studyScope !== studyScope)) return
    if (studyTarget.note.setId) {
      if (!ready) return
      consumedTargetNonce.current = studyTarget.nonce
      const { setId, questionId, action } = studyTarget.note
      setPracticeFrameOpen(false)
      openPracticeView('open-set', { setId, questionId, action }, '正在定位练习')
      return
    }
    consumedTargetNonce.current = studyTarget.nonce
    if ((file || draft.trim()) && !window.confirm('用这份笔记替换当前待发送的资料和练习要求？')) return
    const { name, text, scope } = studyTarget.note
    let selection
    try { selection = practiceSelection(studyTarget.note, publicDemo) }
    catch (cause) { setError(cause.message); return }
    const filename = /\.(md|markdown|txt)$/i.test(name) ? name : name + '.txt'
    const attachment = new File([text], filename, { type: 'text/plain' })
    noteAttachment.current = { attachment, note: studyTarget.note, selection, text, studyScope, scope }
    if (publicDemo) setWebImportMode('material')
    setPracticeFrameOpen(false)
    setContext(EMPTY_CONTEXT)
    setSourceIds([])
    setSourceMode('material_only')
    setWeb(false)
    setFile(attachment)
    setDraft('仅根据这份笔记出题，并给出解析。')
    setError('')
  }, [publicDemo, view, studyTarget, busy, unsaved, draft, file, signedIn, studyScope, onOpenNote, ready])

  useEffect(() => {
    if (view !== 'practice' || consumedTargetNonce.current === studyTarget?.nonce) return
    if (studyTarget?.openChat) {
      consumedTargetNonce.current = studyTarget.nonce
      pendingQuizOpenRef.current = false
      setPracticeFrameOpen(false)
      return
    }
    if (!studyTarget?.openQuiz) return
    consumedTargetNonce.current = studyTarget.nonce
    suppressNextNavigateRef.current = 'practice'
    setPracticeFrameOpen(true)
    if (ready) {
      pendingQuizOpenRef.current = false
      post({ type: 'navigate', view: 'quiz' })
    } else {
      pendingQuizOpenRef.current = true
    }
  }, [view, studyTarget, ready, post])

  useEffect(() => {
    if (ready && active) {
      if (view === 'practice' && practiceFrameOpen && pendingQuizOpenRef.current) {
        pendingQuizOpenRef.current = false
        suppressNextNavigateRef.current = null
        post({ type: 'navigate', view: 'quiz' })
      } else if (suppressNextNavigateRef.current === view) {
        suppressNextNavigateRef.current = null
      } else if (view === 'knowledge' || view === 'mistakes') {
        const shouldUseTarget = studyTarget?.view === view && studyTarget?.studySetId && consumedTargetNonce.current !== studyTarget.nonce
        if (shouldUseTarget) consumedTargetNonce.current = studyTarget.nonce
        post({
          type: 'navigate',
          view,
          ...(shouldUseTarget ? { studySetId: studyTarget.studySetId, ...(studyTarget.questionId ? { questionId: studyTarget.questionId } : {}) } : {}),
        })
      } else if (view === 'practice' && practiceFrameOpen) {
        post({ type: 'navigate', view: 'practice' })
      }
    }
    if (view !== 'practice' && settings) {
      post({ type: 'close-quiz-settings' })
      setSettings(null)
    }
  }, [ready, active, view, studyTarget, practiceFrameOpen, post, settings])

  useLayoutEffect(() => {
    if (!turns.length) followEnd.current = true
    if (!followEnd.current || !active || view !== 'practice' || practiceFrameOpen) return
    const thread = end.current?.closest('.study-chat__thread')
    if (thread) thread.scrollTop = thread.scrollHeight
  }, [active, view, practiceFrameOpen, progress, turns, error, unsaved])

  const addFile = (incoming, mode = null) => {
    if (!incoming || busy) return
    if (publicDemo && isVideoFile(incoming)) {
      setError('视频请在「对话」中上传，这里可以导入题库和讲义。')
      return
    }
    if (!isVideoFile(incoming) && incoming.size > MAX_FILE) {
      setError('单份资料最多 25 MB。')
      return
    }
    noteAttachment.current = null
    setWebImportMode(mode)
    setFile(incoming)
    setError('')
    input.current?.focus({ preventScroll: true })
  }

  // Several at once are several banks: the import page takes them one after the other.
  const addFiles = (incoming, mode = null) => {
    const files = Array.from(incoming || [])
    if (files.length > 1 && !busy && !files.some(isVideoFile)) {
      return openPracticeView('open-import', { files, mode: mode || 'questions' }, '正在打开导入')
    }
    addFile(files[0], mode)
  }
  addLatest.current = addFiles

  // A file may be let go anywhere on this page, not only on the terminal.
  const writing = active && view === 'practice' && !practiceFrameOpen && !settingsOpen
  useEffect(() => {
    if (!writing) return undefined
    const over = (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return
      event.preventDefault()
      setDropping(true)
    }
    const leave = (event) => { if (!event.relatedTarget) setDropping(false) }
    const drop = (event) => {
      setDropping(false)
      if (!event.dataTransfer?.files.length) return
      event.preventDefault()
      addLatest.current(event.dataTransfer.files)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      setDropping(false)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [writing])

  const pickFile = (mode = null) => {
    uploadMode.current = mode
    upload.current?.click()
  }

  const storeQuiz = async (quiz, turnId, imported, source, signal, revision = {}) => {
    setProgress('正在保存到题库')
    const attachVariant = Boolean(revision.variantOf?.setId && revision.variantOf?.questionId && quiz.questions.length === 1)
    const saveOnce = () => attachVariant
      ? callFrame(
        'attach-variant',
        {
          parentSetId: revision.variantOf.setId,
          parentQuestionId: revision.variantOf.questionId,
          persistId: turnId,
          payload: quiz,
        },
        signal,
      )
      : callFrame(
        'import-quiz',
        {
          payload: quiz,
          persistId: turnId,
          source,
          previousSetId: revision.previousSetId,
          background: Boolean(latest.current?.frameVisible),
        },
        signal,
      )
    let saved
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        saved = await saveOnce()
        break
      } catch (cause) {
        if (attachVariant && /找不到原题/.test(String(cause?.message || ''))) {
          // Graceful fallback if parent bank/question was removed before variant finished.
          saved = await callFrame(
            'import-quiz',
            { payload: quiz, persistId: turnId, source, background: Boolean(latest.current?.frameVisible) },
            signal,
          )
          break
        }
        if (attempt === 2 || signal.aborted || !String(cause?.message || '').includes('请等待当前学习任务结束')) {
          throw cause
        }
        await new Promise((resolve, reject) => {
          const onAbort = () => { clearTimeout(timer); reject(signal.reason) }
          const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, 1500)
          signal.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
    const result = {
      id: saved.setId,
      title: quiz.title,
      count: quiz.questions.length,
      outline: quiz.questions.slice(0, 6).map(({ type, stem }) => ({ type, stem })),
      picturedCount: saved.picturedCount,
      bankVersion: saved.bankVersion ?? (revision.previousSetId ? 2 : 1),
      ...(saved.variantQuestionId ? { variantQuestionId: saved.variantQuestionId } : {}),
      imported,
      revised: Boolean(revision.previousSetId || saved.variantQuestionId),
      warnings: quiz.importWarnings || [],
      verificationSummary: quiz.verificationSummary || null,
    }
    setTurns((items) => items.map((turn) => turn.id === turnId
      ? { ...turn, result, summary: quiz.revisionSummary || (saved.variantQuestionId ? '已挂载至原题库并关联原错题。' : ''), error: null, stopped: false }
      : turn))
    setUnsaved(null)
    if (saved.backgroundSaved && latest.current?.frameVisible) {
      setBackgroundReady({ id: saved.setId, title: quiz.title, count: quiz.questions.length })
    }
    if (revision.context) {
      const { variantOf: _doneVariant, ...restContext } = revision.context
      setContext({ ...restContext, bankId: !imported && !saved.variantQuestionId ? saved.setId : null })
    }
  }

  const execute = async (work, turnId) => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setError('')
    try {
      await work(controller.signal)
    } catch (cause) {
      const stopped = controller.signal.aborted || cause.name === 'AbortError'
      const message = stopped ? '已停止。可以继续发送。' : cause.message || '操作失败，请重试。'
      if (turnId) {
        setTurns((items) => items.map((turn) => turn.id === turnId
          ? { ...turn, stopped, error: stopped ? null : message,
            steps: turn.steps?.map((step) => step.status === 'running' ? { ...step, status: stopped ? 'stopped' : 'error' } : step) }
          : turn))
      } else setError(message)
    } finally {
      if (request.current === controller) {
        request.current = null
        setProgress('')
      }
    }
  }

  const submitWeb = (message) => {
    if (links.length) {
      setError('请在「对话」中解析视频链接，或在这里直接上传文档。')
      return
    }
    if (!signedIn && (generate || NEEDS_ACCOUNT.test(file?.name))) {
      // Kept until they are in, then sent by itself (`resume`).
      signIn(input.current, { file, draft: message, mode: webImportMode, send: true, name: file?.name || message.slice(0, 24) })
      return
    }
    if (hostedNote && (!studyScope || hostedNote.studyScope !== studyScope || !onOpenNote)) {
      setError('笔记所属账号已变化，请重新打开笔记。')
      return
    }
    const id = crypto.randomUUID()
    const mode = generate ? 'material' : 'questions'
    const useAi = generate || webImportAi
    void execute(async (signal) => {
      setTurns(items => [...items, { id, message: message || (generate ? '根据资料出题' : '整理原题'), label: file?.name }])
      setProgress(generate ? '正在根据资料出题' : '正在读取和检查原题')
      // The scope-bound iframe owns the citation list. Only ordinals go to AI.
      if (hostedNote) await onValidateNote?.(hostedNote.note)
      const selection = hostedNote?.selection
      const saved = await callFrame('public-import', {
        ...(selection && { noteSelection: { sources: selection.sources, images: selection.material.images || [] } }),
        mode, useAi, file: file || new File([message], '练习主题.txt', { type: 'text/plain' }),
        ...(generate && message ? { instruction: message } : {}),
      }, signal, 180_000)
      const result = { id: saved.setId, title: saved.title, count: saved.count, imported: !generate, warnings: saved.warnings }
      setTurns(items => items.map(turn => turn.id === id ? { ...turn, result, summary: saved.repairNote, syncNote: saved.syncNote } : turn))
      if (latest.current?.frameVisible) {
        setBackgroundReady({ id: saved.setId, title: saved.title, count: saved.count })
      }
      noteAttachment.current = null
      setFile(null)
      setDraft('')
      setWebImportMode(null)
    }, id)
  }

  const submit = (event) => {
    event.preventDefault()
    if (!canSubmit || busy) return
    const message = draft.trim()
    if (publicDemo) return submitWeb(message)
    if (links.length > MAX_IMPORT_LINKS) {
      setError(`一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接。`)
      return
    }
    if (watchVideo) {
      if (videoFile && links.length) {
        setError('请先发送本地视频或链接其中一种来源，再在视频对话里添加其他链接。')
        return
      }
      onStartVideo({
        links, file, task: instruction, sampling: samplingSpec(loadSampling()), trigger: event.nativeEvent.submitter,
        onAccepted: () => { setDraft(''); setFile(null); setError('') },
      })
      return
    }
    const turnId = crypto.randomUUID()
    if (links.length + Number(videoFile) + selectedVideos.length > MAX_STUDY_CONVERSATIONS) {
      setError(`一轮最多使用 ${MAX_STUDY_CONVERSATIONS} 段视频对话，请先减少来源。`)
      return
    }
    const label = [file?.name, selectedTitle].filter(Boolean).join(' · ')
    const questionCount = requestedCount(instruction, countNumber)
    if (questionCount < 1 || questionCount > 30) {
      setError('每轮可以生成 1 至 30 道题。')
      return
    }
    void execute(async (signal) => {
      setTurns((items) => [...items, { id: turnId, message: message || (file ? '整理这份资料' : `出 ${questionCount} 道题`), label }])
      const onStep = ({ id, tool, status, text, detail, progress: batchProgress }) => {
        if (!id || !text) return
        if (batchProgress?.total) {
          setProgress(`已初检 ${batchProgress.checked}/${batchProgress.total} 题${batchProgress.checked >= batchProgress.total ? '，正在收尾…' : '，继续出题中…'}`)
        } else if (tool === 'verify_questions' && status === 'running') {
          setProgress(text)
        }
        setTurns((items) => items.map((turn) => {
          if (turn.id !== turnId) return turn
          const steps = turn.steps || []
          const found = steps.find((step) => step.id === id)
          const updated = { id, tool, status, label: found?.label || text, detail: detail ?? (found && text !== found.label ? text : '') }
          return { ...turn, steps: found ? steps.map((step) => step.id === id ? updated : step) : [...steps, updated] }
        }))
      }
      const onObservation = (observation) => {
        if (!observation?.id || !observation.text) return
        setTurns((items) => items.map((turn) => {
          if (turn.id !== turnId) return turn
          const observations = turn.observations || []
          const exists = observations.some((item) => item.id === observation.id)
          return { ...turn, observations: exists ? observations.map((item) => item.id === observation.id ? observation : item) : [...observations, observation] }
        }))
      }
      setProgress(links.length || videoFile ? '正在解析视频' : file ? '正在读取资料' : '正在准备出题')
      const revising = Boolean(context.bankId && instruction)
      const note = file && file === noteAttachment.current?.attachment ? noteAttachment.current : null
      const combine = Boolean(links.length || selectedVideos.length || wantsBank || revising)
      // Editor selections have already been read and checked. Running the
      // generic importer here can normalize whitespace and break offsets.
      const read = note ? { material: note.selection.material }
        : file && !videoFile ? await callFrame('read-material', { file, combine }, signal, 120_000) : null
      if (read?.annotatedBank || read?.inspectionText) {
        setProgress(read.annotatedBank ? '正在按原文整理题库' : 'AI 正在检查文档内容')
        const kind = read.annotatedBank ? 'bank' : await inspectDocument({ title: read.material.title, text: read.inspectionText }, modelSource, signal)
        if (kind === 'bank') {
          const documentId = `set_video_${turnId}`
          setTurns((items) => items.map((turn) => turn.id === turnId ? { ...turn, documentId, documentStatus: 'queued' } : turn))
          let savedBank
          try {
            savedBank = await callFrame('intake-bank', { file, persistId: turnId, background: Boolean(latest.current?.frameVisible) }, signal, 120_000)
          } catch (cause) {
            setTurns((items) => items.map((turn) => turn.id === turnId ? { ...turn, documentId: null } : turn))
            throw cause
          }
          setContext({ ...EMPTY_CONTEXT, material: read.material })
          setFile(null)
          setDraft('')
          setSourceIds([])
          if (savedBank?.backgroundSaved && latest.current?.frameVisible) {
            setBackgroundReady({ id: savedBank.setId, title: savedBank.title || read.material.title, count: savedBank.count ?? 0 })
          } else {
            setPracticeFrameOpen(true)
          }
          return
        }
      }
      const videoSources = selectedVideos.map((video) => ({
        id: video.id === conversationId ? sourceId || video.id : video.id,
        title: sourceLabel(video),
      }))
      const incomingVideos = videoFile ? [file, ...links] : links
      for (const [index, source] of incomingVideos.entries()) {
        const linked = await readVideo(source, `video-${index + 1}`, signal, jobs.current, onStep, onObservation)
        if (!videoSources.some(({ id }) => id === linked.id)) videoSources.push(linked)
      }
      const suppliedSource = Boolean(read || videoSources.length || wantsBank)
      const inherited = suppliedSource && !revising ? EMPTY_CONTEXT : context
      const next = {
        sources: videoSources.length ? videoSources : inherited.sources,
        material: read?.material || (wantsBank ? material : inherited.material),
        noteAttachment: read ? note : wantsBank ? null : inherited.noteAttachment,
        topic: inherited.topic,
        history: inherited.history,
      }
      const imported = Boolean(read?.quiz && !videoSources.length && !wantsBank)
      if (!next.sources.length && !next.material) {
        next.topic ||= instruction.slice(0, 300)
      } else if (web && instruction) {
        next.topic = instruction.slice(0, 300)
      }
      const useWeb = Boolean(next.topic) && (web || (!next.sources.length && !next.material && !inherited.bankId))
      setProgress(useWeb ? '正在查找资料并出题' : '正在根据资料出题')
      const previousBank = inherited.bankId ? (await callFrame('revision-source', { setId: inherited.bankId }, signal)).bank : null
      if (next.noteAttachment) {
        if (useWeb || next.sources.length || wantsBank || sourceMode !== 'material_only') {
          throw new Error('笔记出题仅使用选中范围，请取消额外来源、联网或权威题库设置。')
        }
        await onValidateNote?.(next.noteAttachment.note)
        signal.throwIfAborted()
      }
      const quiz = imported ? read.quiz : await runStudyAgent({
        question_count: questionCount,
        ...(next.sources.length === 1 ? { session_id: next.sources[0].id } : {}),
        ...(next.sources.length > 1 ? { session_ids: next.sources.map(({ id }) => id) } : {}),
        ...(questionTypes.length ? { question_types: questionTypes } : {}),
        ...(modelSource !== DEFAULT_STUDY_MODEL ? { model_source: modelSource } : {}),
        ...(next.material?.text ? { material: next.material } : {}),
        ...(useWeb ? { topic: next.topic, web: true } : {}),
        instruction: instruction.slice(0, 3000),
        verify: true,
        ...(dynamicUi ? { dynamic_ui: true } : {}),
        ...(sourceMode !== 'material_only' ? { source_mode: sourceMode } : {}),
        ...(sourceMode === 'prefer_authoritative' && allowVariants ? { allow_variants: true } : {}),
        ...(previousBank ? { previous_bank: previousBank, history: inherited.history } : {}),
      }, onStep, signal, onObservation)
      if (!imported) {
        const noteOnly = !useWeb && !next.sources.length && sourceMode === 'material_only'
        quiz.questions = bindPracticeSelection(quiz.questions, next.noteAttachment?.selection.sources, previousBank, noteOnly)
      }
      const singleVideo = !imported && !useWeb && !previousBank && !next.material &&
        sourceMode === 'material_only' && next.sources.length === 1
      quiz.questions = bindVideoSources(quiz.questions, quiz.sourceVideoId, singleVideo ? next.sources[0].id : null)
      noteAttachment.current = null
      if (!imported) setCount(String(quiz.questions.length))
      setDraft('')
      setFile(null)
      setSourceIds([])
      const source = imported ? file : undefined
      const history = [...next.history, { role: 'user', content: message || `出 ${questionCount} 道题` },
        { role: 'assistant', content: `已整理《${quiz.title}》，共 ${quiz.questions.length} 道题。` }].slice(-8)
      const retainedMaterial = next.material || (!next.sources.length && quiz.text
        ? { title: quiz.title.slice(0, 180), text: quiz.text.slice(0, 36_000) } : null)
      const revision = {
        previousSetId: inherited.bankId,
        variantOf: !imported ? inherited.variantOf : null,
        context: { ...next, material: retainedMaterial, history },
      }
      setUnsaved({ quiz, turnId, imported, source, revision })
      await storeQuiz(quiz, turnId, imported, source, signal, revision)
    }, turnId)
  }
  submitLatest.current = submit

  // Signing in has put this account's study space in place of the visitor's. What they had chosen and
  // asked for comes along (App.jsx keeps it) and goes on by itself.
  useEffect(() => {
    if (!resume || !signedIn || !studyScope) return
    onResumed()
    if (resume.files) {
      openPracticeView('open-import', { files: resume.files, mode: resume.mode }, resume.files.length ? '正在继续导入' : '正在打开导入')
      return
    }
    setFile(resume.file || null)
    setDraft(resume.draft || '')
    setWebImportMode(resume.mode || null)
    setSendWhenReady(Boolean(resume.send))
  }, [resume, signedIn, studyScope])

  useEffect(() => {
    if (!sendWhenReady || !canSubmit || busy) return
    setSendWhenReady(false)
    submitLatest.current?.({ preventDefault() {}, nativeEvent: {} })
  }, [sendWhenReady, canSubmit, busy])

  useEffect(() => {
    if (!pendingPracticeRequest) return
    if (draft.trim() !== pendingPracticeRequest.instruction) return
    if (pendingPracticeRequest.setId && context.bankId !== pendingPracticeRequest.setId) return
    if (pendingPracticeRequest.count && count !== pendingPracticeRequest.count) return
    setPendingPracticeRequest(null)
    if (!busy && ready && !unsaved) {
      submitLatest.current?.({ preventDefault() {}, nativeEvent: {} })
    } else {
      requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
    }
  }, [pendingPracticeRequest, draft, context.bankId, count, busy, ready, unsaved])

  const openPracticeView = (type, data, status) => {
    void execute(async (signal) => {
      setProgress(status)
      if (!ready) {
        // Something happens at once: the frame says itself that it is still loading.
        suppressNextNavigateRef.current = 'practice'
        setPracticeFrameOpen(true)
        await frameReady(signal)
      }
      const reply = await callFrame(type, data, signal)
      if (reply?.cancelled) return
      if (ready) suppressNextNavigateRef.current = 'practice'
      setPracticeFrameOpen(true)
      if (view !== 'practice') onNavigateStudy?.('practice')
    })
  }
  const openBank = (setId, bankVersion) => openPracticeView('open-set', { setId, ...(bankVersion ? { bankVersion } : {}) }, '正在打开题库')
  const practiceBank = (setId, questionId) => openPracticeView(
    'open-set',
    questionId ? { setId, action: 'retry', questionId } : { setId, action: 'practice' },
    '正在开始练习',
  )
  const openImport = () => openPracticeView('open-import', {}, '正在打开导入')
  const openLibrary = () => openPracticeView('open-library', {}, '正在打开题库')
  const openComposer = () => openPracticeView('open-composer', {}, '正在打开动态出题')
  const prefsSummary = useMemo(() => {
    const typesLabel = questionTypes.length
      ? (questionTypes.length <= 2
        ? questionTypes.map((t) => TYPE_NAMES[t] || t).join('·')
        : `${TYPE_NAMES[questionTypes[0]] || questionTypes[0]}等${questionTypes.length}类`)
      : '不限题型'
    const sourceTag = sourceMode === 'prefer_authoritative'
      ? (allowVariants ? '真题变式' : '权威题源')
      : ''
    return [typesLabel, `${count} 题`, dynamicUi ? '动态界面' : '', sourceTag].filter(Boolean).join(' · ')
  }, [questionTypes, count, dynamicUi, sourceMode, allowVariants])
  const backToPractice = () => {
    setPracticeFrameOpen(false)
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
  }

  const newChat = () => {
    noteAttachment.current = null
    setDraft('')
    setFile(null)
    setWebImportMode(null)
    setSourceIds([])
    setTurns([])
    setContext(EMPTY_CONTEXT)
    setError('')
    setUnsaved(null)
    setBackgroundReady(null)
    setPracticeFrameOpen(false)
    input.current?.focus({ preventScroll: true })
  }

  const modeSwitchActive = view === 'practice' ? (practiceFrameOpen ? 'quiz' : 'practice') : view
  const handleModeSwitch = useCallback((target) => {
    if (target === 'quiz') {
      suppressNextNavigateRef.current = 'practice'
      setPracticeFrameOpen(true)
      if (view !== 'practice') onNavigateStudy?.('practice')
      if (ready) {
        pendingQuizOpenRef.current = false
        post({ type: 'navigate', view: 'quiz' })
      } else {
        pendingQuizOpenRef.current = true
      }
      return
    }
    if (target === 'practice') {
      pendingQuizOpenRef.current = false
      setPracticeFrameOpen(false)
      if (view !== 'practice') onNavigateStudy?.('practice')
      requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
      return
    }
    pendingQuizOpenRef.current = false
    onNavigateStudy?.(target)
  }, [view, ready, post, onNavigateStudy])

  // Where a file goes, right under the title: the first thing people look for on this page.
  const guides = publicDemo ? [
    { name: '导入现成题库', icon: IconUpload, disabled: busy, onClick: openImport },
    // A visitor chooses the file first and is asked to sign in when it is sent.
    { name: '根据资料出题', icon: IconBook, disabled: busy, onClick: () => file ? setWebImportMode('material') : pickFile('material') },
  ] : [
    { name: '导入资料出题', icon: IconUpload, disabled: busy, onClick: openImport },
    { name: '从历史对话出题', icon: IconHistory, 'aria-haspopup': 'dialog', onClick: openSettings },
    { name: '权威题源池 / Anki', icon: IconBook, 'aria-haspopup': 'dialog', onClick: () => setSourcesDialogOpen(true) },
  ]
  // Other ways to begin, shown under the terminal while nothing has been asked yet.
  const starts = [
    { name: '动态交互出题', description: '节点、参数、曲线与配对', drawing: DRAWINGS.workbench, disabled: busy, onClick: openComposer },
    { name: '接着做题', description: '打开题库，继续上一轮', drawing: DRAWINGS.round, disabled: busy, onClick: () => handleModeSwitch('quiz') },
  ]

  if (!active && !mounted) return null
  const notice = publicDemo && ready ? (
    <div className="study-workspace__notice">
      {syncNewBanks !== null ? (
        <>
          <span>{syncNewBanks ? '新题库同步到当前账号' : '新题库仅存本机'}，作答记录仅存本机。</span>
          <button type="button" className="btn btn--ghost study-workspace__mobile-banks" disabled={busy} onClick={openLibrary}>
            <IconBook size={15} /> 我的题库
          </button>
        </>
      ) : <span>题库和练习记录仅保存在此浏览器。{!signedIn && '登录后可使用 AI。'}</span>}
      {!signedIn ? (
        <button type="button" className="btn btn--ghost" aria-haspopup="dialog"
          onClick={(event) => signIn(event.currentTarget)}>登录</button>
      ) : null}
    </div>
  ) : null
  return (
    <section className="study-workspace" hidden={!active} aria-label={LABELS[view] || '学习工作台'}>
      {mounted ? (
        <dialog ref={frameHost} className="study-workspace__frame" hidden={!active || !showFrame}
          data-quiz-focus={focusOpen || undefined}
          data-quiz-compact={quizCompact && view === 'practice' && practiceFrameOpen || undefined}
          role={settingsOpen || focusOpen ? 'dialog' : 'presentation'}
          aria-label={settingsOpen ? '学习设置窗口' : focusOpen ? '专注作答' : undefined}
          onCancel={(event) => {
            event.preventDefault()
            if (focusOpen) {
              post({ type: 'exit-quiz-focus' })
              return
            }
            post({ type: 'close-quiz-settings' })
            setSettings(null)
          }}>
          <div className="study-workspace__dragbar">
            {view === 'practice' && practiceFrameOpen ? (
              <button className="btn btn--ghost study-workspace__back" type="button" onClick={backToPractice}>
                <IconArrowLeft size={20} /> 返回练习对话
              </button>
            ) : null}
            {showFrame && !settingsOpen && !focusOpen ? (
              <StudyModeSwitch active={modeSwitchActive} onChange={handleModeSwitch} />
            ) : null}
            {showFrame && !settingsOpen && !focusOpen && busy ? (
              <button type="button" className="study-bg-pill" onClick={() => handleModeSwitch('practice')} title="后台出题进行中，点击返回对话查看进度">
                <span className="study-bg-pill__dot" aria-hidden="true" />
                <span>{progress || '后台出题中…'}</span>
              </button>
            ) : showFrame && !settingsOpen && !focusOpen && backgroundReady ? (
              <div className="study-bg-toast" role="status" aria-live="polite">
                <span>新题库「{backgroundReady.title}」已生成（{backgroundReady.count} 题）</span>
                <button type="button" className="btn btn--ghost" onClick={() => {
                  const id = backgroundReady.id
                  setBackgroundReady(null)
                  practiceBank(id)
                }}>直接开练</button>
                <button type="button" className="btn btn--ghost" onClick={() => {
                  const id = backgroundReady.id
                  setBackgroundReady(null)
                  openBank(id)
                }}>查看</button>
                <button type="button" className="study-bg-toast__close" aria-label="关闭提醒" onClick={() => setBackgroundReady(null)}>
                  <IconClose size={14} />
                </button>
              </div>
            ) : null}
            {showFrame && syncNewBanks === null && notice}
            {showFrame && !settingsOpen && !focusOpen ? tools : null}
          </div>
          {(!ready || (settingsOpen && !settingsReady)) && showFrame ? (
            <div className="study-workspace__loading" role="status">
              {frameTimedOut ? (
                <>
                  <span className="study-workspace__spinner" aria-hidden="true" />
                  <span>网络较慢，学习工作台还在加载。</span>
                  <button
                    type="button"
                    className="btn btn--ghost study-workspace__retry"
                    onClick={reloadFrame}
                  >
                    重新加载
                  </button>
                </>
              ) : (
                <>
                  <span className="study-workspace__spinner" aria-hidden="true" />
                  <span>正在打开学习工作台…</span>
                </>
              )}
            </div>
          ) : null}
          <iframe key={frameKey} ref={iframe} title="学习工作台" src={STUDY_FRAME} onLoad={({ currentTarget }) => setTimeout(() => askFrameAgain(currentTarget), 700)}
            data-opening={settingsOpen && !settingsReady || undefined} />
        </dialog>
      ) : null}
      {frameVisible && review && <ReviewVideoDialog key={review.nonce} moment={review.moment}
        onClose={() => setReview(null)}
        onPlaying={() => post({
          type: 'review-video-playing', requestId: review.requestId,
          video_id: review.moment.jobId, seconds: review.moment.time,
        })} />}
      {active && view === 'practice' && !practiceFrameOpen ? (
        <div className="study-chat" data-empty={!turns.length || undefined}>
          <header className="study-chat__header">
            <div className="study-chat__heading">
              <h1>{LABELS.practice}</h1>
              <StudyModeSwitch active={modeSwitchActive} onChange={handleModeSwitch} />
            </div>
            <div className="study-chat__actions">
              {publicDemo ? (
                <button type="button" className="btn btn--ghost study-chat__secondary-action" disabled={!ready || busy} onClick={openLibrary}><IconBook size={14} /> 我的题库</button>
              ) : (
                <button type="button" className="btn btn--ghost study-chat__sources-action" aria-label="题源池 / Anki" title="题源池 / Anki" disabled={busy} onClick={() => setSourcesDialogOpen(true)}><IconBook size={15} /><span>题源池 / Anki</span></button>
              )}
              {turns.length && !publicDemo ? (
                <button type="button" className="btn btn--ghost study-chat__secondary-action" disabled={!ready || busy} onClick={openImport}><IconUpload size={14} /> 导入资料出题</button>
              ) : null}
              {mobile && !turns.length ? null : <button type="button" className="btn btn--ghost study-chat__new-chat" aria-label="新对话" title="新对话" disabled={busy} onClick={newChat}><IconPlus size={15} /><span>新对话</span></button>}
              {tools}
            </div>
          </header>
          {!showFrame && notice}
          {publicDemo && frameTimedOut ? (
            <div className="study-chat__error" role="status">
              网络较慢，题库还在加载。
              <button type="button" className="btn btn--ghost" onClick={reloadFrame}>重新加载</button>
            </div>
          ) : null}
          <div className="study-chat__thread" aria-label="练习对话" onScroll={({ currentTarget: thread }) => {
            followEnd.current = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 72
          }}>
            <div className="study-chat__messages">
              {!turns.length ? (
                <div className="study-chat__empty">
                  <h2>今天练什么？</h2>
                  {mobile ? null : <p>{!publicDemo ? '粘贴视频链接即可开始解析。想练一练，可以加上“出几道题”，也可以上传讲义或题库。'
                    : signedIn ? '上传 Word、PDF 或照片，原题原样保留。AI 可以补答案和解析，也可以按主题或讲义出题。'
                      : '上传 Word 或文本，原题原样保留。登录后可以传 PDF 和照片，用 AI 补答案，或按主题出题。'}</p>}
                  <div className="study-chat__guides">
                    {(mobile ? guides.slice(0, 2) : guides).map(({ name, icon: Icon, ...button }) => (
                      <button key={name} type="button" className="study-chat__guide" {...button}><Icon size={17} />{name}</button>
                    ))}
                  </div>
                </div>
              ) : null}
              {turns.map((turn, index) => (
                <StudyConversationTurn key={turn.id} turn={turn} busy={busy}
                  progress={index === turns.length - 1 ? progress : ''} onOpenBank={openBank} onPracticeBank={practiceBank} />
              ))}
              {error && error !== turns.at(-1)?.error ? <p className="study-chat__error" role="alert">{error}</p> : null}
              {unsaved && !busy ? <button type="button" className="btn btn--ghost"
                onClick={() => execute((signal) => storeQuiz(unsaved.quiz, unsaved.turnId, unsaved.imported, unsaved.source, signal, unsaved.revision), unsaved.turnId)}>重试保存</button> : null}
              <div ref={end} />
            </div>
          </div>
          <form className="study-chat__composer term ink" data-dropping={dropping || undefined} onSubmit={(event) => { followEnd.current = true; submit(event) }}>
            {!turns.length ? (
              <div className="term__head" aria-hidden="true">
                <span className="term__name">{dynamicUi ? 'practice · dynamic' : 'practice'}</span>
                <span className="term__tags">{(dynamicUi ? DYNAMIC_KINDS : QUESTION_KINDS).map((kind) => <span key={kind} data-on={dynamicUi || undefined}>{kind}</span>)}</span>
              </div>
            ) : null}
            {dropping ? <p className="study-chat__drop" role="status"><IconUpload size={18} />松开鼠标，添加文件</p> : null}
            <input ref={upload} type="file" accept={publicDemo ? DOCUMENTS : FILES} hidden
              onChange={(event) => { addFile(event.target.files?.[0], uploadMode.current); event.target.value = '' }} />
            {file && !busy ? (
              <div className="study-chat__attachment"><IconBook size={15} /><span title={file.name}>{file.name}</span>
                {noteAttachment.current?.attachment === file && noteAttachment.current.scope &&
                  <small>{noteAttachment.current.scope} · {Array.from(noteAttachment.current.text).length} 字
                    {noteAttachment.current.selection.material.images?.length > 0 && ` · ${noteAttachment.current.selection.material.images.length} 张图`}</small>}
                <button type="button" disabled={busy} aria-label="移除资料" onClick={() => { noteAttachment.current = null; setFile(null); setWebImportMode(null) }}><IconClose size={14} /></button>
              </div>
            ) : null}
            {!busy && (selectedTitle || (!file && contextTitle)) ? (
              <div className="study-chat__context"><IconLink size={15} /><span title={selectedTitle || contextTitle}>{selectedTitle || contextTitle}</span></div>
            ) : null}
            <div className="term__line">
            <span className="term__mark" aria-hidden="true">&gt;</span>
            {!turns.length && !busy && !draft && !file && !context.bankId ? <PromptReel lines={publicDemo ? PUBLIC_PROMPTS : LOCAL_PROMPTS} field={input} offered={offered} /> : null}
            <textarea ref={input} className="term__input" value={busy ? '' : draft} aria-label="练习要求" rows={1}
              placeholder={busy ? '' : publicDemo ? (file && !generate ? '直接发送整理原题，或输入出题要求…' : '告诉我想练什么，或上传题库…')
                : context.bankId ? '想怎么调整这组题？' : '粘贴视频链接，或告诉我想练什么…'}
              maxLength={publicDemo ? 500 : undefined}
              disabled={busy} onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowRight' && !draft && offered.current) { // as a shell completes what it suggests
                  event.preventDefault()
                  setDraft(offered.current)
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }} />
            </div>
            {publicDemo && !busy && (file || generate) ? (
              <small className="study-chat__privacy term__help" aria-live="polite">
                {syncNewBanks !== null && !hostedNote ? (
                  <label className="study-chat__sync"><input type="checkbox" checked={syncNewBanks} disabled={!ready}
                    onChange={event => {
                      setSyncNewBanks(event.target.checked)
                      post({ type: 'set-bank-sync', enabled: event.target.checked })
                    }} />同步新题库到账号，手机可直接练习</label>
                ) : null}
                {hostedNote && syncNewBanks !== null ? '从笔记生成的题库仅存本机，可在「我的题库」单独同步。' : ''}
                {generate ? (signedIn ? (mobile ? '资料里的文字和图会发送给站点 AI。' : '将资料文字、图表、PDF 原页和要求发送给站点 AI，每次最多 16000 字、8 张图或原页。' + (webImportAi && !hostedNote ? '缺少的解析会按题补写。' : '')) : '请登录后使用 AI 出题。')
                  : webImportAi ? (mobile ? '题目的文字和题图会发送给站点 AI。' : '将待补题目的文字发送给站点 AI，含图题会单独发送题图。未识别到题目时会发送提取的文字。')
                    : 'Word 和文本在浏览器内解析。'}
                {/\.(pdf|png|jpe?g|webp|bmp|tiff?)$/i.test(file?.name) ? signedIn ? '' : ' PDF 和图片登录后可上传。' : ''}
              </small>
            ) : null}
            {busy ? <div className="term__bar" aria-hidden="true"><span /></div> : null}
            <div className="study-chat__tools term__foot">
              <button type="button" className="study-chat__tool" aria-label="上传资料" title="上传资料" disabled={busy} onClick={() => pickFile()}>
                <IconPlus size={17} /><span>上传资料</span>
              </button>
              {publicDemo ? (
                <>
                  {file && signedIn ? (
                    <select className="study-chat__tool" aria-label="文件用途" value={generate ? 'material' : 'questions'}
                      disabled={busy || Boolean(hostedNote)} onChange={event => setWebImportMode(event.target.value)}>
                      <option value="questions">保留原题</option>
                      <option value="material">资料出题</option>
                    </select>
                  ) : null}
                  {!generate && signedIn ? (
                    <label className="study-chat__tool">
                      <input type="checkbox" checked={webImportAi} disabled={!ready || busy}
                        onChange={event => {
                          setWebImportAi(event.target.checked)
                          post({ type: 'set-ai-import', enabled: event.target.checked })
                        }} />
                      {mobile ? 'AI 修复' : 'AI 自动修复'}
                    </label>
                  ) : null}
                </>
              ) : (
                <>
                  <button type="button" className="study-chat__tool" aria-label="出题设置" title={`出题设置（${prefsSummary}）`} aria-haspopup="dialog" disabled={busy} onClick={openSettings}>
                    <IconSettings size={16} /><span>出题设置</span><span className="study-chat__setting-count" aria-hidden="true">{mobile ? `${count} 题` : prefsSummary}</span>
                  </button>
                  <button
                    type="button"
                    className="study-chat__tool"
                    aria-label="动态界面"
                    aria-pressed={dynamicUi}
                    title="动态生成式界面：根据不同领域资料自动匹配节点连线、快捷键、参数、曲线、配对、时间轴、终端等交互题型"
                    disabled={busy}
                    onClick={() => {
                      const next = !dynamicUi
                      setDynamicUi(next)
                      saveStudyPrefs({ dynamicUi: next })
                    }}
                  >
                    <IconSparkle size={15} /><span>动态界面</span>
                  </button>
                  <button type="button" className="study-chat__tool" aria-label="联网" aria-pressed={web || searchByTopic} title="仅用输入的主题联网检索"
                    onClick={() => setWeb((value) => !value)} disabled={busy || searchByTopic}><IconGlobe size={15} /><span>联网</span></button>
                </>
              )}
              {busy ? (
                <button type="button" className="study-chat__send term__run" aria-label="停止" title="停止"
                  onClick={(event) => { event.preventDefault(); request.current?.abort() }}><span>停止</span><IconStop size={14} /></button>
              ) : (
                <button type="submit" className="study-chat__send term__run" aria-label="发送" title={!publicDemo && watchVideo ? '开始解析视频' : '发送'} disabled={!canSubmit}>
                  <span>发送</span><span aria-hidden="true">↵</span>
                </button>
              )}
            </div>
          </form>
          {!turns.length ? <StartTiles title="也可以这样开始" items={starts} /> : null}
        </div>
      ) : null}
      {!publicDemo ? (
        <StudySourcesDialog
          open={sourcesDialogOpen}
          onClose={() => setSourcesDialogOpen(false)}
          onUseQuestions={(questions, title) => {
            const text = questions.map((q, idx) => `${idx + 1}. [${q.sourceTag || q.type}] ${q.stem}\n参考答案：${q.answer || ''}`).join('\n\n')
            setContext((prev) => ({
              ...prev,
              material: { title: `权威题源 · ${title}`, text: text.slice(0, 36_000) },
            }))
            setDraft((prev) => prev || `基于这 ${questions.length} 道权威母题生成变式练习`)
            requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
          }}
        />
      ) : null}
    </section>
  )
}
