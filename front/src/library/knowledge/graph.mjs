import { inlineLinks, noteBlocks } from '../editor/markdown.mjs'
import { noteTarget } from '../paths.mjs'
import { sourceRef } from '../sources.mjs'
import { noteMoment } from '../../study/reviewVideo.js'
import { docKey, videoKey } from './index.mjs'

const key = (...parts) => JSON.stringify(parts)
const pointKey = (bankId, pointId) => key('point', bankId, pointId)
const noteKey = (doc, start) => key('note', doc.rootId, doc.documentId, doc.revision, start)
const pathKey = (doc, path = doc.path) => key(doc.rootId, path)

function concept(id, title, origin, extra) {
  return { id, title, origin, sources: [], videos: [], questions: [], ...extra }
}

function sectionAt(sections, offset) {
  let index = 0, end = sections.length
  while (index + 1 < end) {
    const mid = (index + end) >>> 1
    if (sections[mid].start <= offset) index = mid
    else end = mid
  }
  return sections[index]
}

function indexNote(doc, origin) {
  const text = doc.text.replace(/\r\n?/g, '\n')
  const { headings, blocks } = noteBlocks(text)
  const sections = []
  const title = doc.path.split('/').at(-1)
  if (!headings.length || blocks.some(b => !b.literal && b.end < headings[0].offset)) {
    sections.push(concept(noteKey(doc, 0), title, origin, { start: 0 }))
  }
  const names = new Set(), repeated = new Set()
  for (const h of headings) {
    if (names.has(h.title)) repeated.add(h.title)
    names.add(h.title)
  }
  for (const h of headings) {
    const label = repeated.has(h.title) ? origin + ' · 第 ' + h.line + ' 行' : origin
    sections.push(concept(noteKey(doc, h.offset), h.title || title, label, { start: h.offset, heading: h.title }))
  }
  const ref = sourceRef(doc)
  const source = (start, end) => ({
    path: origin, excerpt: text.slice(start, Math.min(end, start + 128)).trim(),
    ref: { ...ref, ranges: [[start, end]] },
  })
  const links = []
  for (const block of blocks) {
    if (block.literal) continue
    const section = sectionAt(sections, block.start)
    if (!section.sources.length || !block.heading && section.previewHeading) {
      section.sources = [source(block.start, block.end)]
      section.previewHeading = !!block.heading
    }
    if (block.formula || block.code != null) continue
    for (const link of inlineLinks(block.text)) {
      const moment = noteMoment(link.target)
      if (moment) section.videos.push(moment)
      else {
        const target = noteTarget(doc.path, link.target, link.wiki)
        if (target) links.push({ from: section.id, path: pathKey(doc, target.path), heading: target.heading })
      }
    }
  }
  return { doc, sections, links, source, length: text.length }
}

// No global title matching. Same-title headings and repeated bank point IDs
// remain independent. Only explicit links connect sources across roots.
export function buildGraph(course, documents, banks, sessions, roots = []) {
  const nodes = new Map(), edges = [], stale = [], seen = new Set()
  const link = (from, to, kind, origin, manual) => {
    if (!nodes.has(from) || !nodes.has(to) || from === to) {
      if (manual) stale.push(manual)
      return
    }
    const signature = key(from, to, kind, origin)
    if (seen.has(signature)) return
    seen.add(signature)
    edges.push({ from, to, kind, origin, manual })
  }
  const selected = new Set(course.documents.map(docKey))
  const notes = new Map(), paths = new Map()
  for (const doc of documents) {
    if (!doc || !selected.has(docKey(doc))) continue
    const root = roots.findIndex(r => r.id === doc.rootId)
    const origin = root >= 0 && roots.length > 1 ? (root + 1) + '. ' + roots[root].name + ' / ' + doc.path : doc.path
    const note = indexNote(doc, origin)
    notes.set(docKey(doc), note)
    paths.set(pathKey(doc), paths.has(pathKey(doc)) ? null : note)
    for (const section of note.sections) nodes.set(section.id, section)
  }
  for (const note of notes.values()) {
    for (const { from, path, heading } of note.links) {
      const target = paths.get(path)
      if (!target) continue
      const matches = heading ? target.sections.filter(s => s.heading === heading) : [target.sections[0]]
      if (matches.length === 1) link(from, matches[0].id, 'related', '原文链接')
    }
  }
  for (const moment of course.videos) {
    const id = key('video', moment.jobId, moment.time)
    const session = sessions.find(s => s.id === moment.jobId)
    nodes.set(id, concept(id, session?.title || '视频片段', '手动添加', { videos: [moment] }))
  }

  for (const bank of banks) {
    const attached = course.banks.some(b => b.id === bank.id)
    const origin = bank.organized ? 'AI 整理 · ' + bank.title : '题库 · ' + bank.title
    const pointId = id => pointKey(bank.id, id)
    const fallback = key('bank', bank.id)
    if (attached) {
      for (const point of bank.points) {
        const id = pointId(point.id)
        nodes.set(id, concept(id, point.title, origin, { mastery: point.mastery }))
      }
      for (const point of bank.points) {
        for (const id of point.prerequisites || []) link(pointId(point.id), pointId(id), 'prerequisite', origin)
        for (const id of point.related || []) link(pointId(point.id), pointId(id), 'related', origin)
      }
    }
    for (const question of bank.questions) {
      const row = { ...question, setId: bank.id, bank: bank.title }
      const targets = question.knowledgeIds.map(id => nodes.get(pointId(id))).filter(Boolean)
      if (attached && !targets.length) {
        if (!nodes.has(fallback)) nodes.set(fallback, concept(fallback, bank.title, '未分类题目'))
        targets.push(nodes.get(fallback))
      }
      for (const target of targets) target.questions.push(row)
      const ref = row.noteSource
      const note = ref && notes.get(docKey(ref))
      if (!note || note.doc.revision !== ref.revision || ref.ranges.some(([, end]) => end > note.length)) {
        if (ref) row.unavailable = true
        continue
      }
      // An exact citation also connects a note to exercises whose bank
      // has not been added wholesale. A stale range never implies a match.
      for (const [start, end] of ref.ranges) {
        const section = sectionAt(note.sections, start)
        if (section.questions.at(-1) !== row) section.questions.push(row)
        for (const target of targets) {
          link(target.id, section.id, 'related', '题目出处 · ' + bank.title)
          target.sources.push(note.source(start, end))
          target.videos.push(...section.videos)
        }
      }
    }
  }
  for (const edge of course.links) link(edge.from, edge.to, edge.kind, '手动关联', edge)
  for (const node of nodes.values()) {
    node.videos = [...new Map(node.videos.map(v => [videoKey(v), v])).values()]
    node.sources = [...new Map(node.sources.map(s => [JSON.stringify(s.ref), s])).values()]
    const scores = node.questions.map(q => q.lastScore).filter(Number.isFinite)
    if (node.mastery == null && scores.length) {
      node.mastery = scores.reduce((a, b) => a + b, 0) / scores.length
      node.quizOnly = true
    }
  }
  return { nodes, edges, stale }
}

export function neighbors(graph, node) {
  const links = []
  for (const edge of graph.edges) {
    if (edge.from !== node.id && edge.to !== node.id) continue
    const forward = edge.from === node.id
    const type = edge.kind === 'related' ? '关联' : forward ? '前置' : '后续'
    links.push({ type, node: graph.nodes.get(forward ? edge.to : edge.from), edge })
  }
  return links
}
