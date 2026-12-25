import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import gsap from 'gsap'
import MessageBubble from '../components/MessageBubble'
import SourcePicker, { LinkedTask } from '../components/SourcePicker'
import useChatSources from '../hooks/useChatSources'
import ImportActivity from '../components/ImportActivity'
import { hasSourceIssue, VIDEO_IMPORT_OVERVIEW, videoImportOverview } from '../lib/importProgress'
import Composer from '../components/Composer'
import { loadSwitches } from '../lib/composerSwitches'
import { peekTimeline } from '../components/TimelineTray'
import ChaptersPanel from '../components/ChaptersPanel'
import StepsTab from '../components/bench/StepsTab'
import { Icon, IconArrowDown, IconArrowRight } from '../components/Icons'
import { useAgentChat } from '../api/useAgentChat'
import { useConversationSelection } from '../api/useConversationSelection'
import TurnNavigation from '../components/TurnNavigation'
import { completeQuestion, fetchSuggestions, uploadAttachment } from '../api/client'
import AnimatedContent from '../components/react-bits/AnimatedContent'
import { extractLinks, MAX_IMPORT_LINKS } from '../lib/links'
import { WORKSPACE_CONTENT } from '../config/workspace'
import { prefersReducedMotion } from '../lib/motion'
import { screenStep, speechStep } from './AnalyzeHud'
import Avatar from '../components/Avatar'
import { collectCited, collectExtras } from '../lib/extraFrames'
import { EXPRESSION_COMMAND, QUIZ_COMMAND, quizCommandInput, quizQuestionCount } from '../lib/commands'
import { chatTask, expressionGoal, videoOnly } from '../lib/taskIntent'
import { MODEL_HINT, needsVehicleModel, requestScope } from '../lib/requestScope'
import { retryTasks } from '../lib/retryTasks'
import { investigationFollowUp } from '../lib/investigationFollowUp'
import { clipIntent, cueLabel, cueRanges, expressionFollowUp, followUp, queryRange, selectClip, timesIn, turnEvidence } from '../lib/clipIntent'
import { useEvidence } from '../lib/evidence'
import ClipStudio from '../components/ClipStudio'
import ClipRequest from '../components/ClipRequest'
import ScreenshotResults from '../components/ScreenshotResults'
import Monitor from '../components/Monitor'
import { useMedia } from '../lib/useMobileViewport'
import Workbench, { workbenchOverlayQuery } from '../components/Workbench'
import TranscriptPanel from '../components/TranscriptPanel'
import NotesTab from '../components/bench/NotesTab'
import '../styles/markdown.css'
import '../styles/chat-stage.css'
import '../styles/desktop-conversation.css'

const SourcePlayer = React.lazy(() => import('../components/SourcePlayer'))
const allSourcesQuestion = (text) => /(?:每[个部条支]|所有|全部|这[些几]).{0,6}(?:来源|视频|教程)|each video|all (?:the )?videos/i.test(text)

const STICK_THRESHOLD = 48 // px from bottom that still counts as "following"
// Pointing at a time in an answer shows that moment over the timeline strip (another video's times don't).
const peekMoment = (event) => {
  if (event.pointerType !== 'mouse') return
  const chip = event.target.closest?.('[data-at]')
  peekTimeline(chip && !chip.closest('[data-elsewhere]') ? Number(chip.dataset.at) : null)
}
// 114.25 → "01:54.3" (the agent reads tenths; whole seconds stay "01:54")
const fineClock = (t) => {
  const tenths = Math.round(t * 10)
  const m = Math.floor(tenths / 600)
  const s = (tenths - m * 600) / 10
  return `${String(m).padStart(2, '0')}:${s % 1 ? s.toFixed(1).padStart(4, '0') : String(s).padStart(2, '0')}`
}

