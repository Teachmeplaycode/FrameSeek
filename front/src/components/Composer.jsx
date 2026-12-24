import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import gsap from 'gsap'
import { CommandIcon, IconBook, IconClose, IconFilm, IconGlobe, IconImage, IconMore, IconPlus, IconSend, IconSlashCommand, IconStop, IconSwarm } from './Icons'
import { extractLinks } from '../lib/links'
import { fmtTime, frameNo } from '../lib/format'
import { prefersReducedMotion } from '../lib/motion'
import { useMedia } from '../lib/useMobileViewport'
import { COMMANDS, commandFor, QUIZ_COMMAND, quizCommandInput } from '../lib/commands'
import '../styles/terminal.css'
import '../styles/chat-composer.css'

// Input bar in the manner of React Bits' PromptBar, trimmed to what this app uses: a growing text
// field, switches for the tools a question may use, a "/" menu of common tasks, the frames attached
// from the timeline, and send / stop.

export { COMMANDS } from '../lib/commands'

export const SWITCHES_EVENT = 'composer:switches'
const SWITCHES_KEY = 'composer.switches'

const SWITCHES = [
  { key: 'web', label: '联网', Icon: IconGlobe, title: '允许搜索网页和阅读网页' },
  { key: 'papers', label: '论文', Icon: IconBook, title: '允许检索学术论文' },
  { key: 'swarm', label: '蜂群', Icon: IconSwarm, title: '蜂群并行观看：派多个子代理并行切片预览与跨片核验（长视频更快）', videoOnly: true },
]

export const loadSwitches = () => {
  try {
    return { web: true, papers: true, ...JSON.parse(localStorage.getItem(SWITCHES_KEY) || '{}') }
  } catch {
    return { web: true, papers: true }
  }
}

export function saveSwitches(next) {
  try {
    localStorage.setItem(SWITCHES_KEY, JSON.stringify(next))
  } catch {
    // private mode: the switch still works for this session
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SWITCHES_EVENT, { detail: next }))
  }
  return next
}

export function setComposerSwitch(key, value) {
  return saveSwitches({ ...loadSwitches(), [key]: value })
}

export function syncDefaultSwarm(agentMode) {
  if (!agentMode) return
  try {
    const raw = JSON.parse(localStorage.getItem(SWITCHES_KEY) || '{}')
    if (typeof raw.swarm === 'boolean') return
  } catch {
    // proceed with runtime broadcast
  }
  if (agentMode === 'swarm') setComposerSwitch('swarm', true)
}

export const MAX_IMAGES = 4
export const STUCK = '我跟着做卡在这一步了，帮我看看我现在在视频的哪一步、哪里不一样、下一步该怎么做？'
const isImageFile = (file) => file.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(file.name)
const isVideoFile = (file) => file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)
// Grey completion after the caret (Tab takes it) only where there is a keyboard and a mouse.
const canComplete = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)').matches)

function SelectedCommand({ command, onRemove }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return (
    <section className="composer__command" data-command={command.key} aria-label="已选任务">
      <div className="composer__command-head">
        <span className="command-chip">
          <CommandIcon name={command.icon} size={14} />
          <span className="command-chip__kind">{command.kind === 'skill' ? '技能' : '任务'}</span>
          <strong>/{command.key}</strong>
          <button type="button" className="command-chip__remove" aria-label="移除任务" title={`移除${command.key}`} onClick={onRemove}>
            <IconClose size={13} />
          </button>
        </span>
        <button type="button" className="composer__instruction-toggle" aria-expanded={expanded} aria-controls={id}
          onClick={() => setExpanded((value) => !value)}>{expanded ? '收起指令' : '查看指令'}</button>
      </div>
      {expanded ? <div id={id} className="composer__instruction"><span>内置指令</span><p>{command.text}</p>
        {['细看', '慢放'].includes(command.key) ? <small>补充的时间范围会替代默认范围。</small> : null}
      </div> : null}
    </section>
  )
}

