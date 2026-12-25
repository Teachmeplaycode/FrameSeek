import test from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, emptyAnswer, restoreMessagesWithUrl } from '../src/lib/agentEvents.js'
import { actionState, executionRecord, visibleAction } from '../src/lib/executionRecord.js'
import { expressionFollowUp, followUp, selectClip, turnEvidence } from '../src/lib/clipIntent.js'

test('TRACE · quiz source steps show their real phase without copying free-form tool text', () => {
  const input = { params: { label: 'private source name' } }
  const read = { tool: 'study.read_sources', input, status: 'running' }
  assert.equal(visibleAction(read).verb, '正在读取出题素材')
  const done = { ...read, status: 'done', stdout: 'private source name' }
  assert.equal(visibleAction(done).verb, '读取出题素材')
  const message = { status: 'done', hasRun: true, parts: [{ calls: [done] }] }
  assert.equal(executionRecord(message).actions[0].action, '读取出题素材')
  assert.doesNotMatch(JSON.stringify(executionRecord(message)), /private source name/)
  assert.equal(visibleAction({ ...read, tool: 'study.recall_sources' }).verb, '匹配题源')
  assert.equal(visibleAction({ ...read, tool: 'study.unknown' }).verb, '处理练习题')
})

test('EVENT · starting follow-play in the middle does not narrow a subsequent search for the first event', () => {
  const last = { role: 'assistant', status: 'done', manual: 'expression', request: '从00:09开始分析表情，标记微笑', goal: 'watch',
    scanRange: [9, undefined], source: { id: 'source' }, cues: [{ label: 'happy', time: 10, end: 12 }] }
  assert.equal(expressionFollowUp('第一次呢', last, 'source').scanRange, null)
  const evidence = turnEvidence([last], 'source', 'source')
  const plan = selectClip('把第一次做成 GIF', evidence)
  assert.equal(plan.range, undefined)
  assert.equal(plan.searchFirst, true)
  assert.equal(plan.eventLabel, 'happy')
  assert.equal(selectClip('把第一次开门做成 GIF', evidence).searchFirst, undefined)
  assert.deepEqual(selectClip('把第一个候选做成 GIF', evidence).range, [10, 12])
})

test('TRACE · a completed but entirely unclassifiable scan stays distinct from a known negative', () => {
  const full = { manual: 'expression', request: '他笑了几次', observation: {
    mode: 'events', status: 'ended', samples: 50, unknown: 50, complete: true } }
  assert.equal(executionRecord(full).state, '无法判断')
  full.observation.unknown = 0
  assert.equal(executionRecord(full).state, '无匹配')
})

test('TRACE · keep the actual remainder without copying arbitrary metadata into the record', () => {
  const call = { tool: 'screenshot.locate', status: 'done', data: { matches: [], checked: [1, 9],
    discrete: true, start: 0, end: 10, exclude: [2, 8] } }
  const message = { status: 'done', hasRun: true, parts: [{ calls: [call] }] }
  assert.deepEqual(executionRecord(message).actions[0].ranges, [[0, 2], [8, 10]])
  assert.match(visibleAction(call).target, /00:00–00:02、00:08–00:10/)
  call.data.exclude = [0, 8]
  assert.deepEqual(executionRecord(message).actions[0].ranges, [[8, 10]])
  call.data.exclude = ['private', 8]
  assert.doesNotMatch(JSON.stringify(executionRecord(message)), /private/)
  assert.doesNotMatch(JSON.stringify(visibleAction(call)), /private/)
})

