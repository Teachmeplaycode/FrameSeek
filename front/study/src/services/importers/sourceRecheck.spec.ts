import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import PreviewSlide from '../../slides/PreviewSlide.vue'
import BankSourceRecheck from '../../components/BankSourceRecheck.vue'
import { useReviewStore } from '../../stores/review'
import type { ImportedText, ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { importStudyFile } from './fileImporter'
import { prepareQuestionFigureAssets } from './figureAssets'
import { applySourceReport, inspectSourceBank } from './sourceRecheck'

const db = vi.hoisted(() => ({
  get: vi.fn(), getAllFromIndex: vi.fn(), transaction: vi.fn(), read: vi.fn(), file: vi.fn(), put: vi.fn(), add: vi.fn(),
}))
vi.mock('idb', () => ({ openDB: async () => db }))
vi.mock('./fileImporter', { spy: true })
vi.mock('./figureAssets', { spy: true })

const source: StudyAsset = { id: 'source', studySetId: 'set', mimeType: 'application/octet-stream', width: 0,
  height: 0, createdAt: 1, blob: new Blob(['sample']) }
const text = '选择题\n1. 选择结果。\nA. 甲 B. 乙\nＣ．丙 D. 丁\n答：D\n应用题\n1. 根据下表计算。\n解：略。\n2. 保留此题。\n答：保留。'
const [choice, figure, other] = parseQuestions(text)
const missing: ParsedQuestion = { ...choice, options: choice.options.filter(o => o.label !== 'C'),
  stem: choice.stem + '\nＣ．丙 D. 丁', explanation: '旧 AI 讲解', explanationSource: 'ai',
  explanationTask: { version: 'old', status: 'complete', attempts: 1 } }
const mixed = { ...figure, explanation: '原文讲解', explanationFigureAssetIds: ['input', 'hidden'] }
const good = { ...figure, figureAssetIds: ['i'], explanationFigureAssetIds: ['h'] }
const imported: ImportedText = { sourceFile: '样例.docx', title: '样例', text, questions: [choice, good, other] }
const signal = new AbortController().signal
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

function fixture(questions: ParsedQuestion[] = [missing, mixed, other]) {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  let saved: StudySet = { id: 'set', title: '样例', sourceFile: '样例.docx', sourceAssetId: source.id, questions: copy(questions),
    createdAt: 1, updatedAt: 2, docxChoicesRecovered: true, docxFigureRecovery: { addedQuestionIds: [] } }
  store.currentSet = copy(saved)
  store.recentSets = [copy(saved)]
  store.quizQuestions = [{ ...missing, sourceType: missing.type }]
  store.answers = { [missing.id]: 'B' }
  store.loadAssetUrls = vi.fn(async () => {})
  db.get.mockImplementation(async () => copy(saved))
  db.read.mockImplementation(async () => copy(saved))
  db.file.mockResolvedValue(source)
  db.put.mockImplementation(async (s: StudySet) => { saved = copy(s) })
  db.getAllFromIndex.mockResolvedValue([source])
  db.transaction.mockReturnValue({
    objectStore: (name: string) => name === 'studySets' ? { get: db.read, put: db.put } : { get: db.file, add: db.add },
    done: Promise.resolve(), abort: vi.fn(),
  })
  vi.mocked(importStudyFile).mockResolvedValue(imported)
  vi.mocked(prepareQuestionFigureAssets).mockResolvedValue({ assets: [], byId: new Map([['i', 'input'], ['h', 'hidden']]) })
  return { pinia, store, saved: () => saved, scan: () => inspectSourceBank(store.currentSet!, signal) }
}

beforeEach(() => { vi.resetAllMocks() })

it('mounts an independent DOCX check in the preview and explains a missing original without starting an import', async () => {
  const { pinia, store } = fixture()
  delete store.currentSet!.sourceAssetId
  const wrapper = mount(PreviewSlide, { global: { plugins: [pinia], stubs: { QuestionEditor: true, StudyFilter: true } } })
  expect(wrapper.get('.source-check').text()).toContain('未保存 Word 原件')
  await wrapper.get('.source-check button').trigger('click')
  await flushPromises()
  expect(wrapper.get('.source-check [role=alert]').text()).toContain('未找到')
  expect(importStudyFile).not.toHaveBeenCalled()
  store.currentSet = { ...store.currentSet!, sourceFile: '资料.pdf' }
  await flushPromises()
  expect(wrapper.find('.source-check').exists()).toBe(false)
  wrapper.unmount()
})

it('runs the local preview, apply, inspect and undo actions without touching the quiz, grades or original explanations', async () => {
  const { pinia, store, saved } = fixture()
  const before = JSON.stringify(saved().questions)
  const draft = JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])
  const wrapper = mount(BankSourceRecheck, { global: { plugins: [pinia] } })
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('可修复 2 题')
  expect(wrapper.text()).toContain('选项 A、B、D → A、B、C、D')
  expect(wrapper.text()).toContain('题图 0 → 1 张')
  expect(wrapper.text()).toContain('清除旧 AI 解析')
  expect(db.transaction).not.toHaveBeenCalled()
  await wrapper.get('li button').trigger('click')
  expect(wrapper.emitted('inspect')).toEqual([[missing.id]])
  await wrapper.get('.btn-dark').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('已修复 2 题')
  expect(saved().questions[0].explanation).toBeUndefined()
  expect(saved().questions[0].explanationTask).toBeUndefined()
  expect(saved().questions[1]).toMatchObject({ explanation: '原文讲解', figureAssetIds: ['input'], explanationFigureAssetIds: ['hidden'] })
  expect(store.recentSets[0].questions[0].options).toHaveLength(4)
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('可修复 0 题')
  await wrapper.get('.source-check__actions button:last-child').trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('已撤销 2 题')
  expect(JSON.stringify(saved().questions)).toBe(before)
  expect(JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])).toBe(draft)
  expect(db.transaction.mock.calls).toEqual([[['studySets', 'assets'], 'readwrite'], [['studySets', 'assets'], 'readwrite']])
  wrapper.unmount()
})

