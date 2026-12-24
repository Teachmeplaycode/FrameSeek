import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import gsap from 'gsap'
import MessageBubble from '../components/MessageBubble'
import SourcePicker from '../components/SourcePicker'
import useChatSources from '../hooks/useChatSources'
import ImportActivity from '../components/ImportActivity'
import { hasSourceIssue, VIDEO_IMPORT_OVERVIEW, videoImportOverview } from '../lib/importProgress'
import Composer, { loadSwitches } from '../components/Composer'
import { peekTimeline } from '../components/TimelineTray'
import ChaptersPanel from '../components/ChaptersPanel'
import StepsTab from '../components/bench/StepsTab'
import { Icon, IconArrowDown, IconArrowRight } from '../components/Icons'
import { useAgentChat } from '../api/useAgentChat'
import { useConversationSelection } from '../api/useConversationSelection'
import TurnNavigation from '../components/TurnNavigation'
import { completeQuestion, fetchSuggestions, uploadAttachment } from '../api/client'
import AnimatedContent from '../components/react-bits/AnimatedContent'
import { extractLinks, withoutLinks } from '../lib/links'
import { linkPlatform } from '../lib/platforms'
import { WORKSPACE_CONTENT } from '../config/workspace'
import { prefersReducedMotion } from '../lib/motion'
import { screenStep, speechStep } from './AnalyzeHud'
import Avatar from '../components/Avatar'
import { collectCited, collectExtras } from '../lib/extraFrames'
import { QUIZ_COMMAND, quizCommandInput, quizQuestionCount } from '../lib/commands'
import { clipIntent, rangeIn } from '../lib/clipIntent'
import ClipStudio from '../components/ClipStudio'
import Monitor from '../components/Monitor'
import { useMedia } from '../lib/useMobileViewport'
import Workbench, { workbenchOverlayQuery } from '../components/Workbench'
import TranscriptPanel from '../components/TranscriptPanel'
import NotesTab from '../components/bench/NotesTab'
import '../styles/markdown.css'
import '../styles/chat-stage.css'
import '../styles/desktop-conversation.css'

