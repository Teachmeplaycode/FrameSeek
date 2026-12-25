import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTask, chatTask } from '../src/lib/taskIntent.js'

const request = '帮我检查这段 40 分钟的监控视频，找出我的黑色背包最后一次出现的位置，看看之后发生了什么，把相关画面整理成一份带时间线的报告，并把最关键的片段剪出来。'

test('home and chat keep the full investigation goal instead of losing it to a single tool', () => {
  const plan = { order: 'last', context: 'after', clip: 'mp4' }
  assert.deepEqual(resolveTask(request).investigation, plan)
  const chat = chatTask(request, null, { screenshots: true })
  assert.equal(chat.command, null)
  assert.deepEqual(chat.investigation, plan)
  assert.equal(chat.question, request)
})

test('planning respects explicit scope, denials, one-off commands and independent expression analysis', () => {
  assert.deepEqual(resolveTask('00:04 到 00:12 找到蓝色保温杯第一次出现的位置，看看前后发生了什么，做成 GIF。').investigation,
    { order: 'first', context: 'both', clip: 'gif', start: 4, end: 12 })
  assert.equal(resolveTask('找出红杯子最后出现的画面并整理时间线，不要剪出来。').investigation.clip, null)
  assert.equal(resolveTask(request, null, { skipMatch: true }).investigation, undefined)
  assert.equal(resolveTask(request, '总结').command, '总结')
  assert.equal(resolveTask(request, null, { pictures: true }).investigation, undefined)
  for (const q of ['他第一次笑的时候做成 GIF', '怎么找出杯子最后一次出现并剪出来？', '“找出黑包并剪出来”是什么意思',
    '找出第一个错误是哪一项？', '请不要找出最后一次出现的背包并生成报告', '按时间顺序列出关键事件', '找出三道计算题',
    '分析他的表情，然后把他笑的那段做成 GIF', '帮我查找论文并整理时间线']) {
    assert.equal(resolveTask(q).investigation, undefined, q)
  }
})

import { executionRecord } from '../src/lib/executionRecord.js'
test('receipt describes actual preview and manual export without exporting generated notes or the question', () => {
  const message = { status: 'done', hasRun: true, investigation: { anchor: 10, timeline: [{ note: 'private' }] },
    parts: [{ calls: [{ tool: 'investigation.clip', data: { start: 8, end: 11 }, status: 'done' }] }],
    preview: [8,11], generation: { format: 'mp4', range: [8,11], state: '已生成', attempts: 1, elapsedMs: 580 } }
  const record = executionRecord(message)
  assert.deepEqual(record.actions.map(a => a.action), ['拟定剪辑范围', '片段预览', '生成 MP4'])
  assert.equal(record.actions.at(-1).state, '已生成')
  assert.ok(!JSON.stringify(record).includes('private'))
})

test('search limits are distinct from context padding and descriptions of video length', () => {
  assert.deepEqual(resolveTask('00:12 到 01:08，查找红袋子最后一次出现的画面，前后各留 5 秒，剪成 MP4').investigation,
    { start: 12, end: 68, order: 'last', context: 'both', padding: 5, clip: 'mp4' })
  assert.deepEqual(resolveTask('这段40分钟长的视频里，找出最后一次说到“回家”的时间，剪出前后各两秒').investigation,
    { order: 'last', context: 'both', padding: 2, clip: 'mp4' })
  assert.match(resolveTask('找出纸杯出现的地方，前后各留20秒，做成 GIF').error, /30 秒/)
  assert.equal(resolveTask('找出纸杯出现的地方，前后各留-1秒，剪出来').investigation, undefined)
})

