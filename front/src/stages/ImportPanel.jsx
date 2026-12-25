import React, { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { IconClose, IconFilm, IconImage, IconLink, IconPlus, IconSliders, IconSwarm } from '../components/Icons'
import { ARCHIVED_HINT, archivedCommand, QUIZ_COMMAND } from '../lib/commands'
import { useCommandMenu } from '../components/CommandMenu'
import { resolveTask, videoOnly } from '../lib/taskIntent'
import { MODEL_HINT, needsVehicleModel, requestScope } from '../lib/requestScope'
import { MAX_IMAGES as MAX_QUESTION_IMAGES, SWITCHES_EVENT, loadSwitches, setComposerSwitch } from '../lib/composerSwitches'
import { extractLinks, withoutLinks, MAX_IMPORT_LINKS } from '../lib/links'
import { normalizeOcrMode } from '../lib/ocrMode'
import { forgetImportDraft, readImportDraft } from '../lib/importDraft'
import { linkFrameUrl, resolveLink } from '../api/client'
import { fmtAgo, fmtBytes, fmtClock } from '../lib/format'
import { animateWindowFrom, captureWindowOrigin } from '../lib/window-motion'
import { PLATFORM_NAMES, linkPlatform, platformName } from '../lib/platforms'
import { WORKSPACE_CONTENT } from '../config/workspace'
import PromptReel from '../components/PromptReel'
import StartTiles from '../components/StartTiles'
import SamplingOptions, { DEFAULT_SAMPLING, customized, presetLabel, samplingSpec } from '../components/SamplingOptions'
import '../styles/terminal.css'
import { lazyDecoration } from '../components/lazyPart'

const HomeBackdrop = lazyDecoration(() => import('../components/HomeBackdrop'))
const MAX_PICTURES = 60
const KNOWN_SOURCES = ['bilibili', 'douyin', 'redbook', 'kuaishou', 'wechat_channels'] // named in the terminal's bar
const RECENT = 4
const SAMPLING_KEY = 'import.sampling'
export function loadSampling() {
  try {
    const saved = JSON.parse(localStorage.getItem(SAMPLING_KEY) || '{}')
    return { ...DEFAULT_SAMPLING, ...saved, ocr_mode: normalizeOcrMode(saved?.ocr_mode) }
  } catch {
    return DEFAULT_SAMPLING
  }
}

function isImage(file) {
  return file.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(file.name)
}

function isVideo(file) {
  return file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)
}

// A picture for each of the first questions (components/StartTiles.jsx).
const STARTS = [
  ['· · · · · · · · · · · ·', '· · · · · {┌    ┐}· · · ·', '· · · · ·   {██}  · · · ·', '· · · · · {└    ┘}· · · ·', '· · · · · · · · · · · ·'],
  ['[1]──┐', '     ├──{[2]}──┐', '     │       ├──[3]', '     │       │', '═════╧═══════╧══════▶'],
  ['        {█}', '  ▂     {█}  ▄', '  █ ▄ ▂ {█}  █   ▂ ▆', '▂ █ █ █ {█}▆ █ ▄ █ █ ▂', '────────{▲}───────────'],
  ['┌───────────────────┐', '│ {██}  ━━━━━━━━━━━━  │', '│     ━━━━━━━       │', '│ {██}  ━━━━━━━━━━    │', '└───────────────────┘'],
]

