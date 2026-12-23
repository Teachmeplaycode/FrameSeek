import React, { useEffect, useRef, useState } from 'react'
import { FileCode2, PlayCircle } from 'lucide-react'
import { renderMarkdown } from '../../lib/markdown'
import { fmtClock, fmtTime } from '../../lib/format'
import NoteEmbed from '../embeds/NoteEmbed'
import { noteMoment } from '../../study/reviewVideo'
import { resolveNotePath } from '../paths.mjs'
import { codePath, inlineLinks, isNoteBoard, mediaSpec, readCode } from './markdown.mjs'

const stamp = seconds => Number.isInteger(seconds) ? fmtClock(seconds) : fmtTime(seconds, 2)

function Media({ path, rootId, label, spec, readAsset }) {
  const { mime, kind, start, end } = spec
  const image = kind === 'image'
  const host = useRef(null)
  const [requested, setRequested] = useState(false)
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')

  // Never let Markdown turn a path into a browser request. Images use an
  // isolated image context, including SVG. Audio/video first require a click.
  useEffect(() => {
    if (!image) return
    if (!window.IntersectionObserver) return setRequested(true)
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setRequested(true)
        observer.disconnect()
      }
    })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [image])

  useEffect(() => {
    if (!requested) return
    let active = true
    setError('')
    setSrc('')
    async function load() {
      try {
        const result = await readAsset(rootId, path)
        if (!active) return
        if (result?.mime !== mime || typeof result.base64 !== 'string' || !result.base64) {
          setError('附件格式不匹配')
          return
        }
        setSrc('data:' + mime + ';base64,' + result.base64)
      } catch {
        if (active) setError('附件不存在、超出限制或未获授权')
      }
    }
    load()
    return () => { active = false }
  }, [rootId, path, requested, mime, readAsset])

  useEffect(() => {
    if (image || !src || !window.IntersectionObserver) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) entry.target.pause()
    })
    const player = host.current.querySelector('video, audio')
    if (player) observer.observe(player)
    return () => observer.disconnect()
  }, [image, src])

  const Tag = kind
  const failed = () => setError('无法显示该附件，请检查文件格式')
  const duration = start || end ? ' · ' + stamp(start) + (end ? ' – ' + stamp(end) : '') : ''
  const seek = ({ currentTarget: el }) => {
    if (el.currentTime + .001 < start || (end && el.currentTime >= end)) el.currentTime = start
  }
  return <span className="note-media" ref={host}>
    {error ? <span role="status">{label} · {error}</span> :
      !requested && !image ? <button type="button" onClick={() => setRequested(true)}>
        <PlayCircle size={17}/>加载{kind === 'video' ? '视频' : '音频'} · {label}{duration}
      </button> :
      !src ? <span>{label} · 等待加载</span> :
      image ? <img src={src} alt={label} onError={failed}/> :
      <Tag controls playsInline aria-label={label} src={src} onError={failed}
        onLoadedMetadata={({ currentTarget: el }) => {
          if (el.duration <= start || (end && end > el.duration)) setError('片段超出媒体时长')
          else el.currentTime = start
        }}
        onPlay={seek}
        onSeeked={seek}
        onTimeUpdate={({ currentTarget: el }) => {
          if (end && el.currentTime >= end) { el.pause(); el.currentTime = start }
        }} />}
  </span>
}

function SourceFile({ path, rootId, label, readDocument }) {
  const [text, setText] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const open = async () => {
    if (text !== null) return setText(null)
    setError('')
    setBusy(true)
    try {
      setText(await readCode(readDocument, rootId, path))
    } catch (err) {
      setError(/FORMAT/.test(err?.message) ? '源文件不是有效的 UTF-8 文本' :
        /TOO_LARGE/.test(err?.message) ? '源文件超过大小限制' : '源文件不存在或未获授权')
    } finally {
      setBusy(false)
    }
  }
  return <span className="note-media note-source-file">
    <button type="button" disabled={busy} aria-expanded={text !== null} title={path} onClick={open}>
      <FileCode2 size={16}/>{busy ? '读取中' : text !== null ? '收起源码' : '查看源码'} · {label}
    </button>
    {error && <span role="status">{error}</span>}
    {text !== null && (text ? <code className="md-pre ink">{text}</code> : <span>源文件为空</span>)}
  </span>
}

