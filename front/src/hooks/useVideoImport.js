import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import {
  createLinkJob,
  getLinkJob,
  linkFrameUrl,
  retryLinkJob,
  streamLinkJob,
  uploadAttachment,
  uploadImages,
  uploadVideo,
} from '../api/client'
import { submitAgentQuestion } from '../api/useAgentChat'
import { STUCK, loadSwitches } from '../lib/composerSwitches'
import { savePendingTasks } from '../lib/pendingTasks'
import { samplingSpec } from '../components/SamplingOptions'
import { loadSampling } from '../stages/ImportPanel'
import { archivedCommand, ARCHIVED_HINT, EXPRESSION_COMMAND, QUIZ_COMMAND, quizQuestionCount } from '../lib/commands'
import { resolveTask, videoOnly } from '../lib/taskIntent'
import { requestScope, wantsScreenshotLookup } from '../lib/requestScope'
import { startClientOcr } from '../lib/clientOcr'
import { videoLinkKey } from '../lib/links'
import { holdPage } from '../lib/holdPage'
import { timeLeft } from '../api/uploadParts'
import { fmtBytes, fmtTime } from '../lib/format'
import { hasSourceIssue, importProgressPatch, videoImportOverview } from '../lib/importProgress'
import { mergeTranscriptEvent } from '../lib/transcriptStream'
import { DUR, EASE, prefersReducedMotion } from '../lib/motion'
import { token } from '../lib/tokens'
import { pickFrameCount, syntheticFrames } from '../lib/video'
import { captureWindowOrigin } from '../lib/window-motion'

export const EMPTY_ANALYSIS = { meta: false, frames: 0, total: 0, missing: 0, index: false, transcript: null, screentext: null }

const SAMPLE_META = { name: '示例素材.mp4', size: 0, type: 'video/mp4', duration: 192, width: 1920, height: 1080, sample: true }

const MISSING_REASONS = {
  trial: '试看限制，无法读取',
  unreachable: '播放地址均无法读取',
  timeout: '读取超时',
  error: '解码失败',
  interrupted: '抓取被中断（后端重启）',
}

export function coverageNotice(coverage) {
  if (!coverage || !coverage.total) return ''
  if (coverage.pending) return '' // frames still on their way (a first pass can end before they come): no verdict yet
  if (!coverage.ok) return '没有取到任何画面，仍可基于视频标题和简介对话，也可以稍后补抓'
  if (!coverage.missing) return ''
  const ranges = coverage.missing_ranges.slice(0, 3).map(([a, b]) => `${fmtTime(a)}–${fmtTime(b)}`).join('、')
  const more = coverage.missing_ranges.length > 3 ? ' 等' : ''
  return `已获取 ${coverage.ok}/${coverage.total} 帧，${ranges}${more} 未取得画面；可以直接对话，也可以补抓`
}

/** What an import is about, in a few words: 「demo.mp4 · 905 KB」. */
export function importSummary({ file, links, images }) {
  if (file) return `${file.name} · ${fmtBytes(file.size)}`
  if (images?.length) return `${images.length} 张图片`
  return links?.length > 1 ? `${links.length} 个链接` : links?.length ? '1 个链接' : ''
}

export const byTime = (list) => [...list].sort((a, b) => a.time - b.time)
export const pendingEvidence = (status) => ['pending', 'running'].includes(status?.status)
export const screentextActive = (screentext) => ['pending', 'running'].includes(screentext?.status)
export const visibleScreentext = (screentext, enabled = true) =>
  enabled && screentext?.status !== 'disabled' ? screentext ?? null : null