it('keeps a concurrent background explanation, skips an unsaved change during undo and only writes needed assets', async () => {
  const { store, saved, scan } = fixture()
  vi.mocked(prepareQuestionFigureAssets).mockResolvedValue({
    assets: [{ ...source, id: 'new-input' }, { ...source, id: 'unrelated' }], byId: new Map([['i', 'new-input'], ['h', 'hidden']]),
  })
  saved().questions[1].explanationFigureAssetIds = ['hidden']
  store.currentSet!.questions[1].explanationFigureAssetIds = ['hidden']
  const plan = await scan()
  expect(plan.changes).toHaveLength(2)
  saved().questions[0].explanation = '刚刚补写'
  const result = await applySourceReport(store, plan, signal)
  expect(result.applied).toHaveLength(1)
  expect(result.conflicts).toHaveLength(1)
  expect(saved().questions[0].explanation).toBe('刚刚补写')
  expect(saved().questions[0].options).toHaveLength(3)
  expect(db.add).toHaveBeenCalledOnce()
  expect(db.add).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-input' }))
  expect(store.loadAssetUrls).toHaveBeenCalledOnce()
  store.currentSet!.questions[1].stem = '未保存的编辑'
  await expect(applySourceReport(store, result.undo, signal)).rejects.toThrow('未覆盖')
  expect(db.put).toHaveBeenCalledOnce()
  expect(store.currentSet!.questions[1].stem).toBe('未保存的编辑')
})

it('preserves manual explanations, ignored rows and other new edits when applying and undoing', async () => {
  const { store, saved, scan } = fixture([{ ...missing, explanationEdited: true, explanation: '手改' }, { ...mixed, ignored: true }, other])
  const plan = await scan()
  expect(plan.skipped).toBe(1)
  expect(plan.changes).toHaveLength(1)
  expect(plan.review).toEqual([])
  const result = await applySourceReport(store, plan, signal)
  expect(saved().questions[0].explanation).toBe('手改')
  expect(saved().questions[1].figureAssetIds).toBeUndefined()
  saved().questions[2].explanation = '另一题的新内容'
  await applySourceReport(store, result.undo, signal)
  expect(saved().questions[2].explanation).toBe('另一题的新内容')
  expect(saved().questions[0].explanation).toBe('手改')
})

