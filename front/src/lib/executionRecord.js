import { clock, describeStep, isVisibleStep, savedSkillOutcome } from './steps.js'
import { cueRanges } from './clipIntent.js'

// No raw calls, content, model prompts, request IDs, URLs or file names in the
// downloadable receipt. Timing without an observation stays absent.
const num = n => Number.isFinite(n) && n >= 0 ? n : undefined
const count = n => Number.isInteger(n) ? num(n) : undefined
const millis = t => num(t) == null ? undefined : Math.round(t * 1000)
export function screenshotRanges({ start, end, exclude }) {
  if (!(num(start) != null && num(end) > start)) return
  if (exclude == null) return [[start, end]]
  if (!Array.isArray(exclude) || exclude.length !== 2) return
  const [a, b] = exclude.map(num)
  if (a >= start && b > a && b <= end) return [[start, a], [b, end]].filter(([x, y]) => y > x)
}

const rangesFor = call => ['screenshot.locate', 'screenshot.review'].includes(call.tool)
  ? screenshotRanges(call.data || call.input?.params || {}) : undefined
const STUDY = {
  read_sources: '读取出题素材', recall_sources: '匹配题源',
  plan: '规划练习', read_evidence: '核对素材', read_previous: '读取上一版练习', write_questions: '编写题目',
  check_questions: '检查题目', verify_questions: '核对答案和来源', read_video: '读取视频',
}

export function actionState(call) {
  if (call.status === 'stopped') return '已停止'
  if (call.data?.blocked || call.data?.outcome === 'unavailable' || call.data?.restricted) return '受限'
  if (call.data?.timed_out || call.data?.outcome === 'timeout') return '超时'
  if (call.status === 'error') return '失败'
  if (call.status === 'running') return '进行中'
  if (call.status !== 'done') return '缺少结果'
  if (call.tool === 'skill.recipe' || call.tool === 'skill.antifraud') {
    const report = call.data?.report
    if (report?.status === 'failed' || report?.status === 'error') return '失败'
    if (report?.status === 'partial') return '部分完成'
    if (!savedSkillOutcome(call.tool, report)) return '缺少结果'
  }
  if (call.tool === 'swarm.worker' && call.data?.chapter_status === 'pending') return '待补材料'
  if (call.data?.outcome === 'partial') return '部分完成'
  if (call.data?.matches?.length === 0 || call.data?.found === false ||
      (call.resultCount === 0 && /search|locate|scout|lookup/.test(call.tool))) return '无匹配'
  return '完成'
}

