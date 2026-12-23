import { afterEach, describe, expect, it, vi } from 'vitest'
import cases from './software.cases.json'
import { adaptQuestionWorkbench, composeWorkbench, type Draft } from './api'
import { buildAdaptReference, canAdaptQuestion } from './dynamicMode'
import type { Dot } from './curve'
import { addPoint, curvePath, movePoint } from './curveEditor'
import { ends, givenWires, wire } from './graph'
import { arrange, connect, NODE_WIDTH } from './graphEditor'
import { describeChords, MODIFIERS, validChords } from './keyboard'
import { BOARD, chordOf, MOUSE, PAD, PAGES } from './keyboardLayout'
import { settle, type CurveBlock, type KeysBlock, type MatchBlock, type NodesBlock, type NumberField, type ParamsBlock } from './software'
import { reel } from './reel'
import { answerText, blockProgress, materialText, validBlock, validWork, validWorkbench, type Block, type Workbench } from './spec'

const block = <T extends Block>(kind: string) => cases.valid.find(b => b.kind === kind) as unknown as T
const nodes = block<NodesBlock>('nodes'), keys = block<KeysBlock>('keys'), params = block<ParamsBlock>('params')
const curve = block<CurveBlock>('curve'), match = block<MatchBlock>('match')
const sheet = (b: Block): Workbench => ({ title: '软件实操', task: '完成操作', layout: 'top', blocks: [b] })
const press = (key: string, code: string, mods: Partial<KeyboardEvent> = {}) =>
  chordOf({ key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods })

describe('tools of professional software', () => {
  it.each(cases.valid.map(b => [b.kind, b] as const))('accepts %s and starts without an answer', (_, b) => {
    const s = sheet(b as Block)
    expect(validBlock(b)).toBe(true)
    expect(validWorkbench(s)).toBe(true)
    expect(validWork([], s)).toBe(true)
    expect(answerText(s, [])).toBe('')
    expect(blockProgress(b as Block, [])[0]).toBe(0)
    expect(materialText(s)).toContain(b.label)
  })

  // The same list the backend is tested with (backend/tests/study/test_software_tools.py).
  it.each(cases.invalid.map(([why, b]) => [why as string, b] as const))('rejects %s', (_, b) => {
    expect(validBlock(b)).toBe(false)
  })

  it('wires nodes: one wire to an input, never a loop, never over a given wire', () => {
    const [given] = givenWires(nodes)
    expect(given).toBe('0.0>1.0')
    const out = { node: 1, port: 0 }
    const done = connect(nodes, [], out, { node: 2, port: 0 })
    expect(done).toEqual({ wires: ['1.0>2.0'] })
    expect(connect(nodes, done.wires, { node: 0, port: 0 }, { node: 2, port: 0 }).wires).toEqual(['0.0>2.0'])
    expect(connect(nodes, [], out, { node: 1, port: 1 }).refused).toContain('自己')
    expect(connect(nodes, [], out, { node: 1, port: 0 }).refused).toBeTruthy()
    const pair: NodesBlock = { ...nodes, links: [], nodes: ['甲', '乙'].map(name => ({ name, inputs: ['入'], outputs: ['出'] })) }
    expect(connect(pair, ['0.0>1.0'], { node: 1, port: 0 }, { node: 0, port: 0 }).refused).toContain('环')
    const s = sheet(nodes)
    expect(validWork([done.wires], s)).toBe(true)
    for (const bad of [['1.0>1.1'], ['0.0>1.0'], ['1.0>2.0', '0.0>2.0'], ['1.4>2.0'], ['x'], ['0.0>2.3']]) expect(validWork([bad], s)).toBe(false)
    expect(answerText(s, [done.wires])).toBe('【连接节点】\n在面上分布点 · 点 → 组输出 · 几何数据')
    expect(materialText(s)).toContain('已连 组输入 · 几何数据 → 在面上分布点 · 网格')
  })

  it('lays a graph out from sources to results and as a zigzag on a phone', () => {
    const wide = arrange(nodes, 900, 28)
    expect(wide.boxes.map(b => Math.round(b.x))).toEqual([0, (900 - NODE_WIDTH) / 2, 900 - NODE_WIDTH])
    const narrow = arrange(nodes, 320, 40)
    expect(narrow.boxes.map(b => b.x)).toEqual([0, 320 - NODE_WIDTH, 0])
    expect(narrow.boxes[1]!.y).toBeGreaterThan(narrow.boxes[0]!.height)
    expect(ends(wire({ node: 3, port: 1 }, { node: 4, port: 2 }))).toEqual({ from: { node: 3, port: 1 }, to: { node: 4, port: 2 } })
  })

  it('records keys by the letter printed on them, with modifiers in one order', () => {
    expect(press('b', 'KeyB', { ctrlKey: true })).toBe('Ctrl+B')
    expect(press('∫', 'KeyB', { altKey: true, shiftKey: true })).toBe('Alt+Shift+B')
    expect(press('1', 'Numpad1')).toBe('Num1')
    expect(press('!', 'Digit1', { shiftKey: true })).toBe('Shift+1')
    expect(press('Tab', 'Tab')).toBe('Tab')
    expect(press('Shift', 'ShiftLeft', { shiftKey: true })).toBe('')
    expect(press('Dead', 'Lang1')).toBe('')
    for (const ok of ['G Z', 'Ctrl+Alt+Shift+Cmd+F12', 'Shift+MMB', 'Num0']) expect(validChords(ok)).toBe(true)
    for (const bad of ['', 'Ctrl', 'Shift+Ctrl+B', 'Ctrl+Ctrl+B', 'g', 'G Z X Y S', 'A+B']) expect(validChords(bad)).toBe(false)
    expect(describeChords('Shift+MMB Num1')).toBe('Shift + 中键，然后 小键盘 1')
    expect(answerText(sheet(keys), [['', 'Ctrl+B']])).toBe('【按出快捷键】\n挤出选中的面：未作答\n给选中的边倒角：Ctrl + B')
    expect(blockProgress(keys, ['', 'Ctrl+B'])).toEqual([1, 2])
  })

  it('offers every key on both keyboards', () => {
    const all = (rows: (string | [string, number])[][]) => rows.flat().map(k => typeof k === 'string' ? k : k[0]).filter(k => k && !MODIFIERS.includes(k))
    const phone = new Set(PAGES.flatMap(p => all(p.rows)))
    expect(all(BOARD).filter(k => !phone.has(k))).toEqual([])
    expect(all([...BOARD, ...PAD, ...MOUSE]).every(k => validChords(k))).toBe(true)
    expect(new Set(BOARD.map(row => row.reduce((sum, k) => sum + (typeof k === 'string' ? 1 : k[1]), 0)))).toEqual(new Set([15]))
  })

  it('settles numbers on the steps of the control and reports only what was changed', () => {
    const strength = params.fields[0] as NumberField
    expect(settle(strength, 1.8000000001)).toBe('1.8')
    expect(settle(strength, 99)).toBe('5.0')
    expect(settle({ ...strength, min: 0, max: 1, step: 1e-2 }, .4567)).toBe('0.46')
    const s = sheet(params)
    expect(answerText(s, [['1.0', '', 'off']])).toBe('')
    expect(answerText(s, [['1.8', '法向']])).toBe('【置换修改器】\n强度 = 1.8 m（初始 1 m）\n方向 = 法向（初始 X）\n平滑着色 = 关（未改动）')
    expect(validWork([['1.8', '法向', 'on']], s)).toBe(true)
    for (const bad of [['9'], ['1e1'], ['', 'W'], ['', '', 'yes'], ['', '', '', '']]) expect(validWork([bad], s)).toBe(false)
  })

  it('keeps the points of a curve in order and draws through them without overshooting', () => {
    const line: Dot[] = [[0, 0], [1, 1]]
    const added = addPoint(line, .253, .181)!
    expect(added).toEqual({ points: [[0, 0], [.25, .18], [1, 1]], index: 1 })
    expect(addPoint(added.points, .25, .9)).toBeUndefined()
    expect(movePoint(added.points, 1, 4, -1)[1]).toEqual([.98, 0])
    expect(movePoint(added.points, 0, .5, .3)[0]).toEqual([0, .3])
    expect(curvePath(line, 100, 100)).toBe('M0 100C33.3 66.7 66.7 33.3 100 0')
    const flat = curvePath([[0, 0], [.5, 1], [1, 1]], 100, 100).match(/-?[\d.]+/g)!.map(Number).filter((_, i) => i % 2)
    expect(Math.min(...flat)).toBeGreaterThanOrEqual(0)
    const s = sheet(curve)
    expect(answerText(s, [['0,0', '1,1']])).toBe('')
    expect(answerText(s, [['0,0', '0.25,0.18', '1,1']])).toBe('【调整曲线】\n输入亮度 → 输出亮度：(0, 0) (0.25, 0.18) (1, 1)')
    for (const bad of [['0,0'], ['0,0', '1,2'], ['0,0', '0.123,0.5', '1,1'], ['0.1,0', '1,1']]) expect(validWork([bad], s)).toBe(false)
  })

  it('pairs each item once and names what is still missing', () => {
    const s = sheet(match)
    expect(validWork([['1', '0']], s)).toBe(true)
    for (const bad of [['1', '1'], ['3'], ['a'], ['0', '1', '2']]) expect(validWork([bad], s)).toBe(false)
    expect(answerText(s, [['1']])).toBe('【工具与用途】\n外滑工具 → 更换内容起止\n内滑工具 → 未配对')
    expect(blockProgress(match, ['1'])).toEqual([1, 2])
  })
})

