import { fmtTime } from './format.js'

const GROUP_ORDER = {
  message: 0,
  note: 1,
  mistake: 2,
  chapter: 3,
  session: 4,
  destination: 5,
  action: 6,
}

export const GROUP_LABELS = {
  message: '消息命中',
  note: '笔记',
  mistake: '错题',
  chapter: '当前视频章节',
  session: '历史会话',
  destination: '工作区',
  action: '快捷操作',
}

function normalize(value) {
  return String(value || '').trim().toLowerCase()
}

function tokenize(query) {
  return normalize(query).split(/\s+/).filter(Boolean)
}

function scoreItem(item, tokens) {
  if (!tokens.length) return 100
  const title = normalize(item.title)
  const subtitle = normalize(item.subtitle)
  const keywords = normalize(item.keywords)
  const haystack = `${title} ${subtitle} ${keywords}`

  let score = 0
  for (const token of tokens) {
    if (!haystack.includes(token)) return -1
    if (title === token) score += 120
    else if (title.startsWith(token)) score += 80
    else if (title.includes(token)) score += 50
    else if (subtitle.includes(token)) score += 25
    else score += 15
  }
  return score
}

export function buildCommandItems({
  sessions = [],
  folders = [],
  chapters = [],
  activeSessionId = null,
  themeLabel = '跟随系统',
  publicDemo = false,
  hideHome = false,
} = {}) {
  const folderById = new Map(folders.map((folder) => [folder.id, folder.name]))
  const items = []

  chapters.forEach((chapter, index) => {
    const start = Number.isFinite(chapter?.start) ? chapter.start : 0
    const timeText = fmtTime(start).replace(/\.\d+$/, '')
    items.push({
      id: `chapter:${index}:${start}`,
      group: 'chapter',
      title: chapter?.title || `第 ${index + 1} 节`,
      subtitle: chapter?.summary || '',
      meta: timeText,
      keywords: `章节 chapter ${timeText}`,
      payload: { type: 'chapter', time: start, chapter },
    })
  })

  sessions.forEach((session) => {
    if (!session?.id) return
    const folderName = session.folder_id ? folderById.get(session.folder_id) || '' : ''
    const parts = []
    if (folderName) parts.push(folderName)
    if (session.author) parts.push(session.author)
    if (session.last_question) parts.push(session.last_question)
    const metaParts = []
    if (session.id === activeSessionId) metaParts.push('当前')
    if (session.questions > 0) metaParts.push(`${session.questions} 问`)
    items.push({
      id: `session:${session.id}`,
      group: 'session',
      title: session.title || '未命名会话',
      subtitle: parts.join(' · '),
      meta: metaParts.join(' · '),
      keywords: `会话 历史 视频 ${folderName} ${session.platform || ''}`,
      payload: { type: 'session', sessionId: session.id },
    })
  })

  const destinations = [
    ...(hideHome ? [] : [{ id: 'home', title: '首页', subtitle: '导入新视频或链接', keywords: 'home import 导入 新建' }]),
    { id: 'chat', title: '对话', subtitle: '进入视频分析与对话工作区', keywords: 'chat conversation 对话 视频' },
    { id: 'knowledge', title: '个人知识库', subtitle: '浏览笔记与知识卡片', keywords: 'knowledge notes 知识库 笔记' },
    { id: 'practice', title: publicDemo ? '题库练习' : '学习练习', subtitle: publicDemo ? '导入题库，在当前浏览器练习' : '按章节与知识点刷题巩固', keywords: 'practice quiz 学习 练习 刷题 测验 题库 导入' },
    { id: 'mistakes', title: '错题本', subtitle: '复习薄弱知识点与错题解析', keywords: 'mistakes review 错题本 错题 复习' },
  ]
  destinations.forEach((dest) => {
    items.push({
      id: `dest:${dest.id}`,
      group: 'destination',
      title: dest.title,
      subtitle: dest.subtitle,
      meta: '',
      keywords: dest.keywords,
      payload: { type: 'navigate', target: dest.id },
    })
  })

  items.push(
    {
      id: 'action:new-chat',
      group: 'action',
      title: '新建分析任务',
      subtitle: '清空当前对话，导入新视频或图片',
      meta: '',
      keywords: 'new reset 新建 重置 导入',
      payload: { type: 'new-chat' },
    },
    {
      id: 'action:settings',
      group: 'action',
      title: '设置',
      subtitle: publicDemo ? '查看平台账号和界面设置' : '配置模型路由、密钥、账号与环境',
      meta: '',
      keywords: 'settings config model api 设置 模型 路由',
      payload: { type: 'settings', tab: publicDemo ? 'accounts' : 'model' },
    },
    ...(publicDemo ? [] : [{
      id: 'action:quiz-settings',
      group: 'action',
      title: '用途分配与出题设置',
      subtitle: '配置云端/本地模型分配、默认题数与题型偏好',
      meta: '',
      keywords: 'quiz study routing 出题 题型 用途分配 功能分流 练习设置',
      payload: { type: 'settings', tab: 'routing' },
    }]),
    {
      id: 'action:theme',
      group: 'action',
      title: `切换主题（当前：${themeLabel}）`,
      subtitle: '在跟随系统、浅色与深色模式间切换',
      meta: '',
      keywords: 'theme dark light 主题 深色 浅色 暗黑',
      payload: { type: 'theme' },
    },
    {
      id: 'action:docs',
      group: 'action',
      title: '使用文档',
      subtitle: '查看快捷键、斜杠命令与常见问题',
      meta: '',
      keywords: 'docs help guide 文档 帮助 指南',
      payload: { type: 'docs' },
    },
  )

  return items
}

