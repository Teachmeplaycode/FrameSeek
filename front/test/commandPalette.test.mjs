import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCommandItems,
  buildRemoteCommandItems,
  createDebouncedSearchRunner,
  filterCommandItems,
  groupCommandItems,
  highlightSegments,
} from '../src/lib/commandPalette.js'
import { workspaceDestinations } from '../src/lib/workspaceNav.js'
import { matchMistakeRecords } from '../src/lib/studySearch.js'

test('builds grouped items across chapters, sessions, destinations, and actions', () => {
  const items = buildCommandItems({
    folders: [{ id: 'f1', name: '高数专题' }],
    sessions: [
      { id: 's1', title: '多元函数微积分', folder_id: 'f1', author: '张老师', last_question: '链式法则怎么推', questions: 3 },
      { id: 's2', title: 'Blender 节点入门', folder_id: null, author: '小王', last_question: '', questions: 0 },
    ],
    chapters: [
      { title: '偏导数定义', start: 75, summary: '从极限引入偏导数' },
    ],
    activeSessionId: 's1',
    themeLabel: '浅色',
  })

  const groups = groupCommandItems(items)
  assert.deepEqual(groups.map((g) => g.id), ['chapter', 'session', 'destination', 'action'])
  assert.equal(groups[0].items[0].meta, '01:15')
  assert.match(groups[1].items[0].subtitle, /高数专题/)
  assert.match(groups[1].items[0].meta, /当前/)
})

test('matches multi-token queries across title, folder name, and timestamps with prefix boost', () => {
  const items = buildCommandItems({
    folders: [{ id: 'f1', name: '高数专题' }],
    sessions: [
      { id: 's1', title: '多元函数微积分', folder_id: 'f1', author: '张老师', last_question: '偏导数', questions: 2 },
      { id: 's2', title: '微积分应用案例', folder_id: null, author: '李老师', last_question: '', questions: 1 },
    ],
    chapters: [
      { title: '几何直观', start: 130, summary: '曲面切平面' },
    ],
  })

  const byFolder = filterCommandItems(items, '高数 偏导')
  assert.equal(byFolder.length, 1)
  assert.equal(byFolder[0].id, 'session:s1')

  const byPrefix = filterCommandItems(items, '微积分')
  assert.equal(byPrefix[0].id, 'session:s2')
  assert.equal(byPrefix[1].id, 'session:s1')

  const byTime = filterCommandItems(items, '02:10')
  assert.equal(byTime.length, 1)
  assert.equal(byTime[0].payload.type, 'chapter')
  assert.equal(byTime[0].payload.time, 130)

  const byAction = filterCommandItems(items, '出题')
  assert.ok(byAction.some((item) => item.id === 'action:quiz-settings'))

  assert.deepEqual(filterCommandItems(items, '不存在的关键词xyz'), [])
})

test('builds and orders remote message, note, and mistake groups ahead of local results with safe highlighting', () => {
  const remote = buildRemoteCommandItems({
    messages: [{ id: 7, session_id: 's1', source_id: 'child_s2', session_title: '操作系统复习', role: 'assistant', snippet: '在 [01:15] 讲到银行家算法', time: 75 }],
    notes: [{ session_id: 'child_s2', root_session_id: 's1', session_title: '操作系统复习', note_title: '死锁笔记', section_title: '安全性算法', snippet: '安全序列检查', time: 90 }],
    mistakes: [{ id: 'set1::q1', studySetId: 'set1', questionId: 'q1', setTitle: 'OS 题库', stem: '银行家算法需要满足哪些条件？', snippet: '安全序列', wrongCount: 2 }],
  })
  const local = buildCommandItems({ sessions: [{ id: 's1', title: '操作系统复习', questions: 1 }] })
  const groups = groupCommandItems([...local, ...remote])
  assert.deepEqual(groups.map((g) => g.id), ['message', 'note', 'mistake', 'session', 'destination', 'action'])
  assert.equal(groups[0].items[0].meta, '回答 · 01:15')
  assert.equal(groups[0].items[0].payload.time, 75)
  assert.equal(groups[0].items[0].payload.sourceId, 'child_s2')
  assert.equal(groups[1].items[0].meta, '01:30')
  assert.equal(groups[1].items[0].payload.sessionId, 'child_s2')
  assert.equal(groups[2].items[0].meta, '错 2 次')

  const segs = highlightSegments('银行家算法与 CYP3A4 示例', '银行家 cyp3a4')
  assert.deepEqual(segs, [
    { text: '银行家', match: true },
    { text: '算法与 ', match: false },
    { text: 'CYP3A4', match: true },
    { text: ' 示例', match: false },
  ])
})