test('FLOW · a combined turn follows the chosen draft, never an unrelated target or cancelled draft', () => {
  assert.equal(followUp('看看第二条'), null)
  const clip = { ...emptyAnswer(), status: 'done', manual: 'clip', id: 'clip', jobId: 'A', format: 'mp4', range: [2, 5], confirmed: true }
  const expression = { ...emptyAnswer(), status: 'done', manual: 'expression', forClip: 'clip', source: { id: 'A' },
    cues: [{ time: 3, end: 4, label: 'happy' }], request: '分析他的表情，把微笑做成 GIF' }
  assert.deepEqual(turnEvidence([clip, expression], 'A', 'A').range, [2, 5])
  assert.equal(turnEvidence([clip, expression], 'A', 'A').format, 'mp4')
  assert.deepEqual(turnEvidence([{ ...clip, cancelled: true }, expression], 'A', 'A'), {})
  assert.deepEqual(turnEvidence([clip, expression], 'B', 'A'), {})
  for (const text of ['把车开走那段做成动图', '把他拿起杯子的那段做成 GIF', '把第二次开门的那段做成 GIF']) {
    assert.equal(selectClip(text, { candidates: [[3, 4], [12, 13]] }).range, undefined)
  }
  for (const text of ['把刚才那段剪成动图', '把第二个做成 GIF', '帮我把这一段做成动图']) {
    assert.ok(selectClip(text, { candidates: text.includes('第二') ? [[3, 4], [12, 13]] : [[3, 4]] }).range)
  }
})

test('TRACE · queue timeouts, discrete samples and missing metadata stay distinct', () => {
  const timeout = applyEvent(emptyAnswer(), { type: 'run.error', code: 'queue_timeout' })
  assert.equal(executionRecord(timeout).state, '排队超时')
  for (const tool of ['screenshot.review', 'decision.research_intent', 'web.fetch']) {
    const row = visibleAction({ tool, status: 'done', resultCount: 1, data: {} })
    assert.equal(row.meta, '')
  }
  const receipt = executionRecord({ ...emptyAnswer(), manual: 'expression', request: '他笑的那段',
    cues: [{ label: 'surprised', time: 1, end: 2 }],
    observation: { status: 'ended', firstTime: 1, lastTime: 23, time: 24, samples: 3, maxStep: 21 } })
  assert.equal(receipt.state, '无匹配')
  assert.equal(receipt.actions[0].discrete, true)
  assert.equal(receipt.actions[0].maxStep, 21)
  assert.equal(receipt.actions[0].end, undefined)
  assert.equal(receipt.actions[0].count, 0)
})

test('TRACE · distinguish unobserved, interrupted, no-result and restricted actions', () => {
  assert.equal(executionRecord(restoreMessagesWithUrl([{ id: 1, role: 'assistant', status: 'done', content: '旧回答' }], [])[0]), null)
  assert.equal(executionRecord({ ...emptyAnswer(), status: 'done', savedId: 1, manual: 'clip', preview: [1, 3] }), null)
  assert.equal(executionRecord({ ...emptyAnswer(), status: 'done', completed: { steps: 3 }, hasRun: true, savedId: 2 }), null)
  const message = applyEvent(emptyAnswer(), { type: 'run.completed', steps: 0 })
  assert.equal(executionRecord(message).state, '未调用工具')
  for (const [call, expected] of [
    [{ status: 'running' }, '进行中'], [{ status: 'done', data: { restricted: true } }, '受限'],
    [{ status: 'done', data: { matches: [] } }, '无匹配'], [{ status: 'done', data: { timed_out: true } }, '超时'],
    [{ status: 'error' }, '失败'], [{ status: 'stopped' }, '已停止'],
  ]) assert.equal(actionState(call), expected)
})

test('TRACE · repeated delivery and private fields are excluded, terminal state is stable', () => {
  const ev = { type: 'tool_call.started', tool_name: 'screenshot.locate', call_id: 'private', t: .25, seq: 0 }
  const completed = [ev, ev, { ...ev, seq: 1 },
    { type: 'tool_call.input', call_id: 'private', input: { params: { start: 2, end: 5, query: 'private' } } },
    { type: 'tool_call.output', call_id: 'private', data: { matches: [{ time: 4, attachment: 'private' }] }, t: 1 },
    { type: 'tool_call.completed', call_id: 'private', result_count: 1, t: 1.2 },
    { type: 'run.completed', model_free: true, elapsed_ms: 1300 },
  ].reduce(applyEvent, emptyAnswer())
  assert.equal(applyEvent(completed, { type: 'run.error', code: 'stopped' }).status, 'done')
  const record = executionRecord(completed)
  assert.equal(record.toolCalls, 1)
  assert.equal(record.evidenceMs, 1000)
  assert.equal(record.feedbackMs, 250)
  assert.equal(record.fee, '无问答模型费用')
  assert.deepEqual(record.actions[0].times, [4])
  assert.doesNotMatch(JSON.stringify(record), /private|attachment|query|params/)
})

