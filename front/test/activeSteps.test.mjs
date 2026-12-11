import test from 'node:test'
import assert from 'node:assert/strict'
import { describeStep, stepKind } from '../src/lib/steps.js'

test('active playback, scout, calibration and review tools map to clean icons and labels', () => {
  const scout = {
    tool: 'timeline.scout',
    status: 'done',
    resultCount: 2,
    input: { params: { query: '应用修改器' } },
    data: { candidates: [{ start: 6.5, end: 8.8, score: 6.8 }] },
  }
  assert.equal(stepKind(scout), 'speech')
  assert.deepEqual(describeStep(scout), {
    verb: '时间轴探路',
    target: '「应用修改器」',
    meta: '2 个候选窗 · 0 帧',
  })

  const pause = {
    tool: 'player.pause_at',
    status: 'done',
    resultCount: 1,
    input: { params: { timestamp: 2 } },
    data: { timestamp: 2, ocr_lines: ['「细分曲面 Levels: 3」'] },
  }
  assert.equal(stepKind(pause), 'look')
  assert.deepEqual(describeStep(pause), {
    verb: '暂停定格',
    target: '00:02',
    meta: '识别 1 处文字',
  })

  const ff = {
    tool: 'player.fast_forward',
    status: 'done',
    resultCount: 1,
    input: { params: { start_sec: 3, to_sec: 8.5 } },
    data: { start: 3, end: 8.5, reason: '跳过中间重复等待直达结尾' },
  }
  assert.equal(stepKind(ff), 'look')
  assert.deepEqual(describeStep(ff), {
    verb: '快进跳过',
    target: '00:03 → 00:09',
    meta: '跳过中间重复等待直达结尾',
  })

  const stage2b = {
    tool: 'review.stage2b_arbitrate',
    status: 'done',
    input: { params: { stage1_choice: 'A', stage2a_choice: 'C' } },
    data: { agree: false, conflict_window: [3.2, 5.6] },
  }
  assert.equal(stepKind(stage2b), 'think')
  assert.deepEqual(describeStep(stage2b), {
    verb: '双阶段复盘对照',
    target: 'A vs C',
    meta: '分歧区间 00:03–00:06',
  })

  const swarmPlan = {
    tool: 'swarm.plan',
    status: 'done',
    input: { params: { shards: 3, concurrency: 3, worker_model: 'qwen3-vl-flash' } },
    data: { concurrency: 3 },
  }
  assert.equal(stepKind(swarmPlan), 'think')
  assert.deepEqual(describeStep(swarmPlan), {
    verb: '蜂群时间切片',
    target: '3 个分片',
    meta: '并发 3 · qwen3-vl-flash',
  })

  const swarmWorker = {
    tool: 'swarm.worker',
    status: 'done',
    resultCount: 5,
    input: { params: { shard: '2/3', start_sec: 120, end_sec: 242.5, title: '添加修改器' } },
    data: { start: 120, end: 242.5 },
  }
  assert.equal(stepKind(swarmWorker), 'look')
  assert.deepEqual(describeStep(swarmWorker), {
    verb: '子代理预览',
    target: '#2/3 · 02:00–04:03 · 添加修改器',
    meta: '5 项证据',
  })

  const swarmBoard = {
    tool: 'swarm.board',
    status: 'done',
    resultCount: 4,
    input: { params: { shards: 3 } },
    data: { memories: 4, deduped: 2 },
  }
  assert.equal(stepKind(swarmBoard), 'think')
  assert.deepEqual(describeStep(swarmBoard), {
    verb: '汇总证据看板',
    target: '3 个分片',
    meta: '4 条观察 · 去重 2',
  })

  const swarmVerify = {
    tool: 'swarm.verify',
    status: 'done',
    input: { params: { conflicts: 1 } },
    data: { agree: false, conflict_window: [118.5, 123.0] },
  }
  assert.equal(stepKind(swarmVerify), 'think')
  assert.deepEqual(describeStep(swarmVerify), {
    verb: '独立验证核验',
    target: '跨片对齐',
    meta: '复核 01:59–02:03',
  })
})

test('frontend swarm switch propagates to automatic import overview and restored chat turns', async () => {
  const { videoImportOverview } = await import('../src/lib/importProgress.js')
  const { restoreMessagesWithUrl } = await import('../src/lib/agentEvents.js')

  const defaultOverview = videoImportOverview([{ id: 'job1', kind: 'video' }])
  assert.equal('swarm' in defaultOverview.options, false)

  const swarmedOverview = videoImportOverview([{ id: 'job1', kind: 'video' }], { swarm: true })
  assert.equal(swarmedOverview.options.swarm, true)

  const disabledOverview = videoImportOverview([{ id: 'job1', kind: 'video' }], { swarm: false })
  assert.equal(disabledOverview.options.swarm, false)

  const restored = restoreMessagesWithUrl([
    { id: 1, role: 'user', content: '全片讲了什么？', web: true, papers: false, swarm: true, frames: [] },
    { id: 2, role: 'assistant', content: '总结回答', status: 'done', events: [] },
  ], [])
  assert.equal(restored[0].options.swarm, true)
  assert.equal(restored[0].options.papers, false)
})