export function filterCommandItems(items, query = '', { limit = 40 } = {}) {
  const tokens = tokenize(query)
  const scored = []
  items.forEach((item, index) => {
    const score = scoreItem(item, tokens)
    if (score >= 0) scored.push({ item, score, index })
  })
  if (tokens.length) {
    scored.sort((a, b) => (
      b.score - a.score
      || (GROUP_ORDER[a.item.group] ?? 9) - (GROUP_ORDER[b.item.group] ?? 9)
      || a.index - b.index
    ))
  }
  return scored.slice(0, limit).map((entry) => entry.item)
}

export function buildRemoteCommandItems({ messages = [], notes = [], mistakes = [] } = {}) {
  const items = []

  for (const msg of messages) {
    if (!msg?.session_id) continue
    const roleLabel = msg.role === 'user' ? '提问' : '回答'
    const timeLabel = Number.isFinite(msg.time) ? fmtTime(msg.time).replace(/\.\d+$/, '') : ''
    items.push({
      id: `message:${msg.session_id}:${msg.id}`,
      group: 'message',
      title: msg.session_title || '未命名会话',
      subtitle: msg.snippet || '',
      meta: timeLabel ? `${roleLabel} · ${timeLabel}` : roleLabel,
      keywords: '',
      payload: {
        type: 'message',
        sessionId: msg.session_id,
        sourceId: msg.source_id || msg.session_id,
        messageId: msg.id,
        time: Number.isFinite(msg.time) ? msg.time : null,
      },
    })
  }

  notes.forEach((note, idx) => {
    if (!note?.session_id) return
    const timeLabel = Number.isFinite(note.time) ? fmtTime(note.time).replace(/\.\d+$/, '') : ''
    const subtitleParts = []
    if (note.section_title) subtitleParts.push(note.section_title)
    if (note.snippet) subtitleParts.push(note.snippet)
    items.push({
      id: `note:${note.session_id}:${idx}`,
      group: 'note',
      title: note.note_title || note.session_title || '视频笔记',
      subtitle: subtitleParts.join(' · '),
      meta: timeLabel || '笔记',
      keywords: '',
      payload: {
        type: 'note',
        sessionId: note.session_id,
        rootSessionId: note.root_session_id || note.session_id,
        time: Number.isFinite(note.time) ? note.time : null,
      },
    })
  })

  for (const mistake of mistakes) {
    if (!mistake?.questionId) continue
    const subtitleParts = []
    if (mistake.setTitle) subtitleParts.push(mistake.setTitle)
    if (mistake.snippet && mistake.snippet !== mistake.stem) subtitleParts.push(mistake.snippet)
    items.push({
      id: `mistake:${mistake.id || mistake.questionId}`,
      group: 'mistake',
      title: mistake.stem || '错题记录',
      subtitle: subtitleParts.join(' · '),
      meta: mistake.wrongCount > 0 ? `错 ${mistake.wrongCount} 次` : '错题',
      keywords: '',
      payload: {
        type: 'mistake',
        studySetId: mistake.studySetId,
        questionId: mistake.questionId,
      },
    })
  }

  return items
}