test('TRACE · chapter status is visible with zero evidence and untrusted metadata stays hidden', () => {
  const input = { params: { semantic: true, title: 'hidden title', worker_model: 'hidden model' } }
  assert.equal(visibleAction({ tool: 'swarm.plan', input, status: 'done' }).verb, '按章节领取任务')
  const worker = { tool: 'swarm.worker', input, status: 'done', resultCount: 0, data: { chapter_status: 'pending' } }
  assert.equal(actionState(worker), '待补材料')
  assert.equal(visibleAction(worker).meta, '待补材料')
  assert.equal(visibleAction({ ...worker, data: { chapter_status: 'succeeded' }, resultCount: 3 }).meta, '3 项原片材料')
  assert.doesNotMatch(JSON.stringify(visibleAction({ ...worker, data: { chapter_status: 'hidden' } })), /hidden/)
  assert.equal(visibleAction({ ...worker, tool: 'swarm.verify', data: { agree: true } }).meta, '未报告分歧')
})

test('COMPAT-02 · saved reports show only counts or known levels and keep partial and missing results separate', () => {
  const graph = { tool: 'skill.recipe', status: 'done', data: { report: {
    trees: [{ nodes: [{ name: 'private node' }, {}], links: [{}] }, null], goal: 'private goal',
  } } }
  const risk = { tool: 'skill.antifraud', status: 'done', data: { report: {
    assessment: { risk: 'low', notes: 'private notes' },
  } } }
  assert.equal(visibleAction(graph).meta, '2 个节点 · 1 条连线')
  assert.equal(visibleAction(risk).meta, '风险低')
  assert.equal(actionState(graph), '完成')
  assert.equal(actionState(risk), '完成')
  const msg = { status: 'done', hasRun: true, parts: [{ calls: [graph, risk] }] }
  assert.doesNotMatch(JSON.stringify([visibleAction(graph), visibleAction(risk), executionRecord(msg)]), /private/)
  risk.data.report.status = 'partial'
  assert.equal(actionState(risk), '部分完成')
  risk.data.report.assessment.risk = 'constructor'
  assert.equal(visibleAction(risk).meta, '风险未知')
  graph.data.report = { trees: 'private' }
  assert.equal(actionState(graph), '缺少结果')
  assert.equal(actionState({ ...risk, data: {} }), '缺少结果')
  assert.equal(actionState({ ...risk, status: 'error' }), '失败')
})

test('COMPAT-02 · previous tool events and grouped answers stay read-only, even without old command fields', async () => {
  const { retryTasks } = await import('../src/lib/retryTasks.js')
  for (const [name, tool] of [['反诈识别', 'skill.antifraud'], ['抄作业', 'skill.recipe']]) {
    const messages = restoreMessagesWithUrl([
      { role: 'user', content: '原来的问题', turn_id: 'old' },
      { role: 'assistant', content: '原回答', status: 'done', turn_id: 'old', events: [
        { type: 'tool_call.started', call_id: 'legacy', tool_name: tool },
        { type: 'tool_call.completed', call_id: 'legacy', result_count: 1 },
      ] },
      { role: 'user', content: '新问题', turn_id: 'new' },
      { role: 'assistant', content: '新回答', status: 'done', turn_id: 'new' },
      { role: 'assistant', content: '另一来源的旧回答', status: 'done', turn_id: 'old' },
    ], [], 'root')
    assert.equal(messages[0].archivedTask, name)
    assert.equal(messages[1].archivedTask, name)
    assert.equal(messages[4].archivedTask, name)
    assert.equal(messages[4].text, '另一来源的旧回答')
    assert.deepEqual([...retryTasks(messages, 'root').keys()], [messages[3].id])
  }
})