it('reports conflicts, missing rows and ambiguous anchors without restoring manually removed rows', async () => {
  const { scan } = fixture([{ ...missing, answer: 'B' }, mixed])
  vi.mocked(importStudyFile).mockResolvedValue({ ...imported, questions: [choice, good, { ...good, id: 'same-stem' }, other] })
  const plan = await scan()
  expect(plan.changes).toEqual([])
  expect(plan.review.map(r => r.detail).join(' ')).toMatch(/冲突.*多个候选.*漏导/)
  expect(db.put).not.toHaveBeenCalled()
})

it.each(['file', 'source', 'changed', 'cancelled', 'switched'])('prevents a stale or missing input from being committed (%s)', async mode => {
  const { store, scan } = fixture()
  if (mode === 'file') {
    db.getAllFromIndex.mockResolvedValueOnce([])
    await expect(scan()).rejects.toThrow('未找到')
    expect(importStudyFile).not.toHaveBeenCalled()
  } else {
    const plan = await scan()
    const controller = new AbortController()
    if (mode === 'source') db.file.mockResolvedValueOnce({ ...source, createdAt: 99 })
    if (mode === 'changed') store.currentSet!.sourceAssetId = 'other-source'
    if (mode === 'cancelled') controller.abort()
    if (mode === 'switched') store.currentSet = { ...store.currentSet!, id: 'other-bank' }
    await expect(applySourceReport(store, plan, controller.signal)).rejects.toThrow()
  }
  expect(db.put).not.toHaveBeenCalled()
})

const numbered = '填空题\n1. 前项______①及后项②______。\n答：①甲\n②乙'
const [joined] = parseQuestions(numbered)
const brokenBlank: ParsedQuestion = {
  ...joined, raw: joined.raw.split('\n②')[0], stem: '前项______①及后项②______。', answer: '①甲', blankAnswers: [['①甲']],
  answerNeedsReview: true, warnings: ['填空答案待核对：题干有 2 个空，答案有 1 组。请按空位顺序用分号分隔答案。'],
}
const [ordered] = parseQuestions('选择题\n2. 首项为①______，末项为②______。\nA. 甲 B. 乙\n答：①B  ②A')
const droppedKey: ParsedQuestion = { ...ordered, id: 'dropped', answer: '', answerSource: 'missing', answerNeedsReview: true,
  warnings: ['分空选择的题干与标答未能逐空对应，请按圈号顺序核对每空的选项。',
    '答案与选项不匹配：本地读到的答案为「①B  ②A」。请对照原文核对。'] }

function legacyFixture(before: ParsedQuestion[], originals: ParsedQuestion[]) {
  const test = fixture(before)
  vi.mocked(importStudyFile).mockResolvedValue({ ...imported, questions: originals })
  return test
}

it('recovers a wrapped key and dropped ordered choice using source evidence without changing a running attempt', async () => {
  const { store, saved, scan } = legacyFixture([brokenBlank, droppedKey], [joined, ordered])
  store.quizQuestions = [brokenBlank, droppedKey].map(q => ({ ...q, sourceType: q.type }))
  store.answers = { [brokenBlank.id]: ['草稿', ''], [droppedKey.id]: ['A', 'B'] }
  const attempt = JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])
  const before = JSON.stringify(saved().questions)
  const plan = await scan()
  expect(plan.changes.map(c => c.detail)).toEqual(['补回跨段标答，对齐圈号空位，答案组 1 → 2', '按原件圈号顺序恢复分空选择标答'])
  expect(plan.review).toEqual([])
  expect(db.transaction).not.toHaveBeenCalled()
  const result = await applySourceReport(store, plan, signal)
  expect(saved().questions[0]).toMatchObject({ id: brokenBlank.id, answer: joined.answer, raw: joined.raw, blankAnswers: [['甲'], ['乙']] })
  expect(saved().questions[1]).toMatchObject({ id: droppedKey.id, answer: '①B  ②A', answerSource: 'source' })
  expect(saved().questions.every(q => !q.answerNeedsReview && !q.warnings.length)).toBe(true)
  expect(await scan()).toMatchObject({ changes: [], review: [] })
  expect(JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])).toBe(attempt)
  await applySourceReport(store, result.undo, signal)
  expect(JSON.stringify(saved().questions)).toBe(before)
  expect(JSON.stringify([store.answers, store.quizQuestions, store.results, store.mistakes])).toBe(attempt)
})