test('debounces rapid queries and drops stale out-of-order async responses', async () => {
  const calls = []
  const resolvers = new Map()
  const aborted = []
  const results = []
  const runner = createDebouncedSearchRunner({
    delay: 25,
    run: (q, { signal }) => {
      calls.push(q)
      signal.addEventListener('abort', () => aborted.push(q))
      return new Promise((resolve) => {
        resolvers.set(q, resolve)
      })
    },
    onResult: (res, q) => results.push({ q, res }),
  })

  // Rapid typing within debounce window collapses into a single call ('alpha')
  runner.schedule('a')
  runner.schedule('al')
  runner.schedule('alpha')
  await new Promise((r) => setTimeout(r, 45))
  assert.deepEqual(calls, ['alpha'])

  // Trigger a second query while 'alpha' is still in flight; 'alpha' is aborted and ignored even if resolved late
  runner.schedule('beta')
  await new Promise((r) => setTimeout(r, 45))
  assert.deepEqual(calls, ['alpha', 'beta'])
  assert.deepEqual(aborted, ['alpha'])

  resolvers.get('beta')(['hit-beta'])
  await new Promise((r) => setTimeout(r, 10))
  resolvers.get('alpha')(['stale-alpha'])
  await new Promise((r) => setTimeout(r, 10))

  assert.deepEqual(results, [{ q: 'beta', res: ['hit-beta'] }])
})

test('matches Study mistakes across stem, note, and explanation prioritizing unresolved mistakes', () => {
  const studySets = [{
    id: 'os-bank',
    title: '操作系统期末题库',
    questions: [
      { id: 'q1', stem: '预防死锁破坏哪四个必要条件？', explanation: '互斥、占有并等待、不可剥夺、循环等待' },
      { id: 'q2', stem: '页面置换算法对比', explanation: 'LRU 淘汰最近最久未使用的页面' },
    ],
  }]
  const mistakes = [
    { id: 'os-bank::q1', studySetId: 'os-bank', questionId: 'q1', wrongCount: 3, lastWrongAt: 100, note: '注意区分预防与避免', resolved: false },
    { id: 'os-bank::q2', studySetId: 'os-bank', questionId: 'q2', wrongCount: 1, lastWrongAt: 200, note: '死锁相关复习备忘', resolved: true },
  ]
  const hits = matchMistakeRecords(mistakes, studySets, '死锁')
  assert.equal(hits.length, 2)
  assert.equal(hits[0].questionId, 'q1')
  assert.equal(hits[0].wrongCount, 3)
  assert.equal(hits[1].questionId, 'q2')
})

test('long histories keep every workspace and action in the empty palette across platforms', () => {
  const sessions = Array.from({ length: 48 }, (_, i) => ({ id: String(i), title: '历史 ' + i }))
  for (const options of [{}, { publicDemo: true }, { destinations: workspaceDestinations(true) }]) {
    const items = buildCommandItems({ ...options, sessions })
    const visible = filterCommandItems(items, '  ')
    assert.equal(visible.length, 40)
    assert.equal(visible[0].id, 'session:0')
    assert.deepEqual(visible.filter(item => item.group !== 'session'), buildCommandItems(options))
    assert.equal(filterCommandItems(items, '历史 47')[0].id, 'session:47')
    assert.equal(filterCommandItems(items, '题库练习')[0].id, 'dest:practice')
  }
})
