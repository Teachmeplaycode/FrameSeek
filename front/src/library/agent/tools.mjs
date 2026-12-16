import { parseOutline } from '../outline/outline.js'
import { sourceRef } from '../sources.mjs'
import { playbackCitation, reviewPlayback } from '../../study/reviewVideo.js'
import { scopedKey } from '../knowledge/index.mjs'
import { current, previewChange, previewMoves } from './transactions.mjs'

export const tools = {
  search_notes: ['检索笔记', { query: '关键词' }],
  locate_heading: ['定位导图', { heading: '章节标题' }],
  practice_section: ['按笔记出题', { heading: '章节标题，留空使用整篇' }],
  retry_mistakes: ['错题再练', {}],
  schedule_review: ['安排复习', { heading: '章节标题，留空使用整篇', days: '几天后复习，今天填 0' }],
  cite_video: ['引用视频', { seconds: '原片时间（秒）' }],
  append_note: ['补充笔记', { text: '追加文字' }],
  replace_text: ['替换原文', { before: '要替换的唯一原文', after: '改为，留空删除' }],
  batch_move: ['批量移动', { query: '关键词', directory: '目标文件夹，如 课程/复习' }],
}

const markdown = path => /\.(md|markdown|mdx)$/i.test(path)
const lf = text => text.replace(/\r\n?/g, '\n')
const same = (a, b) => a?.rootId === b.rootId && a.documentId === b.documentId && a.revision === b.revision
const rawText = new Set(['text', 'before', 'after'])
const numberArgs = new Set(['days', 'seconds'])
export function available(name, file, video) {
  if (!Object.hasOwn(tools, name)) return false
  if (name === 'search_notes') return true
  if (!file || /\.canvas$/i.test(file.path)) return false
  if (name === 'append_note' || name === 'replace_text') return /\.(md|mdx|markdown|rst|org|txt)$/i.test(file.path)
  if (name === 'cite_video') return markdown(file.path) && !!video?.jobId
  return name !== 'locate_heading' || markdown(file.path)
}

function fields(name, input) {
  const params = tools[name][1]
  const args = {}
  const invalid = () => new Error('请检查工具参数。')
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(params, key) && !(name === 'retry_mistakes' && key === 'scope' && input.scope === 'current')) throw invalid()
  }
  for (const key of Object.keys(params)) {
    const value = input[key]
    if (numberArgs.has(key)) {
      if (!(typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)))) throw invalid()
      args[key] = Number(value)
      if (!Number.isFinite(args[key]) || args[key] < 0 || (key === 'days' && (!Number.isInteger(args[key]) || args[key] > 365))) throw invalid()
    } else {
      if (typeof value !== 'string' || value.includes('\0') || value.length > (rawText.has(key) ? 1200 : 256)) throw invalid()
      if (!value.trim() && key !== 'after' && !(key === 'heading' && name !== 'locate_heading')) throw invalid()
      args[key] = rawText.has(key) ? value : value.trim()
    }
  }
  return args
}

export async function videoText(moment, getVideo) {
  const { job, source } = await getVideo(moment.jobId)
  const playback = reviewPlayback(moment, job, source)
  if (!playback?.original) throw new Error('原视频不可用或时间已超出时长。')
  return playbackCitation(moment.jobId, moment.time, playback.title)
}

async function search(api, query, signal) {
  const hits = await api.search(query)
  const items = []
  for (const hit of hits.slice(0, 12)) {
    signal?.throwIfAborted()
    const doc = await api.read(hit.rootId, hit.path)
    if ((hit.documentId && doc.documentId !== hit.documentId) || (hit.revision && doc.revision !== hit.revision)) continue
    const text = lf(doc.text)
    // RegExp indices refer to the original text even for case-expanding Unicode.
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(escaped, 'iu').exec(text)
    if (!match && !doc.path.toLowerCase().includes(query.toLowerCase())) continue
    const start = match?.index ?? 0
    const end = match ? start + match[0].length : Math.min(120, text.length)
    items.push({
      label: hit.rootName + ' / ' + doc.path, excerpt: text.slice(Math.max(0, start - 32), end + 60),
      ref: { ...sourceRef(doc), ranges: [[start, end]] },
    })
  }
  return { kind: 'sources', title: '搜索 “' + query + '” · 最多显示 12 篇', items }
}

