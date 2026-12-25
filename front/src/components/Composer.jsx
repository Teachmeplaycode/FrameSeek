import { MAX_IMAGES, STUCK, SWITCHES_EVENT, loadSwitches, saveSwitches } from '../lib/composerSwitches'
import React, { useEffect, useRef, useState } from 'react'
import { IconBook, IconClose, IconFilm, IconGlobe, IconImage, IconMore, IconPlus, IconSend, IconStop, IconSwarm } from './Icons'
import { extractLinks } from '../lib/links'
import { fmtTime, frameNo } from '../lib/format'
import { useCommandMenu } from './CommandMenu'
import { archivedCommand, EXPRESSION_COMMAND, QUIZ_COMMAND } from '../lib/commands'
import { requestScope } from '../lib/requestScope'
import { chatTask } from '../lib/taskIntent'
import '../styles/chat-composer.css'
import { useEvidence } from '../lib/evidence'
import { expressionFollowUp, followUp } from '../lib/clipIntent'
import { investigationFollowUp, investigationPrompts } from '../lib/investigationFollowUp'

import { useMedia } from '../lib/useMobileViewport'
import '../styles/terminal.css'

// Input bar in the manner of React Bits' PromptBar, trimmed to what this app uses: a growing text
// field, switches for the tools a question may use, a "/" menu of common tasks, the frames attached
// from the timeline, and send / stop.

export { COMMANDS } from '../lib/commands'

export { SWITCHES_EVENT, loadSwitches, saveSwitches, setComposerSwitch, syncDefaultSwarm } from '../lib/composerSwitches'

const SWITCHES = [
  { key: 'web', label: '联网', Icon: IconGlobe, title: '允许搜索网页和阅读网页' },
  { key: 'papers', label: '论文', Icon: IconBook, title: '允许检索学术论文' },
  { key: 'swarm', label: '蜂群', Icon: IconSwarm, title: '蜂群并行观看：派多个子代理并行切片预览与跨片核验（长视频更快）', videoOnly: true },
]

const isImageFile = (file) => file.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|gif)$/i.test(file.name)
const isVideoFile = (file) => file.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)
// Grey completion after the caret (Tab takes it) only where there is a keyboard and a mouse.
const canComplete = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)').matches)