describe('an exercise while it is being written', () => {
  afterEach(() => vi.unstubAllGlobals())
  const stream = (events: [string, unknown][], cut = 5) => {
    const bytes = new TextEncoder().encode(': keep-alive\n\n' + events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''))
    return new Response(new ReadableStream({
      start(out) {
        for (let i = 0; i < bytes.length; i += cut) out.enqueue(bytes.slice(i, i + cut)) // splits characters as well
        out.close()
      },
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
  }
  const run = async (response: Response, keep = false) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    const drafts: Draft[] = []
    const result = composeWorkbench('接线题', keep, new AbortController().signal, d => drafts.push(d))
    return { drafts, result: await result.catch((e: Error) => e.message) }
  }

  it('puts up each part when it is complete and starts over when the model has to correct itself', async () => {
    const whole = sheet(nodes)
    const { drafts, result } = await run(stream([['piece', { title: whole.title }], ['piece', { block: cases.invalid[0]![1] }], ['again', {}],
      ['piece', { title: whole.title }], ['piece', { task: whole.task }], ['piece', { block: nodes }], ['result', whole]]))
    expect(result).toEqual(whole)
    expect(drafts.map(d => [d.title, d.task, d.blocks.length, !!d.again])).toEqual([
      ['软件实操', undefined, 0, false], ['软件实操', undefined, 0, false], [undefined, undefined, 0, true],
      ['软件实操', undefined, 0, true], ['软件实操', '完成操作', 0, true], ['软件实操', '完成操作', 1, true]])
  })

  it('shows the words of a kept question from the start and takes plain JSON from an older server', async () => {
    const whole = sheet(nodes)
    expect((await run(stream([['piece', { title: 'x' }], ['result', whole]]), true)).drafts[0]!.task).toBe('接线题')
    expect(await run(Response.json(whole))).toEqual({ drafts: [], result: whole })
  })

  it('says why nothing came', async () => {
    expect((await run(stream([['error', { status: 504, detail: '模型响应超时' }]]))).result).toBe('模型响应超时')
    expect((await run(stream([['piece', { title: 'x' }]]))).result).toContain('连接中断')
    expect((await run(Response.json({ detail: '请先登录' }, { status: 401 }))).result).toBe('请先登录')
  })

  it('plays only states an answer can have, and never the whole answer', () => {
    for (const { sheet: s, frames, id } of reel) {
      expect(frames.every(f => validWork(f.work, s)), id).toBe(true)
      expect(answerText(s, frames.at(-1)!.work), id).not.toBe('')
    }
  })

  it('adapts eligible bank questions via SSE and preserves authoritative reference context', async () => {
    const whole = sheet(match)
    const fetchMock = vi.fn().mockResolvedValue(stream([['piece', { title: whole.title }], ['piece', { block: match }], ['result', whole]]))
    vi.stubGlobal('fetch', fetchMock)
    const drafts: Draft[] = []
    const q = {
      id: 'q1', type: 'choice' as const, sourceType: 'choice' as const,
      stem: '下列哪项描述了进程从运行态转为阻塞态的原因？',
      options: [{ label: 'A', text: '时间片用完' }, { label: 'B', text: '等待 I/O 完成' }],
      answer: 'B', explanation: '等待 I/O 会导致阻塞。', raw: '', confidence: 1, warnings: [], enabled: true,
    }
    expect(canAdaptQuestion(q)).toBe(true)
    expect(canAdaptQuestion({ ...q, type: 'code', sourceType: 'code' })).toBe(false)
    expect(canAdaptQuestion({ ...q, workbench: whole })).toBe(false)
    expect(canAdaptQuestion({ ...q, workbench: whole, dynamicAdapted: true })).toBe(true)
    const ref = buildAdaptReference(q)
    expect(ref).toContain('等待 I/O 完成')
    expect(ref).toContain('原题参考答案：B')
    const adapted = await adaptQuestionWorkbench(q, ['select'], new AbortController().signal, d => drafts.push(d))
    expect(adapted).toEqual(whole)
    expect(drafts).toHaveLength(2)
    const sentBody = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body))
    expect(sentBody).toMatchObject({ adapt: true, stem: q.stem, type: 'choice', answer: 'B', avoidKinds: ['select'] })
  })
})
