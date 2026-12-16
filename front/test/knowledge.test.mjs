import test from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, neighbors } from '../src/library/knowledge/graph.mjs'
import {
  enumerateNotes, loadNotes, normalizeCourse, readCatalog, resolvePaths, saveCatalog, scopedKey,
} from '../src/library/knowledge/index.mjs'

const doc = { rootId: 'r', documentId: 'd', revision: 'v1', path: '内存/原理.md',
  text: '# 原理\r\n\r\n📕 先查页表。\r\n\r\n[[例子#置换]] [视频](frameseek://video/job1?ms=1500)\r\n\r\n```\n[[例子]]\n```' }
const other = { ...doc, documentId: 'd2', path: '内存/例子.md', text: '# 例子\n## 置换\n\n最近最少使用' }
const course = normalizeCourse({ id: 'course', name: '操作系统', documents: [doc, doc, other] })

test('课程只记身份，允许跨课程复用，网页作用域包括应用前缀，冲突不会覆盖', t => {
  const map = new Map()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value),
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  })
  const api = { hosted: true, scope: 'test:1' }
  assert.equal(scopedKey(api, 'db', '/demo/'), 'study:%2Fdemo:test%3A1:db')
  assert.throws(() => scopedKey({ hosted: true }, 'db'))
  const old = readCatalog(api)
  const saved = saveCatalog(api, old, [course, { ...course, id: '2' }])
  assert.equal(saved.courses.length, 2)
  assert.deepEqual(saved.courses[0].documents, [{ rootId: 'r', documentId: 'd' }, { rootId: 'r', documentId: 'd2' }])
  assert.doesNotMatch(saved.raw, /原理|内存|页表|最近|v1/)
  assert.equal(readCatalog({ ...api, scope: 'test:2' }).courses.length, 0)
  assert.equal(readCatalog({}).courses.length, 0)
  assert.throws(() => saveCatalog(api, old, []), /另一个窗口/)
  assert.equal(readCatalog(api).courses.length, 2)
})

test('从指定目录递归只取可编辑文件，逐一登记，非法路径和取消均终止', async () => {
  let active = false
  const api = {
    list: async (_, path) => path === '笔记' ? [{ path: '笔记/A', kind: 'directory' }, { path: '笔记/图.jpg', kind: 'file' },
      { path: '笔记/1.md', kind: 'file', editable: true }] : [{ path: '笔记/A/2.md', kind: 'file', editable: true }],
    read: async (_, path) => {
      assert.equal(active, false)
      active = true
      await Promise.resolve()
      active = false
      return { ...doc, path }
    },
  }
  const paths = await enumerateNotes(api, 'r', '笔记')
  assert.deepEqual(paths, ['笔记/1.md', '笔记/A/2.md'])
  assert.equal((await resolvePaths(api, 'r', paths)).length, 2)
  await assert.rejects(enumerateNotes(api, 'r', '笔记', AbortSignal.abort()), /abort/i)
  await assert.rejects(enumerateNotes({ list: () => [{ path: '../secret' }] }, 'r', '笔记'), /目录/)
})

test('撤权后不读取同名目录，错误身份不接受，移动保持引用', async () => {
  let count = 0
  const api = { readById: () => { count++; return { ...doc, path: '新.md' } } }
  assert.deepEqual(await loadNotes(api, course.documents, [{ id: 'r2' }]), [null, null])
  assert.equal(count, 0)
  const docs = await loadNotes(api, course.documents, [{ id: 'r' }])
  assert.equal(docs[0].path, '新.md')
  assert.equal(docs[1], null)
})

test('链接区分根目录和重复标题，跳转使用 LF 和 UTF-16 偏移，代码块不产生关系', () => {
  const twin = { ...other, rootId: 'r2' }
  const graph = buildGraph({ ...course, documents: [...course.documents, twin] }, [doc, other, twin], [], [])
  const [first] = graph.nodes.values()
  assert.equal(graph.nodes.size, 5)
  assert.equal(graph.edges.length, 1)
  assert.equal(neighbors(graph, first)[0].node.title, '置换')
  assert.equal(neighbors(graph, neighbors(graph, first)[0].node)[0].node, first)
  assert.deepEqual(first.videos, [{ jobId: 'job1', time: 1.5 }])
  const [start, end] = first.sources[0].ref.ranges[0]
  assert.equal(doc.text.replaceAll('\r\n', '\n').slice(start, end), '📕 先查页表。')
  assert.equal(buildGraph(course, [doc, { ...other, text: '# 置换\n# 置换' }], [], []).edges.length, 0)
})

test('保留前置关系、图谱来源和错题定位，版本变化后人工关联保留待清理，不猜测原段落', () => {
  const source = { rootId: 'r', documentId: 'd', revision: 'v1', ranges: [[6, 13]] }
  const bank = { id: 'set', title: '复习', organized: true, points: [{ id: 'a', title: '地址' },
    { id: 'b', title: '映射', mastery: 0.25, prerequisites: ['a'] }], questions: [
    { id: 'q1', knowledgeIds: ['b'], noteSource: source, hasMistake: true, lastScore: 0 },
  ] }
  const attached = { ...course, banks: [bank] }
  const graph = buildGraph(attached, [doc, other], [bank], [])
  const list = [...graph.nodes.values()]
  const point = list.find(n => n.title === '映射')
  assert.equal(point.mastery, 0.25)
  assert.deepEqual(neighbors(graph, point).map(r => r.type), ['前置', '关联'])
  assert.match(neighbors(graph, point)[0].edge.origin, /AI 整理 · 复习/)
  assert.equal(list[0].questions[0].hasMistake, true)
  assert.equal(list[0].mastery, 0)
  assert.equal(point.videos.length, 1)
  assert.deepEqual(point.sources[0].ref, source)
  const links = [{ from: list[0].id, to: point.id, kind: 'related' }]
  const stale = buildGraph({ ...attached, links }, [{ ...doc, revision: 'v2' }, other], [bank], [])
  assert.deepEqual(stale.stale, links)
  assert.equal([...stale.nodes.values()][0].questions.length, 0)
  assert.equal(stale.nodes.get(point.id).sources.length, 0)
  assert.equal(stale.nodes.get(point.id).questions[0].unavailable, true)
})

test('同名的根目录、同路径和重复标题在选择器中仍可区分', () => {
  const first = { ...doc, text: '# 地址\n\n正文\n\n# 地址' }
  const second = { ...first, rootId: 'r2' }
  const roots = [{ id: 'r', name: '课堂' }, { id: 'r2', name: '课堂' }]
  const graph = buildGraph({ ...course, documents: [first, second] }, [first, second], [], [], roots)
  assert.equal(new Set([...graph.nodes.values()].map(n => n.origin)).size, 4)
})