function NoteLink({ link, document, readAsset, readDocument, onFollowLink, onVideo }) {
  const { target, label, wiki, embed } = link
  if (isNoteBoard(target)) {
    return <a className="md-link" href={window.location.pathname + target} target="_blank" rel="noopener noreferrer">
      {label} · 打开视频笔记与画布
    </a>
  }
  const moment = noteMoment(target)
  if (!embed && moment && onVideo) return <button type="button" className="lib-video-link" onClick={() => onVideo(moment)}>回看 {fmtClock(moment.time)}</button>
  if (!embed && /^https?:\/\//i.test(target)) {
    return <a className="md-link" target="_blank" rel="noreferrer" href={target}>{label}</a>
  }
  const path = resolveNotePath(document.path, target)
  if (embed && /\.canvas$/i.test(path) && onFollowLink) {
    return <button type="button" className="note-link" onClick={() => onFollowLink(target, { wiki })}>
      打开画布 · {label}
    </button>
  }
  if (embed && readDocument && codePath(path)) {
    return <SourceFile key={JSON.stringify([document.rootId, path])} rootId={document.rootId}
      path={path} label={label} readDocument={readDocument}/>
  }
  const spec = mediaSpec(path, target)
  if (spec && readAsset) return <Media key={JSON.stringify([document.rootId, path, target])}
    path={path} rootId={document.rootId} label={label} spec={spec} readAsset={readAsset} />
  if (embed || (!path && !target.startsWith('#')) || !onFollowLink) {
    return <span className="note-missing">{label} · {embed ? '附件未授权或格式不支持' : '链接不可用'}</span>
  }
  return <button type="button" className="note-link" title={target}
    onClick={() => onFollowLink(target, { wiki })}>{label}</button>
}

// Let the shared Markdown renderer handle TeX, tables and citations. Reserve
// links before table cell parsing, so [[target|label]] stays in one cell.
export default function NoteContent({ block, ...callbacks }) {
  const excerpt = (label, offset = block.start, end = block.end) => callbacks.onExcerpt &&
    <button type="button" className="note-excerpt" onClick={() => callbacks.onExcerpt({ offset, end })}>{label}</button>
  if (block.code != null) {
    if (block.lang === 'frameseek-canvas' || block.lang === 'frameseek-quiz') {
      return <NoteEmbed {...callbacks} code={block.code} kind={block.lang.slice(10)} offset={block.start}/>
    }
    return <div className="note-code term ink">
      <div className="term__head"><span className="term__name">{block.lang || '代码'}</span>{block.code.trim() && excerpt('按代码出题')}</div>
      <pre className="md-pre" data-lang={block.lang || undefined}><code>{block.code}</code></pre>
    </div>
  }
  if (block.literal) return <pre className="md-pre ink">{block.text}</pre>
  const text = block.heading ? '#'.repeat(block.heading.level) + ' ' + block.heading.title : block.text
  const links = block.formula ? [] : inlineLinks(text)
  if (!links.length) return renderMarkdown(text, callbacks)
  let prefix = '\uE010'
  while (text.includes(prefix)) prefix += prefix
  const token = new RegExp('(' + prefix + '\\d+\\uE011)', 'g')
  let cursor = 0
  const masked = links.map(({ start, end }, i) => {
    const part = text.slice(cursor, start) + prefix + i + '\uE011'
    cursor = end
    return part
  }).join('') + text.slice(cursor)
  function restore(node) {
    if (Array.isArray(node)) return React.Children.toArray(node).map(restore)
    if (typeof node === 'string') return node.split(token).map((part, i) => {
      if (i % 2 === 0) return part
      const id = Number(part.slice(prefix.length, -1))
      const link = links[id]
      const path = resolveNotePath(callbacks.document.path, link.target)
      const label = mediaSpec(path, link.target)?.kind === 'image' ? '按图片出题'
        : link.embed && codePath(path) ? '按源文件出题' : ''
      return <React.Fragment key={id}><NoteLink link={link} {...callbacks} />
        {label && !block.heading && excerpt(label, block.start + link.start, block.start + link.end)}
      </React.Fragment>
    })
    if (React.isValidElement(node) && node.props.children != null) {
      return React.cloneElement(node, {}, restore(node.props.children))
    }
    return node
  }
  return restore(renderMarkdown(masked, callbacks))
}