/** Under the terminal of a new conversation: what was looked at last, or what to begin with. */
function Recent({ sessions, onOpen, onAll, onAsk }) {
  if (!sessions.length) {
    return <StartTiles title="可以这样开始" items={WORKSPACE_CONTENT.suggestions.map(({ title, description, question }, i) => (
      { name: title, description, drawing: STARTS[i], title: question, onClick: () => onAsk(question) }))} />
  }
  return (
    <section className="recent" aria-labelledby="recent-title">
      <header className="recent__head">
        <h3 id="recent-title">接着看</h3>
        {onAll && sessions.length > RECENT ? <button type="button" className="link-btn" onClick={onAll}>全部 {sessions.length} 个</button> : null}
      </header>
      <ul>
        {sessions.slice(0, RECENT).map((s) => (
          <li key={s.id}>
            <button type="button" onClick={() => onOpen(s.id)} title={s.title}>
              <span className="recent__frame">
                {s.cover_index != null ? <img src={linkFrameUrl(s.id, s.cover_index)} alt="" loading="lazy" /> : null}
                <b>{s.kind === 'images' ? `${s.image_count || s.frames_total} 张` : fmtClock(s.duration)}</b>
              </span>
              <span className="recent__title">{s.title || s.video_id}</span>
              <span className="recent__meta">{[platformName(s.platform), s.questions ? `${s.questions} 问` : '未提问', fmtAgo(s.updated)].filter(Boolean).join(' · ')}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function ImportPanel({ compact = false, active = true, covered = false, sessions = [], onOpenSession, onShowSessions, notice = '', onStart, slideRef, externalError = '', onClearError, onShowAccounts, publicDemo = false }) {
  const [file, setFile] = useState(null)
  const [pics, setPics] = useState([])
  const [picPreviews, setPicPreviews] = useState([])
  const [draft, setDraft] = useState(readImportDraft)
  const [attachedLinks, setAttachedLinks] = useState([])
  const [resolvedMeta, setResolvedMeta] = useState({})
  const resolvedRef = useRef(new Set())
  const [sampling, setSamplingState] = useState(loadSampling)
  const [swarm, setSwarmState] = useState(() => Boolean(loadSwitches().swarm))
  const [samplingOpen, setSamplingOpen] = useState(false)

  useEffect(forgetImportDraft, [])

  useEffect(() => {
    const onSync = (event) => setSwarmState(Boolean((event.detail || loadSwitches()).swarm))
    window.addEventListener(SWITCHES_EVENT, onSync)
    return () => window.removeEventListener(SWITCHES_EVENT, onSync)
  }, [])

  const toggleSwarm = () => {
    const next = !swarm
    setSwarmState(next)
    setComposerSwitch('swarm', next)
  }
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const [command, setCommand] = useState(null)
  const [skipMatch, setSkipMatch] = useState(false)
  const inputRef = useRef(null)
  const draftRef = useRef(null)
  const offered = useRef('') // the request typed into the empty line just now
  const samplingButtonRef = useRef(null)
  const samplingDialogRef = useRef(null)
  const samplingOrigin = useRef(null)

  const links = [...new Set([...attachedLinks, ...extractLinks(draft)])]
  const task = withoutLinks(draft)
  const hasVideoSource = Boolean(file || links.length)
  const questionAttachments = hasVideoSource ? pics : []
  const pictures = !hasVideoSource && pics.length > 0
  const planned = resolveTask(links.length && archivedCommand(draft) ? draft : task, command,
    { pictures, screenshots: questionAttachments.length, skipMatch })
  const automatic = planned.lookup ? '截图定位' : planned.inferred ? (planned.investigation ? '自主规划' : planned.command) : null
  const { deviceOnly } = requestScope(task)
  useEffect(() => { if (!task.trim() || command) setSkipMatch(false) }, [task, command])
  const tasks = useCommandMenu({
    id: 'import-task-menu', inputRef: draftRef, draft: task, command, pictures,
    canGenerateQuiz: !publicDemo, enabled: active,
    onChange: key => { setCommand(key); clearError() },
    clearTrigger: () => { setAttachedLinks(links); setDraft('') },
  })

  useEffect(() => {
    if (pictures && videoOnly(command)) setCommand(null)
  }, [pictures, command])
  const selectedCommand = tasks.selected
  useEffect(() => {
    if (!hasVideoSource || !pics.length) {
      setPicPreviews([])
      return undefined
    }
    const urls = pics.map((item) => URL.createObjectURL(item))
    setPicPreviews(urls)
    return () => urls.forEach((url) => URL.revokeObjectURL(url))
  }, [hasVideoSource, pics])

  useEffect(() => {
    if (deviceOnly || planned.error) return undefined
    const pending = links.filter((url) => !resolvedRef.current.has(url))
    if (!pending.length) return undefined
    const ctrl = new AbortController()
    for (const url of pending) {
      resolvedRef.current.add(url)
      resolveLink(url, { signal: ctrl.signal }).then((meta) => {
        if (!ctrl.signal.aborted && meta?.title) {
          setResolvedMeta((prev) => ({ ...prev, [url]: meta }))
        }
      }).catch(() => {
        resolvedRef.current.delete(url)
      })
    }
    return () => ctrl.abort()
  }, [links.join('|'), deviceOnly, planned.error]) // eslint-disable-line react-hooks/exhaustive-deps
  const mode = file ? 'file' : links.length > 1 ? 'links' : links.length ? 'link' : pics.length ? 'images' : 'empty'
  const shownError = error || externalError
  const sendLabel = mode === 'images' ? '读取图片' : mode === 'link' ? '解析链接'
    : mode === 'links' ? `解析 ${links.length} 个链接` : '开始解析'
  const hint = links.length > MAX_IMPORT_LINKS ? `一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接`
    : hasVideoSource && pics.length > MAX_QUESTION_IMAGES ? `配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图，请移除多余截图`
    : automatic ? '自动匹配 · ' + automatic
    : skipMatch ? '本轮普通问答'
    : hasVideoSource && pics.length && !task ? '已附带提问截图；不写问题就默认问「我卡在哪一步、下一步怎么做」'
    : mode === 'empty' ? WORKSPACE_CONTENT.sources : ''

  useLayoutEffect(() => {
    if (!samplingOpen) return
    const dialog = samplingDialogRef.current
    if (!active) {
      dialog.close()
      setSamplingOpen(false)
      return
    }
    dialog.showModal()
    return animateWindowFrom(dialog, samplingOrigin.current)
  }, [active, samplingOpen])

  const clearError = () => {
    setError('')
    onClearError?.()
  }
  const clearMedia = () => {
    setFile(null)
    setPics([])
  }
  const removeQuestionImage = (index) => {
    clearError()
    setPics((list) => list.filter((_, i) => i !== index))
    draftRef.current?.focus({ preventScroll: true })
  }
  const setSampling = (next) => {
    setSamplingState(next)
    try {
      localStorage.setItem(SAMPLING_KEY, JSON.stringify(next))
    } catch {
      // Private mode can prevent saving the setting across visits.
    }
  }
  const closeSampling = () => {
    samplingDialogRef.current?.close()
    setSamplingOpen(false)
    samplingButtonRef.current?.focus({ preventScroll: true })
  }
  const accept = (picked, { appendImages = false } = {}) => {
    const files = [...(picked || [])]
    if (!files.length) return
    const imageFiles = files.filter(isImage)
    const videoFiles = files.filter(isVideo)
    if (imageFiles.length + videoFiles.length !== files.length) {
      setError('请选择 MP4、MOV、WEBM 等视频文件，或者图片')
      return
    }
    if (videoFiles.length > 1) {
      setError('一次只能导入一个视频，请重新选择')
      return
    }
    if (videoFiles.length === 1) {
      const nextPics = imageFiles.length ? imageFiles : pics
      if (nextPics.length > MAX_QUESTION_IMAGES) {
        setError(`配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图`)
        return
      }
      clearError()
      setAttachedLinks([])
      setDraft(task)
      setFile(videoFiles[0])
      setPics(nextPics)
      draftRef.current?.focus({ preventScroll: true })
      return
    }
    if (hasVideoSource) {
      if (pics.length + imageFiles.length > MAX_QUESTION_IMAGES) {
        setError(`配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图`)
        return
      }
      clearError()
      setPics((list) => [...list, ...imageFiles])
      draftRef.current?.focus({ preventScroll: true })
      return
    }
    const nextPics = appendImages ? [...pics, ...imageFiles] : imageFiles
    if (nextPics.length > MAX_PICTURES) {
      setError(`一次最多 ${MAX_PICTURES} 张图片`)
      return
    }
    clearError()
    setFile(null)
    setPics(nextPics)
    draftRef.current?.focus({ preventScroll: true })
  }
  // A file may be let go anywhere on the page; without this the browser would leave the page to open it.
  const acceptRef = useRef(accept)
  acceptRef.current = accept
  useEffect(() => {
    if (!active) return undefined
    const withFiles = (event) => event.dataTransfer?.types?.includes('Files')
    const over = (event) => {
      if (!withFiles(event)) return
      event.preventDefault()
      if (!covered) setDragging(true)
    }
    const leave = (event) => { if (!event.relatedTarget) setDragging(false) }
    const drop = (event) => {
      if (!withFiles(event)) return
      event.preventDefault()
      setDragging(false)
      if (!covered) acceptRef.current(event.dataTransfer.files)
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [active, covered])
  const paste = (event) => {
    const pastedImages = [...(event.clipboardData?.files || [])].filter(isImage)
    const pasted = event.clipboardData?.getData('text/plain') || ''
    const pastedLinks = extractLinks(pasted)
    if (!pastedImages.length && !pastedLinks.length) return
    event.preventDefault()
    if (pastedLinks.length) {
      const totalImages = pics.length + pastedImages.length
      if (totalImages > MAX_QUESTION_IMAGES) {
        setError(`配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图，请先移除多余图片`)
        return
      }
      clearError()
      setFile(null)
      setAttachedLinks([...new Set([...links, ...pastedLinks])])
      if (pastedImages.length) setPics((list) => [...list, ...pastedImages])
      // Keep requests pasted alongside a link, but don't turn a platform's share caption into a question.
      const share = pasted.replace(/【[^】]*】(?:\s*[-–—]?\s*哔哩哔哩)?/g, '').trim()
      const words = withoutLinks(share)
      const limits = requestScope(words)
      // A separate line or words following the URL can be a scope, time, or ordinary question.
      const request = words && (share.startsWith(pastedLinks[0]) || share.includes('\n')
        || !limits.web || !limits.papers || resolveTask(words).inferred || resolveTask(words).command || /^\/|[?？]$/.test(words))
      // An unavailable task must survive paste so Enter and the send button
      // both show the reason instead of silently importing a bare link.
      const retained = archivedCommand(share) ? (archivedCommand(words) ? words : share) : request && words
      setDraft([task, retained].filter(Boolean).join('\n'))
      tasks.edit()
      return
    }
    accept(pastedImages, { appendImages: true })
  }
  const removeLink = (url) => {
    clearError()
    setAttachedLinks(links.filter(link => link !== url))
    setDraft(task)
    draftRef.current?.focus({ preventScroll: true })
  }
  const changeDraft = (text) => {
    setDraft(text)
    tasks.edit()
    clearError()
    if (file && extractLinks(text).length) setFile(null)
  }
  const submit = (event) => {
    if (tasks.composing.current) return
    if (deviceOnly) {
      setError('仅本机处理时不会上传或解析新素材。请在已导入的视频中使用本机表情分析。')
      return
    }
    if (planned.error) {
      setError(planned.error)
      return
    }
    if (!skipMatch && !videoOnly(planned.command) && needsVehicleModel(planned.question)) {
      setError(MODEL_HINT)
      return
    }
    if (links.length > MAX_IMPORT_LINKS) {
      setError(`一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接`)
      return
    }
    if (hasVideoSource && pics.length > MAX_QUESTION_IMAGES) {
      setError(`配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图，请移除多余截图`)
      return
    }
    if (pictures && videoOnly(planned.command)) {
      setError(planned.command + '需要视频，请更换素材或移除任务。')
      return
    }
    if (publicDemo && planned.command === QUIZ_COMMAND) {
      setError('视频出题目前仅在本机开放。')
      return
    }
    if (questionAttachments.length && [QUIZ_COMMAND, '表情分析'].includes(planned.command)) {
      setError(planned.command + '使用当前视频，请先移除截图。')
      return
    }
    tasks.close()
    const request = { task, command, skipMatch: skipMatch && !planned.command, trigger: event?.currentTarget,
      onAccepted: () => setSkipMatch(false) }
    if (mode === 'images') onStart({ images: pics, ...request })
    else if (mode === 'file') onStart({ file, attachments: questionAttachments, sampling: samplingSpec(sampling, { swarm }), ...request })
    else if (links.length) onStart({ links, attachments: questionAttachments, sampling: samplingSpec(sampling, { swarm }), ...request })
    else {
      setError('请先粘贴视频链接，或用「＋」上传视频或图片')
      draftRef.current?.focus()
    }
  }

  const entry = (
      <div className="import-entry">
        <div
          ref={slideRef}
          className={`import-slide home-composer__box term ink${dragging ? ' is-dragging' : ''}${mode !== 'empty' ? ' has-file' : ''}`}
        >
          <input ref={inputRef} type="file" accept="video/*,.mkv,.m4v,image/*" multiple hidden
            onChange={(event) => { accept(event.target.files); event.target.value = '' }} />
          <div className="term__head" aria-hidden="true">
            <span className="term__name">frameseek</span>
            <span className="term__tags">
              {KNOWN_SOURCES.map((id) => <span key={id} data-on={links.some((url) => linkPlatform(url)?.id === id) || undefined}>{PLATFORM_NAMES[id].replace(' ', '')}</span>)}
            </span>
          </div>
          <div className="import-slide__body home-composer__body">
            {tasks.menu}
            {notice ? <p className="term__out term__notice" role="status">{notice}</p> : null}
            {links.length || file || pics.length ? (
              <ul className="home-composer__attachments" aria-label="已添加内容">
                {links.map((url, i) => {
                  const source = linkPlatform(url)
                  const meta = resolvedMeta[url]
                  const baseLabel = source?.id ? `${source.name}链接` : '网页链接'
                  const label = meta?.title
                    ? `${meta.title.slice(0, 28)}${meta.title.length > 28 ? '…' : ''}${meta.duration ? ` · ${fmtClock(meta.duration)}` : ''}`
                    : baseLabel
                  return (
                    <li key={url} className="home-composer__attachment" title={meta?.title ? `${meta.title}
${url}` : url} data-platform={source?.id || undefined}>
                      <IconLink size={15} />
                      <span>{links.length > 1 ? `${i + 1}. ` : ''}{label}</span>
                      <button type="button" aria-label={`移除${baseLabel}${links.length > 1 ? ` ${i + 1}` : ''}`} onClick={() => removeLink(url)}><IconClose size={14} /></button>
                    </li>
                  )
                })}
                {file ? (
                  <li className="home-composer__attachment">
                    <IconFilm size={15} />
                    <span>{file.name} · {fmtBytes(file.size)}</span>
                    <button type="button" aria-label="移除视频" onClick={() => { setFile(null); clearError(); draftRef.current?.focus() }}><IconClose size={14} /></button>
                  </li>
                ) : null}
                {hasVideoSource && pics.length ? pics.map((pic, index) => (
                  <li key={`${pic.name}-${pic.size}-${pic.lastModified}-${index}`} className="home-composer__attachment" title={pic.name}>
                    {picPreviews[index] ? <img className="home-composer__attachment-thumb" src={picPreviews[index]} alt="" /> : <IconImage size={15} />}
                    <span>提问截图 {index + 1}</span>
                    <button type="button" aria-label={`移除提问截图 ${index + 1}`} onClick={() => removeQuestionImage(index)}><IconClose size={14} /></button>
                  </li>
                )) : null}
                {!hasVideoSource && pics.length ? (
                  <li className="home-composer__attachment">
                    <IconImage size={15} />
                    <span>{pics.length} 张图片</span>
                    <button type="button" aria-label="移除图片" onClick={() => { clearMedia(); clearError(); draftRef.current?.focus() }}><IconClose size={14} /></button>
                  </li>
                ) : null}
              </ul>
            ) : null}
            {active && tasks.token}
            <div className="home-composer__prompt term__line">
              <span className="term__mark" aria-hidden="true">&gt;</span>
              {mode === 'empty' && !draft && !selectedCommand ? <PromptReel lines={WORKSPACE_CONTENT.prompts} field={draftRef} offered={offered} /> : null}
              <textarea {...tasks.inputProps} ref={draftRef} id="import-question" className="import-control__link home-composer__input term__input" rows={1}
                value={draft} aria-label="视频链接或问题" aria-describedby="import-link-hint" autoCapitalize="off"
                placeholder={selectedCommand ? `已选 /${selectedCommand.key}，粘贴视频链接或补充说明` : hasVideoSource && pics.length ? '写下关于截图的问题，直接发送也可以' : mode !== 'empty' ? '写下你想整理或提问的内容，也可再附截图' : '粘贴视频链接，或写下问题'}
                onChange={(event) => changeDraft(event.target.value)} onPaste={paste}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight' && !draft && offered.current) { // as a shell completes what it suggests
                    event.preventDefault()
                    changeDraft(offered.current)
                    return
                  }
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                  if (tasks.composing.current) {
                    if (event.key === 'Enter') event.preventDefault()
                    return
                  }
                  if (event.key === 'Enter' && !event.shiftKey && archivedCommand(event.currentTarget.value, command)) {
                    event.preventDefault()
                    setError(ARCHIVED_HINT)
                    return
                  }
                  const ready = mode !== 'empty' && task.startsWith('/') && planned.command && !command && !tasks.manual
                  if (!(ready && event.key === 'Enter') && tasks.onKeyDown(event)) return
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    submit(event)
                  }
                }} />
            </div>
            <p id="import-link-hint" className={mode === 'empty' && !automatic && !skipMatch ? 'sr-only' : 'term__out home-composer__hint'} aria-live="polite" hidden={!hint}>{hint}
              {automatic && <button type="button" className="task-dismiss" aria-label="取消自动匹配"
                onClick={() => { setSkipMatch(true); draftRef.current?.focus() }}>取消匹配</button>}
            </p>
          </div>
          {!compact && sessions.length ? (
            <div className="term__pane" data-exit>
              <p>上次看到</p>
              <ul>
                {sessions.slice(0, 2).map((s) => (
                  <li key={s.id}><button type="button" className="term__word" title={s.title} onClick={() => onOpenSession(s.id)}>
                    <span>{s.title || s.video_id}</span><i>{fmtAgo(s.updated)}</i>
                  </button></li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="home-composer__toolbar term__foot" data-exit>
            <button type="button" className="home-composer__tool home-composer__upload" aria-label="上传文件" title="上传视频或图片" onClick={() => inputRef.current?.click()}>
              <IconPlus size={16} /><span>上传</span>
            </button>
            {mode !== 'images' ? (
              <>
                <button ref={samplingButtonRef} type="button" className="home-composer__tool import-entry__sampling"
                  data-custom={sampling.preset !== 'auto' || customized(sampling) || undefined}
                  onClick={(event) => {
                    samplingOrigin.current = captureWindowOrigin(event.currentTarget)
                    setSamplingOpen(true)
                  }} aria-haspopup="dialog" aria-expanded={samplingOpen} aria-controls="import-sampling-dialog">
                  <IconSliders size={16} /> <span className="home-composer__tool-label"><span className="import-chip__prefix">解析设置 </span><span className="import-chip__value">{presetLabel(sampling)}{customized(sampling) ? ' · 自定义' : ''}</span></span>
                </button>
                <button type="button" className="home-composer__tool import-entry__swarm"
                  data-on={swarm || undefined} aria-pressed={swarm}
                  onClick={toggleSwarm}
                  title={`蜂群并行观看：派多个子代理并行切片预览与跨片核验，长视频更快（${swarm ? '已开启' : '已关闭'}）`}>
                  <IconSwarm size={16} /> <span className="home-composer__tool-label">蜂群</span>
                </button>
              </>
            ) : null}
            {tasks.button}
            <button type="button" className="import-control__submit home-composer__send term__run" data-idle={mode === 'empty' || undefined}
              aria-label={sendLabel} title={sendLabel} onClick={submit}>
              <span>{sendLabel}</span><span className="home-composer__go" aria-hidden="true">↵</span>
            </button>
          </div>
        </div>
        {samplingOpen ? (
          <dialog ref={samplingDialogRef} id="import-sampling-dialog" className="sheet sampling-dialog" aria-labelledby="import-sampling-title"
            onCancel={(event) => { event.preventDefault(); closeSampling() }}
            onClick={(event) => { if (event.target === event.currentTarget) closeSampling() }}>
            <SamplingOptions value={sampling} onChange={setSampling} onClose={closeSampling} />
          </dialog>
        ) : null}
        {shownError ? (
          <p className="field-error" role="alert">
            {shownError}
            {/「账号」/.test(shownError) && onShowAccounts ? (
              <button type="button" className="field-error__action" onClick={(event) => onShowAccounts(/元宝|视频号/.test(shownError) ? 'yuanbao' : /小红书/.test(shownError) ? 'xiaohongshu' : 'bilibili', event.currentTarget)}>去扫码登录</button>
            ) : null}
          </p>
        ) : null}
      </div>
  )

  if (compact) {
    return (
      <div className="chat-lobby__scroll">
        <section className="chat-lobby__import" aria-label="新会话素材">
          <div className="chat-lobby__hero">
            <h2 className="chat-lobby__title">开始新的视频分析</h2>
            <p className="chat-lobby__subtitle">粘贴任意视频链接，或拖入本地视频与图片，一键整理图文与知识卡片</p>
          </div>
          {entry}
          <Recent sessions={sessions} onOpen={onOpenSession} onAll={onShowSessions}
            onAsk={(question) => { changeDraft(question); draftRef.current?.focus() }} />
        </section>
      </div>
    )
  }
  return (
    <section className="magazine-hero">
      <Suspense fallback={null}><HomeBackdrop active={active && !covered && !samplingOpen} quiet={Boolean(draft)} /></Suspense>
      <div className="home-intro" data-exit>
        <h1 className="magazine-hero__title">
          {WORKSPACE_CONTENT.title.map((line) => <span key={line}>{line}</span>)}
          <span className="magazine-hero__lit" data-backdrop="" aria-hidden="true">
            <span className="magazine-hero__copy">{WORKSPACE_CONTENT.title.map((line) => <span key={line}>{line}</span>)}</span>
          </span>
        </h1>
        <p className="magazine-hero__description">
          <span className="home-desc--desktop">{WORKSPACE_CONTENT.description}</span>
          <span className="home-desc--mobile">{WORKSPACE_CONTENT.descriptionMobile}</span>
        </p>
      </div>
      {entry}
    </section>
  )
}