const videoLinks = (text) => extractLinks(text).filter((url) => linkPlatform(url)?.id || /\.(mp4|mov|webm|mkv|m4v|m3u8)(\?|#|$)/i.test(url))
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
  workbenchEvidence = null, onWorkbenchBusyChange = null, agentSessions, conversationKey,
  time = 0, onScrub = null, onToggleFrame = null, playable = false,
  onImportLinks = null, onUploadVideo = null, onInitialQuestionSent, onOpenStudyQuiz = null,
  library = null, onOpenLibraryNote = null, picturePanel = null, pictureFocusKey = null,
}) {
  const desktop = desktopLayout
  const sources = importActivity?.sources
  const { messages, send, regenerate, stop, running, stopping, replay, cancelReplay, studio } = useAgentChat({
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
  const rootSource = sources?.find((source) => source.id === conversationKey)
  const primaryMessages = useMemo(() => messages.filter((message) => !jobId || message.role === 'user'
    || (message.source?.id || conversationKey) === jobId), [messages, jobId, conversationKey])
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

  // Read the actual visible question, including after images or tool panels change height.
  // Token updates don't reattach observers or cache increasingly stale absolute positions.
  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return undefined
    let frame = 0
    const update = () => {
      frame = 0
      const m = scrollMetrics(scroll)
      const near = m.height - m.top - m.viewport < STICK_THRESHOLD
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
    const observer = new ResizeObserver(() => {
      if (followRef.current) {
        if (isDocScroll(scroll)) {
          if (active) window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' })
        } else if (desktop) {
          scroll.scrollTop = scroll.scrollHeight
        }
      }
      schedule()
    })
    observer.observe(scroll)
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild)
    schedule()
    return () => {
      scroll.removeEventListener('scroll', schedule)
      window.removeEventListener('scroll', schedule)
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [turnIdentity, active, desktop])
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
    const near = m.height - m.top - m.viewport < STICK_THRESHOLD
    followRef.current = near && !navigationLockRef.current
    setFollowing(followRef.current)
  }
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !messages.length || !followRef.current) return
    if (isDocScroll(el)) {
      if (active) window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }, [messages, active, benchIsOpen, sources?.length])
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
  const seeded = useRef(null)
  useEffect(() => {
    if (!active || !video?.videoId || preparing || running) return
    if (messages.length || importActivity?.submitted || seeded.current === conversationKey) return
    const task = importActivity?.task || video.task
    const initialImages = importActivity?.initialAttachments || []
    const currentSwitches = loadSwitches()
    const overview = !task && !initialImages.length && importActivity?.autoWatch ? videoImportOverview(sources, currentSwitches) : null
    const initial = task && (importActivity?.task || video.autoAsk) ? {
      question: task,
      options: {
        ...currentSwitches,
        sourceIds: sources?.map((source) => source.id).filter(Boolean),
        ...(initialImages.length ? { images: initialImages } : {}),
      },
    } : overview
    if (initial) {
      if (ask(initial.question, { ...initial.options, imported: true })) {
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
    importActivity?.task, importActivity?.autoWatch, importActivity?.submitted, importActivity?.attachmentsPending])

  // Suggested questions as pills above the input: the ones written for this video, else general ones,
  // less those already asked. They also seed the grey Tab completion, with the questions asked before.
  const asked = messages.filter((m) => m.role === 'user').map((m) => m.text)
  const suggestions = (tailored.length ? tailored : pictures ? WORKSPACE_CONTENT.pictureSuggestions : WORKSPACE_CONTENT.suggestions)
    .filter((s) => !asked.includes(s.question))
  const hints = [...suggestions.map((s) => s.question), ...asked]

  const canGenerateQuiz = Boolean(onOpenStudyQuiz && jobId && !pictures)
  const ask = (input, switches = {}) => {
    const quizArgs = !switches.command ? quizCommandInput(input) : null
    const chosenCommand = switches.command || (quizArgs !== null ? QUIZ_COMMAND : null)
    const question = quizArgs ?? input
    const links = onImportLinks && !switches.imported && chosenCommand !== QUIZ_COMMAND && chosenCommand !== 'GIF'
      ? videoLinks(question) : []
    if ((!question && !clip && !chosenCommand) || !video?.videoId || preparing || (running && !links.length)) return false
    setImportError('')
    if (chosenCommand === QUIZ_COMMAND) {
      const count = quizQuestionCount(question)
      let problem = ''
      if (!canGenerateQuiz) problem = '请在本机打开已导入的视频对话后使用 /出题。'
      else if (selected.length || switches.images?.length || clip) problem = '出题使用当前整段视频。请移除已选帧、截图或慢放区间后发送。'
      else if (!Number.isInteger(count) || count < 1 || count > 30) problem = '每轮可以生成 1 至 30 道题。'
      if (problem) {
        setImportError(problem)
        return false
      }
    }
    if (links.length) {
      if (clip || selected.length) {
        setImportError('已选画面属于当前视频。请先移除选帧或慢放区间，再添加链接。')
        return false
      }
      if (links.length > 5) {
        setImportError('一次最多解析 5 个链接，请移除多余链接')
        return false
      }
      const task = extractLinks(question).length === links.length ? withoutLinks(question)
        : links.reduce((text, url) => text.replaceAll(url, ''), question).trim()
      if (!navigation.append(links, task, { ...switches, ...(chosenCommand ? { command: chosenCommand } : {}) })) return false
      setDraft('')
      setCommand(null)
      return true
    }
    navigationLockRef.current = false
    followRef.current = true
    setFollowing(true)
    // "我要这段的 GIF": the clip studio, not the model. Its stretch: the times written, else the
    // stretch framed on the timeline, else around the last time an answer cited, else the start.
    const wants = pictures ? null : chosenCommand === 'GIF'
      ? clipIntent(question) || { format: /mp4|视频|有声|声音/i.test(question) ? 'mp4' : 'gif' }
      : chosenCommand ? null : question ? clipIntent(question) : null
    if (wants && video?.jobId) {
      const last = cited.length ? cited[cited.length - 1].time : null
      const range = rangeIn(question, duration ?? Infinity) || (clip ? [clip.start, clip.end] : null)
        || (last !== null ? [Math.max(0, last - 1), last + 2] : [0, Math.min(3, duration || 3)])
      studio(question, range, wants.format, { command: chosenCommand })
      setDraft('')
      setCommand(null)
      onClearClip?.()
      return true
    }
    // A framed stretch: say so in the question, which makes the agent replay it before answering.
    const q = clip ? `慢放 ${fineClock(clip.start)} 到 ${fineClock(clip.end)}：${question || '这段发生了什么？'}` : question
    const sourceIds = chosenCommand === QUIZ_COMMAND ? [jobId] : switches.sourceIds || (allSourcesQuestion(question)
      ? sources?.map((source) => source.id).filter(Boolean) : undefined)
    if (!send(q, selected, { ...switches, command: chosenCommand, sourceIds }, clip ? jobId : null)) return false
    setDraft('')
    setCommand(null)
    onClearSelection()
    onClearClip?.()
    return true
  }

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
  const draftLinks = onImportLinks && !quizDraft && command !== 'GIF' ? videoLinks(draft) : []
  const sourceCount = sources?.filter((source) => source.id).length || 0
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
          {importActivity?.task && !importActivity?.submitted && !messages.length
            ? <MessageBubble message={{ role: 'user', text: importActivity.task }} /> : null}
          {(!importActivity?.task || !messages.length) ? activityCard : null}
          {!messages.length && !importActivity?.task && (!sources || sources.some(source => source.status === 'done')) ? (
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
              return (
                <React.Fragment key={m.id}>
                  <div className="chat__message-anchor" data-message-id={m.id} data-elsewhere={otherSource ? '' : undefined} tabIndex={-1}
                    ref={(node) => { if (node) messageRefs.current.set(m.id, node); else messageRefs.current.delete(m.id) }}>
                    {answerTitle ? <p className="chat__answer-source">{answerTitle}</p> : null}
                    <MessageBubble message={m} onStop={stop} onOpenStudyQuiz={onOpenStudyQuiz}
                      compactSources={desktop}
                      onTime={otherSource ? (time) => navigation.open(otherSource.id, time) : onSeek}
                      duration={otherSource ? otherSource.duration : duration}
                      pictures={otherSource ? otherSource.kind === 'images' : pictures}
                      renderStudio={(msg) => <ClipStudio jobId={otherSource?.id || jobId} title={otherSource?.title || video?.title}
                        duration={otherSource?.duration || duration} frames={otherSource ? [] : frames} range={msg.range} format={msg.format} />}
                      onRegenerate={m.role === 'assistant' && !running ? () => { navigationLockRef.current = false; followRef.current = true; regenerate(m.id) } : null} />
                  </div>
                  {index === 0 && importActivity?.task ? activityCard : null}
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
      {!visionEnabled ? <p className="chat__vision-note mono-sm muted">仅文字模式。截图问答需启用视觉模型。</p> : null}
      {importError || importActivity?.attachmentError ? <p className="chat__vision-note mono-sm" role="alert">{importError || importActivity?.attachmentError}</p> : null}
      <Composer
        sourceControl={<SourcePicker sources={sources} jobId={jobId} navigation={navigation} onRetry={onRetryImport} />}
        draft={draft}
        setDraft={(text) => { setImportError(''); setDraft(text) }}
        canGenerateQuiz={canGenerateQuiz}
        canImportLinks={Boolean(onImportLinks)}
        linksToImport={draftLinks.length}
        command={command}
        setCommand={setCommand}
        running={running}
        stopping={stopping}
        blocked={preparing}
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
        onUpload={video?.jobId && visionEnabled ? (file) => uploadAttachment(video.jobId, file) : null}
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