// onPickFrames: open the timeline so frames can be picked as attachments.
// onExtras: receives the frames replayed or looked at closer in this conversation, for the timeline;
// onCited the times the answers point at; onBusy whether an answer (or a replay) is in progress.
// replayRequest { start, end, key, jobId }: a stretch framed on the timeline to replay now, without the model.
// clip { start, end }: a stretch framed on the timeline to ask about; the question asks to replay it first.
// time: the moment of the timeline, moved with onScrub; playable: the original video can still be watched.
export default function ChatStage({
  active, video, frames, duration = null, onSeek = null, coverage = null, transcript = null, screentext = null,
  chapters = null, pictures = false, visionEnabled = true, activeChapter = null, onChapterSelect = null,
  onChapterHover = null, initialMessages, importActivity = null, notice = '', onRetryImport,
  onShowAccounts, publicDemo = false, selected, onClearSelection, onRemoveFrame, onPickFrames, onExtras = null, onCited = null,
  onBusy = null, replayRequest = null, clip = null, onClearClip = null, framesPanel = null, onOpenSession = null,
  desktopLayout = false, directorySlot = null, timelineTray = null, workbenchOpen = false, onWorkbenchOpenChange = null,
  workbenchEvidence = null, originalOpen = false, onCloseOriginal = null, onWorkbenchBusyChange = null, agentSessions, conversationKey,
  time = 0, onScrub = null, onToggleFrame = null, playable = false,
  onImportLinks = null, onUploadVideo = null, onQueueInitialTask, onFinishLinkedTask, onInitialQuestionSent, onOpenStudyQuiz = null,
  library = null, onOpenLibraryNote = null, picturePanel = null, pictureFocusKey = null,
}) {
  const desktop = desktopLayout
  const sources = importActivity?.sources
  const { messages, send, resumeAnswer, stop, running, stopping, replay, cancelReplay, studio, chooseClip, expressions, localReply, updateLocal, updateOverview } = useAgentChat({
    agentSessions, conversationKey, videoId: video?.videoId, frames, coverage, video, initialMessages, sources,
  })
  const navigation = useChatSources({ active, running, jobId: video?.jobId, onOpenSession, onImportLinks })
  const preparing = Boolean(navigation.opening || importActivity?.attachmentsPending || (sources && (
    !video?.jobId || sources.some(({ appended, status }) => !appended && ['resolving', 'uploading'].includes(status))
  )))
  // The workbench sidebar: open or not and which tab, remembered across visits.
  const [bench, setBench] = useState(() => {
    try {
      const saved = localStorage.getItem('bench.open') // never chosen: open on a wide screen, where it fits beside the chat
      return { open: saved === null ? window.innerWidth >= 1280 : saved === '1', tab: pictures ? 'pictures' : localStorage.getItem('bench.tab') || 'chapters' }
    } catch {
      return { open: false, tab: 'chapters' }
    }
  })
  const controlledBench = typeof onWorkbenchOpenChange === 'function'
  const benchIsOpen = controlledBench ? workbenchOpen : bench.open
  const setBenchOpen = useCallback((open) => {
    if (controlledBench) onWorkbenchOpenChange(open)
    else setBench((b) => b.open === open ? b : { ...b, open })
  }, [controlledBench, onWorkbenchOpenChange])
  const setBenchTab = useCallback((tab) => {
    setBench((b) => b.tab === tab ? b : { ...b, tab })
    setBenchOpen(true)
  }, [setBenchOpen])
  const seekKey = framesPanel?.props.seek?.key
  useEffect(() => { if (seekKey) setBenchTab('frames') }, [seekKey, setBenchTab])
  useEffect(() => { if (pictureFocusKey && pictures) setBenchTab('pictures') }, [pictureFocusKey, pictures, setBenchTab])
  useEffect(() => {
    try {
      if (!desktop) localStorage.setItem('bench.open', bench.open ? '1' : '0')
      if (!pictures) localStorage.setItem('bench.tab', bench.tab)
    } catch {
      // private mode: the sidebar still works for this visit
    }
  }, [bench, desktop, pictures])
  const jobId = video?.jobId
  const retries = useMemo(() => running ? new Map() : retryTasks(messages, conversationKey, sources, pictures),
    [running, messages, conversationKey, sources, pictures])
  const lastAction = useRef(null)
  const [pickedMatch, setPickedMatch] = useState(null)
  useEffect(() => { setPickedMatch(null) }, [jobId, conversationKey])
  const picked = pickedMatch && pickedMatch.jobId === jobId && (pickedMatch.last === messages.at(-1)?.id
    || pickedMatch.replaying && messages.at(-1)?.manual === 'replay') ? pickedMatch : null
  const [pendingRetry, setPendingRetry] = useState(null)
  const sourceRequest = importActivity?.pendingTasks?.find(task => task.initial)
  const linkedTasks = importActivity?.pendingTasks?.filter(task => !task.initial)
  const evidence = useEvidence()
  const [expressionId, setExpressionId] = useState(null)
  useEffect(() => {
    if (expressionId && !evidence.pending && evidence.state !== 'original') {
      updateLocal(expressionId, { observation: { status: 'restricted' } })
    }
  }, [expressionId, evidence.pending, evidence.state, updateLocal])
  const activeClipId = messages.find(m => m.id === expressionId && m.source?.id === jobId)?.forClip
  const activeClip = activeClipId && messages.find(m => m.id === activeClipId && m.prompt && m.jobId === jobId)
  const rememberCues = useCallback(({ cues, ...observation }) => {
    if (!expressionId) return
    updateLocal(expressionId, { cues, observation })
    if (!activeClip || observation.status !== 'ended') return
    const plan = selectClip(activeClip.request, { duration, format: activeClip.format, cues, observation,
      eventLabel: activeClip.prompt?.eventLabel })
    if (plan.range && !plan.blank) {
      chooseClip(activeClip, plan.range)
      setExpressionId(null)
    } else {
      updateLocal(activeClip.id, { prompt: plan })
    }
  }, [expressionId, updateLocal, activeClip, chooseClip, duration])
  useEffect(() => { setExpressionId(null) }, [jobId])
  useEffect(() => { if (originalOpen || !active) setExpressionId(null) }, [originalOpen, active])
  const playExpression = id => {
    onCloseOriginal?.()
    setExpressionId(id)
  }
  const rootSource = sources?.find((source) => source.id === conversationKey)
  const primaryMessages = useMemo(() => messages.filter((message) =>
    message.command !== EXPRESSION_COMMAND && message.manual !== 'expression'
    && (!jobId || message.role === 'user' || (message.source?.id || conversationKey) === jobId)),
  [messages, jobId, conversationKey])
  const extras = useMemo(() => collectExtras(primaryMessages), [primaryMessages])
  const extrasKey = extras.map((g) => `${g.id}:${g.frames.length}`).join('|')
  useEffect(() => {
    onExtras?.(extras)
    // only when a group arrives or grows, not on every streamed token
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extrasKey, jobId])
  const cited = useMemo(() => collectCited(primaryMessages, duration), [primaryMessages, duration])
  const citedKey = cited.map((c) => `${c.time}:${c.n}`).join('|')
  useEffect(() => {
    onCited?.(cited)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [citedKey, jobId])
  useEffect(() => { onBusy?.(running) }, [running, onBusy])

  // Questions written for this very video (backend modules/composer/suggest.py), once its speech and on-screen
  // text are read; until then, and if they can't be made, the general ones.
  const [tailored, setTailored] = useState([])
  const conversationSelection = useConversationSelection(jobId ? conversationKey : null, primaryMessages)
  const fresh = !messages.some((message) => message.role === 'user' && message.text !== VIDEO_IMPORT_OVERVIEW)
  useEffect(() => {
    if (!jobId || !fresh) return undefined
    let stopped = false
    let timer = null
    const ctl = new AbortController()
    const poll = async (tries) => {
      try {
        const r = await fetchSuggestions(jobId, { signal: ctl.signal })
        if (stopped) return
        if (r.status === 'done') {
          setTailored(r.questions.map((q) => ({ title: q.label, description: q.hint || '为这个视频推荐', question: q.question, tailored: true })))
          return
        }
        if (r.status === 'failed') return
      } catch {
        if (stopped) return
      }
      if (tries > 0) timer = setTimeout(() => poll(tries - 1), 4000)
    }
    poll(60) // about four minutes: long videos read their text for a while
    return () => { stopped = true; clearTimeout(timer); ctl.abort() }
  }, [jobId, fresh])
  // A replay framed before this chat opened belongs to another video (or an earlier visit): ignore it.
  const openedAt = useRef(Date.now())
  useEffect(() => {
    if (!replayRequest || replayRequest.jobId !== jobId || running || replayRequest.key < openedAt.current) return
    followRef.current = true
    setFollowing(true)
    navigationLockRef.current = false
    replay(replayRequest.start, replayRequest.end)
    // only a new request replays, not a re-render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replayRequest?.key])
  const [draft, setDraft] = useState('')
  const [importError, setImportError] = useState('')
  const [command, setCommand] = useState(null)
  const [following, setFollowing] = useState(true)
  const scrollRef = useRef(null)
  const followRef = useRef(true)
  const pinnedCard = useRef(null)
  const openedOverview = useRef(null)
  const jumpRef = useRef(null)
  const chatRef = useRef(null)
  const messageRefs = useRef(new Map())
  const navigationLockRef = useRef(false)
  const targetTimerRef = useRef(0)
  const [compactDirectory, setCompactDirectory] = useState(true)
  const [activeTurnKey, setActiveTurnKey] = useState(null)
  const latestTurns = useRef(conversationSelection.turns)
  latestTurns.current = conversationSelection.turns
  const turnIdentity = conversationSelection.turns.map((turn) => `${turn.key}:${turn.anchorId}`).join('|')

  useLayoutEffect(() => {
    if (desktop) return undefined
    const chat = chatRef.current
    if (!chat) return undefined
    const measure = () => setCompactDirectory(chat.clientWidth < 680)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(chat)
    return () => observer.disconnect()
  }, [desktop])

  // Mobile phones scroll the top-level document (so browser address/bottom bars collapse naturally);
  // wider screens scroll the inner .chat__scroll pane. Detect from computed overflowY so JS and CSS always match.
  const isDocScroll = (el) => Boolean(el && getComputedStyle(el).overflowY === 'visible')
  const scrollMetrics = (el) => {
    if (isDocScroll(el)) {
      const root = document.documentElement
      return {
        top: window.scrollY ?? root.scrollTop,
        height: root.scrollHeight,
        viewport: window.innerHeight,
        anchorTop: 92,
      }
    }
    return {
      top: el.scrollTop,
      height: el.scrollHeight,
      viewport: el.clientHeight,
      anchorTop: el.getBoundingClientRect().top + 48,
    }
  }

  const latest = messages.at(-1)
  const overviewId = latest?.overview?.id
  const atCardTop = top => pinnedCard.current != null && Math.abs(top - pinnedCard.current.top) < 2
  const followLatest = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll || !latest || !active || !followRef.current) return
    // Reveal the version and coverage once. Revisions must respect a reader who scrolled to the end.
    if (overviewId && openedOverview.current === overviewId) return
    // Tall result cards should open at the first useful item, not the footer.
    const card = messageRefs.current.get(latest.id)?.querySelector('.overview-history, .investigation, .shot-results, .source-player[data-expression], .clip-studio, .clip-request, .video-quiz')
    const m = scrollMetrics(scroll)
    // Import progress can resize the thread before the scroll handler runs. Never
    // pull an open editor back to its header after the reader moved to a control.
    if (card?.classList.contains('clip-studio') && pinnedCard.current?.node === card && !atCardTop(m.top)) return
    const offset = isDocScroll(scroll) ? 92 : scroll.getBoundingClientRect().top + 12
    const top = card ? Math.min(m.height - m.viewport, card.getBoundingClientRect().top - offset + m.top) : m.height
    if (isDocScroll(scroll)) window.scrollTo({ top, behavior: 'auto' })
    else scroll.scrollTop = top
    pinnedCard.current = card ? { node: card, top: scrollMetrics(scroll).top } : null
    openedOverview.current = card ? overviewId : null
  }, [latest?.id, overviewId, active])

  // Read the actual visible question, including after images or tool panels change height.
  // Token updates don't reattach observers or cache increasingly stale absolute positions.
  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return undefined
    let frame = 0
    let resized = false
    // The mobile rail returns after the composer's blur grace period. It adds
    // space below the thread without resizing the thread itself.
    const rail = scroll.closest('.workspace-shell')?.querySelector('.workspace-rail')
    let railHeight = rail?.offsetHeight
    let restoredHeight = 0
    const update = () => {
      frame = 0
      if (resized) {
        resized = false
        followLatest()
      }
      let m = scrollMetrics(scroll)
      if (restoredHeight) {
        // Only carry a reader who was at the very end before the rail appeared.
        if (active && followRef.current && isDocScroll(scroll) &&
            Math.abs(m.height - m.viewport - m.top - restoredHeight) < 2) {
          window.scrollTo({ top: m.height, behavior: 'instant' })
          m = scrollMetrics(scroll)
        }
        restoredHeight = 0
      }
      const near = m.height - m.top - m.viewport < STICK_THRESHOLD || atCardTop(m.top)
      if (isDocScroll(scroll)) {
        followRef.current = near && !navigationLockRef.current
        setFollowing(followRef.current)
      }
      const turns = latestTurns.current
      if (!turns.length) return
      let current = turns[0].key
      for (const turn of turns) {
        const node = messageRefs.current.get(turn.anchorId)
        if (node && node.getBoundingClientRect().top <= m.anchorTop) current = turn.key
        else break
      }
      if (followRef.current && near) current = turns.at(-1).key
      setActiveTurnKey((old) => old === current ? old : current)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    scroll.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('scroll', schedule, { passive: true })
    const observer = new ResizeObserver(entries => {
      for (const { target } of entries) {
        if (target === rail) {
          const height = rail.offsetHeight
          restoredHeight = railHeight === 0 ? height : 0
          railHeight = height
        } else resized = true
      }
      schedule()
    })
    if (rail) observer.observe(rail)
    observer.observe(scroll)
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild)
    schedule()
    return () => {
      scroll.removeEventListener('scroll', schedule)
      window.removeEventListener('scroll', schedule)
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [turnIdentity, active, desktop, followLatest])
  useEffect(() => () => clearTimeout(targetTimerRef.current), [])

  const jumpToTurn = useCallback((key) => {
    const turn = latestTurns.current.find((item) => item.key === key)
    const node = turn && messageRefs.current.get(turn.anchorId)
    const scroll = scrollRef.current
    if (!node || !scroll) return
    navigationLockRef.current = true
    followRef.current = false
    setFollowing(false)
    setActiveTurnKey(key)
    if (isDocScroll(scroll)) {
      const top = Math.max(0, node.getBoundingClientRect().top + window.scrollY - 96)
      const far = Math.abs(top - window.scrollY) > window.innerHeight * 2
      window.scrollTo({ top, behavior: prefersReducedMotion() || far ? 'auto' : 'smooth' })
    } else {
      const top = Math.max(0, node.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 8)
      const far = Math.abs(top - scroll.scrollTop) > scroll.clientHeight * 2
      scroll.scrollTo({ top, behavior: prefersReducedMotion() || far ? 'auto' : 'smooth' })
    }
    node.focus({ preventScroll: true })
    messageRefs.current.forEach((element) => element.removeAttribute('data-turn-target'))
    node.setAttribute('data-turn-target', '')
    clearTimeout(targetTimerRef.current)
    targetTimerRef.current = setTimeout(() => node.removeAttribute('data-turn-target'), 900)
  }, [])

  // Sticky-bottom: follow the stream unless the user scrolled up; then offer a way back.
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const m = scrollMetrics(el)
    const near = m.height - m.top - m.viewport < STICK_THRESHOLD || atCardTop(m.top)
    followRef.current = near && !navigationLockRef.current
    setFollowing(followRef.current)
  }
  useLayoutEffect(() => {
    followLatest()
  }, [messages, active, benchIsOpen, sources?.length, followLatest])
  useLayoutEffect(() => {
    if (!following && jumpRef.current && !prefersReducedMotion()) {
      gsap.fromTo(jumpRef.current, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.2, ease: 'power2.out' })
    }
  }, [following])
  const jumpToEnd = () => {
    const el = scrollRef.current
    navigationLockRef.current = false
    followRef.current = true
    setFollowing(true)
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
    if (isDocScroll(el)) window.scrollTo({ top: document.documentElement.scrollHeight, behavior })
    else el.scrollTo({ top: el.scrollHeight, behavior })
  }

  // Once source IDs resolve, start the requested question or the link's default overview.
  const hasTask = Boolean(importActivity?.task || importActivity?.command)
  const seeded = useRef(null)
  useEffect(() => {
    if (!active || !video?.videoId || preparing || running) return
    if (messages.length || importActivity?.submitted || importActivity?.pendingTasks?.length || seeded.current === conversationKey) return
    const task = hasTask ? importActivity.task || '' : video.task
    const currentSwitches = loadSwitches()
    const initialImages = importActivity?.initialAttachments || []
    const initial = hasTask || (task && video.autoAsk) ? {
      question: task, options: { ...currentSwitches, images: initialImages, command: importActivity?.command, skipMatch: importActivity?.skipMatch,
        sourceIds: sources?.map((source) => source.id).filter(Boolean) },
    } : !task && importActivity?.autoWatch ? videoImportOverview(sources, currentSwitches) : null
    if (initial) {
      const planned = chatTask(task, importActivity?.command, { pictures, screenshots: initialImages.length, skipMatch: importActivity?.skipMatch })
      if (initialImages.length && evidence.pending) return
      if (hasTask && (planned.investigation || videoOnly(planned.command) || planned.lookup) && initial.options.sourceIds?.length > 1) {
        seeded.current = conversationKey
        onQueueInitialTask({
          id: 'first', initial: true, linked: true, input: task,
          command: planned.investigation ? '自主规划' : planned.command || '截图定位',
          options: { ...initial.options, imported: true },
          keys: sources.filter(source => source.id && source.kind !== 'images').map(source => source.key || source.id),
        })
        return
      }
      if (ask(initial.question, { ...initial.options, imported: true, overview: !hasTask && !task })) {
        seeded.current = conversationKey
        onInitialQuestionSent?.()
      }
    } else if (task) {
      seeded.current = conversationKey
      setDraft(task)
    }
    // Wait only for a change in readiness or the queued question, never each streamed token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, video?.videoId, video?.task, conversationKey, preparing, running, messages.length,
    importActivity?.task, importActivity?.command, importActivity?.autoWatch, importActivity?.submitted,
    importActivity?.attachmentsPending, evidence.pending])

  // Suggested questions as pills above the input: the ones written for this video, else general ones,
  // less those already asked. They also seed the grey Tab completion, with the questions asked before.
  const asked = messages.filter((m) => m.role === 'user').map((m) => m.text)
  const suggestions = (tailored.length ? tailored : pictures ? WORKSPACE_CONTENT.pictureSuggestions : WORKSPACE_CONTENT.suggestions)
    .filter((s) => !asked.includes(s.question))
  const hints = [...suggestions.map((s) => s.question), ...asked]

  const canGenerateQuiz = Boolean(onOpenStudyQuiz && jobId && !pictures)
  const ask = (input, switches = {}, previous = null) => {
    const turnClip = previous ? null : clip
    const turnFrames = !previous ? selected : switches.frameIndices?.length
      ? switches.frameIndices.map(i => frames.find(f => f.index === i)).filter(Boolean) : previous.attachments || []
    const { command: chosenCommand, question, inferred, links, content, error, investigation, lookup } = switches.overview
      ? { command: null, question: input, inferred: false, links: [] }
      : chatTask(input, switches.command, {
          pictures, screenshots: switches.images?.length, skipMatch: switches.skipMatch,
          canImport: onImportLinks && !previous && !switches.imported,
          selection: Boolean(turnClip || turnFrames.length),
        })
    if (error) {
      setImportError(error)
      return false
    }
    if (requestScope(question).deviceOnly && (chosenCommand !== EXPRESSION_COMMAND || links.length)) {
      setImportError('仅本机处理，未发送问题。可在已导入的原片上使用本机表情分析。')
      return false
    }
    if (needsVehicleModel(question) && !switches.skipMatch && !videoOnly(chosenCommand)) {
      setImportError(MODEL_HINT)
      return false
    }
    const action = [jobId, previous?.id, switches.imported, chosenCommand, input].join('|')
    if (lastAction.current?.key === action && performance.now() - lastAction.current.time < 400) return false
    const accepted = () => {
      lastAction.current = { key: action, time: performance.now() }
      if (!previous) {
        setCommand(null)
        setDraft('')
        if (!links.length) {
          onClearSelection()
          onClearClip?.()
        }
      }
      return true
    }
    if (chosenCommand === EXPRESSION_COMMAND && !links.length) {
      if (preparing) return false
      const selection = queryRange(question, turnClip, duration)
      const goal = expressionGoal(question, selection.range)
      const time = goal === 'watch' && !selection.range ? turnFrames.at(-1)?.time ?? 0 : selection.start
      let problem = ''
      if (pictures || !jobId) problem = '表情分析需要视频，请打开视频对话。'
      else if (switches.images?.length) problem = '表情分析使用当前视频，请先移除截图。'
      else if (extractLinks(input).length) problem = '表情分析使用当前视频，无需再贴链接。请先切换到要分析的视频。'
      else if (selection.error) problem = selection.error
      else if (duration && time >= duration) problem = '起点超出视频时长，请换一个时间。'
      if (problem) {
        setImportError(problem)
        return false
      }
      navigationLockRef.current = false
      followRef.current = true
      setFollowing(true)
      setImportError('')
      if (goal === 'boundary' || (goal !== 'watch' && /皱眉|哭/.test(question))) {
        localReply(question, { text: goal === 'boundary'
          ? '仅凭表情无法判断真实情绪。多人同框或人物切换时也无法确认是谁。可以问「他第一次笑是在哪一秒」，回看画面里的表情线索。'
          : '目前无法可靠识别' + question.match(/皱眉|哭/)[0] + '。可以查找微笑、惊讶等可见表情，或指定时间回看原片。' })
        return accepted()
      }
      playExpression(expressions(question, { time, inferred, goal, scanRange: selection.range }))
      return accepted()
    }
    if ((!question && !turnClip && !chosenCommand && !links.length) || !video?.videoId || preparing || (running && !links.length)) return false
    setImportError('')
    if (pictures && !links.length && videoOnly(chosenCommand)) {
      setImportError(chosenCommand + '需要视频，请打开视频对话。')
      return false
    }
    if (chosenCommand === QUIZ_COMMAND) {
      const count = quizQuestionCount(question)
      let problem = ''
      if (!canGenerateQuiz) problem = '请在本机打开已导入的视频对话后使用 /出题。'
      else if ((!links.length && (turnFrames.length || turnClip)) || switches.images?.length) problem = '出题使用当前整段视频。请移除已选帧、截图或慢放区间后发送。'
      else if (!Number.isInteger(count) || count < 1 || count > 30) problem = '每轮可以生成 1 至 30 道题。'
      if (problem) {
        setImportError(problem)
        return false
      }
    }
    if (links.length) {
      if (links.length > MAX_IMPORT_LINKS) {
        setImportError(`一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接`)
        return false
      }
      if (chosenCommand === EXPRESSION_COMMAND && links.length === 1 && sources?.some(s => s.id === jobId && s.url === links[0])) {
        setImportError('表情分析使用当前视频，无需再贴链接。')
        return false
      }
      const linkedTask = investigation || videoOnly(chosenCommand) || lookup ? {
        id: 'linked-' + performance.now(), input: content, command: investigation ? '自主规划' : lookup ? '截图定位' : chosenCommand,
        options: { ...switches, imported: true }, linked: true,
      } : null
      // A time range or selected frame belongs to the current video. Keep it here, and
      // only forward deliberately attached screenshots to this new batch.
      const options = { ...switches, keepSelection: Boolean(turnClip || turnFrames.length) }
      if (!navigation.append(links, content, options, linkedTask, (sourceId) => {
        if (linkedTask) setPendingRetry({ ...linkedTask, sourceId, from: jobId })
      })) return false
      return accepted()
    }
    navigationLockRef.current = false
    followRef.current = true
    setFollowing(true)
    const canRefer = jobId && !previous && !pictures && !turnClip && !turnFrames.length && !switches.images?.length && !switches.skipMatch
    const continuation = canRefer && !chosenCommand && !switches.overview && investigationFollowUp(question, latest, jobId, conversationKey)
    if (investigation || switches.investigation || continuation) {
      const images = continuation?.images || switches.images || []
      if (!jobId || pictures || turnFrames.length || images.length > 1) {
        setImportError('请打开一条视频，移除已选帧。可附一张要找的目标截图。')
        return false
      }
      const goal = { ...(switches.investigation || investigation || continuation.goal) }
      if (turnClip) {
        goal.start = Math.max(goal.start || 0, turnClip.start)
        goal.end = Math.min(goal.end ?? turnClip.end, turnClip.end)
        if (goal.start >= goal.end) {
          setImportError('问题指定的范围与已选片段没有重叠，请调整时间或清除选区。')
          return false
        }
      }
      if (duration && ((goal.start || 0) >= duration || goal.end > duration)) {
        setImportError('查找范围超出了当前视频时长，请重新选段。')
        return false
      }
      if (images.length && !evidence.screenshot_review) {
        setImportError(evidence.pending ? '正在检查截图定位能力，请稍后发送。' : '当前视频不支持截图定位，未发送。')
        return false
      }
      const review = images.length ? { ...(continuation?.review || switches.review), after: goal.start || 0, before: goal.end } : null
      if (!send(continuation?.question || question, [], { investigation: goal, images, review, web: false, papers: false,
        attachmentSourceId: jobId }, jobId)) return false
      return accepted()
    }
    // Only the current source's actual selections and observations can resolve references.
    const moreEvents = canRefer && !chosenCommand && expressionFollowUp(question, latest, jobId)
    if (moreEvents) {
      playExpression(expressions(question, moreEvents))
      return accepted()
    }
    const hasPick = canRefer && Boolean(picked)
    if (hasPick && (!chosenCommand || chosenCommand === '慢放') &&
      /^(?:请|帮我|把|刚才|这|那|个|段|一|再|的|画面|片段|候选|它|视频|车|辆)*(?:慢放|放慢|慢速回看)(?:点|一点|一下|看|看看|速度|吧|[。！!？?])*$/.test(question)) {
      setPickedMatch({ ...picked, replaying: true })
      replay(...picked.range, question)
      return accepted()
    }
    const later = canRefer && !chosenCommand && /(?:同款|这辆|这个|那辆|那个|相似).{0,6}(?:后来|之后|后面|后续|再).{0,10}(?:出现|看到|见到|找到)/.test(question)
    if (later && (!hasPick || !picked.lookup)) {
      localReply(question, { text: '请先点选当前视频里要对照的截图候选，再查后面的画面。' })
      return accepted()
    }
    const freshLookup = lookup && !turnFrames.length
    if ((freshLookup || switches.review) && evidence.pending) {
      setImportError('正在检查当前视频的截图定位能力，请稍后发送。')
      return false
    }
    if (later || switches.review || (freshLookup && evidence.screenshot_review)) {
      if (!evidence.screenshot_review) {
        setImportError('当前版本不支持截图补查，请先打开原视频。')
        return false
      }
      const review = later ? { region: picked.lookup.review.region, after: picked.range[1] } : { ...switches.review }
      if (!later && !switches.review) {
        const selection = queryRange(question, turnClip, duration)
        if (selection.error || (duration && selection.start >= duration)) {
          setImportError(selection.error || '截图定位的起点超出视频时长，请重新选段。')
          return false
        }
        if (selection.range?.[1] != null && (selection.start > 0 || selection.range[1] !== duration)) {
          review.after = selection.start
          review.before = selection.range[1]
        } else if (selection.start && /从|之后|以后|往后/.test(question)) review.after = selection.start
      }
      if ((review.before != null || review.exclude) && !evidence.screenshot_window) {
        setImportError('当前服务暂不支持按选区定位截图，未扩大查找范围。')
        return false
      }
      const images = later ? [picked.lookup.image] : switches.images
      if (!send(question, [], { images, review, web: false, papers: false, attachmentSourceId: jobId }, jobId)) return false
      return accepted()
    }
    if (switches.images?.length && !visionEnabled) {
      setImportError('仅文字模式可用一张截图定位出现时间。其他截图问答需要启用视觉模型。')
      return false
    }
    const context = canRefer ? turnEvidence(messages, jobId, conversationKey) : {}
    const follow = canRefer && !chosenCommand && followUp(question)
    if (follow) {
      const { candidates = [], range, format = 'gif', bounds } = context
      if (follow.index != null) {
        const found = candidates[follow.index]
        localReply(question, { range: found, confirmed: Boolean(found), references: candidates, index: follow.index, bounds, format,
          text: found ? '按当前视频已标记的片段排序。可以回看，或接着说「把这段做成动图」。'
            : '当前视频还没有这一段的标记。请先定位片段，或告诉我开始和结束时间。' })
      } else if (range) {
        const adjusted = { start: Math.max(bounds?.[0] ?? 0, range[0] - follow.before),
          end: Math.min(bounds?.[1] ?? Infinity, duration || Infinity, range[1] + follow.after) }
        const plan = selectClip('', { duration, format, clip: adjusted })
        studio(question, plan, format, { command: 'GIF', inferred: true, references: candidates, bounds })
      } else localReply(question, { text: '要延长哪一段？请先选一个片段或指定起止时间。', references: candidates })
      return accepted()
    }
    if (chosenCommand === 'GIF' && video?.jobId) {
      const format = clipIntent(question)?.format || (/mp4|有声|声音|视频/i.test(question) ? 'mp4' : 'gif')
      const { candidates, cues = [], range } = context
      const references = cueLabel(question) ? cueRanges(cues, question) : candidates
      const plan = selectClip(question, { duration, format, clip: turnClip, frames: turnFrames, cues, eventLabel: context.eventLabel,
        candidates: range && !/第/.test(question) ? [range] : references })
      const cardId = studio(question, plan, format, { command: chosenCommand, inferred,
        bounds: timesIn(question).length || plan.blank ? undefined : context.bounds,
        references: timesIn(question).length || !references?.length ? undefined : references })
      if (plan.searchFirst) {
        playExpression(expressions(question, { inferred: true, goal: 'first', eventLabel: plan.eventLabel, forClip: cardId }))
      } else if (plan.observe && /(?:分析|识别|观察|标记).{0,12}表情/.test(question)) {
        playExpression(expressions(question, { inferred: true, forClip: cardId }))
      }
      return accepted()
    }
    // A framed stretch: say so in the question, which makes the agent replay it before answering.
    const q = turnClip ? `慢放 ${fineClock(turnClip.start)} 到 ${fineClock(turnClip.end)}：${question || '这段发生了什么？'}` : question
    const sourceIds = videoOnly(chosenCommand) ? [jobId] : switches.sourceIds || (allSourcesQuestion(question)
      ? sources?.map((source) => source.id).filter(Boolean) : undefined)
    if (!send(q, turnFrames, { ...switches, ...(freshLookup ? { web: false, papers: false } : {}),
      command: chosenCommand, inferred: inferred || switches.inferred, sourceIds },
      previous?.sourceId || (turnClip ? jobId : null))) return false
    return accepted()
  }

  const retry = plan => {
    navigationLockRef.current = false
    followRef.current = true
    if (plan.linked && !importActivity?.pendingTasks?.some(task => task.id === plan.id)) return
    if (plan.sourceId && plan.sourceId !== video?.videoId) {
      if (!sources?.some(source => source.id === plan.sourceId) || !onOpenSession) {
        setImportError('找不到原来的素材，请先重新打开该视频。')
        return
      }
      const pending = { ...plan, from: jobId }
      setPendingRetry(pending)
      navigation.open(plan.sourceId).then(opened => {
        if (!opened) setPendingRetry(value => value === pending ? null : value)
      })
      return
    }
    const current = loadSwitches()
    const options = { ...plan.options, web: current.web && plan.options.web !== false,
      papers: current.papers && plan.options.papers !== false }
    if (!ask(plan.input, options, plan)) return
    if (plan.linked) onFinishLinkedTask(plan.id)
    if (plan.initial) onInitialQuestionSent?.()
  }
  useEffect(() => {
    if (!pendingRetry) return
    if (!active || (jobId !== pendingRetry.sourceId && jobId !== pendingRetry.from)) {
      setPendingRetry(null)
    } else if (jobId === pendingRetry.sourceId && !preparing && !running && !evidence.pending) {
      setPendingRetry(null)
      retry(pendingRetry)
    }
    // The original media must be active before dispatching a local player.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRetry, active, jobId, preparing, running, evidence.pending])

  const handleUploadVideos = (files, switches = {}) => {
    if (!onUploadVideo || !files?.length) return
    if (files.length > 5) {
      setImportError('一次最多解析 5 个视频，请移除多余文件')
      return
    }
    setImportError('')
    onUploadVideo(files, '', switches)
  }

  const quizDraft = command === QUIZ_COMMAND || (!command && quizCommandInput(draft) !== null)
  const sourceCount = sources?.filter((source) => source.id).length || 0
  const startObservation = (card, targetId = null) => {
    const key = 'observe-' + (targetId || card.id)
    if (lastAction.current?.key === key && performance.now() - lastAction.current.time < 400) return
    lastAction.current = { key, time: performance.now() }
    followRef.current = true
    navigationLockRef.current = false
    playExpression(expressions(card.request || '', { ...card, forClip: targetId || card.forClip }))
  }
  const finishClip = (card, range) => {
    if (messages.some(m => m.id === expressionId && m.forClip === card.id)) setExpressionId(null)
    chooseClip(card, range)
  }
  const scopeNote = quizDraft ? '出题范围：当前视频'
    : sourceCount > 1 && !clip && !selected.length ? (allSourcesQuestion(draft) ? `范围：${sourceCount} 个来源` : '范围：当前来源') : pictures
    ? `范围：${selected.length ? `已选 ${selected.length} 张` : '全部图片'}${screentext ? ` · 图片文字 ${screenStep(screentext).value || '等待'}` : ''}`
    : `范围：${clip ? `先慢放 ${fineClock(clip.start)}–${fineClock(clip.end)}` : selected.length ? `已选 ${selected.length} 帧` : '整段视频'}${transcript ? ` · 语音 ${speechStep(transcript).value || '等待'}` : ''}${screentext ? ` · 字幕 ${screenStep(screentext).value || '等待'}` : ''}`

  const chapterList = chapters?.status === 'done' ? chapters.chapters || [] : []
  const [busyTabs, setBusyTabs] = useState({}) // tabs with a job running: a pulsing dot on the tab and the handle
  const benchBusy = Boolean(chapters?.status === 'running' || busyTabs.steps || busyTabs.compare)
  useEffect(() => { onWorkbenchBusyChange?.(benchBusy) }, [benchBusy, onWorkbenchBusyChange])
  const [stepsToNotes, setStepsToNotes] = useState(0) // bumped by 导入笔记 on the steps tab: the notes tab starts a note from them
  const conversation = {
    ...conversationSelection,
    onJump: (key) => {
      jumpToTurn(key)
      if (window.matchMedia(workbenchOverlayQuery(desktop)).matches) setBenchOpen(false)
    },
    onReview: () => { conversationSelection.onSelectingChange(true); setBenchTab('notes') },
  }
  const panels = {
    pictures: picturePanel,
    // Phones: the frame grid lives here (the timeline is gone); a choice made in it closes the workbench.
    ...(framesPanel ? { frames: <React.Suspense fallback={null}>{React.cloneElement(framesPanel, { onClose: () => setBenchOpen(false) })}</React.Suspense> } : {}),
    monitor: <Monitor embedded jobId={jobId} frames={frames} duration={duration} time={time} cited={cited} chapters={chapterList}
      transcript={transcript} message={messages.at(-1)} selected={selected} playable={playable}
      onSeek={onScrub} onPlay={onSeek} onToggle={onToggleFrame} onChapterSelect={onChapterSelect} />,
    chapters: <ChaptersPanel data={chapters} onSeek={onSeek} embedded active={activeChapter}
      onSelect={onChapterSelect} onHover={onChapterHover} />,
    steps: <StepsTab key={jobId} video={video} time={time} onScrub={onScrub} onSeek={onSeek} onBusy={(b) => setBusyTabs((t) => ({ ...t, steps: b }))}
      onStuck={(s, kind) => {
        if (kind === 'content') { setDraft(`第 ${s.n} 步「${s.action}」这里我没看懂，能展开讲讲吗？`); return }
        setCommand('卡点'); setDraft(`我做到第 ${s.n} 步「${s.action}」卡住了，下一步该怎么做？（可以附上截图）`)
      }}
      onToNotes={() => { setStepsToNotes((n) => n + 1); setBenchTab('notes') }} />,
    transcript: <TranscriptPanel key={jobId} jobId={jobId} transcript={transcript} time={time} onSeek={onSeek} publicDemo={publicDemo}
      visible={benchIsOpen && bench.tab === 'transcript'} source={sources?.find((item) => item.id === jobId)} onRetry={onRetryImport} />,
    notes: <NotesTab video={video} messages={primaryMessages} conversation={conversation} stepsToNotes={stepsToNotes}
      library={library} onOpenLibraryNote={onOpenLibraryNote} />,
  }

  const activityCard = sources && (importActivity.showActivity || sources.length > 1 || sources.some((source) => source.status !== 'done' || hasSourceIssue(source))) ? (
    <ImportActivity sources={sources} primaryId={jobId} onOpen={navigation.open} publicDemo={publicDemo}
      onShowAccounts={onShowAccounts} onRetry={onRetryImport} />
  ) : null
  // The monitor now lives inside the workbench's「监看」tab so the right sidebar stays unified and predictable.
  const monitor = Boolean(benchIsOpen && bench.tab === 'monitor' && !pictures && video && frames.some((frame) => frame.src))
  const directory = <TurnNavigation conversation={conversation} activeKey={activeTurnKey} compact={desktop || compactDirectory} onJump={jumpToTurn} />

  return (
    <div className="chat-shell" data-desktop={desktop || undefined} data-monitor={monitor || undefined} data-running={running || undefined}>
    <div ref={chatRef} className="chat" data-turn-rail={!desktop && !compactDirectory && conversation.turns.length > 0 || undefined}>
      {!desktop ? directory : directorySlot ? createPortal(directory, directorySlot) : null}
      <div className="chat__reading">
      <div ref={scrollRef} className="chat__scroll" onScroll={onScroll}
        onWheel={() => { navigationLockRef.current = false }} onTouchStart={() => { navigationLockRef.current = false }}
        onKeyDown={(e) => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) navigationLockRef.current = false }}>
        <div className="chat__thread" onPointerOver={desktop ? peekMoment : undefined} onPointerLeave={desktop ? () => peekTimeline(null) : undefined}>
          {hasTask && !importActivity.submitted && !messages.length
            ? <MessageBubble message={{ role: 'user', text: importActivity.task, command: importActivity.command }} /> : null}
          {(!hasTask || !messages.length) ? activityCard : null}
          {sourceRequest && <div className="clip-request" role="group" aria-label="选择任务视频">
            <p>要对哪条视频执行「{sourceRequest.command}」？</p>
            <div className="clip-request__choices">
              {sources.filter(s => s.id && s.kind !== 'images' && sourceRequest.keys.includes(s.key || s.id)).map(s =>
                <button type="button" className="chip-btn" key={s.id} disabled={Boolean(pendingRetry)}
                  onClick={() => retry({ ...sourceRequest, sourceId: s.id })}>{s.title}</button>)}
              <button type="button" className="link-btn" onClick={() => {
                onFinishLinkedTask(sourceRequest.id)
                setPendingRetry(null)
                setDraft(sourceRequest.input)
                setCommand(sourceRequest.options.command || null)
                onInitialQuestionSent?.()
              }}>返回编辑</button>
            </div>
          </div>}
          {!messages.length && !hasTask && !sourceRequest && (!sources || sources.some(source => source.status === 'done')) ? (
            <AnimatedContent className="chat__empty" distance={12} duration={0.5}>
              {!desktop ? <div className="chat__agent">
                <Avatar role="assistant" animated />
                <span className="chat__agent-copy">
                  <strong>帧寻 Agent</strong>
                  <span>{pictures ? '图文理解与事实核验' : '视频理解与事实核验'}</span>
                </span>
              </div> : null}
              <h1 className="h1">{pictures ? '关于这组图片，你想知道什么？' : '关于这段视频，你想知道什么？'}</h1>
              {pictures ? (
                <p className="body-sm muted">点击「选图」查看图文，或指定要问的图片。</p>
              ) : (
                <div className="chat__starts" aria-label="可以从这里开始">
                  {[
                    ['ask', '直接提问', '在下面输入，回答会标出视频里的出处', 'chat', () => document.querySelector('.composer__input')?.focus()],
                    ['stuck', '卡住了，发截图', '附上你屏幕的截图，说出你在第几步、下一步点哪里', 'image', () => document.querySelector('.composer__pill--stuck, .composer [title^="附上图片"]')?.click()],
                    ['steps', '看操作步骤', '按顺序列出每一步，配画面，自动检查漏步', 'list', () => setBenchTab('steps')],
                    ['notes', '整理笔记', '图文笔记，可导出 Markdown、长图、PDF', 'notebook', () => setBenchTab('notes')],
                  ].map(([key, title, note, icon, go]) => (
                    <button key={key} type="button" className="chat__start" data-start={key} onClick={go}>
                      <Icon name={icon} /><strong>{title}</strong><span>{note}</span>
                      <IconArrowRight size={18} className="chat__start-go" />
                    </button>
                  ))}
                </div>
              )}
            </AnimatedContent>
          ) : (
            messages.map((m, index) => {
              const messageSource = m.source || (m.role === 'assistant' ? rootSource : null)
              const otherSource = messageSource && messageSource.id !== jobId ? messageSource : null
              const answerTitle = m.source?.title || otherSource?.title
              const retryPlan = retries.get(m.id)
              return (
                <React.Fragment key={m.id}>
                  <div className="chat__message-anchor" data-message-id={m.id} data-elsewhere={otherSource ? '' : undefined} tabIndex={-1}
                    ref={(node) => { if (node) messageRefs.current.set(m.id, node); else messageRefs.current.delete(m.id) }}>
                    {answerTitle ? <p className="chat__answer-source">{answerTitle}</p> : null}
                    <MessageBubble message={m} onStop={stop} onOpenStudyQuiz={onOpenStudyQuiz} onOverviewChange={updateOverview}
                      planProps={{ jobId: otherSource?.id || jobId, otherSource,
                        onChoice: range => updateLocal(m.id, { range, confirmed: true }) }}
                      expressionActive={expressionId === m.id && active && !otherSource}
                      renderLookup={() => <ScreenshotResults message={m} jobId={otherSource?.id || jobId}
                        busy={running || Boolean(otherSource)} supported={otherSource || evidence.screenshot_review}
                        picked={picked?.messageId === m.id ? picked.time : null}
                        playback={otherSource ? 'other' : evidence.state}
                        onStop={stop} onWatch={hit => {
                          if (!hit) return setPickedMatch(null)
                          if (otherSource) return navigation.open(otherSource.id, hit.time)
                          setPickedMatch({ jobId, last: messages.at(-1)?.id, lookup: m.lookup, messageId: m.id, time: hit.time,
                            range: [Math.max(0, hit.time - 1), Math.min(duration || Infinity, hit.time + 1)] })
                          onSeek?.(hit.time)
                        }}
                        onReview={(text, { image, review }) => {
                          navigationLockRef.current = false
                          followRef.current = true
                          setFollowing(true)
                          const goal = m.investigation?.goal
                          const investigation = goal && !review.exclude ? goal : undefined
                          return send(text, [], { images: [image], review, investigation, web: false, papers: false,
                            attachmentSourceId: jobId }, jobId)
                        }} />}
                      compactSources={desktop}
                      onTime={otherSource ? (time) => navigation.open(otherSource.id, time) : onSeek}
                      duration={otherSource ? otherSource.duration : duration}
                      pictures={otherSource ? otherSource.kind === 'images' : pictures}
                      renderStudio={(msg) => {
                        if (msg.cancelled) return <span role="status">已取消剪片</span>
                        if (otherSource) return <button type="button" className="link-btn" onClick={() => navigation.open(otherSource.id)}>打开原视频剪片</button>
                        if (msg.prompt) return <ClipRequest jobId={jobId} format={msg.format} duration={duration} prompt={msg.prompt}
                          onPreview={range => finishClip(msg, range)} onCancel={() => finishClip(msg, null)}
                          onObserve={() => startObservation(msg, msg.id)} />
                        return <ClipStudio jobId={jobId} title={video?.title} duration={duration} frames={frames}
                          range={msg.range} format={msg.format} blank={msg.blank} onCancel={() => msg.investigation
                            ? updateLocal(msg.id, { dismissed: true }) : finishClip(msg, null)}
                          onActivity={fields => updateLocal(msg.id, fields)} />
                      }}
                      renderExpression={(msg) => {
                        if (otherSource) return <button className="link-btn" type="button" onClick={() => navigation.open(otherSource.id)}>打开这条视频</button>
                        if (!active || expressionId !== msg.id) return <button className="link-btn" type="button"
                          onClick={() => startObservation(msg)}>从 {fineClock(msg.time)} 重新分析表情</button>
                        if (evidence.pending) return <span role="status">正在检查原片…</span>
                        if (evidence.state !== 'original') return <span role="status">当前视频没有可播放的原片。{evidence.state === 'cache'
                          ? '仅有缓存画面，无法跟播分析。请恢复原片或重新导入视频。'
                          : '原片已不可用，请检查原链接或重新导入视频。'}</span>
                        const target = msg.forClip && messages.find(m => m.id === msg.forClip && m.prompt && m.jobId === jobId)
                        return <React.Suspense fallback={<span role="status">正在打开当前视频…</span>}>
                          <SourcePlayer jobId={msg.source.id} request={msg} label={evidence.label} onClose={() => setExpressionId(null)}
                            onCues={rememberCues} target={target?.request} onPick={cue => updateLocal(msg.id, { selectedRange: [cue.time, cue.end] })}
                            onClip={target ? range => finishClip(target, range) : null} />
                        </React.Suspense>
                      }}
                      retryTask={retryPlan?.lookup ? '截图定位' : retryPlan?.command}
                      onRegenerate={running ? null : m.resume ? () => resumeAnswer(m.id) : retryPlan ? () => retry(retryPlan) : null} />
                  </div>
                  {index === 0 && hasTask ? activityCard : null}
                </React.Fragment>
              )
            })
          )}
          {notice ? <p className="caption muted" role="status">{notice}</p> : null}
          <div className="chat__anchor" />
        </div>
      </div>
      </div>
      <div className="chat__dock">
      {!following && messages.length ? (
        <button ref={jumpRef} type="button" className="chat__jump" onClick={jumpToEnd} aria-label="回到底部">
          <IconArrowDown size={14} /> {running ? '回到最新' : '回到底部'}
        </button>
      ) : null}
      {!visionEnabled ? <p className="chat__vision-note mono-sm muted">{evidence.screenshot_review
        ? '仅文字模式。仍可附一张截图，查找它在视频中出现的时间。' : '仅文字模式。截图问答需启用视觉模型。'}</p> : null}
      {importError || importActivity?.attachmentError ? <p className="chat__vision-note mono-sm" role="alert">{importError || importActivity?.attachmentError}</p> : null}
      <Composer
        sourceControl={<SourcePicker sources={sources} jobId={jobId} navigation={navigation} onRetry={onRetryImport} />}
        linkedTask={!navigation.automatic && linkedTasks?.length ? (
          <LinkedTask tasks={linkedTasks} sources={sources} jobId={jobId}
            disabled={preparing || running || Boolean(pendingRetry)} onChoose={retry} onDismiss={(id) => {
              setPendingRetry((pending) => pending?.id === id ? null : pending)
              onFinishLinkedTask(id)
            }} />
        ) : null}
        previousExpression={latest?.manual === 'expression' ? latest : null}
        previousInvestigation={latest?.investigation && (latest.source?.id || conversationKey) === jobId ? latest : null}
        draft={draft}
        setDraft={(text) => { lastAction.current = null; setImportError(''); setDraft(text) }}
        canGenerateQuiz={canGenerateQuiz}
        canImportLinks={Boolean(onImportLinks)}
        command={command}
        setCommand={setCommand}
        running={running}
        stopping={stopping}
        blocked={preparing || Boolean(sourceRequest)}
        onSend={ask}
        onStop={stop}
        selected={selected}
        onRemoveFrame={onRemoveFrame}
        onClearSelection={onClearSelection}
        onPickFrames={pictures ? () => setBenchTab('pictures') : framesPanel ? () => setBenchTab('frames') : onPickFrames}
        pictures={pictures}
        clip={clip}
        onClearClip={onClearClip}
        scopeNote={scopeNote}
        suggestions={!desktop || fresh ? suggestions : []}
        stuckPill={!pictures && visionEnabled && (!desktop || fresh)}
        onSuggest={(question) => ask(question, loadSwitches())}
        attachmentSourceId={jobId}
        lookupOnly={!visionEnabled}
        onUpload={video?.jobId && (visionEnabled || evidence.screenshot_review) ? (file) => uploadAttachment(video.jobId, file) : null}
        onUploadVideo={onUploadVideo ? handleUploadVideos : null}
        complete={video?.jobId && !pictures ? (text, signal) => completeQuestion(video.jobId, text, { signal }) : null}
        hints={hints}
        timeline={desktop ? timelineTray : null}
      />
      </div>
    </div>
    <Workbench open={benchIsOpen} onOpenChange={setBenchOpen} tab={bench.tab} onTab={setBenchTab} panels={panels}
      desktopLayout={desktop} hideClosedHandle={!desktop && Boolean(onWorkbenchOpenChange)} evidence={workbenchEvidence}
      hide={[...(pictures ? ['monitor', 'chapters', 'steps', 'transcript'] : ['pictures']), ...(framesPanel ? [] : ['frames'])]}
      badges={{ chapters: chapters?.status === 'running' ? 'busy' : chapterList.length || null,
        steps: busyTabs.steps ? 'busy' : null }} />
    </div>
  )
}