// clip { start, end }: a stretch framed on the timeline, sent with the question (which may then be empty).
// suggestions [{ question }]: small pills above the box, sent with a click (onSuggest).
// stuckPill: lead the pills with one that picks a screenshot ("where am I stuck?"), for tutorials.
// onUpload(file) → { id, url }: a picture for the question (button, paste or drop); a question with
//   pictures and no text asks where the person is stuck.
// complete(text, signal) → the rest of the question; hints: questions to complete from without asking.
export default function Composer({ sourceControl = null, linkedTask = null, draft, setDraft, command = null, setCommand, running, stopping = false, blocked = false, onSend, onStop, selected, onRemoveFrame, onClearSelection, onPickFrames, scopeNote, clip = null, onClearClip = null,
  canGenerateQuiz = false, canImportLinks = false, previousExpression = null, previousInvestigation = null, lookupOnly = false, suggestions = [], onSuggest = null, stuckPill = false, attachmentSourceId = null,
  onUpload = null, onUploadVideo = null, complete = null, hints = [], timeline = null, pictures = false }) {
  const [switches, setSwitches] = useState(loadSwitches)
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
  const inputRef = useRef(null)
  const fileRef = useRef(null)
  const [uploads, setUploads] = useState([])
  const images = uploads.filter((image) => image.sourceId === attachmentSourceId)
  const [ghost, setGhost] = useState('') // the predicted rest of the question
  const [skipMatch, setSkipMatch] = useState(false)
  // iOS can resize only the visual viewport when its keyboard opens.
  // Affect just the active chat and leave pinch zoom to the browser.
  useEffect(() => {
    const screen = window.visualViewport
    const app = inputRef.current?.closest('.app')
    if (!screen || !app) return
    const clear = () => {
      app.style.removeProperty('--visible-chat-height')
      app.style.removeProperty('--visible-chat-top')
      app.removeAttribute('data-chat-keyboard')
    }
    const position = () => {
      if (document.activeElement !== inputRef.current || screen.scale !== 1 || innerHeight - screen.height < 95) {
        clear()
        return
      }
      app.setAttribute('data-chat-keyboard', '')
      app.style.setProperty('--visible-chat-height', screen.height + 'px')
      app.style.setProperty('--visible-chat-top', screen.offsetTop + 'px')
    }
    const input = inputRef.current
    input.addEventListener('focus', position)
    input.addEventListener('blur', clear)
    screen.addEventListener('resize', position)
    screen.addEventListener('scroll', position)
    return () => {
      input.removeEventListener('focus', position)
      input.removeEventListener('blur', clear)
      screen.removeEventListener('resize', position)
      screen.removeEventListener('scroll', position)
      clear()
    }
  }, [])
  useEffect(() => { if (!draft.trim() || command) setSkipMatch(false) }, [draft, command])
  const uploading = images.some((im) => !im.id && !im.error)
  const ready = images.filter((im) => im.id)

  const tasks = useCommandMenu({
    id: 'composer-task-menu', inputRef, draft, command, pictures, canGenerateQuiz,
    onChange: key => { setCommand?.(key); setGhost('') }, clearTrigger: () => setDraft(''),
  })
  const { open: menuOpen, selected: selectedCommand } = tasks
  const planned = chatTask(draft, command, {
    pictures, skipMatch, screenshots: images.length, canImport: canImportLinks, selection: Boolean(clip || selected.length),
  })
  const linksToImport = planned.links.length
  const expressions = planned.command === EXPRESSION_COMMAND && !linksToImport
  const source = useEvidence()
  const maxImages = lookupOnly ? 1 : MAX_IMAGES
  const lookup = planned.lookup && (!selected.length || linksToImport)
  const continuation = !linksToImport && !pictures && !skipMatch && !planned.command && !selected.length && !clip && !images.length
    && investigationFollowUp(draft, previousInvestigation, attachmentSourceId, attachmentSourceId)
  const planning = planned.investigation || continuation
  const localMatch = planning ? '自主规划' : lookup && (linksToImport || source.screenshot_review) ? '截图定位'
    : !linksToImport && !pictures && !skipMatch && !planned.command && !selected.length && !clip
    ? !images.length && expressionFollowUp(draft, previousExpression, attachmentSourceId) ? '表情分析'
      : !images.length && followUp(draft) ? '片段追问' : null
    : null
  const directExpression = expressions && !selectedCommand && !tasks.manual
  const quiz = planned.command === QUIZ_COMMAND
  const videoTask = quiz || expressions
  const limits = requestScope(planned.question, { ...switches, command: planned.command, investigation: planning, skipMatch })
  const canAttach = onUpload && !limits.deviceOnly && (!videoTask || planned.inferred)
  const scope = linksToImport ? '' : quiz ? '出题范围：当前视频' : expressions ? '当前视频 · 本机分析' : scopeNote
  const planScope = linksToImport ? '新视频' : continuation ? fmtTime(continuation.goal.start, 2) + ' – ' + fmtTime(continuation.goal.end, 2) : '当前视频'
  const restriction = limits.deviceOnly ? '仅本机处理'
    : planning && (images.length || continuation?.images) ? '仅比对' + planScope + ' · 不调用问答模型'
    : continuation && ['screen', 'speech'].includes(previousInvestigation.investigation.channel) ? '仅查已有文字 · ' + planScope
    : planning ? '只查' + planScope + ' · 使用已配模型'
    : lookup && !linksToImport && !source.pending && !source.screenshot_review ? '当前版本不支持截图补查，发送将使用截图问答'
    : !videoTask && planned.command !== 'GIF' && ((!limits.web && switches.web) || (!limits.papers && switches.papers))
      ? !limits.web && !limits.papers ? '本轮不外查' : !limits.web ? '本轮不查网页' : '本轮不查论文'
      : ''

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

  const toggle = (key) => saveSwitches({ ...switches, [key]: !switches[key] })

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
    if (planned.error || quiz || limits.deviceOnly) return
    const picked = [...(files || [])]
    if (!picked.length) return
    const videos = onUploadVideo ? picked.filter(isVideoFile) : []
    if (videos.length) onUploadVideo(videos, { ...switches })
    if (!canAttach) return
    const pictures = picked.filter(isImageFile).slice(0, Math.max(0, maxImages - images.length))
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
    if (files.length && canAttach) { e.preventDefault(); addFiles(files) }
  }

  // Tab completion: a question the app already knows that starts with what's typed, else the model.
  useEffect(() => {
    setGhost('')
    if (planned.error || limits.deviceOnly || extractLinks(draft).length || planned.command || images.length || localMatch || menuOpen || !complete || !canComplete() || running || /^\s*\//.test(draft) || draft.trim().length < 2 || /\s$/.test(draft)) return undefined
    const known = hints.find((h) => h.length > draft.length && h.startsWith(draft))
    if (known) { setGhost(known.slice(draft.length)); return undefined }
    const ctl = new AbortController()
    const timer = setTimeout(() => {
      complete(draft, ctl.signal).then((rest) => { if (!ctl.signal.aborted && rest) setGhost(rest) }).catch(() => {})
    }, 450)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [draft, running, planned.command, planned.error, images.length, localMatch, menuOpen, attachmentSourceId]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    if (tasks.composing.current) return
    const q = draft.trim() || (!selectedCommand && ready.length ? lookupOnly ? '这张截图在视频中什么时候出现？' : STUCK : '')
    if ((!q && !clip && !selectedCommand) || (running && !expressions && !linksToImport) || blocked || (menuOpen && !directExpression) || uploading) return
    const accepted = onSend(q, { ...switches, ...(skipMatch && !planned.command ? { skipMatch: true } : {}),
      ...(selectedCommand ? { command: selectedCommand.key } : {}), images: ready.map(({ id, url }) => ({ id, url })) })
    if (accepted === false) return
    setSkipMatch(false)
    setUploads((list) => list.filter((image) => image.sourceId !== attachmentSourceId))
    setGhost('')
    if (expressions) inputRef.current?.blur()
  }

  const onKeyDown = (e) => {
    if (e.nativeEvent.isComposing || e.isComposing || e.keyCode === 229) return
    if (tasks.composing.current) {
      if (e.key === 'Enter') e.preventDefault()
      return
    }
    // WebKit may deliver Enter before the filtered slash menu has re-rendered.
    // Check the live input before picking a previously highlighted command.
    if (e.key === 'Enter' && !e.shiftKey && archivedCommand(e.currentTarget.value, command)) {
      e.preventDefault()
      onSend(e.currentTarget.value, { ...switches, command })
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
    if (directExpression && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
      return
    }
    if (tasks.onKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
    }
  }

  const phone = useMedia('(max-width: 760px)')
  const visibleSwitches = SWITCHES.filter((item) => !pictures || !item.videoOnly)
  const canSuggest = !selectedCommand && !draft && !running && !blocked
  const prompts = canSuggest && !selected.length && !clip && !images.length && !pictures
    ? investigationPrompts(previousInvestigation, attachmentSourceId) : []
  const pills = canSuggest && !previousInvestigation && onSuggest ? suggestions.slice(0, 4) : []
  const stuck = !previousInvestigation && !selectedCommand && stuckPill && onUpload && !draft && !running && !images.length
  const attachmentHint = [canImportLinks && '粘贴视频链接', onUploadVideo && '拖入视频', onUpload && '截图'].filter(Boolean).join('、')
  const placeholder = selectedCommand?.key === QUIZ_COMMAND ? '例如：出 3 道选择题，重点考操作顺序'
    : selectedCommand?.key === EXPRESSION_COMMAND ? '直接发送，或输入起点，如 01:20'
    : selectedCommand ? '补充你关注的问题（可选），直接发送也可以'
    : phone ? `问点什么…${canImportLinks ? '  可粘贴视频链接' : ''}`
    : attachmentHint ? `问点什么…  可以${attachmentHint}`
      : '问点什么…  输入 / 选择常用任务，Enter 发送，Shift + Enter 换行'
  // Closing the source menu on pointerdown must not move a pending action before click.
  const idle = !linkedTask && !focused && !draft.trim() && !images.length && !selected.length && !clip && !selectedCommand && !menuOpen && !running && !linksToImport && !moreOpen && !tasks.open
  return (
    <div className="composer" data-compact={idle || undefined} data-focused={focused || undefined} onDragOver={(e) => { if ((onUpload || onUploadVideo) && [...e.dataTransfer.types].includes('Files')) e.preventDefault() }}
      onDrop={(e) => { if ((onUpload || onUploadVideo) && e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files) } }}>
      {prompts.length || pills.length || stuck ? (
        <div className="composer__pills" aria-label="推荐的问题">
          {prompts.map(question => <button key={question} type="button" className="composer__pill"
            title="填入追问，确认后发送" onClick={() => { setDraft(question); inputRef.current?.focus() }}>
            {question}
          </button>)}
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
          {!selectedCommand && !draft.trim() && ready.length ? <span className="caption muted">{lookupOnly
            ? '直接发送即可查找截图出现时间' : '不写问题就问「我卡在哪一步、下一步怎么做」'}</span> : null}
        </div>
      ) : null}
      {clip ? (
        <div className="composer__attach">
          <span className="frame-chip clip-chip">
            <span className="clip-chip__tag">慢放</span>
            <span className="mono-sm">{fmtTime(clip.start)} – {fmtTime(clip.end)}</span>
            <button type="button" className="icon-btn icon-btn--sm" aria-label="移除慢放区间" onClick={onClearClip}><IconClose size={12} /></button>
          </span>
          <span className="caption muted">{planning ? '只在所选区间内查找' : expressions ? '从所选区间的起点分析表情' : '发送时先慢放这一段再回答；不写问题就问"这段发生了什么"'}</span>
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
        {linkedTask}
        {linksToImport > 0 ? (
          <div className="composer__links">
            <IconFilm size={14} />
            <span>{linksToImport} 个链接 · {clip || selected.length ? '已选帧和区间保留在当前视频' : running ? '保留当前视频' : linksToImport === 1 ? '加入当前会话，就绪后切换' : '加入当前会话，手动切换'}</span>
            {running ? <button type="button" className="link-btn" onClick={submit}
              disabled={blocked || menuOpen || uploading}>加入会话</button> : null}
          </div>
        ) : null}
        {tasks.menu}
        {tasks.token}
        <div className="composer__field term__line">
          <span className="term__mark" aria-hidden="true">&gt;</span>
          {ghost && !selectedCommand ? (
            <div className="composer__ghost" aria-hidden="true">
              <span className="composer__ghost-typed">{draft}</span><span className="composer__ghost-rest">{ghost}</span><kbd>Tab</kbd>
            </div>
          ) : null}
          <textarea
            {...tasks.inputProps}
            aria-label="输入问题或命令"
            ref={inputRef}
            className="composer__input term__input"
            rows={1}
            value={draft}
            placeholder={placeholder}
            onFocus={onInputFocus}
            onBlur={() => { tasks.inputProps.onBlur(); onInputBlur() }}
            onChange={(e) => { setDraft(e.target.value); tasks.edit() }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />
        </div>
        {planned.inferred || localMatch || skipMatch || restriction ? (
          <div className="composer__decision">
            {planned.inferred || localMatch ? <>
              <small className="composer__match" role="status">自动匹配 · {localMatch || planned.command}</small>
              <button type="button" className="task-dismiss" aria-label="取消自动匹配"
                onClick={() => { setSkipMatch(true); inputRef.current?.focus() }}>取消匹配</button>
            </> : skipMatch && <small role="status">本轮普通问答</small>}
            {restriction && <small>{restriction}</small>}
          </div>
        ) : null}
        <div className="composer__bar term__foot">
          <div className="composer__tools">
            {onPickFrames && !quiz ? (
              <button type="button" className="chip-btn" onClick={onPickFrames}
                title={pictures ? '查看图文并选择图片作为附件' : '在时间轴上点选关键帧作为附件'}>
                <IconPlus size={15} /> {pictures ? '选图' : '选帧'}
              </button>
            ) : null}
            {canAttach ? (
              <button type="button" className="chip-btn" onClick={openImagePicker} disabled={images.length >= maxImages}
                title={lookupOnly ? '附上一张截图定位出现时间' : '附上图片，比如你屏幕卡住时的截图（最多 4 张；也可以直接粘贴或拖进来）'}>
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
            {tasks.button}
            {phone && !quiz && (onUploadVideo || visibleSwitches.length > 0) ? (
              <div ref={moreRef} className="composer__more">
                <button type="button" className="chip-btn composer__more-btn" aria-label="更多工具" aria-haspopup="menu" aria-expanded={moreOpen}
                  onClick={() => { tasks.close(); setMoreOpen((v) => !v) }} title="更多工具">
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
          {running && !expressions ? (
            <button type="button" className="composer__action composer__stop term__run" onClick={onStop} disabled={stopping} aria-label="停止" title={stopping ? '正在停止' : '停止'}>
              <span className="composer__send-label">停止</span><span className="composer__go" aria-hidden="true"><IconStop size={phone ? 14 : 11} fill="currentColor" /></span>
            </button>
          ) : (
            <button type="button" className="composer__action composer__send term__run" onClick={submit} disabled={(!draft.trim() && !clip && !ready.length && !selectedCommand) || blocked || (menuOpen && !directExpression) || uploading}
              aria-label="发送" title={uploading ? '图片还在上传' : '发送'}>
              <span className="composer__send-label">发送</span><span className="composer__go" aria-hidden="true">{phone ? <IconSend size={18} /> : '↵'}</span>
            </button>
          )}
        </div>
      </div>
      {scope ? <p className="composer__scope" title={scope}>{scope}</p> : null}
    </div>
  )
}