test('only affirmative film tasks can plan actions', () => {
  for (const q of ['查找书包，整理时间线，但别剪片', '找出小猫并检查之后发生的事，请勿导出片段',
    '不要联网，帮我找车钥匙，做一份时间线报告', '找出第一次说到“剪出这段”的时间并整理报告']) {
    assert.equal(resolveTask(q).investigation?.clip, null, q)
  }
  for (const q of ['不要自动剪辑', '找出网上出现的新闻并生成报告', '解释一下“查找背包再剪出来”怎么实现',
    '帮我找到论文中提及的物料，整理报告', '请找到图片里面的杯子并生成报告，联网确认价格']) {
    assert.equal(resolveTask(q).investigation, undefined, q)
  }
  assert.equal(resolveTask('找出红书包最后一次出现在哪，顺便剪个片段').investigation?.clip, 'mp4')
})

import { investigationFollowUp } from '../src/lib/investigationFollowUp.js'

test('a brief follow-up reuses the target and actual open gap from the previous successful source only', () => {
  const prev = { role: 'assistant', status: 'done', source: { id: 'job1' }, plan: { target: '钥匙' },
    investigation: { goal: { start: 4, end: 90, order: 'last', context: 'after', clip: 'mp4' },
      anchor: 76, reference_id: 42, channel: 'visual', gaps: [[41, 54]], start: 4, end: 90 } }
  const run = (q, msg = prev, id = 'job1') => investigationFollowUp(q, msg, id)
  assert.deepEqual(run('补查最大空白').goal, { order: 'last', context: 'after', start: 41, end: 54, prior: 42 })
  assert.equal(run('补查最大空白').question, '补查最大空白')
  assert.deepEqual(run('再看看前后').goal, { order: 'last', start: 70, end: 82, context: 'both', prior: 42 })
  assert.equal(run('第一次呢', { ...prev, investigation: { ...prev.investigation, reference_id: null } }), null)
  assert.equal(run('第一次呢？').goal.order, 'first')
  for (const input of ['不要补查最大空白', '怎么补查最大空白', '找出下一个杯子', '第二处呢']) assert.equal(run(input), null)
  assert.equal(run('第一次呢', prev, 'job2'), null)
  assert.equal(run('第一次呢', { ...prev, status: 'error' }), null)
  const lookup = { image: { id: 'item' }, review: { region: [0, 0, .5, .5] } }
  const photo = { ...prev, lookup, investigation: { ...prev.investigation, photo: true } }
  const again = run('只补查最后一段', photo)
  assert.deepEqual(again.images, [lookup.image])
  assert.deepEqual(again.review.region, lookup.review.region)
  assert.equal(again.goal.start, 76)
  assert.equal(again.goal.end, 90)
  assert.equal(again.goal.prior, undefined)
  assert.equal(run('第一次呢', { ...photo, lookup: null }), null)
})

test('transcript timestamps are not counted as sampled frames in the execution record', () => {
  const record = executionRecord({ status: 'done', hasRun: true, investigation: { anchor: 2, channel: 'speech' },
    parts: [{ calls: ['investigation.text', 'investigation.report'].map(tool =>
      ({ tool, data: { checked: [1, 2] }, status: 'done' })) }] })
  assert.deepEqual(record.actions.map(row => row.samples), [undefined, undefined])
  assert.deepEqual(record.actions.map(row => row.lines), [2, 2])
})

test('chat keeps research references as text and never redirects current selections to new video links', () => {
  const media = 'https://media.example.org/a.mp4?x=demo'
  const platform = 'https://www.bilibili.com/video/BV1NEW000001'
  const paper = 'https://example.org/paper.pdf'
  const options = { canImport: true }
  for (const url of [media, platform]) {
    const task = chatTask(url + ' ' + request, null, options)
    assert.deepEqual(task.links, [url])
    assert.equal(task.question, request)
    assert.equal(task.investigation.order, 'last')
    for (const overlay of [{ screenshots: true }, { selection: true }]) {
      const next = chatTask(url, null, { ...options, ...overlay })
      assert.deepEqual(next.links, [url])
      assert.equal(next.question, '')
      assert.equal(next.error, undefined)
    }
  }
  const reference = chatTask(platform + ' 参考 ' + paper, null, options)
  assert.deepEqual(reference.links, [platform])
  assert.equal(reference.question, '参考 ' + paper)
  assert.equal(chatTask(paper, null, { ...options, screenshots: true }).error, undefined)
})
