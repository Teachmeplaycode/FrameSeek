import { CLOCK_STAMP, toSeconds } from './format.js'

// One-line descriptions of tool calls for the step list: what was done, to what, and the outcome.
const clock = (s) => {
  const t = Math.max(0, Math.round(Number(s) || 0))
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}
// "114" / 114.5 → "01:54"; "01:54" stays. Prefers the range the tool actually used (data) over what was asked.
const at = (v) => (v == null || v === '' ? '' : /^\d+(\.\d+)?$/.test(String(v).trim()) ? clock(v) : String(v))
const span = (p, d) => {
  const s = typeof d.start === 'number' ? d.start : (p.start ?? p.start_sec ?? p.timestamp)
  const e = typeof d.end === 'number' ? d.end : (p.end ?? p.end_sec ?? s)
  if (s != null && e != null && String(s) !== String(e)) return `${at(s)}–${at(e)}`
  return at(s ?? e)
}
const firstLine = (s) => (s || '').split('\n')[0]
const host = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url || ''
  }
}

// Hide internal model rounds. Independent visual reading has its own observable batches.
export const isVisibleStep = (call) => call.tool === 'vision.describe' || !call.tool?.startsWith('vision.')

const RISK = { high: '高', medium: '中', low: '低' }

export function savedRisk(report) {
  const level = report?.assessment?.risk || report?.score?.level
  return typeof level === 'string' && Object.hasOwn(RISK, level) ? RISK[level] : '未知'
}

export function savedTrees(report) {
  return Array.isArray(report?.trees)
    ? report.trees.filter(tree => Array.isArray(tree?.nodes) && Array.isArray(tree?.links)) : []
}

// Only enum labels and counts may leave a saved report for the step timeline.
export function savedSkillOutcome(tool, report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return ''
  if (tool === 'skill.antifraud') return '风险' + savedRisk(report)
  if (tool !== 'skill.recipe') return ''
  const trees = savedTrees(report)
  if (!trees.length) return ''
  const nodes = trees.reduce((sum, tree) => sum + tree.nodes.length, 0)
  const links = trees.reduce((sum, tree) => sum + tree.links.length, 0)
  return `${nodes} 个节点 · ${links} 条连线`
}

/** What kind of step a call is, for its icon: look / listen / read text / web / papers / viewers / skill / think. */
export function stepKind(call) {
  const t = call.tool || ''
  if (t.startsWith('skill.')) return 'skill'
  if (t.startsWith('web.') || t === 'browser.use') return 'web'
  if (t.startsWith('papers.')) return 'paper'
  if (t.startsWith('audience.')) return 'audience'
  if (t === 'investigation.prepare') return 'wait'
  if (t === 'investigation.text' || t === 'investigation.read' || t === 'investigation.clues') return 'text'
  if (/^investigation\.(scan|shortlist|context|review|verify|alternate)$/.test(t)) return 'look'
  if (t.startsWith('transcript.') || t === 'timeline.scout') return 'speech'
  if (t.startsWith('screentext.') || t === 'knowledge.lookup' || t === 'chapters.read') return 'text'
  if (t.startsWith('frames.') || t.startsWith('video.') || t.startsWith('player.') || t === 'swarm.worker') return 'look'
  if (['perception.calibrate', 'evidence.save', 'screenshot.locate', 'screenshot.review', 'vision.describe'].includes(t)) return 'look'
  if (t === 'data.wait') return 'wait'
  return 'think'
}

const seconds = (v) => {
  if (v == null || v === '') return null
  if (Number.isFinite(Number(v))) return Number(v)
  const stamp = String(v).match(CLOCK_STAMP)
  return stamp ? toSeconds(stamp[1]) : null
}

/** Where in the video a call looked, as [start, end] pairs in seconds: the frames its result lists,
 *  else its stretch as reported, else (while it runs) as asked. Steps that read speech, text or the
 *  web looked nowhere. */