// clip { start, end }: a stretch framed on the timeline, sent with the question (which may then be empty).
// suggestions [{ question }]: small pills above the box, sent with a click (onSuggest).
// stuckPill: lead the pills with one that picks a screenshot ("where am I stuck?"), for tutorials.
// onUpload(file) → { id, url }: a picture for the question (button, paste or drop); a question with
//   pictures and no text asks where the person is stuck.
// complete(text, signal) → the rest of the question; hints: questions to complete from without asking.
export default function Composer({ sourceControl = null, draft, setDraft, command = null, setCommand, running, stopping = false, blocked = false, onSend, onStop, selected, onRemoveFrame, onClearSelection, onPickFrames, scopeNote, clip = null, onClearClip = null,
  canGenerateQuiz = false, canImportLinks = false, linksToImport = 0, suggestions = [], onSuggest = null, stuckPill = false, attachmentSourceId = null,
  onUpload = null, onUploadVideo = null, complete = null, hints = [], timeline = null, pictures = false }) {
  const [switches, setSwitches] = useState(loadSwitches)
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [manualMenu, setManualMenu] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef(null)
  const [focused, setFocused] = useState(false)
  const blurTimerRef = useRef(null)
  useEffect(() => () => clearTimeout(blurTimerRef.current), [])
  const onInputFocus = () => {
    clearTimeout(blurTimerRef.current)
    setFocused(true)
  }
  const onInputBlur = () => {
    clearTimeout(blurTimerRef.current)
    // Delay compacting past mouseup/click so clicking a control in the chat never shifts under the pointer.
    blurTimerRef.current = setTimeout(() => setFocused(false), 220)
  }
  const menuRef = useRef(null)
  const inputRef = useRef(null)
  const fileRef = useRef(null)
  const [uploads, setUploads] = useState([])
  const images = uploads.filter((image) => image.sourceId === attachmentSourceId)
  const [ghost, setGhost] = useState('') // the predicted rest of the question
  const uploading = images.some((im) => !im.id && !im.error)
  const ready = images.filter((im) => im.id)

  const selectedCommand = commandFor(command)
  const quiz = selectedCommand?.key === QUIZ_COMMAND || (!selectedCommand && quizCommandInput(draft) !== null)
  const slash = /^\/(\S*)$/.exec(draft)
  const query = slash?.[1] || ''
  const matches = useMemo(() => COMMANDS.filter((c) => c.key.includes(query)
    && (c.key !== QUIZ_COMMAND || canGenerateQuiz)), [query, canGenerateQuiz])
  const menuOpen = (manualMenu || Boolean(slash)) && matches.length > 0 && !dismissed

  useLayoutEffect(() => {
    if (menuOpen && menuRef.current && !prefersReducedMotion()) {
      gsap.fromTo(menuRef.current, { opacity: 0, y: 6, scale: 0.98 }, { opacity: 1, y: 0, scale: 1, duration: 0.16, ease: 'power2.out' })
    }
  }, [menuOpen])
  useLayoutEffect(() => {
    if (menuOpen) menuRef.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [menuOpen, active, query])

  useEffect(() => {
    const onSync = (event) => setSwitches(event.detail || loadSwitches())
    window.addEventListener(SWITCHES_EVENT, onSync)
    return () => window.removeEventListener(SWITCHES_EVENT, onSync)
  }, [])

  useEffect(() => {
    if (!moreOpen) return undefined
    const close = (e) => {
      if (e.type === 'keydown' ? e.key === 'Escape' : !moreRef.current?.contains(e.target)) setMoreOpen(false)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', close)
    }
  }, [moreOpen])

  const toggle = (key) => setSwitches((s) => saveSwitches({ ...s, [key]: !s[key] }))

  const pick = (cmd) => {
    setCommand?.(cmd.key)
    // A pure slash trigger is navigation, while existing user notes stay untouched.
    if (slash) setDraft('')
    setManualMenu(false)
    setDismissed(true)
    setGhost('')
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  const removeCommand = () => {
    setCommand?.(null)
    setManualMenu(false)
    setDismissed(true)
    setGhost('')
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  const openImagePicker = () => {
    if (!fileRef.current) return
    fileRef.current.accept = 'image/*'
    fileRef.current.multiple = true
    fileRef.current.click()
  }
  const openVideoPicker = () => {
    if (!fileRef.current) return
    fileRef.current.accept = 'video/*,.mkv,.m4v'
    fileRef.current.multiple = true
    fileRef.current.click()
  }
  const addFiles = (files) => {
    if (quiz) return
    const picked = [...(files || [])]
    if (!picked.length) return
    const videos = onUploadVideo ? picked.filter(isVideoFile) : []
    if (videos.length) onUploadVideo(videos, { ...switches })
    if (!onUpload) return
    const pictures = picked.filter(isImageFile).slice(0, MAX_IMAGES - images.length)
    for (const file of pictures) {
      const key = `${Date.now()}-${Math.random()}`
      const preview = URL.createObjectURL(file)
      setUploads((list) => [...list, { key, sourceId: attachmentSourceId, name: file.name, preview }])
      onUpload(file)
        .then(({ id, url }) => setUploads((list) => list.map((im) => (im.key === key ? { ...im, id, url } : im))))
        .catch((err) => setUploads((list) => list.map((im) => (im.key === key ? { ...im, error: err.message || '上传失败' } : im))))
    }
  }
  const removeImage = (key) => setUploads((list) => list.filter((im) => im.key !== key))
  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files || [])].filter(isImageFile)
    if (files.length && onUpload && !quiz) { e.preventDefault(); addFiles(files) }
  }

  // Tab completion: a question the app already knows that starts with what's typed, else the model.
  useEffect(() => {
    setGhost('')
    if (selectedCommand || menuOpen || !complete || !canComplete() || running || extractLinks(draft).length || /^\//.test(draft) || draft.trim().length < 2 || /\s$/.test(draft)) return undefined
    const known = hints.find((h) => h.length > draft.length && h.startsWith(draft))
    if (known) { setGhost(known.slice(draft.length)); return undefined }
    const ctl = new AbortController()
    const timer = setTimeout(() => {
      complete(draft, ctl.signal).then((rest) => { if (!ctl.signal.aborted && rest) setGhost(rest) }).catch(() => {})
    }, 450)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [draft, running, selectedCommand?.key, menuOpen, attachmentSourceId]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    const q = draft.trim() || (!selectedCommand && ready.length ? STUCK : '')
    if ((!q && !clip && !selectedCommand) || (running && !linksToImport) || blocked || menuOpen || uploading) return
    const accepted = onSend(q, { ...switches, ...(selectedCommand ? { command: selectedCommand.key } : {}), images: ready.map(({ id, url }) => ({ id, url })) })
    if (accepted === false) return
    setUploads((list) => list.filter((image) => image.sourceId !== attachmentSourceId))
    setGhost('')
  }

  const onKeyDown = (e) => {
    if (e.nativeEvent.isComposing || e.isComposing || e.keyCode === 229) return
    if (e.key === 'Backspace' && !draft && selectedCommand && !menuOpen) {
      e.preventDefault()
      removeCommand()
      return
    }
    const atEnd = inputRef.current && inputRef.current.selectionStart === draft.length
    if (ghost && e.key === 'Tab' && !e.shiftKey && atEnd && !menuOpen) {
      e.preventDefault()
      setDraft(draft + ghost)
      setGhost('')
      return
    }
    if (ghost && e.key === 'Escape') { setGhost(''); return }
    if (menuOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % matches.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i - 1 + matches.length) % matches.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(matches[Math.min(active, matches.length - 1)]); return }
      if (e.key === 'Escape') { e.preventDefault(); setDismissed(true); setManualMenu(false); return }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
    }
  }

  const phone = useMedia('(max-width: 760px)')
  const visibleSwitches = SWITCHES.filter((item) => !pictures || !item.videoOnly)
  const pills = !selectedCommand && !draft && !running && !blocked && onSuggest ? suggestions.slice(0, 4) : []
  const stuck = !selectedCommand && stuckPill && onUpload && !draft && !running && !images.length
  const attachmentHint = [canImportLinks && '粘贴视频链接', onUploadVideo && '拖入视频', onUpload && '截图'].filter(Boolean).join('、')
  const placeholder = selectedCommand?.key === QUIZ_COMMAND ? '例如：出 3 道选择题，重点考操作顺序'
    : selectedCommand ? '补充你关注的问题（可选），直接发送也可以'
    : phone ? `问点什么…${canImportLinks ? '  可粘贴视频链接' : ''}`
    : attachmentHint ? `问点什么…  可以${attachmentHint}`
      : '问点什么…  输入 / 选择常用任务，Enter 发送，Shift + Enter 换行'
  const idle = !focused && !draft.trim() && !images.length && !selected.length && !clip && !selectedCommand && !menuOpen && !running && !linksToImport
  return (
    <div className="composer" data-compact={idle || undefined} data-focused={focused || undefined} onDragOver={(e) => { if ((onUpload || onUploadVideo) && [...e.dataTransfer.types].includes('Files')) e.preventDefault() }}
      onDrop={(e) => { if ((onUpload || onUploadVideo) && e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files) } }}>
      {pills.length || stuck ? (
        <div className="composer__pills" aria-label="推荐的问题">
          {stuck ? (
            <button type="button" className="composer__pill composer__pill--stuck" onClick={openImagePicker}
              title="附上你屏幕卡住时的截图，直接发送就问卡在哪一步">
              <IconImage size={13} /> 卡住了？发截图问在第几步
            </button>
          ) : null}
          {pills.map((s) => (
            <button key={s.question} type="button" className="composer__pill" onClick={() => onSuggest(s.question)} title="点一下直接问">
              {s.question}
            </button>
          ))}
        </div>
      ) : null}
      {images.length ? (
        <div className="composer__attach">
          {images.map((im, i) => (
            <span key={im.key} className="frame-chip image-chip" data-state={im.error ? 'error' : im.id ? 'ready' : 'uploading'}>
              <img src={im.preview} alt="" />
              <span className="mono-sm">{im.error ? im.error : im.id ? `你的截图 ${i + 1}` : '上传中…'}</span>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="移除图片" onClick={() => removeImage(im.key)}><IconClose size={12} /></button>
            </span>
          ))}
          {!selectedCommand && !draft.trim() && ready.length ? <span className="caption muted">不写问题就问「我卡在哪一步、下一步怎么做」</span> : null}
        </div>
      ) : null}
      {clip ? (
        <div className="composer__attach">
          <span className="frame-chip clip-chip">
            <span className="clip-chip__tag">慢放</span>
            <span className="mono-sm">{fmtTime(clip.start)} – {fmtTime(clip.end)}</span>
            <button type="button" className="icon-btn icon-btn--sm" aria-label="移除慢放区间" onClick={onClearClip}><IconClose size={12} /></button>
          </span>
          <span className="caption muted">发送时先慢放这一段再回答；不写问题就问"这段发生了什么"</span>
        </div>
      ) : null}
      {selected.length ? (
        <div className="composer__attach">
          {selected.length <= 5 ? selected.map((f) => (
            <span key={f.index} className="frame-chip">
              <img src={f.src} alt="" />
              <span className="mono-sm">{pictures ? `第 ${f.index + 1} 张` : `${frameNo(f.index)} · ${fmtTime(f.time)}`}</span>
              <button type="button" className="icon-btn icon-btn--sm" aria-label="移除" onClick={() => onRemoveFrame(f.index)}><IconClose size={12} /></button>
            </span>
          )) : <span className="frame-chip mono-sm">
            {pictures ? `已选 ${selected.length} 张` : `已选 ${selected.length} 帧 · ${fmtTime(selected[0].time)} – ${fmtTime(selected[selected.length - 1].time)}`}
          </span>}
          <button type="button" className="link-btn" onClick={onClearSelection}>清除</button>
        </div>
      ) : null}
      <div className="composer__box term ink" data-compact={idle || undefined}>
        {timeline}
        {sourceControl}
        {linksToImport > 0 ? (
          <div className="composer__links">
            <IconFilm size={14} />
            <span>{linksToImport} 个链接 · {running ? '保留当前视频' : linksToImport === 1 ? '加入当前会话，就绪后切换' : '加入当前会话，手动切换'}</span>
            {running ? <button type="button" className="link-btn" onClick={submit}
              disabled={blocked || menuOpen || uploading}>加入会话</button> : null}
          </div>
        ) : null}
        {menuOpen ? (
          <ul ref={menuRef} id="composer-task-menu" className="slash-menu" role="listbox" aria-label="常用任务">
            {matches.map((c, i) => (
              <li key={c.key} role="option" aria-selected={i === active}>
                <button type="button" className="slash-menu__item" data-active={i === active || undefined}
                  onPointerMove={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(c)}>
                  <span className="slash-menu__key mono-sm"><CommandIcon name={c.icon} size={14} />/{c.key}</span>
                  <span className="slash-menu__hint">{c.hint}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {selectedCommand ? <SelectedCommand key={selectedCommand.key} command={selectedCommand} onRemove={removeCommand} /> : null}
        <div className="composer__field term__line">
          <span className="term__mark" aria-hidden="true">&gt;</span>
          {ghost && !selectedCommand ? (
            <div className="composer__ghost" aria-hidden="true">
              <span className="composer__ghost-typed">{draft}</span><span className="composer__ghost-rest">{ghost}</span><kbd>Tab</kbd>
            </div>
          ) : null}
          <textarea
            ref={inputRef}
            className="composer__input term__input"
            rows={1}
            value={draft}
            placeholder={placeholder}
            onFocus={onInputFocus}
            onBlur={onInputBlur}
            onChange={(e) => { setDraft(e.target.value); setActive(0); setDismissed(false); setManualMenu(false) }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
        </div>
        <div className="composer__bar term__foot">
          <div className="composer__tools">
            {onPickFrames && !quiz ? (
              <button type="button" className="chip-btn" onClick={onPickFrames}
                title={pictures ? '查看图文并选择图片作为附件' : '在时间轴上点选关键帧作为附件'}>
                <IconPlus size={15} /> {pictures ? '选图' : '选帧'}
              </button>
            ) : null}
            {onUpload && !quiz ? (
              <button type="button" className="chip-btn" onClick={openImagePicker} disabled={images.length >= MAX_IMAGES}
                title="附上图片，比如你屏幕卡住时的截图（最多 4 张；也可以直接粘贴或拖进来）">
                <IconImage size={15} /> 截图
              </button>
            ) : null}
            {!phone && onUploadVideo && !quiz ? (
              <button type="button" className="chip-btn" onClick={openVideoPicker}
                title="上传新的本地视频加入当前对话（也可直接粘贴视频链接或拖入视频）">
                <IconFilm size={15} /> 加视频
              </button>
            ) : null}
            {(onUpload || onUploadVideo) && !quiz ? (
              <input ref={fileRef} type="file" accept={onUploadVideo ? 'image/*,video/*,.mkv,.m4v' : 'image/*'} multiple hidden
                onChange={(e) => { addFiles(e.target.files); e.target.value = '' }} />
            ) : null}
            {!phone && !quiz ? <span className="composer__rule" aria-hidden="true" /> : null}
            {!phone && !quiz && visibleSwitches.map(({ key, label, Icon, title }) => {
              const on = Boolean(switches[key])
              return (
                <button key={key} type="button" className="chip-btn composer__switch" data-on={on || undefined} aria-pressed={on}
                  onClick={() => toggle(key)} title={`${title}（${on ? '已开启' : '已关闭'}）`}>
                  <Icon size={15} /> {label}
                </button>
              )
            })}
            <button type="button" className="chip-btn" aria-label="常用任务" aria-expanded={menuOpen} aria-controls="composer-task-menu"
              onClick={() => { setMoreOpen(false); setManualMenu(!menuOpen); setDismissed(menuOpen); setActive(0); setGhost(''); inputRef.current?.focus() }} title="常用任务">
              <IconSlashCommand size={15} /> 命令
            </button>
            {phone && !quiz && (onUploadVideo || visibleSwitches.length > 0) ? (
              <div ref={moreRef} className="composer__more">
                <button type="button" className="chip-btn composer__more-btn" aria-label="更多工具" aria-haspopup="menu" aria-expanded={moreOpen}
                  onClick={() => { setManualMenu(false); setMoreOpen((v) => !v) }} title="更多工具">
                  <IconMore size={18} />
                </button>
                {moreOpen ? (
                  <div className="composer__more-menu" role="menu" aria-label="更多工具">
                    {onUploadVideo ? (
                      <button type="button" role="menuitem" className="composer__more-item"
                        onClick={() => { setMoreOpen(false); openVideoPicker() }}>
                        <IconFilm size={16} /><span>加视频</span>
                      </button>
                    ) : null}
                    {visibleSwitches.map(({ key, label, Icon, title }) => {
                      const on = Boolean(switches[key])
                      return (
                        <button key={key} type="button" role="menuitemcheckbox" className="composer__more-item"
                          data-on={on || undefined} aria-checked={on} title={title}
                          onClick={() => toggle(key)}>
                          <Icon size={16} /><span>{label}</span><small>{on ? '已开' : '已关'}</small>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          {running ? (
            <button type="button" className="composer__action composer__stop term__run" onClick={onStop} disabled={stopping} aria-label="停止" title={stopping ? '正在停止' : '停止'}>
              <span className="composer__send-label">停止</span><span className="composer__go" aria-hidden="true"><IconStop size={phone ? 14 : 11} fill="currentColor" /></span>
            </button>
          ) : (
            <button type="button" className="composer__action composer__send term__run" onClick={submit} disabled={(!draft.trim() && !clip && !ready.length && !selectedCommand) || blocked || menuOpen || uploading}
              aria-label="发送" title={uploading ? '图片还在上传' : '发送'}>
              <span className="composer__send-label">发送</span><span className="composer__go" aria-hidden="true">{phone ? <IconSend size={18} /> : '↵'}</span>
            </button>
          )}
        </div>
      </div>
      {scopeNote && !linksToImport ? <p className="composer__scope" title={scopeNote}>{scopeNote}</p> : null}
    </div>
  )
}