export default function useVideoImport({
  mobile,
  publicDemo,
  taskOwner,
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
}) {
  const [importActivities, setImportActivities] = useState({})
  const importActivity = importActivities[conversationId || viewKey] || null

  const savedActivities = useRef({})
  useLayoutEffect(() => {
    if (!taskOwner) return
    const previous = savedActivities.current
    for (const id of new Set([...Object.keys(previous), ...Object.keys(importActivities)])) {
      const activity = importActivities[id]
      if (activity === previous[id] || (!activity?.pendingTasks && !previous[id]?.pendingTasks)) continue
      savePendingTasks(taskOwner, id, activity)
    }
    savedActivities.current = importActivities
  }, [taskOwner, importActivities])

  const updateActivity = useCallback((id, update) => {
    setImportActivities((activities) => {
      const next = update(activities[id])
      return next === activities[id] ? activities : { ...activities, [id]: next }
    })
  }, [])

  const moveActivity = useCallback((draft, id) => {
    setImportActivities(({ [draft]: activity, ...rest }) => ({ ...rest, [id]: activity }))
  }, [])

  const [meta, setMeta] = useState(null)
  const [video, setVideo] = useState(null)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [maskMounted, setMaskMounted] = useState(false)
  const [analysis, setAnalysis] = useState(EMPTY_ANALYSIS)
  const [frames, setFrames] = useState([])
  const [notice, setNotice] = useState('')
  const [importError, setImportError] = useState('')
  const [coverage, setCoverage] = useState(null)
  const [initialMessages, setInitialMessages] = useState([])
  // An import asked for while signed out: kept as it was asked, the chosen file and all, and started
  // below as soon as someone is signed in. Closing the sign-in dialog lets it go.
  const [waitingImport, setWaitingImport] = useState(null)

  const maskEnterRef = useRef(null)
  const importControllerRef = useRef(null)
  const watchingSources = useRef(new Map())
  const sourceRetries = useRef(new Set())
  const importSequence = useRef(0)
  const sourceOcrStops = useRef(new Map())
  // The files behind the rows still on their way, by the row's key: kept until they have arrived, so that
  // 「继续上传」 needs no second choosing. `ticket` remembers the parts the server has (api/client.js).
  const files = useRef(new Map())

  const sourceJob = video?.jobId
  const visibleJob = useRef(null)
  useLayoutEffect(() => { visibleJob.current = sourceJob }, [sourceJob])

  useLayoutEffect(() => () => {
    importControllerRef.current?.abort()
  }, [])

  const retrying = Boolean(importActivity?.sources.find((item) => sourceJob && item.id === sourceJob)?.retrying)
  const ocrMode = video?.ocrMode || 'server'
  const ocrActive = screentextActive(analysis.screentext)

  useEffect(() => {
    if (!sourceJob || !ocrActive || !['hybrid', 'local'].includes(ocrMode)) return undefined
    return startClientOcr(sourceJob, { mode: ocrMode })
  }, [sourceJob, ocrMode, ocrActive])

  useEffect(() => {
    const stops = sourceOcrStops.current
    const others = (stage === 'chat' || stage === 'pictures' ? importActivity?.sources || [] : [])
      .filter((item) => item.id && item.id !== sourceJob && screentextActive(item.screentext)
        && ['hybrid', 'local'].includes(item.ocrMode))
    const ids = new Set(others.map((item) => item.id))
    for (const [id, stop] of stops) {
      if (ids.has(id)) continue
      stop()
      stops.delete(id)
    }
    for (const { id, ocrMode: mode } of others) {
      if (!stops.has(id)) stops.set(id, startClientOcr(id, { mode }))
    }
  }, [importActivity?.sources, sourceJob, stage])

  useEffect(() => () => {
    sourceOcrStops.current.forEach((stop) => stop())
    sourceOcrStops.current.clear()
  }, [])

  useLayoutEffect(() => {
    if (!maskMounted || !maskRef.current) return undefined
    const mask = maskRef.current
    const frame = mask.querySelector('.upload-mask__frame')
    const vw = window.innerWidth
    const vh = window.innerHeight
    const r = slideRef.current?.getBoundingClientRect()
    const box = r && r.width
      ? { t: r.top, r: vw - r.right, b: vh - r.bottom, l: r.left, rad: 8 }
      : { t: vh / 2, r: vw / 2, b: vh / 2, l: vw / 2, rad: 8 }
    const apply = () => {
      mask.style.clipPath = `inset(${box.t}px ${box.r}px ${box.b}px ${box.l}px round ${box.rad}px)`
      Object.assign(frame.style, { top: `${box.t}px`, right: `${box.r}px`, bottom: `${box.b}px`, left: `${box.l}px`, borderRadius: `${box.rad}px` })
    }
    const heroParts = uiLayerRef.current?.querySelectorAll('[data-exit]') ?? []
    const slideBody = slideRef.current?.querySelector('.import-slide__body')
    const entering = mask.querySelectorAll('[data-enter]')
    const tl = gsap.timeline()
    maskEnterRef.current = tl
    if (prefersReducedMotion()) {
      tl.set(mask, { opacity: 1, clipPath: 'none' }).set(contourRef.current, { opacity: 1 })
      return () => tl.kill()
    }
    apply()
    tl.set(mask, { opacity: 1 })
      .set(frame, { opacity: 1 })
      .to(slideBody, { opacity: 0, duration: DUR.micro, ease: EASE.exit }, 0)
      .to(heroParts, { opacity: 0, y: -12, duration: DUR.short, ease: EASE.exit, stagger: 0.04 }, 0)
      .to(slideRef.current, { opacity: 0, duration: DUR.short, ease: EASE.move }, 0.1)
      .to(box, { t: 0, r: 0, b: 0, l: 0, rad: 0, duration: DUR.long, ease: EASE.expand, onUpdate: apply }, 0.12)
      .fromTo(contourRef.current, { opacity: 0 }, { opacity: 1, duration: DUR.medium, ease: EASE.enter }, 0.12)
      .to(frame, { opacity: 0, duration: DUR.short, ease: EASE.enter }, 1.15)
      .set(mask, { clipPath: 'none' })
      .fromTo(entering, { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: DUR.short, ease: EASE.enter, stagger: 0.06 }, 1.0)
    return () => tl.kill()
  }, [maskMounted]) // eslint-disable-line react-hooks/exhaustive-deps

  const waitMaskEnter = async (signal) => {
    signal.throwIfAborted()
    const enter = maskEnterRef.current
    if (!maskRef.current || !enter || enter.progress() === 1) return
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException('aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      enter.eventCallback('onComplete', () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
    })
  }

  const exitMask = async (signal) => {
    signal.throwIfAborted()
    if (!maskRef.current) return
    await waitMaskEnter(signal)
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const onAbort = () => {
        tl.kill()
        reject(new DOMException('aborted', 'AbortError'))
      }
      const tl = gsap.timeline({
        onComplete: () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
      })
      signal.addEventListener('abort', onAbort, { once: true })
      if (prefersReducedMotion()) {
        tl.set(maskRef.current, { opacity: 0 })
        return
      }
      const mask = maskRef.current
      const box = { b: 0 }
      tl.to(mask.querySelectorAll('[data-enter]'), { opacity: 0, y: -12, duration: DUR.short, ease: EASE.exit, stagger: 0.04 }, 0.1)
        .to(box, {
          b: 100,
          duration: DUR.long,
          ease: EASE.expand,
          onUpdate: () => { mask.style.clipPath = `inset(0 0 ${box.b}% 0)` },
        }, 0.2)
    })
  }

  const applyLinkEvent = useCallback((jobId, ev, notes) => {
    if (ev.type === 'frame' || ev.type === 'missing') {
      const ok = ev.type === 'frame'
      setFrames((list) => list.map((f) => (f.index === ev.index
        ? { ...f, src: ok ? linkFrameUrl(jobId, ev.index) : null, status: ok ? 'ok' : 'missing', reason: ok ? '' : ev.message, reasonCode: ok ? '' : ev.reason }
        : f)))
      setAnalysis((a) => ({ ...a, frames: a.frames + (ok ? 1 : 0), missing: a.missing + (ok ? 0 : 1) }))
    } else if (ev.type === 'slots') {
      setFrames((list) => byTime([...list, ...ev.slots.map((slot) => ({ index: slot.index, time: slot.time, src: null, status: 'pending' }))]))
    } else if (ev.type === 'status') {
      setAnalysis((a) => ({ ...a, status: ev.message }))
    } else if (ev.type === 'transcript') {
      setAnalysis((a) => ({ ...a, transcript: mergeTranscriptEvent(a.transcript, ev, jobId) }))
    } else if (ev.type === 'screentext') {
      setAnalysis((a) => ({ ...a, screentext: { ...ev } }))
    } else if (ev.type === 'done') {
      setCoverage(ev.coverage)
      setNotice([...notes, coverageNotice(ev.coverage)].filter(Boolean).join('；'))
      setAnalysis((a) => ({ ...a, index: true, status: '' }))
      setStage((current) => (current === 'analyzing' ? 'ready' : current))
    }
  }, [setStage])

  const followLinkJob = useCallback(async (jobId, since, signal, notes = [], { onEvent, includeScreentext = true } = {}) => {
    await streamLinkJob(jobId, since, (event) => {
      if (signal.aborted || (event.type === 'screentext' && !visibleScreentext(event, includeScreentext))) return
      onEvent?.(event)
      applyLinkEvent(jobId, event, notes)
    }, signal)
    signal.throwIfAborted()
    setAnalysis((a) => ({ ...a, index: true, status: '' }))
    setStage((current) => (current === 'analyzing' ? 'ready' : current))
  }, [applyLinkEvent, setStage])

  const sourceFromJob = useCallback((job, includeScreentext = true) => {
    const v = job.video
    const screentext = visibleScreentext(job.screentext, includeScreentext)
    return {
      id: job.job_id,
      video_id: v.video_id,
      url: job.url || v.canonical_url,
      part: v.part || 1,
      title: v.title || v.video_id,
      kind: v.kind || 'video',
      duration: v.duration,
      platform: v.platform,
      ocrMode: v.ocr_mode,
      status: job.running || pendingEvidence(job.transcript) || pendingEvidence(screentext) ? 'reading' : 'done',
      framesDone: !job.running,
      ok: job.coverage?.ok ?? 0,
      missing: job.coverage?.missing ?? 0,
      total: job.slots.length,
      reasons: job.coverage?.reasons,
      transcript: job.transcript,
      screentext,
    }
  }, [])

  const updateSourceRow = useCallback((id, test, patch) => updateActivity(id, (activity) => {
    if (!activity) return activity
    const rows = activity.sources.map((source) => (test(source)
      ? { ...source, ...(typeof patch === 'function' ? patch(source) : patch) }
      : source))
    // A session refresh can append a saved job before the original POST resolves.
    // Keep the local row (its order, retry state and key), dropping only that duplicate.
    if (!patch.id) return { ...activity, sources: rows }
    const first = rows.findIndex((source) => source.id === patch.id)
    return { ...activity, sources: rows.filter((source, i) => source.id !== patch.id || i === first) }
  }), [updateActivity])

  const sending = publicDemo && Object.values(importActivities)
    .some((activity) => activity?.sources.some((source) => source.status === 'uploading'))
  useEffect(() => (sending ? holdPage() : undefined), [sending])

  const sendFile = async (rowKey, patch, options) => {
    const { file, images, ticket } = files.current.get(rowKey)
    const left = timeLeft()
    let shown = 0
    const progress = {
      onProgress: (upload) => {
        const seconds = left(upload)
        if (upload < 1 && Date.now() - shown < 250) return
        shown = Date.now()
        patch({ upload, left: seconds, waiting: false })
      },
      onWait: () => patch({ waiting: true }),
    }
    try {
      const job = images
        ? await uploadImages(images, { ...options, ...progress })
        : await uploadVideo(file, { ...options, ...progress, ticket })
      files.current.delete(rowKey)
      return job
    } catch (err) {
      if (!err.final || err.code === 'upload_gone') err.resend = ticket?.id ? 'go-on' : 'again'
      throw err
    }
  }

  const importSignal = () => {
    if (!importControllerRef.current || importControllerRef.current.signal.aborted) {
      importControllerRef.current = new AbortController()
    }
    return importControllerRef.current.signal
  }

  const watchSource = (id, job, {
    onVisibleEvent, includeScreentext = true, waitForSpeech = pendingEvidence(job.transcript),
    waitForText = pendingEvidence(visibleScreentext(job.screentext, includeScreentext)),
  } = {}) => {
    const jobId = job.job_id
    const current = watchingSources.current.get(jobId)
    if (current) return current
    const signal = importSignal()
    const patch = (value) => updateSourceRow(id, (item) => item.id === jobId, value)
    let framesDone = !job.running
    let speech = job.transcript
    const incomplete = () => !framesDone || waitForSpeech || waitForText
    const watch = async () => {
      try {
        await streamLinkJob(jobId, job.seq || 0, (event) => {
          if (signal.aborted || (event.type === 'screentext' && !visibleScreentext(event, includeScreentext))) return
          if (event.type === 'started' || event.type === 'slots') framesDone = false
          if (event.type === 'done') framesDone = true
          if (event.type === 'transcript') {
            speech = mergeTranscriptEvent(speech, event, jobId)
            waitForSpeech = pendingEvidence(speech)
          }
          if (event.type === 'screentext') waitForText = pendingEvidence(event)
          patch((item) => {
            const change = importProgressPatch(item, event)
            return pendingEvidence(change.transcript) || pendingEvidence(change.screentext)
              ? { ...change, detail: '' }
              : change
          })
          onVisibleEvent?.(event)
        }, signal, { incomplete })
        if (incomplete()) throw new Error('与解析服务的连接中断，请恢复解析')
        if (!signal.aborted) patch({ status: 'done', detail: '', error: '' })
      } catch (err) {
        if (!signal.aborted) patch({ status: 'failed', error: err.message })
      } finally {
        watchingSources.current.delete(jobId)
      }
    }
    const task = watch()
    watchingSources.current.set(jobId, task)
    return task
  }

  const displayJob = useCallback((job, { isImport = false, file, includeScreentext = true } = {}) => {
    const v = job.video
    const item = sourceFromJob(job, includeScreentext)
    const nextFrames = byTime(job.slots.map((slot) => ({
      index: slot.index,
      time: slot.time,
      src: slot.status === 'ok' ? linkFrameUrl(item.id, slot.index) : null,
      status: slot.status || 'pending',
      reasonCode: slot.reason,
      reason: slot.status === 'missing' ? MISSING_REASONS[slot.reason] || slot.reason : '',
    })))
    setMeta({
      name: file?.name || item.title,
      size: file?.size || 0,
      duration: v.duration,
      width: 0,
      height: 0,
      link: v.platform !== 'local',
      backend: true,
      sample: false,
      platform: v.platform,
      videoId: v.video_id,
      author: v.author,
      part: v.part,
      partCount: v.parts?.length || 0,
      kind: item.kind,
      description: v.description || '',
      tags: v.tags || [],
      stats: v.stats || {},
    })
    setVideo({
      videoId: item.id,
      jobId: item.id,
      task: job.task,
      title: item.title,
      description: v.description,
      ocrMode: includeScreentext ? v.ocr_mode || 'server' : 'server',
    })
    setFrames(nextFrames)
    setCoverage(job.coverage)
    setAnalysis({
      ...EMPTY_ANALYSIS,
      meta: true,
      frames: item.ok,
      missing: item.missing,
      total: item.total,
      transcript: item.transcript,
      screentext: item.screentext,
      index: !job.running || item.kind === 'images',
    })
    setNotice(!isImport && job.running ? '' : [...(v.notes || []), !job.running && coverageNotice(job.coverage)].filter(Boolean).join('；'))
    return nextFrames
  }, [sourceFromJob])

  const uploadInitialAttachments = async (key, jobId, files, task, signal) => {
    updateActivity(key, (activity) => activity && { ...activity, attachmentsPending: true, retryFiles: null })
    const results = await Promise.allSettled(files.map((img) => uploadAttachment(jobId, img, { signal })))
    if (signal.aborted) return []
    const ready = []
    let attachmentError = ''
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value?.id) {
        ready.push({ id: result.value.id, url: result.value.url })
      } else if (result.status === 'rejected' && result.reason?.name !== 'AbortError') {
        attachmentError ||= result.reason?.message || '截图上传失败'
      }
    }
    updateActivity(key, (activity) => activity && {
      ...activity,
      task: task || (ready.length ? STUCK : ''),
      attachmentsPending: false,
      initialAttachments: ready,
      attachmentError,
    })
    return ready
  }

  // A hidden import may continue a server task. Player and clip cards wait for their conversation.
  const backgroundQuestion = (task, selected, ready, switches) => {
    if ((!task && !selected) || !ready.length) return null
    const pictures = ready[0].kind === 'images'
    const { command, question, inferred, error, investigation } = resolveTask(task, selected, { pictures, screenshots: Boolean(switches?.images?.length), skipMatch: switches?.skipMatch })
    if (error || requestScope(question).deviceOnly) return null
    if (!switches.skipMatch && !command && switches.images?.length === 1 && wantsScreenshotLookup(question)) return null
    if (investigation || command === EXPRESSION_COMMAND || command === 'GIF' || (videoOnly(command) && (pictures || ready.length > 1))) return null
    const sourceIds = ready.map(item => item.id)
    if (command === QUIZ_COMMAND) {
      const count = quizQuestionCount(question)
      if (publicDemo || !Number.isInteger(count) || count < 1 || count > 30) return null
      sourceIds.splice(1)
    }
    return { question, options: { ...switches, sourceIds, command, inferred } }
  }

  const submitBackgroundImport = (rootId, ready, initial) => {
    if (!initial || agentSessions.snapshot(rootId, []).length) return
    const [primary] = ready
    if (submitAgentQuestion({
      agentSessions, conversationKey: rootId, videoId: primary.id,
      video: { jobId: primary.id, title: primary.title }, sources: ready, ...initial,
    })) updateActivity(rootId, (activity) => activity && { ...activity, submitted: true })
  }

  const runImport = async ({ links, file, images, attachments = [], task, command, skipMatch, sampling }, draftKey, viewSignal) => {
    const signal = importSignal()
    const questionAttachments = attachments?.length ? [...attachments] : []
    const effectiveTask = task || (questionAttachments.length ? STUCK : '')
    // File duration is only known after upload. Both the visible and background
    // paths check it in videoImportOverview before submitting the initial turn.
    const autoWatch = !effectiveTask && !command && !skipMatch && Boolean(links?.length || file)
    const localName = file?.name || `${images?.length || 0} 张图片`
    const sources = links?.length
      ? links.map((url, order) => ({ key: `${draftKey}:${order}`, url, title: url, order, sampling, status: 'resolving' }))
      : [{ key: `${draftKey}:file`, title: localName, size: file?.size, order: 0, sampling, status: 'uploading', upload: 0 }]
    if (!links?.length) files.current.set(sources[0].key, { file, images: images?.length ? images : null, ticket: publicDemo ? {} : null })
    let key = draftKey
    let rootId = null
    let rootItem = null
    let destination = 'chat'
    let pageSwapped = false
    let attachmentUploadTask = null
    updateActivity(key, () => ({
      task: effectiveTask, command, skipMatch,
      autoWatch,
      sources,
      showActivity: true,
      attachmentsPending: questionAttachments.length > 0,
      initialAttachments: [],
      attachmentError: '',
    }))
    wipeThrough(() => {
      if (viewSignal.aborted) return
      pageSwapped = true
      setStage(destination)
    })

    const update = (index, patch) => updateActivity(key, (activity) => activity && {
      ...activity,
      sources: activity.sources.map((source, i) => (i === index ? { ...source, ...patch } : source)),
    })
    const importOne = async (source, index) => {
      try {
        const job = source.url
          ? await createLinkJob(source.url, { task: rootId ? '' : effectiveTask, sampling, sessionId: rootId, sourceOrder: index, signal })
          : await sendFile(source.key, (patch) => update(index, patch), { task: effectiveTask, sampling, signal })
        signal.throwIfAborted()
        const primary = !rootId
        const includeScreentext = job.video.kind === 'images' || sampling?.ocr_fps !== 0
        const item = sourceFromJob(job, includeScreentext)
        if (primary) {
          rootId = job.session_id || job.job_id
          rootItem = item
          moveActivity(key, rootId)
          key = rootId
          if (questionAttachments.length) {
            attachmentUploadTask = uploadInitialAttachments(rootId, item.id, questionAttachments, task, signal)
          }
          if (!viewSignal.aborted) {
            setConversationId(rootId)
            displayJob(job, { isImport: true, file, includeScreentext })
            if (item.kind === 'images') {
              destination = 'pictures'
              if (pageSwapped) setStage(destination)
            }
          }
          refreshSessions()
        }
        update(index, { ...item, url: source.url })
        if (primary || item.status === 'reading') {
          watchSource(key, job, {
            includeScreentext,
            onVisibleEvent: primary ? (event) => {
              if (!viewSignal.aborted) applyLinkEvent(job.job_id, event, job.video.notes || [])
            } : undefined,
          })
        }
        return item
      } catch (err) {
        if (!signal.aborted) update(index, { status: 'failed', error: err.message, retryable: err.retryable, resend: err.resend })
        return null
      }
    }

    let next = 0
    while (next < sources.length && !rootId && !signal.aborted) {
      await importOne(sources[next], next)
      next += 1
    }
    const others = await Promise.all(sources.slice(next).map((source, index) => importOne(source, next + index)))
    const uploadedAttachments = attachmentUploadTask ? await attachmentUploadTask : []
    if (!rootId || signal.aborted) {
      if (!signal.aborted) updateActivity(key, (activity) => activity && {
        ...activity, attachmentsPending: false,
        retryFiles: questionAttachments.length ? { files: questionAttachments, task } : null,
      })
      return
    }
    if (viewSignal.aborted) {
      const ready = [rootItem, ...others.filter(Boolean)]
      const currentSwitches = loadSwitches()
      const finalTask = !task && questionAttachments.length && !uploadedAttachments.length ? '' : effectiveTask
      const initial = autoWatch ? videoImportOverview(ready, currentSwitches)
        : backgroundQuestion(finalTask, command, ready, { ...currentSwitches, skipMatch, images: uploadedAttachments })
      submitBackgroundImport(rootId, ready, initial)
    }
    refreshSessions()
  }

  const askImported = (key, session, imported, followUp) => {
    const initial = backgroundQuestion(followUp.question, followUp.options.command, imported, followUp.options)
    if (!initial) return
    const sourceIds = imported.map((source) => source.id)
    const waiting = Boolean(session.answer)
    const mark = (queued) => updateSourceRow(key, (item) => sourceIds.includes(item.id), { queued })
    if (waiting) mark(true)
    agentSessions.whenIdle(key, session, () => {
      if (waiting) mark(false)
      submitAgentQuestion({
        agentSessions, conversationKey: key, initialMessages, videoId: video.jobId, video,
        sources: imported, ...initial,
      })
    })
  }

  const addConversationLinks = (links, task, switches = {}, linkedTask = null) => {
    if (!conversationId || archivedCommand(task, switches.command)
      || archivedCommand(linkedTask?.input, linkedTask?.options?.command)) return false
    const key = conversationId
    const signal = importSignal()
    const session = agentSessions.open(key, initialMessages)
    const question = task || (!switches.command && switches.images?.length ? STUCK : '')
    const followUp = !linkedTask && (question || switches.command) ? { question, options: switches } : null
    // Bind single-video actions to just this batch. Row keys survive a failed import and its retry.
    const rememberTask = (items) => {
      if (!linkedTask) return
      const keys = items.map((source) => source.key || source.id)
      updateActivity(key, (activity) => activity && {
        ...activity, pendingTasks: [...(activity.pendingTasks || []), { ...linkedTask, keys }],
      })
    }

    if (links.length === 1) {
      const match = videoLinkKey(links[0])
      const existing = importActivity?.sources.find((source) => source.id && ['done', 'reading'].includes(source.status)
        && videoLinkKey(source.url, source) === match)
      if (existing) {
        rememberTask([existing])
        if (followUp) askImported(key, session, [existing], followUp)
        return Promise.resolve([existing.id])
      }
    }
    const batchId = ++importSequence.current
    const sampling = samplingSpec(loadSampling(), { swarm: Boolean((switches || loadSwitches()).swarm) })
    const order = importActivity?.sources.length || 1
    const items = links.map((url, index) => ({
      appended: true, key: `${batchId}:${index}`, url, title: url, order: order + index, sampling, status: 'resolving',
    }))
    updateActivity(key, (activity) => ({
      ...activity,
      sources: [...(activity?.sources || []), ...items],
      showActivity: true,
    }))
    rememberTask(items)
    return Promise.all(items.map(async (source) => {
      const match = (item) => item.key === source.key
      try {
        const job = await createLinkJob(source.url, { sessionId: key, sourceOrder: source.order, sampling, signal })
        if (signal.aborted) return null
        const item = sourceFromJob(job, job.video.kind === 'images' || sampling.ocr_fps !== 0)
        updateSourceRow(key, match, { ...item, url: source.url })
        if (item.status === 'reading') watchSource(key, job, { includeScreentext: job.video.kind === 'images' || sampling.ocr_fps !== 0 })
        return item
      } catch (err) {
        if (!signal.aborted) updateSourceRow(key, match, { status: 'failed', error: err.message, retryable: err.retryable, followUp })
        return null
      }
    })).then((results) => {
      if (signal.aborted) return []
      const imported = results.filter(Boolean)
      const sourceIds = imported.map((item) => item.id)
      if (followUp && imported.length) askImported(key, session, imported, followUp)
      refreshSessions()
      return sourceIds
    })
  }

  const addConversationVideos = (pickedFiles, task = '', switches = {}) => {
    if (!conversationId || archivedCommand(task, switches.command)) return false
    const list = Array.isArray(pickedFiles) ? pickedFiles : pickedFiles ? [pickedFiles] : []
    if (!list.length) return false
    const key = conversationId
    const signal = importSignal()
    const session = agentSessions.open(key, initialMessages)
    const question = task || (!switches.command && switches.images?.length ? STUCK : '')
    const followUp = question || switches.command ? { question, options: switches } : null
    const batchId = ++importSequence.current
    const sampling = samplingSpec(loadSampling(), { swarm: Boolean((switches || loadSwitches()).swarm) })
    const order = importActivity?.sources.length || 1
    const items = list.map((file, index) => ({
      appended: true, key: `${batchId}:video:${index}`,
      title: file.name || '上传的视频',
      size: file.size,
      kind: 'video',
      order: order + index,
      sampling,
      status: 'uploading',
      upload: 0,
    }))
    updateActivity(key, (activity) => ({
      ...activity,
      sources: [...(activity?.sources || []), ...items],
      showActivity: true,
    }))
    items.forEach((item, index) => files.current.set(item.key, { file: list[index], ticket: publicDemo ? {} : null }))
    return Promise.all(items.map(async (source) => {
      const match = (item) => item.key === source.key
      try {
        const job = await sendFile(source.key, (patch) => updateSourceRow(key, match, patch), {
          sessionId: key, sourceOrder: source.order, sampling, signal,
        })
        if (signal.aborted) return null
        const includeScreentext = sampling.ocr_fps !== 0
        const item = sourceFromJob(job, includeScreentext)
        updateSourceRow(key, match, { ...item, upload: 1 })
        if (item.status === 'reading') watchSource(key, job, { includeScreentext })
        return item
      } catch (err) {
        if (!signal.aborted) updateSourceRow(key, match, { status: 'failed', error: err.message, resend: err.resend, followUp })
        return null
      }
    })).then((results) => {
      if (signal.aborted) return []
      const imported = results.filter(Boolean)
      const sourceIds = imported.map((item) => item.id)
      if (followUp && imported.length) askImported(key, session, imported, followUp)
      refreshSessions()
      return sourceIds
    })
  }

  const retrySource = async (source, { transcriptOnly = false } = {}) => {
    let key = conversationId || viewKey
    const kept = !source?.id && files.current.get(source?.key)
    if (!key || (!source?.id && !source?.url && !kept)) return
    const lock = source.id || (conversationId ? source.key || source.url : key)
    if (sourceRetries.current.has(lock)) return
    sourceRetries.current.add(lock)
    const signal = importSignal()
    const match = (item) => (source.key ? item.key === source.key : source.id ? item.id === source.id : item.url === source.url)
    const patch = (value) => {
      if (!signal.aborted) updateSourceRow(key, match, value)
    }
    const watch = (job, options = {}) => {
      const viewSignal = options.viewSignal || (visibleJob.current === job.job_id ? abortRef.current?.signal : null)
      return watchSource(key, job, {
        ...options,
        onVisibleEvent: (event) => {
          if (viewSignal && !viewSignal.aborted) applyLinkEvent(job.job_id, event, job.video?.notes || [])
        },
      })
    }

    updateActivity(key, (activity) => activity && { ...activity, showActivity: true })
    patch({ retrying: true, retryError: '', retryTranscriptOnly: transcriptOnly })
    try {
      if (!source.id) {
        const viewSignal = abortRef.current?.signal
        const session = source.followUp && agentSessions.open(key, initialMessages)
        patch({ status: kept ? 'uploading' : 'resolving', error: '', resend: undefined })
        const options = {
          task: conversationId ? '' : importActivity?.task,
          sampling: source.sampling,
          sessionId: conversationId,
          sourceOrder: source.order,
          signal,
        }
        const job = kept ? await sendFile(source.key, patch, options) : await createLinkJob(source.url, options)
        signal.throwIfAborted()
        const includeScreentext = job.video.kind === 'images' || source.sampling?.ocr_fps !== 0
        if (!conversationId) {
          const root = job.session_id || job.job_id
          moveActivity(key, root)
          key = root
          const retry = importActivity?.retryFiles
          if (retry) await uploadInitialAttachments(root, job.job_id, retry.files, retry.task, signal)
          signal.throwIfAborted()
          if (!viewSignal?.aborted) {
            setConversationId(root)
            displayJob(job, { isImport: true, file: kept?.file, includeScreentext })
            setStage(job.video.kind === 'images' ? 'pictures' : 'chat')
          }
        }
        const next = sourceFromJob(job, includeScreentext)
        patch({ ...next, url: source.url, error: '', retryable: undefined, followUp: null })
        if (source.followUp) askImported(key, session, [next], source.followUp)
        else if (!conversationId && viewSignal?.aborted && kept?.file && importActivity?.autoWatch) {
          submitBackgroundImport(key, [next], videoImportOverview([next], loadSwitches()))
        }
        refreshSessions()
        if (next.status === 'reading') await watch(job, { includeScreentext, viewSignal: conversationId ? null : viewSignal })
        return
      }

      const refreshSource = async () => {
        const job = await getLinkJob(source.id, { signal })
        signal.throwIfAborted()
        const next = sourceFromJob(job)
        patch({ ...next, url: next.url || source.url, error: '', retryError: '' })
        if (visibleJob.current === source.id && !abortRef.current?.signal.aborted) displayJob(job)
        return { job, next }
      }
      if (source.status === 'failed') {
        const { job, next } = await refreshSource()
        if (next.status === 'reading') {
          await watch(job, { waitForSpeech: pendingEvidence(next.transcript), waitForText: pendingEvidence(next.screentext) })
          return
        }
        if (!hasSourceIssue(next)) return
      }

      const { retrying: count, transcript, screentext, since } = await retryLinkJob(source.id, { signal, transcriptOnly })
      signal.throwIfAborted()
      if (!count && !transcript && !screentext) {
        const { job, next } = await refreshSource()
        if (next.status === 'reading') await watch(job, { waitForSpeech: pendingEvidence(next.transcript), waitForText: pendingEvidence(next.screentext) })
        else if (hasSourceIssue(next)) patch({ retryError: '暂时没有可重新执行的解析项' })
        return
      }
      const speech = transcript ? { status: 'running', message: '正在重新转写语音', count: source.transcript?.count || 0 } : null
      const screen = screentext ? { status: 'running', message: '正在重新识别画面文字', count: 0 } : null
      const detail = [count ? `正在补抓 ${count} 帧` : '', speech?.message, screen?.message].filter(Boolean).join('，')
      patch((item) => ({
        status: 'reading',
        error: '',
        missing: Math.max(0, item.missing - count),
        framesDone: count ? false : item.framesDone,
        detail,
        ...(speech ? { transcript: speech } : {}),
        ...(screen ? { screentext: screen } : {}),
      }))
      if (visibleJob.current === source.id && !abortRef.current?.signal.aborted) {
        if (count) {
          setFrames((list) => list.map((frame) => (frame.status === 'missing' && frame.reasonCode !== 'trial'
            ? { ...frame, status: 'pending', reason: '' }
            : frame)))
        }
        setAnalysis((current) => ({
          ...current,
          missing: Math.max(0, current.missing - count),
          ...(speech ? { transcript: speech } : {}),
          ...(screen ? { screentext: screen } : {}),
        }))
        if (speech || screen) setChapterRevision((n) => n + 1)
      }
      await watch({ job_id: source.id, seq: since, running: Boolean(count) }, { waitForSpeech: transcript, waitForText: screentext })
    } catch (err) {
      patch(source.id ? { retryError: err.message } : { status: 'failed', error: err.message, retryable: err.retryable, resend: err.resend })
    } finally {
      sourceRetries.current.delete(lock)
      patch({ retrying: false })
    }
  }

  const retryMissing = () => retrySource(importActivity?.sources.find((item) => item.id === sourceJob) || { id: sourceJob })

  const start = useCallback(async (request) => {
    const { file, task, command = null, skipMatch = false, links = null, images = null, attachments = null, sampling = null, trigger = document.activeElement, onAccepted } = request
    if (archivedCommand(task, command)) {
      setImportError(ARCHIVED_HINT)
      return
    }
    if (requestScope(task).deviceOnly || navigationRef.current) return
    if (publicDemo && member && !member.user) {
      setWaitingImport(request)
      setMemberDialog({
        mode: 'register',
        importing: importSummary(request),
        reason: '登录后才能导入视频和提问。',
        entranceOrigin: captureWindowOrigin(trigger),
      })
      return
    }
    onAccepted?.()
    setStudyView(null)
    sessionRequestRef.current?.abort()
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const { signal } = controller
    const draftKey = `import-${++importSequence.current}`
    setConversationId(null)
    setViewKey(draftKey)
    setAnalysis(EMPTY_ANALYSIS)
    setFrames([])
    setNotice('')
    onResetExtras?.()
    setUploadProgress(0)
    setVideo(null)
    setImportError('')
    setCoverage(null)
    setInitialMessages([])
    setTimelineOpen(false)
    setTimelineTime(0)
    setWorkbenchOpen(false)
    setSeek(null)
    if (links?.length || file || images?.length) {
      await runImport({ links, file, images, attachments, task, command, skipMatch, sampling }, draftKey, signal)
      return
    }

    const nextMeta = SAMPLE_META
    const openSample = () => {
      setMeta(nextMeta)
      setMaskMounted(!mobile)
      setStage('uploading')
    }
    try {
      if (mobile) {
        if (!await wipeThrough(openSample)) return
        signal.throwIfAborted()
      } else openSample()
      const { mockUpload } = await import('../api/mock')
      signal.throwIfAborted()
      const uploaded = await mockUpload(null, {
        onProgress: (progress) => { if (!signal.aborted) setUploadProgress(progress) },
        signal,
      })
      signal.throwIfAborted()
      setVideo({ videoId: uploaded.video_id, task })
      if (mobile) {
        if (!await wipeThrough(() => setStage('analyzing'))) return
      } else {
        await waitMaskEnter(signal)
        signal.throwIfAborted()
        setStage('analyzing')
        await exitMask(signal)
        setMaskMounted(false)
      }
      signal.throwIfAborted()

      setAnalysis((a) => ({ ...a, meta: true }))
      const total = pickFrameCount(nextMeta.duration)
      setAnalysis((a) => ({ ...a, total }))
      const list = syntheticFrames(total, nextMeta.duration, {
        surface: token('--bg-surface-alt'),
        line: token('--border-strong'),
        ink: token('--text-secondary'),
      })
      for (let i = 0; i < list.length; i += 1) {
        await new Promise((r) => setTimeout(r, 80))
        if (signal.aborted) throw new DOMException('aborted', 'AbortError')
        setFrames(list.slice(0, i + 1))
        setAnalysis((a) => ({ ...a, frames: i + 1 }))
      }
      await new Promise((r) => setTimeout(r, 600))
      signal.throwIfAborted()
      setFrames(list)
      setAnalysis((a) => ({ ...a, index: true }))
      setStage('ready')
    } catch (err) {
      if (!signal.aborted && err.name !== 'AbortError') setNotice(err.message)
    }
  }, [publicDemo, member, mobile, setWorkbenchOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!waitingImport || !member?.user) return
    setWaitingImport(null)
    void start(waitingImport)
  }, [waitingImport, member, start])

  const resetImportMedia = useCallback(() => {
    setMaskMounted(false)
    setFrames([])
    setMeta(null)
    setVideo(null)
    setAnalysis(EMPTY_ANALYSIS)
    setUploadProgress(0)
    setNotice('')
    setCoverage(null)
  }, [])

  return {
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
  }
}