/**
 * Split text into plain / matched segments for safe <mark> highlighting (no HTML injection).
 */
export function highlightSegments(text, query = '') {
  const source = String(text || '')
  const tokens = tokenize(query)
  if (!source || !tokens.length) return source ? [{ text: source, match: false }] : []

  const lower = source.toLowerCase()
  const uniqueTokens = Array.from(new Set(tokens)).sort((a, b) => b.length - a.length)
  const ranges = []
  for (const tok of uniqueTokens) {
    let pos = 0
    while (pos < lower.length) {
      const idx = lower.indexOf(tok, pos)
      if (idx < 0) break
      ranges.push([idx, idx + tok.length])
      pos = idx + tok.length
    }
  }
  if (!ranges.length) return [{ text: source, match: false }]

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged = []
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1]
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end)
    } else {
      merged.push([start, end])
    }
  }

  const out = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) out.push({ text: source.slice(cursor, start), match: false })
    out.push({ text: source.slice(start, end), match: true })
    cursor = end
  }
  if (cursor < source.length) out.push({ text: source.slice(cursor), match: false })
  return out
}

/**
 * Debounced async search controller with AbortController + monotonic sequence guard
 * so rapid typing never lets a stale slower response overwrite a newer query's results.
 */
export function createDebouncedSearchRunner({ delay = 180, run, onLoading, onResult, onError } = {}) {
  let timer = null
  let controller = null
  let seq = 0

  const cancel = () => {
    seq += 1
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (controller) {
      controller.abort()
      controller = null
    }
    onLoading?.(false)
  }

  const schedule = (rawQuery) => {
    const q = String(rawQuery || '').trim()
    cancel()
    if (!q) {
      onResult?.(null, '')
      return
    }
    const currentSeq = seq
    onLoading?.(true)
    timer = setTimeout(async () => {
      timer = null
      if (currentSeq !== seq) return
      const localController = new AbortController()
      controller = localController
      try {
        const result = await run(q, { signal: localController.signal })
        if (currentSeq !== seq || localController.signal.aborted) return
        onResult?.(result, q)
      } catch (err) {
        if (currentSeq !== seq || localController.signal.aborted || err?.name === 'AbortError') return
        onError?.(err, q)
      } finally {
        if (currentSeq === seq) {
          controller = null
          onLoading?.(false)
        }
      }
    }, delay)
  }

  return { schedule, cancel }
}

export function groupCommandItems(items) {
  const groups = []
  const byKey = new Map()
  for (const item of items) {
    let bucket = byKey.get(item.group)
    if (!bucket) {
      bucket = { id: item.group, label: GROUP_LABELS[item.group] || item.group, items: [] }
      byKey.set(item.group, bucket)
      groups.push(bucket)
    }
    bucket.items.push(item)
  }
  groups.sort((a, b) => (GROUP_ORDER[a.id] ?? 99) - (GROUP_ORDER[b.id] ?? 99))
  return groups
}