export function lookedAt(call) {
  const p = call.input?.params || {}
  const d = call.data || {}
  if (call.tool === 'frames.select') { // one sampled frame per line: "F001  00:07"
    return [...(call.stdout || '').matchAll(/^F\d+\s+([\d:.]+)/gm)].map((m) => seconds(m[1])).filter((t) => t != null).map((t) => [t, t])
  }
  if (stepKind(call) !== 'look') return []
  const frames = (d.secs || []).filter(Number.isFinite)
  if (frames.length) return frames.map((t) => [t, t])
  if (call.tool === 'swarm.worker') return [] // An assigned window alone proves no frames were read.
  const start = seconds(d.start ?? d.timestamp ?? p.start ?? p.start_sec ?? p.timestamp)
  const end = seconds(d.end ?? p.end ?? p.end_sec ?? p.to_sec)
  return start == null && end == null ? [] : [[start ?? end, end ?? start]]
}

/** The skill a call ran (backend modules/agent/skills.py), for its own block in the answer. */
export const SKILL_NAMES = { 'skill.factcheck': '科普核查', 'skill.antifraud': '反诈识别', 'skill.recipe': '抄作业' }
export const SKILL_GLYPHS = { 'skill.factcheck': 'search-check', 'skill.antifraud': 'shield-alert', 'skill.recipe': 'branch' }