export async function runTool({ name, args: input }, { api, file, video, getVideo, mistakes, signal }) {
  signal?.throwIfAborted()
  if (!available(name, file, video)) throw new Error('当前没有可用的笔记或原片，请检查后重试。')
  const args = fields(name, input)
  if (name === 'search_notes') return search(api, args.query, signal)
  const doc = await current(api, file)
  signal?.throwIfAborted()
  if (name === 'batch_move') return previewMoves(api, doc, args.query, args.directory, signal)
  if (name === 'replace_text') {
    const eol = doc.text.match(/\r\n?|\n/)?.[0] || '\n'
    return previewChange(doc, lf(args.before).replaceAll('\n', eol), lf(args.after).replaceAll('\n', eol))
  }
  if (name === 'append_note') return previewChange(doc, '', args.text)
  if (name === 'cite_video') {
    const moment = { jobId: video.jobId, time: args.seconds }
    const citation = await videoText(moment, getVideo)
    return { ...previewChange(doc, '', citation), moment, citation }
  }
  const text = lf(doc.text)
  if (!text.trim()) throw new Error('请先保存有内容的笔记。')
  if (name === 'retry_mistakes') {
    const rows = (await mistakes(api)).filter(row => same(row.noteSource, doc) &&
      (row.noteSource.studyScope || '') === (api.scope || ''))
    return { kind: 'sources', title: '此版本关联的未解决错题', items: rows.map(row => ({
      label: row.title + ' · 错 ' + row.wrongCount + ' 次', ref: row.noteSource,
      retry: { setId: row.setId, questionId: row.questionId, action: 'retry' },
    })) }
  }
  const sections = args.heading
    ? parseOutline(text).nodes.filter(node => node.title === args.heading)
    : [{ offset: 0, end: text.length, line: 1, title: '整篇' }]
  if (!sections.length) throw new Error('没有这个标题，请按导图上的完整标题重试。')
  return { kind: 'sources', title: tools[name][0], items: sections.map(({ offset, end, title, line }) => ({
    label: doc.path + ' · ' + title + ' · 第 ' + line + ' 行', excerpt: text.slice(offset, Math.min(end, offset + 84)),
    ref: { ...sourceRef(doc), ranges: [[offset, end]], ...(name === 'locate_heading' ? { mapOffset: offset } : {}) },
    practice: name === 'practice_section', days: args.days,
  })) }
}

const reviewKey = api => scopedKey(api, 'frameseek.note-reviews.v1')
export function reviews(api, doc) {
  if (!doc) return []
  return JSON.parse(localStorage.getItem(reviewKey(api)) || '[]').filter(item => {
    if (!same(item?.ref, doc) || !Number.isFinite(item.due) || typeof item.id !== 'string') return false
    const range = item.ref.ranges?.[0]
    return Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) &&
      range[0] >= 0 && range[0] < range[1] && range[1] <= doc.text.length
  })
}

export async function updateReview(api, ref, days, removeId, signal) {
  const key = reviewKey(api)
  const change = async () => {
    await current(api, ref)
    signal?.throwIfAborted()
    const rows = JSON.parse(localStorage.getItem(key) || '[]')
    if (removeId) localStorage.setItem(key, JSON.stringify(rows.filter(row => row.id !== removeId)))
    else {
      const due = new Date()
      due.setDate(due.getDate() + days)
      const safe = { ...sourceRef(ref), ranges: ref.ranges }
      const others = rows.filter(row => !(same(row.ref, ref) && row.ref.ranges[0][0] === ref.ranges[0][0]))
      localStorage.setItem(key, JSON.stringify([...others, { ref: safe, id: crypto.randomUUID(), due: due.getTime() }]))
    }
  }
  return globalThis.navigator?.locks ? navigator.locks.request(key, change) : change()
}
