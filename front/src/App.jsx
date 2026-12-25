import React, { Suspense, useCallback, useMemo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import gsap from 'gsap'
import BackButton from './components/BackButton'
import WorkspaceRail from './components/WorkspaceRail'
import TopTools from './components/TopTools'
import MoreMenu from './components/MoreMenu'
import { HistoryDrawer } from './components/SessionList'
import { IconFilm, IconHistory, IconPanel, IconPlus, IconSearch, IconUser } from './components/Icons'
import { useTheme } from './lib/theme'
import { RecipeServiceContext } from './lib/recipeAccess'
import Wordmark from './components/Wordmark'
import SnakeMark from './components/SnakeMark'
import useMobileViewport from './lib/useMobileViewport'
import ImportPanel from './stages/ImportPanel'
import { apiUrl, deleteSource, downloadClip, fetchChapters, fetchCuts, fetchSource, getHealth, getSession, signOut } from './api/client'
import useSessionLibrary from './hooks/useSessionLibrary'
import useStudySession, { announceMemberChange, reloadForMemberChange, resumeStudyView, studyScope } from './hooks/useStudySession'
import { hostedLibrary, localBrowserLibrary } from './library/hosted'
import {
  STUDY_NAV_EVENT,
  STUDY_NAV_PREFERENCE,
  loadStudyNavEnabled,
  resolveRailActive,
  saveStudyNavEnabled,
  workspaceDestinations,
} from './lib/workspaceNav'
import useWorkspaceNavigation, {
  DOCKED_SIDEBAR,
  DRAWER_WORKBENCH,
  GUIDE_SEEN,
  rememberConversation,
  resolveWorkspaceView,
} from './hooks/useWorkspaceNavigation'
import useVideoImport, { EMPTY_ANALYSIS, pendingEvidence, visibleScreentext } from './hooks/useVideoImport'
import { hasConfiguredCloudKey, needsCloudApiSetup } from './lib/envCheck'
import EvidenceBadge from './components/EvidenceBadge'
import { syncDefaultSwarm } from './lib/composerSwitches'
import { restorePendingTasks, savePendingTasks } from './lib/pendingTasks'
import { EvidenceContext } from './lib/evidence'
import { TRANSCRIPT_EDIT } from './lib/transcriptStream'
import { restoreActiveAnswers, restoreMessages, useAgentChatSessions } from './api/agentSessions'
import { EASE, prefersReducedMotion } from './lib/motion'
import { captureWindowOrigin } from './lib/window-motion'
import { keepImportDraft } from './lib/importDraft'
import { formatShortcut } from './lib/platform'
import { BRAND } from './config/workspace'
import { lazyDecoration, lazyPart } from './components/lazyPart'
import { askAgain, fetchAhead } from './lib/askAgain'
import './styles/desktop-workspace.css'

const loadChatStage = () => import('./stages/ChatStage')
const loadSidebar = () => import('./components/ConversationSidebar')
const ConversationSidebar = lazyPart(loadSidebar)
const TimelineTray = lazyPart(() => import('./components/TimelineTray'))
const loadStudyWorkspace = () => import('./study/StudyWorkspace')
const loadMemberDialog = () => import('./components/MemberDialog')
const ChatStage = lazyPart(loadChatStage)
const TimelineSculpture = lazyDecoration(() => import('./components/TimelineSculpture'))
const KnowledgeWorkspace = lazyPart(() => import('./library/knowledge/KnowledgeWorkspace'))
const SyncDialog = lazyPart(() => import('./storage/SyncDialog'))
const MaterialPreview = lazyPart(() => import('./library/MaterialPreview'))
const LibraryWorkspace = lazyPart(() => import('./library/LibraryWorkspace'))
const StudyWorkspace = lazyPart(loadStudyWorkspace)
const SettingsPage = lazyPart(() => import('./components/SettingsPage'))
const MemberDialog = lazyPart(loadMemberDialog)
const GuideDialog = lazyPart(() => import('./components/GuideDialog'))
const DocsDialog = lazyPart(() => import('./components/DocsDialog'))
const ProfileDrawer = lazyPart(() => import('./components/ProfileDrawer'))
const FramePicker = lazyPart(() => import('./components/FramePicker'))
const ObjectFinder = lazyPart(() => import('./components/ObjectFinder'))
const PictureGallery = lazyPart(() => import('./components/PictureGallery'))
const STUDY_LOGIN_HINT = '登录后将切换学习空间，请先导出要保留的访客题库包。'
const SourcePlayer = lazyPart(() => import('./components/SourcePlayer'))
const UploadMask = lazyPart(() => import('./stages/UploadMask'))
const AnalyzeHud = lazyPart(() => import('./stages/AnalyzeHud'))
const MobileProcessing = lazyPart(() => import('./stages/MobileProcessing'))
const CommandPalette = lazyPart(() => import('./components/CommandPalette'))
const EnvironmentSetupDialog = lazyPart(() => import('./components/EnvironmentSetupDialog'))

// The standalone sample keeps its walkthrough; real imports open the conversation on send.
const STEPS = [
  { n: '01', label: '导入视频', picturesLabel: '导入图片', stages: ['idle'] },
  { n: '02', label: '解析时间轴', picturesLabel: '读取图片', stages: ['uploading', 'analyzing', 'ready'] },
  { n: '03', label: '对话分析', stages: ['chat', 'pictures'] }, // pictures: an image post's page, straight from import
]
const PENDING_SOURCE = { state: 'cache', pending: true }
const memberFrom = (health) => ({
  user: health.user || null, oauth: health.oauth || [], studyScope: studyScope(health), libraryEnabled: health.library_enabled === true,
})
// Frames sampled before chat may start while the rest keep arriving in the background.
const EARLY_CHAT_FRAMES = 16
const HOME_LINKS = [
  { label: '求原图', href: 'https://ynvan.com/?ref=zhenxun', title: '只想下载视频、原图或做 GIF：免登录下载无水印视频、原图，转 GIF 和实况照片' },
  { label: 'GitHub', href: 'https://github.com/Teachmeplaycode/MyTargetProject', title: 'GitHub 仓库' },
  { label: 'B 站主页', href: 'https://space.bilibili.com/252073737', title: 'B 站主页' },
]
export default function App() {
  const mobile = useMobileViewport()
  const [stage, setStage] = useState('idle')
  const [directorySlot, setDirectorySlot] = useState(null)
  const [importPanelKey, setImportPanelKey] = useState(0)
  const [conversationId, setConversationId] = useState(null)
  const lastConversation = useRef(null)
  const [viewKey, setViewKey] = useState(null)
  const agentSessions = useAgentChatSessions()
  const [clipToast, setClipToast] = useState(null) // cutting a GIF / MP4: { text, error }
  const [selected, setSelected] = useState([])
  const {
    sessions,
    sessionFolders,
    sessionsError,
    setSessionsError,
    refreshSessions,
    dropSessionLocal,
    removeSession: removeSavedSession,
    handleCreateFolder,
    handleRenameFolder,
    handleDeleteFolder,
    handleMoveSession,
  } = useSessionLibrary()
  const inConversation = stage === 'chat' || stage === 'pictures'
  const chatLobby = stage === 'chat-lobby'
  const desktopLayout = !mobile && (inConversation || chatLobby)

  const [publicDemo, setPublicDemo] = useState(false)
  const [healthStatus, setHealthStatus] = useState('loading')
  // The web demo's account: { user, oauth }; the sign-in dialog when open: { mode, reason }.
  const [member, setMember] = useState(null)
  const [theme, themeChoice, cycleTheme] = useTheme()
  // A time clicked in an answer: the timeline points at the nearest frame. `key` re-triggers the same time.
  const [seek, setSeek] = useState(null)
  // How cited moments can be looked at again (original / cache / none), and the open player, if any.
  const [playback, setPlayback] = useState(null)
  const [player, setPlayer] = useState(null) // { time, key }
  const onWorkbenchClose = useCallback(() => setPlayer(null), [])
  const {
    studyView,
    setStudyView,
    studyMounted,
    quizOpenerRef,
    openStudyQuiz,
    flushPendingQuiz,
    historyOpen,
    setHistoryOpen,
    paletteOpen,
    setPaletteOpen,
    envSetupOpen,
    setEnvSetupOpen,
    dockedSidebar,
    setSidebarDrawerOpen,
    sidebarToggleRef,
    sidebarOpen,
    setSidebarOpen,
    settingsTab,
    settingsVersion,
    setSettingsVersion,
    settingsFocus,
    settingsEntranceOrigin,
    openSettings,
    changeSettingsTab,
    closeSettings,
    memberDialog,
    setMemberDialog,
    guideDialog,
    setGuideDialog,
    docsDialog,
    setDocsDialog,
    picker,
    setPicker,
    profileOpen,
    setProfileOpen,
    closeGuide,
    workbenchOpen,
    setWorkbenchOpen,
    workbenchBusy,
    setWorkbenchBusy,
  } = useWorkspaceNavigation({ onWorkbenchClose })

  const taskOwner = healthStatus === 'ready' ? (publicDemo ? member?.user && member.studyScope : 'local') : null
  const [visionEnabled, setVisionEnabled] = useState(true)
  const [recipeService, setRecipeService] = useState(false)
  const [localLibraryEnabled, setLocalLibraryEnabled] = useState(false)
  const [backup, setBackup] = useState(null)
  const openBackup = file => setBackup({ file, scope: member?.studyScope })
  const [pendingNote, setPendingNote] = useState(null)
  const [libraryOpened, setLibraryOpened] = useState(false)
  const unsavedNote = useRef(false)
  const [sessionEnded, setSessionEnded] = useState(false)
  // What a visitor wanted to send or import in the study pages when signing in was asked for.
  const [studyResume, setStudyResume] = useState(null)
  const switchMember = useCallback((view, announce) => {
    // A canceled navigation must never expose the old account's in-memory draft.
    flushSync(() => setSessionEnded(true))
    reloadForMemberChange(view, announce)
  }, [])
  useStudySession(member, studyView, studyMounted || libraryOpened || studyView === 'library', switchMember)
  useEffect(() => fetchAhead([loadChatStage, loadSidebar, loadStudyWorkspace, loadMemberDialog]), [])
  useEffect(() => {
    let gone = false
    let timer
    const settle = (health) => {
      setHealthStatus(health?.ok || typeof health?.public === 'boolean' ? 'ready' : 'unavailable')
      setPublicDemo(Boolean(health?.public))
      setLocalLibraryEnabled(Boolean(!health?.public && health?.local_library_enabled))
      setVisionEnabled(health?.vision !== false)
      setRecipeService(health?.recipe_enabled === true)
      syncDefaultSwarm(health?.agent_mode)
      const resume = health?.public && resumeStudyView()
      if (health?.public) {
        setMember(memberFrom(health))
        if (resume) setStudyView(resume)
      }
      let seen = false
      try { seen = localStorage.getItem(GUIDE_SEEN) === '1' } catch { /* show it */ }
      const login = new URLSearchParams(window.location.search).get('login')
      if (health?.public && !seen && !login && !resume) setGuideDialog({})
      if (health?.public && login === 'study') {
        const url = new URL(window.location.href)
        url.searchParams.delete('login')
        window.history.replaceState(window.history.state, '', url)
        setStudyView('practice')
        if (!health.user) setMemberDialog({ mode: 'login', reason: STUDY_LOGIN_HINT })
      }
      if (health?.public && login === 'failed') {
        setMemberDialog({ mode: 'login', reason: '第三方登录没有成功，请再试一次或用用户名登录。' })
      }
      if (!health?.public) {
        let dismissed = false
        try { dismissed = sessionStorage.getItem('frameseek.envSetupDismissed') === '1' } catch { /* show */ }
        if (!dismissed) {
          fetch(apiUrl('/api/settings'), { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then(async (settingsData) => {
              if (!settingsData?.values || settingsData.readonly || hasConfiguredCloudKey(settingsData.values)) return
              const ollamaRes = await fetch(apiUrl('/api/study/recall/api/ai/ollama'), { cache: 'no-store' })
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null)
              const installedModels = Array.isArray(ollamaRes?.models) ? ollamaRes.models : []
              const localStatus = ollamaRes ? { running: Boolean(ollamaRes.available ?? ollamaRes.running ?? installedModels.length) } : null
              if (needsCloudApiSetup({ settingsValues: settingsData.values, localStatus, installedModels })) {
                setEnvSetupOpen(true)
              }
            })
            .catch(() => {})
        }
      }
    }
    // A lost answer, or a server that is just being updated: the page finds its way back by itself.
    const ask = () => askAgain(getHealth, [800, 2000]).then(
      (health) => { if (!gone) settle(health) },
      () => {
        if (gone) return
        setHealthStatus('unavailable')
        timer = setTimeout(ask, 8000)
      },
    )
    ask()
    return () => { gone = true; clearTimeout(timer) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const [pictureFocus, setPictureFocus] = useState(null) // { index, key }: an answer's 「第 n 张」 shows that picture
  const focusPicture = (index) => setPictureFocus({ index: Math.floor(index), key: Date.now() })
  const [extraFrames, setExtraFrames] = useState([]) // replayed / closer-look frames from the chat, shown on the timeline
  const [hiddenExtras, setHiddenExtras] = useState(() => new Set()) // those groups cleared off the timeline
  const [cited, setCited] = useState([]) // times the answers point at, marked on the timeline
  const [cuts, setCuts] = useState([]) // the video's shot changes, marked on the timeline
  const [chapterRevision, setChapterRevision] = useState(0)
  const [chaptersData, setChaptersData] = useState(null) // the video's chapter list (modules/chapters)
  const [activeChapter, setActiveChapter] = useState(null) // index picked in the workbench, lit on the timeline
  const [hoverChapter, setHoverChapter] = useState(null) // index pointed at in the workbench
  const [chatBusy, setChatBusy] = useState(false) // an answer or a replay in progress: no new replay meanwhile
  const [clip, setClip] = useState(null) // { start, end } framed on the timeline to ask about
  const [replayRequest, setReplayRequest] = useState(null) // { start, end, key, jobId } framed to replay now
  // Start each conversation with the filmstrip folded into the composer.
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [timelineTime, setTimelineTime] = useState(0)
  const [timelinePulse, setTimelinePulse] = useState(0)
  const [studyTarget, setStudyTarget] = useState(null)
  const scrubTimeline = (time) => {
    setTimelineTime(time)
    setSeek({ time, key: Date.now() })
  }
  const seekTimeline = (time) => {
    setTimelineOpen(true)
    scrubTimeline(time)
  }

  const uiLayerRef = useRef(null)
  const slideRef = useRef(null)
  const maskRef = useRef(null)
  const contourRef = useRef(null)
  const wipeRef = useRef(null)
  const abortRef = useRef(null) // the currently visible timeline and sample
  const sessionRequestRef = useRef(null)
  const navigationRef = useRef(null)
  const chatFallback = useRef(null)
  const onChatFallback = useCallback((node) => {
    chatFallback.current = node
    if (!node) navigationRef.current?.resume()
  }, [])

  useLayoutEffect(() => () => {
    abortRef.current?.abort()
    sessionRequestRef.current?.abort()
    navigationRef.current?.kill()
  }, [])

  const onResetExtras = useCallback(() => {
    setReplayRequest(null)
    setSelected([])
    setExtraFrames([])
    setHiddenExtras(new Set())
    setCited([])
    setClip(null)
    setActiveChapter(null)
    setHoverChapter(null)
    setPictureFocus(null)
  }, [])

  // Between two pages a clean sheet is laid over the old one; `apply` swaps the content behind it.
  const wipeThrough = useCallback((apply) => {
    loadChatStage().catch(() => {})
    if (navigationRef.current) {
      navigationRef.current.kill()
      navigationRef.current = null
    }
    const sheet = wipeRef.current
    if (sheet) gsap.set(sheet, { clearProps: 'all' })
    if (prefersReducedMotion() || !sheet) {
      apply()
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      let releaseTimer
      let settled = false
      const finish = (completed) => {
        if (settled) return
        settled = true
        clearTimeout(releaseTimer)
        if (navigationRef.current === timeline) navigationRef.current = null
        if (sheet) gsap.set(sheet, { clearProps: 'all' })
        resolve(completed)
      }
      const timeline = gsap.timeline({ onComplete: () => finish(true), onInterrupt: () => finish(false) })
      navigationRef.current = timeline
      timeline
        .set(sheet, { display: 'block', opacity: 0 })
        .to(sheet, { opacity: 1, duration: 0.16, ease: EASE.enter })
        .addPause('>', () => {
          // Commit the swap under full cover. A cold lazy chunk can outlast the
          // entire animation; Suspense detaches the fallback when chat commits.
          try {
            flushSync(apply)
          } catch (err) {
            finish(false)
            throw err
          }
          if (navigationRef.current !== timeline) return
          if (!chatFallback.current) timeline.resume()
          else releaseTimer = setTimeout(() => timeline.resume(), 5000)
        })
        .to(sheet, { opacity: 0, duration: 0.26, ease: EASE.move })
        .set(sheet, { clearProps: 'all' })
    })
  }, [])

  const {
    importActivities,
    importActivity,
    updateActivity,
    meta,
    video,
    sourceJob,
    retrying,
    uploadProgress,
    maskMounted,
    setMaskMounted,
    analysis,
    setAnalysis,
    frames,
    setFrames,
    notice,
    setNotice,
    importError,
    setImportError,
    coverage,
    initialMessages,
    setInitialMessages,
    watchingSources,
    applyLinkEvent,
    followLinkJob,
    sourceFromJob,
    watchSource,
    displayJob,
    addConversationLinks,
    addConversationVideos,
    retrySource,
    retryMissing,
    start,
    waitingImport,
    setWaitingImport,
    resetImportMedia,
  } = useVideoImport({
    taskOwner,
    mobile,
    publicDemo,
    member,
    stage,
    setStage,
    conversationId,
    setConversationId,
    viewKey,
    setViewKey,
    agentSessions,
    refreshSessions,
    setStudyView,
    setWorkbenchOpen,
    setMemberDialog,
    setTimelineOpen,
    setTimelineTime,
    setSeek,
    setChapterRevision,
    onResetExtras,
    wipeThrough,
    uiLayerRef,
    slideRef,
    maskRef,
    contourRef,
    abortRef,
    sessionRequestRef,
    navigationRef,
  })

  // Signing in reloads the page, so that nothing of one account stays on screen for the next. A visitor
  // who was signed out leaves no account behind: on the start pages they keep the page and the video
  // they had chosen, and an import they had asked for goes on by itself (useVideoImport).
  // The study pages start anew in the account's own space and are handed what was waiting (`studyResume`).
  const onStartPage = (stage === 'idle' || chatLobby) && !libraryOpened
  const signedIn = async () => {
    const health = !member?.user && (waitingImport || onStartPage) ? await getHealth().catch(getHealth).catch(() => null) : null
    if (!health?.user) {
      switchMember(studyView)
      return
    }
    flushSync(() => {
      setMember(memberFrom(health))
      setMemberDialog(null)
    })
    announceMemberChange()
    refreshSessions()
  }

  useEffect(() => {
    if (conversationId && video?.jobId) {
      lastConversation.current = { conversationId, sourceId: video.jobId }
    }
  }, [conversationId, video?.jobId])
  const analysisDone = analysis.index
  const source = playback && playback.jobId === sourceJob ? playback.source : PENDING_SOURCE
  useEffect(() => {
    setPlayer(null)
    if (!sourceJob) return undefined
    const ctl = new AbortController()
    fetchSource(sourceJob, { signal: ctl.signal }).catch(() => null).then((next) => {
      if (!ctl.signal.aborted) setPlayback({ jobId: sourceJob, source: next ?? { state: 'cache' } })
    })
    return () => ctl.abort()
  }, [sourceJob, analysisDone])
  useEffect(() => {
    if (!inConversation || !conversationId || !video?.jobId) return
    const answering = agentSessions.snapshot(conversationId, []).some(
      (message) => message.role === 'assistant' && !message.manual && message.status === 'running'
    )
    rememberConversation({ id: conversationId, sourceId: video.jobId, answering })
  }, [agentSessions, inConversation, conversationId, video?.jobId, chatBusy])
  // A stretch framed on the timeline (or the phone's picker): replay it, ask about it, or cut it out.
  const onRangeAction = (startTime, endTime, action) => {
    if (action === 'play') setReplayRequest({ start: startTime, end: endTime, key: Date.now(), jobId: video?.jobId })
    else if (action === 'gif' || action === 'mp4') cutClip(startTime, endTime, action)
    else setClip({ start: startTime, end: endTime })
  }
  const cutClip = async (startTime, endTime, format) => {
    const jobId = video?.jobId
    if (!jobId) return
    const long = format === 'gif' ? endTime - startTime > 10 : endTime - startTime > 60
    setClipToast({ text: `正在截取 ${format.toUpperCase()}${long ? `（只取前 ${format === 'gif' ? 10 : 60} 秒）` : ''}…` })
    try {
      const name = await downloadClip(jobId, startTime, endTime, format)
      setClipToast({ text: `已保存 ${name}` })
    } catch (err) {
      setClipToast({ text: err.message, error: true })
    }
    setTimeout(() => setClipToast(null), 4000)
  }
  // Shot changes: detected in the background since the import; ask until they're ready (marks are optional).
  const inChat = stage === 'chat'
  useEffect(() => {
    setCuts([])
    const jobId = video?.jobId
    if (!jobId || !inChat) return undefined
    let stopped = false
    let timer = 0
    const poll = async (tries) => {
      try {
        const r = await fetchCuts(jobId)
        if (stopped) return
        if (r.status === 'done') setCuts(r.cuts)
        else if (r.status === 'running') timer = setTimeout(() => poll(tries + 1), 3000)
      } catch {
        // no marks: the timeline works without them
      }
    }
    poll(0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [video?.jobId, inChat])
  // Chapters use available frames/text first; keep that list while later evidence updates it.
  useEffect(() => {
    const refresh = ({ detail }) => {
      if (detail?.jobId === video?.jobId && detail?.segments?.length) setChapterRevision(n => n + 1)
    }
    window.addEventListener(TRANSCRIPT_EDIT, refresh)
    return () => window.removeEventListener(TRANSCRIPT_EDIT, refresh)
  }, [video?.jobId])

  useEffect(() => {
    setChaptersData(null)
    const jobId = video?.jobId
    if (!jobId || !inChat) return undefined
    let stopped = false
    let timer = 0
    const poll = async (tries) => {
      try {
        const r = await fetchChapters(jobId)
        if (stopped) return
        setChaptersData(r)
        if (r.status === 'running' || r.provisional || r.updating) timer = setTimeout(() => poll(tries + 1), 3000)
      } catch {
        if (!stopped) timer = setTimeout(() => poll(tries + 1), 3000)
      }
    }
    poll(0)
    return () => { stopped = true; clearTimeout(timer) }
  }, [video?.jobId, inChat, chapterRevision])

  // Refresh after the backend has assigned the new conversation an ID.
  useEffect(() => {
    if (stage === 'idle' || chatLobby || historyOpen || paletteOpen || (desktopLayout && sourceJob)) refreshSessions()
  }, [stage, chatLobby, historyOpen, paletteOpen, desktopLayout, sourceJob, refreshSessions])

  const enterChat = () => {
    wipeThrough(() => {
      setAnalysis((a) => ({ ...a, index: true }))
      setStage('chat')
    })
  }

  // A source has its own timeline, while the conversation keeps its messages and attachments.
  const openSession = async (id, at = null, withinConversation = false, { reload = null, direct = false, askClip = false, autoSignal = null } = {}) => {
    if (autoSignal && (autoSignal.aborted || (sessionRequestRef.current && !sessionRequestRef.current.signal.aborted))) return
    setHistoryOpen(false)
    setSidebarDrawerOpen(false)
    sessionRequestRef.current?.abort()
    const switching = inConversation || chatLobby
    if (!withinConversation && id === conversationId && switching && at == null) return
    const frameQuestion = (jobId, duration) => {
      if (!askClip || id !== jobId || at == null || !(at >= 0 && at < duration)) return
      setClip({ start: Math.max(0, at - 3), end: Math.min(duration, at + 7) })
    }
    if (id && id === video?.jobId) {
      frameQuestion(id, meta?.duration ?? video.duration)
      if (stage === 'ready') enterChat()
      if (switching && at != null) {
        if (meta?.kind === 'images') focusPicture(at)
        else seekTimeline(at)
      }
      if (switching || stage === 'ready') return
    }
    const controller = new AbortController()
    sessionRequestRef.current = controller
    const { signal } = controller
    let saved
    const cancelJump = () => controller.abort()
    autoSignal?.addEventListener('abort', cancelJump, { once: true })
    try {
      if (!id && direct) {
        const recent = await refreshSessions({ signal, rethrow: true })
        if (signal.aborted || !recent) return
        id = recent[0]?.id
        if (!id) {
          sessionRequestRef.current = null
          return
        }
      }
      saved = await getSession(withinConversation ? conversationId : id, { signal })
    } catch (err) {
      if (signal.aborted) return
      sessionRequestRef.current = null
      if (autoSignal) return false
      if (direct && id && err.status === 404) {
        if (lastConversation.current?.sourceId === id) lastConversation.current = null
        dropSessionLocal(id)
      }
      setSessionsError(err.message)
      if (!withinConversation && !direct && !chatLobby && (!desktopLayout || !dockedSidebar || !sidebarOpen)) setHistoryOpen(true)
      return false
    } finally {
      autoSignal?.removeEventListener('abort', cancelJump)
      if (signal.aborted && sessionRequestRef.current === controller) sessionRequestRef.current = null
    }
    if (signal.aborted) return
    const pendingTasks = restorePendingTasks(taskOwner, saved.session_id || id, saved.sources?.length ? saved.sources : [saved], apiUrl)
    if (reload && !reload.answering && !saved.active_runs?.length && !pendingTasks.length) {
      rememberConversation(null)
      return
    }

    const root = saved.session_id || (withinConversation ? conversationId : id)
    const same = root === conversationId
    const group = saved.sources?.length ? saved.sources : [saved]
    const target = group.find((source) => source.job_id === (reload?.sourceId || id))
    if (withinConversation && (!same || !target)) {
      sessionRequestRef.current = null
      return false
    }
    const job = target || saved
    const openingSource = (source) => source.running || pendingEvidence(source.transcript) || pendingEvidence(visibleScreentext(source.screentext))
    const apply = () => {
      if (signal.aborted) return
      sessionRequestRef.current = null
      abortRef.current?.abort()
      abortRef.current = controller
      setConversationId(root)
      if (!same) {
        setViewKey(root)
      }
      setSessionsError('')
      setTimelineOpen(false)
      setTimelineTime(0)
      if (!same) setWorkbenchOpen(false)
      else setPlayer(null)
      setSeek(null)
      setMaskMounted(false)
      const nextFrames = displayJob({ ...job, task: same ? null : saved.task })
      if (!same) {
        const restored = restoreMessages(saved.messages || [], nextFrames, job.job_id, root)
        setInitialMessages(restored)
        restoreActiveAnswers(agentSessions, root, restored, saved.active_runs)
      }
      setReplayRequest(null)
      setSelected([]); setExtraFrames([]); setHiddenExtras(new Set()); setCited([]); setClip(null); setActiveChapter(null); setHoverChapter(null); setPictureFocus(null)
      setImportError('')
      setStage(job.video.kind === 'images' ? 'pictures' : 'chat')
      frameQuestion(job.job_id, job.video.duration)
      if (at != null) {
        if (job.video.kind === 'images') focusPicture(at)
        else seekTimeline(at)
      }

      const alreadyWatching = new Set(watchingSources.current.keys())
      updateActivity(root, (activity) => {
        const latest = new Map(group.map((source) => [source.job_id, sourceFromJob(source)]))
        const reconciled = (activity?.sources || []).map((source) => {
          const fresh = latest.get(source.id)
          if (!fresh) return source
          latest.delete(source.id)
          return alreadyWatching.has(source.id) ? source : { ...source, ...fresh, url: fresh.url || source.url, error: '' }
        })
        return { ...activity, sources: [...reconciled, ...latest.values()],
          ...(activity?.pendingTasks || !pendingTasks.length ? {} : { pendingTasks }) }
      })
      for (const source of group) {
        if (!openingSource(source)) continue
        if (source.job_id !== job.job_id) {
          watchSource(root, source)
        } else if (watchingSources.current.has(source.job_id)) {
          followLinkJob(source.job_id, source.seq || 0, signal, source.video.notes || []).catch((err) => {
            if (!signal.aborted) setNotice(err.message)
          })
        } else {
          watchSource(root, source, { onVisibleEvent: (event) => {
            if (!signal.aborted) applyLinkEvent(source.job_id, event, source.video.notes || [])
          } })
        }
      }
    }
    if (switching || reload || direct) apply()
    else wipeThrough(apply)
    return true
  }

  const reloadChecked = useRef(false)
  useEffect(() => {
    if (healthStatus === 'loading' || reloadChecked.current || performance.getEntriesByType('navigation')[0]?.type !== 'reload') return
    reloadChecked.current = true
    const remembered = window.history.state?.frameSeekConversation
    if (remembered?.id) openSession(remembered.id, null, false, { reload: remembered })
    // The stored entry describes the workspace before this mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [healthStatus])

  const openChatSource = (id, at, autoSignal = null) => {
    // The import promise may resolve before the new source has rendered.
    const inConversation = Boolean(autoSignal) || importActivity?.sources.some((source) => source.id === id)
    return openSession(id, at, inConversation, { autoSignal })
  }

  const removeSession = (id) => removeSavedSession(id, () => {
    if (lastConversation.current?.conversationId === id) lastConversation.current = null
    agentSessions.remove(id)
    savePendingTasks(taskOwner, id, null)
    updateActivity(id, () => undefined)
    if (conversationId === id) reset()
  })

  // Undo the exit animation of the import column so returning shows it intact.
  const restoreImport = () => {
    const parts = uiLayerRef.current?.querySelectorAll('[data-exit], .import-slide, .import-slide__body')
    if (parts?.length) gsap.set(parts, { clearProps: 'opacity,transform' })
  }

  // Back to an empty import screen. Inside a wipe (`midWipe`) the running transition is left alone.
  const reset = ({ midWipe = false } = {}) => {
    rememberConversation(null)
    sessionRequestRef.current?.abort()
    abortRef.current?.abort()
    if (!midWipe) {
      navigationRef.current?.kill()
      if (wipeRef.current) gsap.set(wipeRef.current, { clearProps: 'all' })
    }
    restoreImport()
    setStage('idle')
    setConversationId(null)
    setViewKey(null)
    setTimelineOpen(false)
    setTimelineTime(0)
    setWorkbenchOpen(false)
    setSidebarDrawerOpen(false)
    setSeek(null)
    resetImportMedia()
    onResetExtras()
  }

  // Back one level under the same sheet as going forward: chat → timeline, anything else → import.
  const goBack = () => {
    sessionRequestRef.current?.abort()
    return wipeThrough(() => reset({ midWipe: true }))
  }
  const newConversation = () => {
    reset()
    setHistoryOpen(false)
    setStage('chat-lobby')
    setImportPanelKey((key) => key + 1)
    requestAnimationFrame(() => document.querySelector('.import-control__link')?.focus({ preventScroll: true }))
  }

  const returnToChat = (id) => {
    setStudyView(null)
    setHistoryOpen(false)
    if (dockedSidebar && !sidebarOpen) setSidebarOpen(true)
    const target = typeof id === 'string' ? id : null
    if (inConversation && (!target || target === conversationId || target === video?.jobId)) return
    if (stage === 'ready' && video && !target) {
      enterChat()
      return
    }
    if (!inConversation && !chatLobby) {
      abortRef.current?.abort()
      setMaskMounted(false)
      setStage('chat-lobby')
    }
    const next = target || lastConversation.current?.sourceId || sessions[0]?.id
    void openSession(next, null, false, { direct: true })
  }

  const navigateWorkspace = (view, { target = null } = {}) => {
    setStudyTarget(target)
    if (view === 'home') {
      setStudyView(null)
      if (stage !== 'idle') void goBack()
    } else if (view === 'chat') {
      returnToChat()
    } else {
      sessionRequestRef.current?.abort()
      setHistoryOpen(false)
      setSidebarDrawerOpen(false)
      setStudyView(view)
    }
  }

  const toggleFrame = (frame) =>
    setSelected((list) =>
      list.some((f) => f.index === frame.index)
        ? list.filter((f) => f.index !== frame.index)
        : [...list, frame].sort((a, b) => a.index - b.index),
    )

  // Kept uploads can retry OCR too; the backend checks that the original source still exists.
  const canRetry = Boolean(video?.jobId)
  const settledFrames = analysis.frames + (analysis.missing || 0)
  const isVerifying = stage === 'analyzing' && Boolean(analysis.total) && settledFrames >= analysis.total && !analysis.index
  const brandMarkState = importError
    ? 'error'
    : stage === 'uploading'
      ? 'uploading'
      : stage === 'analyzing'
        ? (isVerifying ? 'verifying' : 'analyzing')
        : stage === 'ready'
          ? 'confirmed'
          : stage === 'chat' || stage === 'pictures'
            ? 'chat'
            : 'idle'

  const pictures = meta?.kind === 'images' // an image post or uploaded pictures (stage 'pictures')
  const openFinder = video?.jobId && !pictures ? (frame) => setPicker({
    find: { jobId: video.jobId, time: frame?.time ?? timelineTime },
  }) : null
  const viewMoment = (time) => {
    if (source.state === 'original') {
      // On a phone the workbench drawer would cover the standalone player.
      const returnToBench = !desktopLayout && workbenchOpen
      if (desktopLayout || returnToBench) setWorkbenchOpen(desktopLayout)
      setPlayer({ time, key: Date.now(), returnToBench })
    } else {
      if (desktopLayout && window.matchMedia(DRAWER_WORKBENCH).matches) setWorkbenchOpen(false)
      seekTimeline(time)
    }
  }
  const timelineProcessing = importActivity?.sources.some((item) => ['uploading', 'resolving', 'reading'].includes(item.status)) || Boolean(video && !analysis.index)
  const timelineTray = desktopLayout && !pictures && (video || timelineProcessing) ? (
    <Suspense fallback={null}>
      <TimelineTray open={timelineOpen} onOpenChange={setTimelineOpen} processing={timelineProcessing} busy={chatBusy}
        frames={frames} selected={selected} duration={meta?.duration} time={timelineTime} cited={cited} onSeek={seekTimeline} onFind={openFinder}>
        <Suspense fallback={null}>
          <TimelineSculpture
            frames={frames}
            extras={extraFrames.filter((g) => !hiddenExtras.has(g.id))}
            onClearExtras={(kind) => setHiddenExtras((hidden) => new Set([...hidden, ...extraFrames.filter((g) => g.kind === kind).map((g) => g.id)]))}
            cuts={cuts}
            cited={cited}
            chapters={chaptersData?.status === 'done' ? chaptersData.chapters : []}
            activeChapter={hoverChapter ?? activeChapter}
            busy={chatBusy}
            onRange={onRangeAction}
            duration={meta?.duration}
            selected={selected}
            onToggle={toggleFrame}
            onClear={() => setSelected([])}
            onRetry={canRetry ? retryMissing : null}
            retrying={retrying}
            seek={seek}
            onPositionChange={setTimelineTime}
            open={timelineOpen}
            pulse={timelinePulse}
            onPick={video ? (event) => setPicker({ entranceOrigin: captureWindowOrigin(event.currentTarget) }) : null}
          />
        </Suspense>
      </TimelineTray>
    </Suspense>
  ) : null
  const hosted = useMemo(() => hostedLibrary(member, () => switchMember(null, false)), [member, switchMember])
  const localLib = useMemo(() => (localLibraryEnabled ? localBrowserLibrary() : null), [localLibraryEnabled])
  const library = healthStatus !== 'ready' ? null : publicDemo ? hosted : (window.frameSeekDesktop?.library || localLib)
  const showKnowledge = library && studyView === 'knowledge' && !studyTarget?.legacyKnowledge && !studyTarget?.studySetId
  const openPractice = note => navigateWorkspace('practice', {
    target: { view: 'practice', note, studyScope: member?.studyScope, nonce: crypto.randomUUID() },
  })
  const preparePractice = note => {
    if (note.sections?.some(s => s.images?.length || s.linked)) setPendingNote({ note, library })
    else openPractice(note)
  }
  const openNote = library ? (noteRef, citation, frame) => navigateWorkspace('library', {
    target: { view: 'library', noteRef, citation, frame, nonce: crypto.randomUUID() },
  }) : undefined
  const sourcePlayer = video?.jobId && player ? (
    <Suspense fallback={null}>
      <SourcePlayer jobId={video.jobId} request={player} label={source.label} onClose={() => {
        setPlayer(null)
        if (player.returnToBench) setWorkbenchOpen(true)
      }}
        videoTitle={video.title} onCite={library ? (citation, frame) => {
          setPlayer(null)
          openNote(null, citation, frame)
        } : undefined}
        onFallback={(time) => {
          setWorkbenchOpen(false)
          seekTimeline(time)
        }} />
    </Suspense>
  ) : null
  const evidenceBadge = !pictures && video?.jobId && !player ? (
    <EvidenceBadge source={source} upload={meta?.platform === 'local'}
      onDelete={async () => {
        const deleted = await deleteSource(video.jobId)
        setPlayback(current => current?.jobId === video.jobId ? { ...current, source: deleted } : current)
      }} />
  ) : null
  const chatStage = video || stage === 'chat' ? (
    <Suspense fallback={<span hidden ref={onChatFallback} />}>
    <ChatStage
      key={viewKey || video?.videoId}
      directorySlot={directorySlot}
      agentSessions={agentSessions}
      onOpenStudyQuiz={publicDemo || healthStatus !== 'ready' ? null : openStudyQuiz}
      library={library}
      onOpenLibraryNote={openNote}
      conversationKey={conversationId || viewKey}
      onImportLinks={conversationId ? addConversationLinks : null}
      onUploadVideo={conversationId ? addConversationVideos : null}
      onQueueInitialTask={(task) => updateActivity(conversationId, (activity) => activity && {
        ...activity, pendingTasks: [task, ...(activity.pendingTasks || []).filter(item => !item.initial)],
      })}
      onFinishLinkedTask={(id) => updateActivity(conversationId, (activity) => activity && {
        ...activity, pendingTasks: activity.pendingTasks?.filter((task) => task.id !== id),
      })}
      onInitialQuestionSent={() => updateActivity(conversationId, (activity) => activity && { ...activity, submitted: true })}
      desktopLayout={desktopLayout}
      timelineTray={timelineTray}
      workbenchOpen={workbenchOpen}
      onWorkbenchOpenChange={setWorkbenchOpen}
      onWorkbenchBusyChange={setWorkbenchBusy}
      workbenchEvidence={desktopLayout ? sourcePlayer : null}
      originalOpen={Boolean(player)}
      onCloseOriginal={onWorkbenchClose}
      importActivity={importActivity}
      notice={notice}
      onRetryImport={retrySource}
      publicDemo={publicDemo}
      onShowAccounts={publicDemo ? null : (platform, control) => openSettings('accounts', platform || null, control)}
      pictures={pictures}
      visionEnabled={visionEnabled}
      initialMessages={initialMessages}
      active={inConversation}
      video={video}
      frames={frames}
      coverage={coverage}
      transcript={analysis.transcript}
      screentext={analysis.screentext}
      duration={meta?.duration}
      onSeek={pictures ? focusPicture : viewMoment}
      time={timelineTime}
      onScrub={scrubTimeline}
      onToggleFrame={toggleFrame}
      playable={source.state === 'original'}
      onPickFrames={() => { setTimelineOpen(true); setTimelinePulse(Date.now()) }}
      pictureFocusKey={pictureFocus?.key}
      picturePanel={pictures && video?.jobId ? (
        <Suspense fallback={null}>
          <PictureGallery key={video.jobId} meta={meta} jobId={video.jobId} frames={frames} selected={selected}
            onToggle={toggleFrame} screentext={analysis.screentext} focus={pictureFocus} />
        </Suspense>
      ) : null}
      framesPanel={mobile && meta?.kind !== 'images' ? (
        <FramePicker embedded frames={frames} duration={meta?.duration} busy={chatBusy} selected={selected} seek={seek}
          onFind={openFinder}
          chapters={chaptersData?.status === 'done' ? chaptersData.chapters : []}
          onToggle={toggleFrame} onClear={() => setSelected([])}
          onRange={onRangeAction} />
      ) : null}
      selected={selected}
      onClearSelection={() => setSelected([])}
      onRemoveFrame={(index) => setSelected((l) => l.filter((f) => f.index !== index))}
      onExtras={setExtraFrames}
      onCited={setCited}
      onBusy={setChatBusy}
      chapters={chaptersData}
      activeChapter={activeChapter}
      onChapterSelect={setActiveChapter}
      onChapterHover={setHoverChapter}
      replayRequest={replayRequest}
      onOpenSession={openChatSource}
      clip={clip}
      onClearClip={() => setClip(null)}
    />
    </Suspense>
  ) : null

  const mobileProcessing = mobile && meta && ['uploading', 'analyzing', 'ready'].includes(stage)
  const desktopTitle = chatLobby ? '对话' : video?.title
  const [studyNavEnabled, setStudyNavEnabled] = useState(() => loadStudyNavEnabled())
  useEffect(() => {
    const sync = () => setStudyNavEnabled(loadStudyNavEnabled())
    const onStorage = (event) => {
      if (!event.key || event.key === STUDY_NAV_PREFERENCE) sync()
    }
    window.addEventListener(STUDY_NAV_EVENT, sync)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(STUDY_NAV_EVENT, sync)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  const toggleStudyNav = () => setStudyNavEnabled((prev) => saveStudyNavEnabled(!prev))
  const railDestinations = workspaceDestinations(Boolean(library), { includeStudy: studyNavEnabled })
  const paletteDestinations = workspaceDestinations(Boolean(library), { includeStudy: true })
  useEffect(() => {
    if (studyView === 'library') setLibraryOpened(true)
  }, [studyView])
  const workspaceView = resolveWorkspaceView({ studyView, inConversation, chatLobby })
  const railActive = resolveRailActive(workspaceView)
  const studyConversation = conversationId ? { conversationId, sourceId: video?.jobId } : lastConversation.current

  const handlePaletteSelect = (payload) => {
    if (!payload) return
    if (payload.type === 'navigate') {
      navigateWorkspace(payload.target)
    } else if (payload.type === 'session') {
      setStudyView(null)
      openSession(payload.sessionId)
    } else if (payload.type === 'message') {
      setStudyView(null)
      openSession(payload.sourceId || payload.sessionId, payload.time ?? null)
    } else if (payload.type === 'note') {
      setStudyView(null)
      openSession(payload.sessionId, payload.time ?? null)
    } else if (payload.type === 'mistake') {
      navigateWorkspace('mistakes', {
        target: payload.studySetId
          ? { view: 'mistakes', studySetId: payload.studySetId, questionId: payload.questionId || null, nonce: Date.now() }
          : null,
      })
    } else if (payload.type === 'chapter') {
      setStudyView(null)
      seekTimeline(payload.time)
    } else if (payload.type === 'new-chat') {
      setStudyView(null)
      newConversation()
    } else if (payload.type === 'toggle-study-nav') {
      toggleStudyNav()
    } else if (payload.type === 'settings') {
      openSettings(payload.tab || 'model')
    } else if (payload.type === 'theme') {
      cycleTheme()
    } else if (payload.type === 'docs') {
      setDocsDialog({})
    }
  }

  if (sessionEnded) return <button type="button" className="btn" onClick={() => window.location.reload()}>
    账号已切换，重新加载
  </button>
  const topTools = (
    <TopTools themeChoice={themeChoice} onCycleTheme={cycleTheme} onOpenSearch={() => setPaletteOpen(true)}
      onOpenDocs={(control) => setDocsDialog({ entranceOrigin: captureWindowOrigin(control) })} />
  )
  return (
    <div className="workspace-shell">
    <WorkspaceRail
      active={railActive}
      onNavigate={navigateWorkspace}
      destinations={railDestinations}
      settingsOpen={Boolean(settingsTab)}
      onOpenSettings={(tab, control) => openSettings(tab || 'model', null, control)}
    />
    <div hidden={Boolean(studyView)} data-sidebar={desktopLayout && sidebarOpen || undefined}
      className={`app app--${stage === 'uploading' ? 'idle app--uploading' : stage}${mobileProcessing ? ' app--mobile-processing' : ''}${desktopLayout ? ' app--desktop-chat' : ''}`}>
      {mobileProcessing ? (
        <Suspense fallback={null}>
          <MobileProcessing
            stage={stage} meta={meta} analysis={analysis} frames={frames} uploadProgress={uploadProgress}
            notice={notice} onBack={goBack} onNext={enterChat}
            canEnterEarly={Boolean(meta.backend) && analysis.frames >= EARLY_CHAT_FRAMES}
            onRetry={canRetry ? retryMissing : null} retrying={retrying}
          />
        </Suspense>
      ) : null}
      {desktopLayout ? (
        <Suspense fallback={null}>
          <ConversationSidebar open={sidebarOpen} sessions={sessions} folders={sessionFolders} error={sessionsError}
            currentId={conversationId} currentTitle={importActivity?.sources.find((item) => item.id === conversationId)?.title || video?.title}
            onNew={newConversation} onOpen={openSession} onDelete={removeSession}
            onCreateFolder={handleCreateFolder} onRenameFolder={handleRenameFolder}
            onDeleteFolder={handleDeleteFolder} onMoveSession={handleMoveSession}
            onClose={() => {
              setSidebarOpen(false)
              sidebarToggleRef.current?.focus()
            }} />
        </Suspense>
      ) : null}
      <header className="topbar" hidden={Boolean(mobileProcessing)}>
        {desktopLayout ? (
          <button ref={sidebarToggleRef} type="button" className="desktop-topbar__button desktop-topbar__sidebar"
            aria-expanded={sidebarOpen} aria-controls="desktop-conversations"
            aria-label={sidebarOpen ? '收起会话栏' : '展开会话栏'} onClick={() => setSidebarOpen(!sidebarOpen)}>
            <IconPanel size={17} />
          </button>
        ) : (
          <>
            {mobile && inConversation && !maskMounted ? <BackButton onClick={goBack} destination="首页" /> : null}
            <div className="brand">
              <SnakeMark className="brand__mark" state={brandMarkState} />
              <Wordmark className="brand__name" />
              {BRAND.product ? <span className="brand__sub">{BRAND.product}</span> : null}
            </div>
          </>
        )}
        {desktopLayout ? (desktopTitle ? (
          <h1 className="topbar__title desktop-topbar__title" title={desktopTitle}>{desktopTitle}</h1>
        ) : null) : stage === 'uploading' || stage === 'analyzing' || stage === 'ready' ? (
          <ol className="stepper">
            {STEPS.map((s) => {
              const idx = STEPS.findIndex((x) => x.stages.includes(stage))
              const me = STEPS.indexOf(s)
              const state = me < idx ? 'done' : me === idx ? 'active' : 'pending'
              return (
                <li key={s.n} className="stepper__item" data-state={state}>
                  <span className="stepper__n">{s.n}</span>
                  {(pictures && s.picturesLabel) || s.label}
                </li>
              )
            })}
          </ol>
        ) : (stage === 'chat' || stage === 'pictures') && video?.title ? (
          <p className="topbar__title" title={video.title}>{video.title}</p>
        ) : null}
        <div className="topbar__right">
          {stage === 'idle' ? (
            <a className="btn btn--ghost btn--demo" href="https://www.bilibili.com/video/BV1CA4W6kEQP/"
              target="_blank" rel="noopener noreferrer" title="在新标签页打开 B 站项目演示">
              <IconFilm size={14} /> 项目演示
            </a>
          ) : null}
          {desktopLayout ? (
            <>
              {evidenceBadge}
              {!sidebarOpen ? (
                <button type="button" className="desktop-topbar__button desktop-topbar__new" aria-label="新会话" onClick={newConversation}>
                  <IconPlus size={16} />
                </button>
              ) : null}
              {inConversation ? <div ref={setDirectorySlot} className="chat__directory" /> : null} {/* ChatStage puts its directory here */}
            </>
          ) : mobile && inConversation ? (
            <>
              {!workbenchOpen ? (
                <button type="button" className="btn btn--ghost topbar__bench bench__handle"
                  aria-expanded={false} aria-controls="bench-body" onClick={() => setWorkbenchOpen(true)}>
                  <IconPanel side="right" size={16} /><span>工作台</span>
                  {workbenchBusy ? <span className="bench__busy" aria-label="工作台里有任务正在处理" /> : null}
                </button>
              ) : null}
              <MoreMenu className="topbar__menu" label="更多操作">
                <button type="button" role="menuitem" className="more-menu__item" onClick={() => setHistoryOpen(true)}>
                  <IconHistory size={15} /> 历史会话
                </button>
                <button type="button" role="menuitem" className="more-menu__item" onClick={() => setPaletteOpen(true)}>
                  <IconSearch size={15} /> 快捷搜索
                </button>
                {publicDemo ? (member?.user ? (
                  <button type="button" role="menuitem" className="more-menu__item" onClick={() => setProfileOpen(true)}>
                    <IconUser size={15} /> {member.user.name}
                  </button>
                ) : (
                  <button type="button" role="menuitem" className="more-menu__item"
                    onClick={(event) => setMemberDialog({ mode: 'login', entranceOrigin: captureWindowOrigin(event.currentTarget) })}>
                    <IconUser size={15} /> 登录 / 注册
                  </button>
                )) : null}
              </MoreMenu>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--ghost btn--search" onClick={() => setPaletteOpen(true)} aria-label="快捷搜索" title={`快捷搜索 (${formatShortcut('K')})`} aria-haspopup="dialog">
                <IconSearch size={14} />
              </button>
              <button type="button" className="btn btn--ghost btn--history" onClick={() => setHistoryOpen(true)} aria-haspopup="dialog">
                <IconHistory size={14} /> 历史
              </button>
            </>
          )}
          {publicDemo && !(mobile && inConversation) ? (member?.user ? (
            <button type="button" className="btn btn--ghost btn--accounts member-chip" title="我的用量、平台账号和退出登录"
              onClick={() => setProfileOpen(true)} aria-haspopup="dialog">
              <IconUser size={14} /> {member.user.name}
              {member.user.questions?.limit != null ? (
                <span className="member-chip__left">今日提问 {Math.max(0, member.user.questions.limit - member.user.questions.used)}/{member.user.questions.limit}</span>
              ) : null}
            </button>
          ) : (
            <button type="button" className="btn btn--ghost btn--accounts"
              onClick={(event) => setMemberDialog({ mode: 'login', entranceOrigin: captureWindowOrigin(event.currentTarget) })} aria-haspopup="dialog">
              <IconUser size={14} /> 登录<span className="btn--accounts__extra"> / 注册</span>
            </button>
          )) : null}
          {stage === 'idle' || stage === 'uploading' ? (
            <MoreMenu className="home-links">
              {HOME_LINKS.map(({ label, href, title }) => (
                <a key={label} role="menuitem" className="more-menu__item" href={href} title={title} target="_blank" rel="noopener noreferrer">{label}</a>
              ))}
            </MoreMenu>
          ) : null}
          {!desktopLayout && !(mobile && inConversation) && stage !== 'idle' && !maskMounted ? <BackButton onClick={goBack} destination="首页" /> : null}
          {topTools}
        </div>
      </header>

      <main className="wireframe" hidden={Boolean(mobileProcessing)}>
        {/* Kept visible while uploading so the slide can open into the upload screen. */}
        <div ref={uiLayerRef} className={chatLobby ? 'layer layer--chat chat-lobby' : 'layer layer--ui'}
          hidden={!chatLobby && stage !== 'idle' && stage !== 'uploading'}>
          <ImportPanel
            key={importPanelKey}
            compact={chatLobby}
            active={(stage === 'idle' || chatLobby) && !settingsTab}
            covered={Boolean(memberDialog || guideDialog || docsDialog || historyOpen || profileOpen || paletteOpen || envSetupOpen || backup || studyView)}
            sessions={sessions}
            notice={sessionsError}
            onOpenSession={openSession}
            onShowSessions={() => setHistoryOpen(true)}
            onStart={start}
            slideRef={slideRef}
            externalError={importError}
            onClearError={() => setImportError('')}
            onShowAccounts={publicDemo ? null : (platform, control) => openSettings('accounts', platform || null, control)}
            publicDemo={publicDemo}
          />
        </div>

        {maskMounted && meta && !mobile ? (
          <Suspense fallback={null}>
            <UploadMask maskRef={maskRef} contourRef={contourRef} progress={uploadProgress} name={meta.name} size={meta.size} link={Boolean(meta.link)} onBack={goBack} />
          </Suspense>
        ) : null}

        {(stage === 'analyzing' || stage === 'ready') && meta && !mobile ? (
          <div className="layer layer--ui">
            <Suspense fallback={null}>
              <AnalyzeHud
                meta={meta}
                analysis={analysis}
                frames={frames}
                ready={stage === 'ready'}
                notice={notice}
                onNext={enterChat}
                canEnterEarly={Boolean(meta.backend) && analysis.frames >= EARLY_CHAT_FRAMES}
                onRetry={canRetry ? retryMissing : null}
                retrying={retrying}
              />
            </Suspense>
          </div>
        ) : null}

        {!chatLobby && (inConversation || video && analysis.index) ? (
          <div className="layer layer--chat" hidden={!inConversation} data-player={player && !desktopLayout ? '' : undefined}>
            <EvidenceContext.Provider value={source}>
              <RecipeServiceContext.Provider value={recipeService}>{chatStage}</RecipeServiceContext.Provider>
              {video?.jobId && stage === 'chat' && !desktopLayout ? (
                <>
                  {evidenceBadge}
                  {sourcePlayer}
                </>
              ) : null}
            </EvidenceContext.Provider>
          </div>
        ) : null}

      </main>

        <div ref={wipeRef} className="wipe" aria-hidden="true" />

      {picker && stage === 'chat' ? (
        <Suspense fallback={null}>
          {picker.find ? (picker.find.jobId === video?.jobId && (
            <ObjectFinder key={video.jobId} jobId={video.jobId} frames={frames} time={picker.find.time}
              scope={member?.user && member.studyScope} original={source.state === 'original'}
              onClose={() => setPicker(null)} onView={viewMoment}
              onAttach={(frame) => { if (!selected.some(f => f.index === frame.index)) toggleFrame(frame) }} />
          )) : <FramePicker frames={frames} duration={meta?.duration} busy={chatBusy} selected={selected} entranceOrigin={picker.entranceOrigin}
            onFind={openFinder}
            chapters={chaptersData?.status === 'done' ? chaptersData.chapters : []}
            onToggle={toggleFrame} onClear={() => setSelected([])} onClose={() => setPicker(null)}
            onRange={meta?.kind === 'images' ? null : onRangeAction} />}
        </Suspense>
      ) : null}
      {clipToast ? <div className="clip-toast" role="status" data-error={clipToast.error || undefined}>{clipToast.text}</div> : null}
      {profileOpen && Boolean(member?.user) ? (
        <Suspense fallback={null}>
          <ProfileDrawer open user={member?.user} onClose={() => setProfileOpen(false)}
            onAccounts={(event) => { openSettings('accounts', null, event.currentTarget); setProfileOpen(false) }}
            onHistory={() => { setProfileOpen(false); setHistoryOpen(true) }}
            onBackup={(event) => {
              setProfileOpen(false)
              if (member?.user?.plan === 'guest') {
                setMemberDialog({
                  mode: 'register',
                  reason: '注册正式账号后，可使用按账号隔离的云端备份与跨设备迁移，并保留游客期间导入的视频。',
                  entranceOrigin: captureWindowOrigin(event.currentTarget),
                })
                return
              }
              openBackup()
            }}
            onRegister={(event) => {
              setMemberDialog({
                mode: 'register',
                reason: '注册后，游客期间导入的视频会一起保留。',
                entranceOrigin: captureWindowOrigin(event.currentTarget),
              })
              setProfileOpen(false)
            }}
            onSignOut={() => {
              if (unsavedNote.current && !window.confirm('当前笔记有未保存的修改，仍要退出登录吗？')) return
              signOut().finally(() => switchMember(studyView))
            }} />
        </Suspense>
      ) : null}
      {guideDialog ? (
        <Suspense fallback={null}>
          <GuideDialog entranceOrigin={guideDialog.entranceOrigin} signedIn={!publicDemo || Boolean(member?.user)} onClose={closeGuide}
            onStart={(event) => {
              if (publicDemo && !member?.user) setMemberDialog({
                mode: 'register',
                reason: '点「游客体验」马上试用，或注册一个账号。',
                entranceOrigin: captureWindowOrigin(event.currentTarget),
              })
              closeGuide()
            }} />
        </Suspense>
      ) : null}
      {docsDialog ? (
        <Suspense fallback={null}>
          <DocsDialog entranceOrigin={docsDialog.entranceOrigin} onClose={() => setDocsDialog(null)}
            onGuide={(event) => {
              setGuideDialog({ entranceOrigin: captureWindowOrigin(event.currentTarget) })
              setDocsDialog(null)
            }} />
        </Suspense>
      ) : null}
      {memberDialog ? (
        <Suspense fallback={null}>
          <MemberDialog mode={memberDialog.mode} reason={memberDialog.reason} entranceOrigin={memberDialog.entranceOrigin} oauth={member?.oauth || []}
            importing={memberDialog.importing} onDone={signedIn} onLeave={() => keepImportDraft(waitingImport || {})}
            onClose={() => { setWaitingImport(null); setStudyResume(null); setMemberDialog(null) }} />
        </Suspense>
      ) : null}
      <HistoryDrawer
        open={historyOpen}
        sessions={sessions}
        folders={sessionFolders}
        error={sessionsError}
        currentId={conversationId}
        onOpen={openSession}
        onDelete={removeSession}
        onMoveSession={handleMoveSession}
        onClose={() => setHistoryOpen(false)}
      />
    </div>
    {library && (libraryOpened || studyView === 'library') ? (
      <Suspense fallback={null}>
        <LibraryWorkspace key={library.scope || 'local'} api={library} tools={topTools} unsavedRef={unsavedNote} target={studyTarget} active={studyView === 'library'}
          video={video} sessions={sessions} onOpen={openNote} onBackup={openBackup} onPractice={preparePractice}
          onAsk={({ jobId, time }) => {
            setStudyView(null)
            void openSession(jobId, time, false, { direct: true, askClip: true })
          }} />
      </Suspense>
    ) : null}
    {showKnowledge && <Suspense fallback={null}>
      <KnowledgeWorkspace key={library.scope || 'local'} api={library} tools={topTools} sessions={sessions} onOpenNote={openNote}
        onNavigateStudy={(targetView) => targetView === 'quiz'
          ? navigateWorkspace('practice', { target: { view: 'practice', openQuiz: true, nonce: crypto.randomUUID() } })
          : targetView === 'practice'
            ? navigateWorkspace('practice', { target: { view: 'practice', openChat: true, nonce: crypto.randomUUID() } })
            : navigateWorkspace(targetView)}
        onPractice={async (documents, title, signal) => {
          const { collectMaterials } = await import('./library/materials.mjs')
          const note = await collectMaterials(library, documents, { name: title, signal })
          signal.throwIfAborted()
          preparePractice(note)
        }}
        onOpenBank={(setId, questionId, mistake) => setId
          ? openPractice({ setId, questionId, action: mistake ? 'mistake' : 'question' })
          : navigateWorkspace('knowledge', { target: { view: 'knowledge', legacyKnowledge: true, nonce: crypto.randomUUID() } })} />
    </Suspense>}
    {pendingNote && pendingNote.library === library && <Suspense fallback={null}>
      <MaterialPreview note={pendingNote.note} onCancel={() => setPendingNote(null)}
        onAccept={() => { openPractice(pendingNote.note); setPendingNote(null) }} />
    </Suspense>}
    {studyMounted ? (
      <Suspense fallback={null}>
        <StudyWorkspace key={member ? JSON.stringify([member.studyScope, member.user?.name, Boolean(member.user)]) : healthStatus}
          view={showKnowledge ? 'home' : workspaceView} studyTarget={studyTarget} sessions={sessions} conversationId={studyConversation?.conversationId}
          sourceId={studyConversation?.sourceId} theme={theme} publicDemo={publicDemo} onStartVideo={start} tools={topTools}
          healthStatus={healthStatus} studyScope={member?.studyScope} signedIn={Boolean(member?.user)}
          onSignIn={(control, next = null) => {
            setStudyResume(next)
            setMemberDialog({
              mode: 'login',
              // Somebody who has just chosen a first file has no banks to save.
              reason: next?.banks === false ? '' : STUDY_LOGIN_HINT,
              entranceOrigin: captureWindowOrigin(control),
              importing: next?.name && { lead: next.file || next.files ? '已选好' : '已记下', name: next.name, then: '登录后自动继续' },
            })
          }}
          resume={studyResume} onResumed={() => setStudyResume(null)}
          quizOpenerRef={quizOpenerRef} onQuizOpenerReady={flushPendingQuiz}
          onBackupBank={openBackup}
          onValidateNote={async note => (await import('./library/materials.mjs')).validateMaterials(library, note)}
          onOpenNote={openNote}
          onOpenPractice={() => navigateWorkspace('practice')}
          onNavigateStudy={(targetView, options) => targetView === 'quiz'
            ? navigateWorkspace('practice', { target: { view: 'practice', openQuiz: true, nonce: crypto.randomUUID() } })
            : options?.embeddedKnowledge
              ? navigateWorkspace('knowledge', { target: { view: 'knowledge', legacyKnowledge: true, nonce: crypto.randomUUID() } })
              : navigateWorkspace(targetView)}
          onOpenSettings={(tab, control) => openSettings(tab || 'model', null, control)}
          settingsVersion={settingsVersion} />
      </Suspense>
    ) : null}
    {settingsTab ? (
      <Suspense fallback={null}>
        <SettingsPage
          tab={settingsTab} onBackup={openBackup}
          onTabChange={changeSettingsTab}
          accountFocus={settingsFocus}
          entranceOrigin={settingsEntranceOrigin}
          onClose={closeSettings}
          publicDemo={publicDemo}
          onModelChange={setVisionEnabled}
          onSettingsSaved={(recipeEnabled) => {
            if (recipeEnabled != null) setRecipeService(recipeEnabled === '1')
            setSettingsVersion((v) => v + 1)
          }}
          themeChoice={themeChoice}
          onCycleTheme={cycleTheme}
          studyNavEnabled={studyNavEnabled}
          onToggleStudyNav={toggleStudyNav}
          onOpenDocs={(origin) => setDocsDialog({ entranceOrigin: origin })}
        />
      </Suspense>
    ) : null}
    {backup && backup.scope === member?.studyScope && <Suspense fallback={null}>
      <SyncDialog initial={backup.file} publicDemo={publicDemo} scope={member?.studyScope}
        onClose={() => setBackup(null)}
        onSignIn={() => {
          setBackup(null)
          setMemberDialog({
            mode: 'login',
            reason: '登录或注册正式账号后，即可使用按账号隔离的云端备份与迁移。',
          })
        }}
        onImport={importBank => {
          setBackup(null)
          if (settingsTab) closeSettings()
          navigateWorkspace('practice', { target: { view: 'practice', importBank, studyScope: member?.studyScope, nonce: crypto.randomUUID() } })
        }} />
    </Suspense>}
    {paletteOpen ? (
      <Suspense fallback={null}>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          sessions={sessions}
          folders={sessionFolders}
          chapters={chaptersData?.status === 'done' ? chaptersData.chapters : []}
          activeSessionId={conversationId}
          themeChoice={themeChoice}
          publicDemo={publicDemo || healthStatus !== 'ready'}
          studyNavEnabled={studyNavEnabled}
          destinations={paletteDestinations}
          onSelect={handlePaletteSelect}
        />
      </Suspense>
    ) : null}
    {envSetupOpen && !publicDemo ? (
      <Suspense fallback={null}>
        <EnvironmentSetupDialog
          open={envSetupOpen}
          onOpenSettings={() => openSettings('env')}
          onOpenModelSettings={() => openSettings('model')}
          onClose={() => {
            setEnvSetupOpen(false)
            try { sessionStorage.setItem('frameseek.envSetupDismissed', '1') } catch { /* ignore */ }
          }}
        />
      </Suspense>
    ) : null}
    </div>
  )
}
