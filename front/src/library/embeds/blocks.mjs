import { sourceRef } from '../sources.mjs'
import { scopedKey } from '../knowledge/index.mjs'

const code = '`'.repeat(3)
export const fence = (kind, data) => [code + 'frameseek-' + kind, JSON.stringify(data, null, 2), code].join('\n')
export const newCard = (index = 0) => ({
  id: crypto.randomUUID(), type: 'text', text: '新卡片', x: (index % 3) * 250, y: Math.floor(index / 3) * 148, width: 220, height: 120,
})
export const embedTemplates = [
  { id: 'canvas', label: '画布', create: () => fence('canvas', { nodes: [newCard()], edges: [] }) },
  { id: 'quiz', label: '随堂练习', create: () => fence('quiz', {
    id: crypto.randomUUID(), question: '候鸟迁徙主要受哪个因素影响？',
    options: ['日照和季节变化', '鸟巢的形状', '羽毛的颜色'], answer: 0, explanation: '季节变化影响食物供应，日照变化也是迁徙信号。',
  }) },
]

const bounded = (s, limit) => typeof s === 'string' && s.length <= limit
const id = value => bounded(value, 128) && !!value.trim()
const dimension = v => Number.isFinite(v) && v >= 1 && v <= 4096
const position = v => Number.isFinite(v) && Math.abs(v) <= 1000000

// JSON Canvas cards are always plain text. Never dereference file / URL nodes
// or discard unfamiliar fields while editing a supported card.
export function parseCanvas(text) {
  if (!bounded(text, 512 * 1024)) return null
  let value
  try { value = JSON.parse(text) } catch { return null }
  const { nodes = [], edges = [] } = value || {}
  if (!value || !Array.isArray(nodes) || !Array.isArray(edges) || (!value.nodes && !value.edges) ||
      nodes.length > 100 || edges.length > 300) return null
  const keys = new Set()
  for (const n of nodes) {
    if (!id(n?.id) || keys.has(n.id) || n.type !== 'text' || !bounded(n.text, 10000) ||
        !position(n.x) || !position(n.y) || !dimension(n.width) || !dimension(n.height)) return null
    keys.add(n.id)
  }
  const connections = new Set()
  for (const e of edges) {
    if (!id(e?.id) || connections.has(e.id) || !keys.has(e.fromNode) || !keys.has(e.toNode) ||
        (e.label !== undefined && !bounded(e.label, 500))) return null
    connections.add(e.id)
  }
  return { ...value, nodes, edges }
}

export function parseQuiz(text) {
  if (!bounded(text, 32768)) return null
  let q
  try { q = JSON.parse(text) } catch { return null }
  if (!id(q?.id) || !bounded(q.question, 3000) || !q.question.trim() ||
      !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 8 ||
      !q.options.every(o => bounded(o, 1200) && o.trim()) || !Number.isSafeInteger(q.answer) ||
      !q.options[q.answer] || (q.explanation !== undefined && !bounded(q.explanation, 4000))) return null
  return q
}

// The key binds attempts to the exact saved version and block, even for
// duplicated quiz IDs. Store option numbers, never note text or explanations.
export function quizKey(api, doc, offset) {
  const ref = sourceRef(doc)
  return scopedKey(api, 'frameseek.quick-quiz.v1:' + JSON.stringify([ref.rootId, ref.documentId, ref.revision, offset]))
}

export async function answerQuiz(api, doc, offset, quiz, choice) {
  if (!Number.isInteger(choice) || !quiz.options[choice]) throw new Error('请先选择答案。')
  const key = quizKey(api, doc, offset)
  // Two windows can submit the same embedded question. Serialize the
  // read/append pair across tabs when the platform offers Web Locks.
  const record = async () => {
    const current = await api.readById(doc.rootId, doc.documentId)
    if (current.rootId !== doc.rootId || current.documentId !== doc.documentId ||
        current.revision !== doc.revision || current.text !== doc.text) throw new Error('笔记已变化，请重新打开后作答。')
    const history = JSON.parse(localStorage.getItem(key) || '[]')
    const next = [...history, { choice, correct: choice === quiz.answer, at: Date.now() }]
    localStorage.setItem(key, JSON.stringify(next))
    return next
  }
  return globalThis.navigator?.locks ? navigator.locks.request(key, record) : record()
}