// Project timeline rows and downloadable records through the same dictionary.
// Old histories can contain raw prompts in label, task, query, reason or stdout.
export function visibleAction(call) {
  const code = typeof call.tool === 'string' ? call.tool : ''
  if (code.startsWith('study.')) {
    const step = code.slice(6)
    const verb = Object.hasOwn(STUDY, step) ? STUDY[step] : '处理练习题'
    return { verb: step === 'read_sources' && call.status === 'running' ? '正在' + verb : verb }
  }
  const input = call.input?.params || {}
  const data = call.data || {}
  if (code === 'skill.recipe' || code === 'skill.antifraud') {
    const { verb, target } = describeStep({ tool: code })
    return { verb, target, meta: call.status === 'done' ? savedSkillOutcome(code, data.report) : '' }
  }
  const numeric = obj => Object.fromEntries(['start', 'end', 'timestamp', 'start_sec', 'end_sec', 'to_sec',
    'concurrency', 'shards', 'shard', 'fps', 'total', 'done', 'waited', 'from', 'to', 'p', 'global_frames']
    .filter(k => num(obj[k]) != null).map(k => [k, obj[k]]))
  const params = numeric(input)
  const projected = numeric(data)
  if (code === 'swarm.verify') projected.text_conflicts = count(data.text_conflicts)
  if (code === 'swarm.plan' && typeof input.semantic === 'boolean') params.semantic = input.semantic
  if (code === 'swarm.worker' && ['pending', 'failed', 'succeeded'].includes(data.chapter_status)) {
    projected.chapter_status = data.chapter_status
  }
  if (['swarm.verify', 'review.stage2b_arbitrate'].includes(code) && typeof data.agree === 'boolean') projected.agree = data.agree
  if (code === 'video.read') {
    const material = [data.material, call.stdout, input.material].find(value =>
      typeof value === 'string' && /^画面 \d+\/\d+( · 语音 \d+ 句)?( · 画面文字 \d+ 段)?$/.test(value))
    const waiting = typeof input.waiting === 'string' && input.waiting.split('、').every(v =>
      ['关键帧', '语音转写', '画面文字', '字幕'].includes(v)) ? input.waiting : ''
    return { verb: '读取视频素材', target: material, meta: call.status === 'running' && waiting ? '等待' + waiting : '' }
  }
  if (code === 'vision.describe') {
    const model = data.model || input.model
    if (/^(?:qwen\d*(?:\.\d+)?-vl-(?:plus|max|flash)|gpt-[45](?:\.\d+)?o?(?:-mini)?|gemini-\d\.\d-(?:flash|pro))$/.test(model)) projected.model = model
  }
  if (['neighbors', 'gaps'].includes(data.strategy || input.strategy)) projected.strategy = data.strategy || input.strategy
  if (Array.isArray(data.sampled)) projected.sampled = data.sampled
  if (Array.isArray(data.matches)) projected.matches = data.matches.filter(m => num(m?.time) != null)
  if (typeof data.needed === 'boolean') projected.needed = data.needed
  if (code === 'skill.factcheck' && data.report?.summary) {
    const summary = data.report.summary
    projected.report = { summary: { total: count(summary.total), wrong: count(summary.wrong), partial: count(summary.partial) } }
  }
  const row = describeStep({ tool: code, input: { params }, status: call.status, resultCount: count(call.resultCount), data: projected })
  const verb = row.verb && row.verb !== code ? row.verb : '工具操作'
  const target = row.target === '「」' || row.target?.includes('undefined') ? '' : row.target
  const missing = (code === 'decision.research_intent' && typeof data.needed !== 'boolean')
    || (code === 'screenshot.locate' && !Array.isArray(data.matches))
    || (code === 'screenshot.review' && !Array.isArray(data.sampled))
    || (code === 'skill.factcheck' && !projected.report)
    || (code === 'web.fetch' && (projected.to == null || projected.from == null))
  const summary = projected.chapter_status === 'pending' || projected.agree != null || projected.text_conflicts != null
  const meta = missing || row.meta?.includes('undefined') || !summary && !call.resultCount && !data.matches && !data.report ? '' : row.meta
  const ranges = rangesFor(call)
  return { verb, target: ranges?.length ? ranges.map(r => r.map(clock).join('–')).join('、') : target, meta }
}

function action(call, channel) {
  const data = call.data || {}
  const p = call.input?.params || {}
  const text = call.tool === 'investigation.text' ||
    (call.tool === 'investigation.report' && ['speech', 'screen'].includes(channel))
  return {
    action: visibleAction(call).verb, state: actionState(call),
    startedMs: millis(call.started), endedMs: millis(call.ended), count: count(call.resultCount),
    start: num(data.start ?? data.timestamp ?? p.start ?? p.start_sec ?? p.timestamp),
    end: num(data.end ?? p.end ?? p.end_sec ?? p.to_sec),
    ranges: rangesFor(call),
    samples: text ? undefined : count(data.checked?.length),
    lines: text ? count(data.checked?.length) : undefined, additional: count(data.sampled?.length),
    times: Array.isArray(data.matches) ? data.matches.map(hit => num(hit?.time)).filter(t => t != null).slice(0, 12) : undefined,
  }
}

