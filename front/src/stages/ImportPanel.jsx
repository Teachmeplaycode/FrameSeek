import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { IconArrowRight, IconClose, IconFilm, IconImage, IconLink, IconPlus, IconSettings, IconSwarm } from '../components/Icons'
import { MAX_IMAGES as MAX_QUESTION_IMAGES, SWITCHES_EVENT, loadSwitches, setComposerSwitch } from '../components/Composer'
import { extractLinks, withoutLinks, MAX_IMPORT_LINKS } from '../lib/links'
import { normalizeOcrMode } from '../lib/ocrMode'
import { resolveLink } from '../api/client'
import { fmtBytes, fmtClock } from '../lib/format'
import { animateWindowFrom, captureWindowOrigin } from '../lib/window-motion'
import { linkPlatform } from '../lib/platforms'
import { BRAND, WORKSPACE_CONTENT } from '../config/workspace'
import Wordmark from '../components/Wordmark'
import SnakeMark from '../components/SnakeMark'
import HomeMotifs from '../components/HomeMotifs'
import HomePointerScan from '../components/HomePointerScan'
import SamplingOptions, { DEFAULT_SAMPLING, customized, presetLabel, samplingSpec } from '../components/SamplingOptions'

const MAX_PICTURES = 60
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

export default function ImportPanel({ compact = false, showDesktopDetails = true, active = true, onStart, slideRef, externalError = '', onClearError, onShowAccounts, publicDemo = false }) {
  const [file, setFile] = useState(null)
  const [pics, setPics] = useState([])
  const [picPreviews, setPicPreviews] = useState([])
  const [draft, setDraft] = useState('')
  const [attachedLinks, setAttachedLinks] = useState([])
  const [resolvedMeta, setResolvedMeta] = useState({})
  const resolvedRef = useRef(new Set())
  const [sampling, setSamplingState] = useState(loadSampling)
  const [swarm, setSwarmState] = useState(() => Boolean(loadSwitches().swarm))
  const [samplingOpen, setSamplingOpen] = useState(false)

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
  const inputRef = useRef(null)
  const draftRef = useRef(null)
  const samplingButtonRef = useRef(null)
  const samplingDialogRef = useRef(null)
  const samplingOrigin = useRef(null)

  const links = [...new Set([...attachedLinks, ...extractLinks(draft)])]
  const task = withoutLinks(draft)
  const hasVideoSource = Boolean(file || links.length)
  const questionAttachments = hasVideoSource ? pics : []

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
  }, [links.join('|')]) // eslint-disable-line react-hooks/exhaustive-deps
  const mode = file ? 'file' : links.length > 1 ? 'links' : links.length ? 'link' : pics.length ? 'images' : 'empty'
  const shownError = error || externalError
  const sendLabel = mode === 'images' ? '读取图片' : mode === 'link' ? '解析链接'
    : mode === 'links' ? `解析 ${links.length} 个链接` : '开始解析'
  const hint = links.length > MAX_IMPORT_LINKS ? `一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接`
    : hasVideoSource && pics.length > MAX_QUESTION_IMAGES ? `配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图，请移除多余截图`
    : hasVideoSource && pics.length && !task ? '已附带提问截图；不写问题就默认问「我卡在哪一步、下一步怎么做」'
    : publicDemo && mode === 'empty' ? '支持 B 站、抖音、小红书、快手、视频号等平台的分享链接，也可同时附带提问截图' : ''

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
  const paste = (event) => {
    const pastedImages = [...(event.clipboardData?.files || [])].filter(isImage)
    const pastedLinks = extractLinks(event.clipboardData?.getData('text/plain') || '')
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
      setDraft(task)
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
    clearError()
    if (file && extractLinks(text).length) setFile(null)
  }
  const submit = (event) => {
    if (links.length > MAX_IMPORT_LINKS) {
      setError(`一次最多解析 ${MAX_IMPORT_LINKS} 个链接，请移除多余链接`)
      return
    }
    if (hasVideoSource && pics.length > MAX_QUESTION_IMAGES) {
      setError(`配合视频提问最多附带 ${MAX_QUESTION_IMAGES} 张截图，请移除多余截图`)
      return
    }
    const trigger = event?.currentTarget
    if (mode === 'images') onStart({ images: pics, task, trigger })
    else if (mode === 'file') onStart({ file, task, attachments: questionAttachments, sampling: samplingSpec(sampling, { swarm }), trigger })
    else if (links.length) onStart({ links, task, attachments: questionAttachments, sampling: samplingSpec(sampling, { swarm }), trigger })
    else {
      setError('请先粘贴视频链接，或用「＋」上传视频或图片')
      draftRef.current?.focus()
    }
  }

  const accent = WORKSPACE_CONTENT.descriptionAccent
  const descIndex = accent ? WORKSPACE_CONTENT.description.indexOf(accent) : -1

  return (
    <section className={compact ? 'chat-lobby__import' : 'magazine-hero'} aria-label={compact ? '新会话素材' : undefined}>
      {!compact ? <>
      {showDesktopDetails ? <><HomeMotifs active={active} /><HomePointerScan active={active} /></> : null}
      <div className="magazine-hero__brand" data-exit>
        <div className="magazine-hero__brand-layout">
          <div className="magazine-hero__imprint">
            {BRAND.product ? <strong>{BRAND.product}</strong> : null}
            <p>{WORKSPACE_CONTENT.evidence.map(line => <span key={line}>{line}</span>)}</p>
          </div>
          <div className="magazine-hero__lettering" aria-hidden="true"><Wordmark /></div>
        </div>
      </div>
      <div className="home-intro" data-exit>
        <div>
          <h1 className="magazine-hero__title">{WORKSPACE_CONTENT.title.map((line) => <span key={line}>{line}</span>)}</h1>
          <p className="magazine-hero__description">
            {descIndex >= 0 ? (
              <>
                {WORKSPACE_CONTENT.description.slice(0, descIndex)}
                <em className="magazine-hero__accent">{accent}</em>
                {WORKSPACE_CONTENT.description.slice(descIndex + accent.length)}
              </>
            ) : WORKSPACE_CONTENT.description}
            <span className="magazine-hero__evidence-inline">{WORKSPACE_CONTENT.evidence.join('')}</span>
          </p>
        </div>
      </div>
      </> : null}
      {compact ? (
        <div className="chat-lobby__hero">
          <SnakeMark className="chat-lobby__mark" />
          <h2 className="chat-lobby__title">开始新的视频分析</h2>
          <p className="chat-lobby__subtitle">粘贴任意视频链接，或拖入本地视频与图片，一键整理图文与知识卡片</p>
        </div>
      ) : null}
      <div className="import-entry">
        <div
          ref={slideRef}
          className={`import-slide home-composer__box${dragging ? ' is-dragging' : ''}${mode !== 'empty' ? ' has-file' : ''}`}
          onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false) }}
          onDrop={(event) => { event.preventDefault(); setDragging(false); accept(event.dataTransfer.files) }}
        >
          {!compact ? (
            <div className="home-composer__header" data-exit>
              <span className="home-composer__window-marks" aria-hidden="true"><i /><i /><i /></span>
              <span>导入素材</span>
            </div>
          ) : null}
          <input ref={inputRef} type="file" accept="video/*,.mkv,.m4v,image/*" multiple hidden
            onChange={(event) => { accept(event.target.files); event.target.value = '' }} />
          <div className="import-slide__body home-composer__body">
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
            <div className="home-composer__prompt">
              {!compact ? <span aria-hidden="true">›</span> : null}
              <textarea ref={draftRef} id="import-question" className="import-control__link home-composer__input" rows={2}
                value={draft} aria-label="视频链接或问题" aria-describedby="import-link-hint" autoCapitalize="off"
                placeholder={hasVideoSource && pics.length ? '写下关于截图的问题，直接发送也可以' : mode !== 'empty' ? '写下你想整理或提问的内容，也可再附截图' : '粘贴任意视频链接，或写下你的问题'}
                onChange={(event) => changeDraft(event.target.value)} onPaste={paste}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                    event.preventDefault()
                    submit(event)
                  }
                }} />
            </div>
            <small id="import-link-hint" aria-live="polite" hidden={!hint}>{hint}</small>
          </div>
          <div className="home-composer__toolbar" data-exit>
            <button type="button" className="home-composer__tool home-composer__upload" aria-label="上传文件" title="上传视频或图片" onClick={() => inputRef.current?.click()}>
              <IconPlus size={18} /><span>上传</span>
            </button>
            {mode !== 'images' ? (
              <>
                <button ref={samplingButtonRef} type="button" className="home-composer__tool import-entry__sampling"
                  onClick={(event) => {
                    samplingOrigin.current = captureWindowOrigin(event.currentTarget)
                    setSamplingOpen(true)
                  }} aria-haspopup="dialog" aria-expanded={samplingOpen} aria-controls="import-sampling-dialog">
                  <IconSettings size={16} /> <span><span className="import-chip__prefix">解析设置 </span><span className="import-chip__value">{presetLabel(sampling)}{customized(sampling) ? ' · 自定义' : ''}</span></span>
                </button>
                <button type="button" className="home-composer__tool import-entry__swarm"
                  data-on={swarm || undefined} aria-pressed={swarm}
                  onClick={toggleSwarm}
                  title={`蜂群并行观看：派多个子代理并行切片预览与跨片核验，长视频更快（${swarm ? '已开启' : '已关闭'}）`}>
                  <IconSwarm size={16} /> <span>蜂群</span>
                </button>
              </>
            ) : null}
            <button type="button" className="import-control__submit home-composer__send" data-idle={mode === 'empty' || undefined}
              aria-label={sendLabel} title={sendLabel} onClick={submit}>
              <span>{sendLabel}</span><IconArrowRight size={16} />
            </button>
          </div>
        </div>
        {samplingOpen ? (
          <dialog ref={samplingDialogRef} id="import-sampling-dialog" className="sampling-dialog" aria-labelledby="import-sampling-title"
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
        {!compact ? <div className="import-entry__footer" data-exit>
          <a className="import-entry__ref" href="https://ynvan.com/?ref=zhenxun" target="_blank" rel="noopener noreferrer"
            title="「求原图」：免登录下载无水印视频、原图，转 GIF 和实况照片">只想下载视频、原图或做 GIF？去「求原图」↗</a>
        </div> : null}
      </div>
    </section>
  )
}