it('recognizes stale alignment flags after opening an old set, a single numeric series and sentence-end spacing', async () => {
  const originals = parseQuestions('填空题\n1. 值为______①______及______②______。\n答：①甲  ②乙\n2. 序列为______。\n答：1，2，3\n3. 答案是______。  \n答：示例')
  const old = originals.map((q, i) => ({ ...q, answerNeedsReview: true, warnings: [],
    explanationTask: { version: 'prior', status: 'review' as const, reason: '标答缺失或待核对', attempts: 0 },
    ...(i === 1 && { blankAnswers: [['1'], ['2'], ['3']], warnings: ['填空答案待核对：题干有 1 个空，答案有 3 组。请按空位顺序用分号分隔答案。'] }),
    ...(i === 2 && { stem: q.stem + ' ______', warnings: ['填空答案待核对：题干有 2 个空，答案有 1 组。请按空位顺序用分号分隔答案。'] }),
  }))
  const { store, saved, scan } = legacyFixture(old, originals)
  const plan = await scan()
  expect(plan.changes.map(c => c.detail)).toEqual(['原件与 2 个空位逐一相符，解除旧版待核对标记', '答案组 3 → 1', '空位 2 → 1'])
  await applySourceReport(store, plan, signal)
  expect(saved().questions.every(q => !q.answerNeedsReview && !q.warnings.length && !q.explanationTask)).toBe(true)
  expect(saved().questions[1].blankAnswers).toEqual([['1，2，3']])
  expect((await scan()).changes).toEqual([])
})

it('keeps extra aliases, edits, unsupported flags, suggestions and human verification out of bulk changes', async () => {
  for (const edit of [
    { stem: '改写后的文字______①及后项②______。' }, { stem: '前项①及后项②______。' },
    { blankAnswers: [['①甲', '手加别名']] }, { answer: '①改写', blankAnswers: [['①改写']] },
    { answerSource: 'ai' as const }, { suggestedAnswer: '建议' }, { warnings: ['待复核题图'] },
    { verification: { status: 'verified' as const, manuallyConfirmed: true } },
  ]) {
    const { scan } = legacyFixture([{ ...brokenBlank, ...edit }], [joined])
    const report = await scan()
    expect(report.changes).toEqual([])
    expect(report.review.length).toBeGreaterThan(0)
  }
  for (const edit of [{ warnings: [] }, { options: [...ordered.options].reverse() }, { answer: 'AB' },
    { raw: ordered.raw + '\n手动补记' }]) {
    const { scan } = legacyFixture([{ ...droppedKey, ...edit }], [ordered])
    expect((await scan()).changes).toEqual([])
  }
  expect(db.put).not.toHaveBeenCalled()
})

it('rejects competing key continuations and a second claim on the same source row', async () => {
  const second = { ...joined, raw: joined.raw.replace('②乙', '②丙'), answer: joined.answer.replace('②乙', '②丙') }
  const first = legacyFixture([brokenBlank], [joined, second])
  expect(await first.scan()).toMatchObject({ changes: [], review: [{ detail: expect.stringContaining('多个候选') }] })
  const next = legacyFixture([brokenBlank, { ...brokenBlank, id: 'copy' }], [joined])
  expect(await next.scan()).toMatchObject({ changes: [], review: [{}, {}] })
  expect(db.put).not.toHaveBeenCalled()
})