export function executionRecord(message, active = false) {
  const { manual, observation, completed, metrics = {}, range, generation } = message
  const actions = (message.parts || []).flatMap(part => part.calls || []).filter(isVisibleStep)
    .map(call => action(call, message.investigation?.channel))
  const local = manual === 'expression' || manual === 'clip' || manual === 'replay' || manual === 'reference'
  let state = message.stopped || message.status === 'stopped' ? '已停止'
    : message.errorCode === 'queue_timeout' ? '排队超时'
    : message.status === 'error' ? '失败' : message.status === 'running' ? '进行中' : '完成'
  if (manual === 'expression') {
    const o = observation || {}
    const matching = cueRanges(message.cues || [], message.request || '')
    state = o.error ? (['timeout', 'queue'].includes(o.error) ? '超时' : '失败') : o.status === 'ended' ? (matching.length ? '跟播结束' : '无匹配')
      : !active ? '已停止' : o.status === 'restricted' ? '受限' : o.status === 'hidden' ? '已暂停'
        : o.status === 'queued' ? '正在排队' : o.status === 'waiting' || o.paused ? '等待播放' : o.status === 'loading' ? '加载模型' : !o.samples ? '准备取样' : '正在跟播'
    if (o.mode === 'events') {
      if (o.status === 'stopped') state = '已停止'
      if (!o.error && o.status === 'ended') state = !o.complete ? '部分完成' : matching.length ? '检索完成' : '无匹配'
      if (!o.error && o.status === 'ended' && o.complete && o.samples && o.unknown === o.samples) state = '无法判断'
      if (o.status === 'running' && active && !o.error) state = '正在检索'
    }
    if (o.samples) actions.push({ action: o.mode === 'events' ? '本机表情检索' : '本机表情取样',
      start: num(o.scope?.[0]), end: num(o.scope?.[1]), state, samples: o.samples, count: matching.length,
      checked: o.checked, gaps: o.gaps, checkedSeconds: num(o.checkedSeconds), reusedSamples: count(o.reused),
      blocks: count(o.blocks), doneBlocks: count(o.doneBlocks), sampledNow: count(o.attempts),
      reused: Boolean(o.reused && !o.attempts), unknown: count(o.unknown),
      discrete: true, firstSample: num(o.firstTime), lastSample: num(o.lastTime), maxStep: num(o.maxStep),
      firstFrameMs: num(o.firstFrame), firstMarkerMs: num(o.firstCue) })
  } else if (manual === 'clip' || message.investigation) {
    if (manual === 'clip') {
      if (message.savedId != null && !generation) return null
      state = message.cancelled ? '已停止' : generation?.state || (message.prompt ? '等待选段' : message.preview ? '可预览' : '准备预览')
    } else if (state === '完成') {
      if (message.investigation.partial) state = '部分完成'
      else if (message.investigation.anchor == null) state = '无匹配'
    }
    if (message.preview) actions.push({ action: '片段预览', start: message.preview[0], end: message.preview[1], state: '完成' })
    if (generation) actions.push({ action: '生成' + (generation.format === 'mp4' ? ' MP4' : ' GIF'),
      state: (message.cancelled || message.dismissed) && generation.state === '生成中' ? '已停止' : generation.state,
      start: generation.range[0], end: generation.range[1], attempts: generation.attempts,
      elapsedMs: generation.elapsedMs })
  } else if (manual === 'reference') {
    state = range ? '已复用标记' : '等待选段'
    if (range) actions.push({ action: '复用片段', state, start: range[0], end: range[1], reused: true })
  } else if (manual === 'replay' && !actions.length && message.savedId == null) {
    actions.push({ action: '慢放复看', state, start: num(range?.[0]), end: num(range?.[1]) })
  } else if (!actions.length && (message.savedId != null || !message.hasRun && message.submittedAt == null)) {
    return null
  } else if (state === '完成' && !actions.length) {
    state = '未调用工具'
  }
  const usage = completed?.usage
  const free = local || completed?.modelFree
  const receipt = {
    state, actions, feedbackMs: num(metrics.feedbackMs), evidenceMs: num(metrics.evidenceMs),
    elapsedMs: num(completed?.elapsedMs ?? observation?.elapsed),
    toolCalls: actions.reduce((n, row) => n + (row.reused ? 0 : row.attempts || 1), 0),
    model: free ? '未调用问答模型' : undefined,
    promptTokens: count(usage?.prompt), completionTokens: count(usage?.completion),
    fee: free ? '无问答模型费用' : '费用未提供',
  }
  return receipt
}