/** { verb, target, meta } for a call; `meta` is the outcome once known. */
export function describeStep(call) {
  const p = call.input?.params || {}
  const d = call.data || {}
  const n = call.resultCount
  const done = call.status === 'done'
  if (call.tool?.startsWith('study.')) {
    return { verb: p.label || '处理练习题', target: '', meta: done ? firstLine(call.stdout) : '' }
  }
  switch (call.tool) {
    case 'investigation.strategy': return { verb: '规划检索步骤' }
    case 'investigation.prepare': return { verb: '等待素材就绪' }
    case 'investigation.shortlist': return { verb: '筛选关键画面', target: span(p, d), meta: d.total && n ? d.total + ' 帧中选取 ' + n + ' 帧' : '' }
    case 'investigation.clues': return { verb: '查找文字线索' }
    case 'investigation.alternate': return { verb: '复核其他候选', target: span(p, d) }
    case 'investigation.text': return { verb: '核对原文', target: span(p, d) }
    case 'investigation.scan': return { verb: '查找目标画面', target: span(p, d) }
    case 'investigation.review': return { verb: '补查线索', target: span(p, d) }
    case 'investigation.verify': return { verb: '复核候选画面', target: span(p, d) }
    case 'investigation.context': return { verb: '查看前后画面', target: span(p, d) }
    case 'investigation.read': return { verb: '读取相邻原文', target: span(p, d) }
    case 'investigation.report': return { verb: '整理证据时间线', target: span(p, d) }
    case 'investigation.clip': return { verb: '拟定剪辑范围', target: span(p, d) }
    case 'video.read': {
      const legacy = firstLine(call.stdout).split('。', 1)[0]
      const material = d.material || (legacy.startsWith('画面 ') ? legacy : p.material) || ''
      const waiting = call.status === 'running' && p.waiting ? `等待${p.waiting}` : ''
      return { verb: '读取视频素材', target: material, meta: d.timed_out ? '素材暂未更新' : waiting }
    }
    case 'vision.describe': {
      const described = d.done ?? p.done
      const total = d.total ?? p.total
      const count = Number.isInteger(described) && Number.isInteger(total) && total > 0 ? `${described}/${total} 张` : ''
      return { verb: '识读画面', target: [d.model || p.model, count].filter(Boolean).join(' · ') }
    }
    case 'video.observe':
      return { verb: '理解已读素材', target: p.label || '' }
    case 'data.wait': // backend modules/agent/run.py wait_for_material: asked while the import was still reading
      return { verb: '等待数据', target: p.waiting || '', meta: done ? ((d.left || []).length ? `等了 ${d.waited} 秒 · ${d.left.join('、')}未完成` : `等了 ${d.waited} 秒`) : '' }
    case 'knowledge.lookup': // backend modules/knowledge: Blender's own catalog
      return { verb: '查节点目录', target: `「${p.name || ''}」`, meta: done ? (d.found === false ? '不是自带的' : d.kind === 'legacy' ? '旧节点' : d.kind === 'operation' ? '自带运算' : '自带节点') : '' }
    case 'frames.select':
      return { verb: '选取画面', target: p.scope || '', meta: done ? `${n} 帧` : '' }
    case 'transcript.read':
      return { verb: '读取语音转写', target: p.scope || '', meta: done ? (n ? `${n} 行` : '没有转写') : '' }
    case 'decision.intent': // backend modules/agent/intent.py
      return {
        verb: '识别问题类型', target: '',
        meta: done ? `${d.name || ''}${d.p != null ? ` · ${d.p.toFixed(2)}` : d.how ? ` · ${d.how}` : ''}${d.skill ? ' · 先运行技能' : ''}` : '',
      }
    case 'decision.research_intent': {
      const needed = d.needed ?? /^需要/.test(call.stdout || '')
      return {
        verb: '判断是否需要查资料', target: '',
        meta: done ? `${needed ? '需要' : '不需要'}${d.p != null ? ` · ${d.p.toFixed(2)}` : ''}` : '',
      }
    }
    case 'screentext.read':
      return { verb: '读取画面文字', target: p.scope || '', meta: done ? (n ? `${n} 段` : '没有文字') : '' }
    case 'screenshot.review':
      return { verb: d.strategy === 'neighbors' || p.strategy === 'neighbors' ? '复查相邻画面' : '补查采样空白',
        target: span(p, d), meta: done ? `补查 ${d.sampled?.length ?? 0} 帧` : '最多 12 帧 · 5 秒' }
    case 'screenshot.locate': { // backend modules/agent/locate.py
      const best = (d.matches || [])[0]
      return { verb: '比对你的截图', target: '找视频里最像的画面', meta: done ? (best ? `最像 ${clock(best.time)}` : '没有明显相像的') : '' }
    }
    case 'transcript.search':
      return { verb: '搜索转写', target: `「${p.query || ''}」`, meta: done ? `${n} 处` : '' }
    case 'transcript.read_range':
      return { verb: '读取转写', target: span(p, d), meta: done ? `${n} 句` : '' }
    case 'experience.recall':
      return { verb: '调取经验', target: (d.kinds || []).join('、'), meta: done ? `${n} 条` : '' }
    case 'frames.motion':
      return { verb: '测量运动', target: span(p, d), meta: done ? (d.camera ? d.camera.split(/[；（]/)[0] : '') : '' }
    case 'frames.replay': {
      const fps = d.fps ?? p.fps
      return { verb: '慢放复看', target: span(p, d), meta: done ? `${n} 帧${fps ? ` · 每秒 ${fps} 帧` : ''}` : '' }
    }
    case 'frames.view':
      return { verb: '细看画面', target: span(p, d), meta: done ? `${n} 张` : '' }
    case 'web.search': {
      const dropped = (d.results || []).filter((r) => r.verdict === 'irrelevant').length
      return {
        verb: '联网搜索', target: `「${p.query || ''}」`,
        meta: done ? `${n} 条${dropped ? ` · 去掉 ${dropped} 条无关` : ''}` : call.status === 'error' ? firstLine(call.stdout) : '',
      }
    }
    case 'web.fetch':
      return {
        verb: '阅读网页', target: d.host || host(p.url),
        meta: d.blocked ? '疑似注入，已拦截' : done ? `${(d.to ?? 0) - (d.from ?? 0)} 字` : call.status === 'error' ? firstLine(call.stdout).replace(/^失败：/, '') : '',
      }
    case 'audience.comments':
      return {
        verb: '读取评论区', target: (d.sort || p.sort) === 'time' ? '最新' : '热门',
        meta: done ? `${n} 条${d.total ? ` / 共 ${d.total}` : ''}` : call.status === 'error' ? firstLine(call.stdout).replace(/^失败：/, '') : '',
      }
    case 'audience.danmaku':
      return {
        verb: '读取弹幕',
        target: [p.start != null || p.end != null ? `${p.start ?? ''}–${p.end ?? ''}` : '', p.query ? `「${p.query}」` : ''].filter(Boolean).join(' ') || '整段视频',
        meta: done ? `${n} 条` : call.status === 'error' ? firstLine(call.stdout).replace(/^失败：/, '') : '',
      }
    case 'browser.use':
      return {
        verb: '操作浏览器', target: d.host || host(p.url) || `「${(p.task || '').slice(0, 24)}」`,
        meta: done ? `${n} 步` : call.status === 'error' ? firstLine(d.answer || call.stdout).slice(0, 40) : '',
      }
    case 'papers.search':
      return { verb: '检索论文', target: `「${p.query || ''}」`, meta: done ? `${d.source || p.source || 'openalex'} · ${n} 篇` : '' }
    case 'skill.factcheck': // backend modules/agent/skills.py
      return { verb: '科普核查', target: '逐条查证视频里的说法',
        meta: done ? (d.report ? `${d.report.summary?.total ?? n} 条说法 · 错误 ${d.report.summary?.wrong ?? 0} · 部分正确 ${d.report.summary?.partial ?? 0}` : '未完成') : '' }
    case 'skill.recipe': // backend modules/blender/recipe.py
      return { verb: '抄作业', target: '整理最终节点图、参数和版本差异',
        meta: done ? savedSkillOutcome(call.tool, d.report) : '' }
    case 'skill.antifraud':
      return { verb: '反诈识别', target: '话术、引流、二维码与机构登记',
        meta: done ? savedSkillOutcome(call.tool, d.report) : '' }
    case 'chapters.read':
      return { verb: '读取章节目录', target: '全片结构', meta: done ? `${n ?? 0} 章` : '' }
    case 'player.step_forward': {
      const uLen = (d.open_uncertainties || []).length
      return {
        verb: '顺序推进', target: span(p, d),
        meta: done ? (d.finished && !n ? '已至结尾' : `${n ?? 0} 帧${uLen ? ` · 待确认盲点 ${uLen}` : ''}`) : '',
      }
    }
    case 'player.pause_at': {
      const ocrCount = (d.ocr_lines || []).length
      return {
        verb: '暂停定格', target: at(d.timestamp ?? p.timestamp),
        meta: done ? (ocrCount ? `识别 ${ocrCount} 处文字` : '高清原帧') : '',
      }
    }
    case 'player.fast_forward': {
      const fromT = at(d.start ?? p.start_sec)
      const toT = at(d.end ?? p.to_sec)
      return {
        verb: '快进跳过', target: fromT && toT ? `${fromT} → ${toT}` : (toT || span(p, d)),
        meta: done ? (d.reason ? d.reason.slice(0, 18) : `${n ?? 0} 帧落地`) : '',
      }
    }
    case 'timeline.scout':
      return {
        verb: '时间轴探路',
        target: p.query ? `「${p.query}」` : (p.start_sec != null || p.end_sec != null ? span(p, d) : '全片结构概览'),
        meta: done ? `${n ?? 0} 个候选窗 · 0 帧` : '',
      }
    case 'player.rewind_slowmo': {
      const verb = done && !d.fps ? '回溯补看' : '回溯慢放'
      return { verb, target: span(p, d), meta: done ? `${n ?? 0} 帧${d.fps ? ` · 每秒 ${d.fps} 帧` : ''}` : '' }
    }
    case 'player.crop_zoom': {
      const box = d.bbox || p.bbox
      return {
        verb: '局部放大', target: at(d.timestamp ?? p.timestamp),
        meta: done ? (Array.isArray(box) && box.length === 4 ? `区域 [${box.map((v) => Number(v).toFixed(2)).join(',')}]` : '高清裁剪') : '',
      }
    }
    case 'perception.calibrate': {
      const mode = d.mode || p.mode
      return {
        verb: '感知校准',
        target: `${span(p, d)}${mode && mode !== 'auto' ? ` · ${mode}` : ''}`,
        meta: done ? (
          d.count_calibration ? d.count_calibration.split(/[；（]/)[0]
            : d.camera ? d.camera.split(/[；（]/)[0]
              : d.ocr_lines ? `OCR ${d.ocr_lines.length} 行` : `${n ?? 0} 帧`
        ) : '',
      }
    }
    case 'evidence.save':
      return {
        verb: '存入证据池', target: span(p, d),
        meta: done ? `${d.evidence?.evidence_id || 'EV'}${d.evidence?.has_calibration ? ' · 含仪器读数' : ''}` : '',
      }
    case 'review.stage1_draft':
      return {
        verb: '汇总初版印象', target: p.early_stopped ? 'POHUR 早停收尾' : `${p.memory_nodes ?? 0} 段观察记忆`,
        meta: done ? (d.choice ? `初稿选 ${d.choice}` : '已完成') : '',
      }
    case 'review.stage2a_blind':
      return {
        verb: '全片独立复习', target: `${d.global_frames ?? p.global_frames ?? 0} 张全局帧 + 证据池`,
        meta: done ? (d.choice ? `复习选 ${d.choice}` : '已完成') : '',
      }
    case 'review.stage2b_arbitrate':
      return {
        verb: '双阶段复盘对照',
        target: p.stage1_choice && p.stage2a_choice ? `${p.stage1_choice} vs ${p.stage2a_choice}` : '核验一致性',
        meta: done ? (
          d.agree ? '结论一致'
            : d.conflict_window ? `分歧区间 ${clock(d.conflict_window[0])}–${clock(d.conflict_window[1])}` : '触发复核'
        ) : '',
      }
    case 'swarm.plan':
      return {
        verb: p.semantic ? '按章节领取任务' : '蜂群时间切片',
        target: p.shards ? `${p.shards} 个分片` : '',
        meta: done ? `并发 ${d.concurrency ?? p.concurrency ?? 1}${p.worker_model ? ` · ${p.worker_model}` : ''}` : '',
      }
    case 'swarm.worker':
      return {
        verb: '子代理预览',
        target: [p.shard ? `#${p.shard}` : '', span(p, d), p.title || ''].filter(Boolean).join(' · '),
        meta: d.chapter_status === 'pending' ? '待补材料' : done ? `${n ?? 0} 项${d.chapter_status ? '原片材料' : '证据'}` : call.status === 'error' ? '预览中断' : '',
      }
    case 'swarm.board':
      return {
        verb: '汇总证据看板',
        target: p.shards ? `${p.shards} 个分片` : '共享看板',
        meta: done ? `${d.memories ?? n ?? 0} 条观察${d.deduped ? ` · 去重 ${d.deduped}` : ''}` : '',
      }
    case 'swarm.verify':
      return {
        verb: '独立验证核验',
        target: '跨片对齐',
        meta: done ? (
          d.text_conflicts ? `原文疑似冲突 ${d.text_conflicts} 组` : d.agree ? '未报告分歧'
            : d.conflict_window ? `复核 ${clock(d.conflict_window[0])}–${clock(d.conflict_window[1])}` : '触发复核'
        ) : '',
      }
    default:
      return { verb: call.tool, target: '', meta: done && n != null ? `${n} 项` : '' }
  }
}

export { clock, host }