it('flags incomplete source keys only when applying the report and never invents an answer', async () => {
  const [empty] = parseQuestions('选择题\n7. 题目。\nA. 甲 B. 乙\n答：')
  const diagram: ParsedQuestion = { ...other, id: 'diagram', raw: '7', stem: '第 7 题（题目见原图）', answer: '', answerSource: 'missing',
    answerNeedsReview: true, figureAssetIds: ['i'], warnings: ['仅题号和图，缺少题干或标答。'],
    verification: { status: 'needs_review', issues: ['缺少题干'] } }
  const old = [{ ...empty, answerNeedsReview: undefined },
    { ...diagram, answerNeedsReview: undefined, verification: undefined, warnings: [], figureAssetIds: ['input'] }]
  const { store, scan, saved } = legacyFixture(old, [empty, diagram])
  const report = await scan()
  expect(report.changes.map(r => r.detail)).toEqual(['原件选择题标答为空，标为待核对', '原件仅有题号和图，缺少题干或标答，标为待核对'])
  expect(saved().questions.every(q => !q.answerNeedsReview)).toBe(true)
  const result = await applySourceReport(store, report, signal)
  expect(saved().questions.every(q => q.answerNeedsReview && !q.answer)).toBe(true)
  expect(await scan()).toMatchObject({ changes: [], review: [{}, {}] })
  await applySourceReport(store, result.undo, signal)
  expect(saved().questions).toEqual(copy(old))
})

it('blocks applying a legacy report mid-submit and skips a late manual edit in the same report', async () => {
  const { store, scan, saved } = legacyFixture([brokenBlank, droppedKey], [joined, ordered])
  const plan = await scan()
  store.submitting = true
  await expect(applySourceReport(store, plan, signal)).rejects.toThrow('未覆盖')
  expect(db.put).not.toHaveBeenCalled()
  store.submitting = false
  saved().questions[0].answer = '刚刚校正'
  const result = await applySourceReport(store, plan, signal)
  expect(result.applied.map(c => c.id)).toEqual([droppedKey.id])
  expect(result.conflicts.map(c => c.id)).toEqual([brokenBlank.id])
  await applySourceReport(store, result.undo, signal)
  expect(saved().questions[0].answer).toBe('刚刚校正')
  expect(saved().questions[1]).toEqual(copy(droppedKey))
})

it('recognizes analysis and design sections after judgments and only restores unedited Word rows', async () => {
  const text = [
    '一、判断题', '1. 发送方需要处理超时。', '答：正确',
    '二、分析题', '1. 解释确认号的含义。', '答：确认号指向下一个期望的字节。',
    '三、设计题', '1. 设计一个重传策略。', '答：超时后重新发送数据。',
    '四、简答题', '1. 简述拥塞控制。', '答：控制网络负载。',
  ].join('\n')
  const questions = parseQuestions(text)
  expect(questions.map(q => [q.type, q.sourceSection])).toEqual([
    ['true_false', '判断题'], ['short', '分析题'], ['short', '设计题'], ['short', '简答题'],
  ])
  const legacy = questions.slice(1, 3).map(q => ({ ...q, type: 'true_false' as const, sourceSection: '判断题',
    sourceLabel: q.sourceLabel?.replace(/^(分析题|设计题)/, '判断题'), raw: q.stem }))
  const { store, scan } = fixture(legacy)
  vi.mocked(importStudyFile).mockResolvedValue({ ...imported, text, questions })
  expect(store.enabledQuestions).toHaveLength(0)
  const plan = await scan()
  expect(plan.changes.map(item => [item.after.id, item.after.sourceSection, item.after.type])).toEqual([
    [legacy[0].id, '分析题', 'short'], [legacy[1].id, '设计题', 'short'],
  ])
  for (const patch of [{ answer: '手改标答' }, { sourceLabel: '判断题 99' }, { stem: '已改题干' },
    { verification: { manuallyConfirmed: true, status: 'verified' as const, issues: [] } }]) {
    const changed = fixture([{ ...legacy[0], ...patch }])
    vi.mocked(importStudyFile).mockResolvedValue({ ...imported, text, questions })
    expect((await changed.scan()).changes).toEqual([])
  }
})
