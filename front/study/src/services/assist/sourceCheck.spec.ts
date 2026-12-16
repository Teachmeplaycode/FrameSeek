import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportedText, ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { parseQuestions } from '../parser/questionParser'
import { importStudyFile } from '../importers/fileImporter'
import { prepareQuestionFigureAssets } from '../importers/figureAssets'
import { isSourceCheckPrompt, useSourceCheck } from './sourceCheck'

const db = vi.hoisted(() => ({
  get: vi.fn(), getAllFromIndex: vi.fn(), transaction: vi.fn(), read: vi.fn(), file: vi.fn(), put: vi.fn(), add: vi.fn(),
}))
vi.mock('idb', () => ({ openDB: async () => db }))
vi.mock('../importers/fileImporter', { spy: true })
vi.mock('../importers/figureAssets', { spy: true })

const text = '选择题\n1. 选出结果。\nA. 甲 B. 乙\nＣ．丙 D. 丁\n答：D'
const [original] = parseQuestions(text)
const missing = { ...original, stem: original.stem + '\nＣ．丙 D. 丁',
  options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙\nＣ．丙' }, { label: 'D', text: '丁' }] }
const [other] = parseQuestions('简答题\n2. 第二题。\n答：保留。')
other.id = 'other'
const source: StudyAsset = { id: 'source', studySetId: 'bank', mimeType: 'text/plain', createdAt: 1, width: 0, height: 0, blob: new Blob([text]) }
const query = '核查原文是否缺图或缺项'

function fixture(row: ParsedQuestion = missing, sourceFile = '样例.txt') {
  let saved: StudySet = { id: 'bank', sourceAssetId: 'source', title: '练习', sourceFile, createdAt: 1,
    updatedAt: 2, questions: [structuredClone(row), other], docxFigureRecovery: { addedQuestionIds: [] }, docxChoicesRecovered: true }
  const active = { ...structuredClone(row), sourceType: row.type }
  const store = {
    currentSet: structuredClone(saved), recentSets: [structuredClone(saved)], quizQuestions: [active], activeQuestionIndex: 0,
    answers: { [row.id]: 'B' }, results: [] as unknown[], slideIndex: 3, submitting: false,
    mistakes: [{ note: '原有笔记' }], persistQuizDraft: vi.fn(), loadAssetUrls: vi.fn(),
  }
  db.get.mockImplementation(async () => structuredClone(saved))
  db.read.mockImplementation(async () => structuredClone(saved))
  db.file.mockResolvedValue(source)
  db.put.mockImplementation(async (s: StudySet) => { saved = structuredClone(s) })
  db.getAllFromIndex.mockResolvedValue([source])
  db.transaction.mockReturnValue({
    objectStore: (name: string) => name === 'studySets' ? { get: db.read, put: db.put } : { get: db.file, add: db.add },
    done: Promise.resolve(), abort: vi.fn(),
  })
  const check = useSourceCheck(store as unknown as Parameters<typeof useSourceCheck>[0])
  const ask = (prompt = query, signal?: AbortSignal) => check.handle({ question: active, prompt, revealAnswer: false, signal })
  return { check, ask, store, saved: () => saved }
}

function doc(questions: ParsedQuestion[]): ImportedText {
  return { sourceFile: '样例.docx', title: '练习', text: '', questions }
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('local source-check routing', () => {
  it.each([query, '这题是不是缺了一张图？', '选项丢了', '图表混在解析里', '题干切错', '核对原文', '缺少一个选项', '表格不见了'])('keeps %s local even with no mounted store', async prompt => {
    expect(isSourceCheckPrompt(prompt)).toBe(true)
    expect(await useSourceCheck(null).handle({ prompt, question: original, revealAnswer: false })).toMatchObject({ provider: 'local-source' })
  })
  it.each(['为什么不选 C？', '我做错了', '看图讲思路', '解释图中缺页中断'])('keeps tutoring available for %s', async prompt => {
    expect(await fixture().ask(prompt)).toBeNull()
    expect(db.get).not.toHaveBeenCalled()
  })
  it('does not start OCR or guess an image when the source cannot be read', async () => {
    const unsupported = fixture(missing, '样例.pdf')
    expect((await unsupported.ask())?.answer).toContain('暂不支持离线核查')
    const absent = fixture()
    db.getAllFromIndex.mockResolvedValue([])
    expect((await absent.ask())?.answer).toContain('未找到')
    expect(importStudyFile).not.toHaveBeenCalled()
    expect(db.transaction).not.toHaveBeenCalled()
  })
})

describe('source repairs, confirmation and rollback', () => {
  it('reads a real local text file, restores an absorbed option once and undoes only this row', async () => {
    const { check, ask, store, saved } = fixture()
    const snapshot = JSON.stringify([store.quizQuestions, store.answers, store.mistakes])
    const reply = await ask()
    expect(reply).toMatchObject({ provider: 'local-source' })
    expect(reply?.answer).toContain('A、B、D 调整为 A、B、C、D')
    expect(reply?.answer).toContain('下次重新练习生效')
    expect(saved().questions[0]).toMatchObject({ id: missing.id, stem: original.stem, options: original.options })
    expect(saved().questions[1]).toEqual(other)
    expect(store.recentSets[0].questions[0]).toEqual(saved().questions[0])
    expect((await ask())?.answer).toContain('一致')
    expect(db.put).toHaveBeenCalledOnce()
    expect(check.action.value).toBe('撤销修复')
    expect((await ask('撤销修复'))?.answer).toContain('已撤销')
    expect(saved().questions[0]).toEqual(missing)
    expect(check.action.value).toBe('')
    expect(JSON.stringify([store.quizQuestions, store.answers, store.mistakes])).toBe(snapshot)
    expect(store.persistQuizDraft).not.toHaveBeenCalled()
    expect(db.transaction).toHaveBeenCalledWith(['studySets', 'assets'], 'readwrite')
  })

  it('requires consent for edited options or a conflicting key, preserving the existing result and self-assessment', async () => {
    const edited = structuredClone(missing)
    edited.options[0].text = '我的手改'
    edited.answer = 'A'
    const { ask, check, saved, store } = fixture(edited)
    store.results.push({ question: structuredClone(edited), status: 'correct', score: 1, detail: '已标记为掌握' })
    const before = JSON.stringify(store.results)
    const suggestion = await ask()
    expect(suggestion?.answer).toContain('暂未修改')
    expect(suggestion?.answer).not.toContain('我的手改')
    expect(check.action.value).toBe('确认修复')
    expect(db.put).not.toHaveBeenCalled()
    await ask('确认修复')
    expect(saved().questions[0]).toMatchObject({ answer: original.answer, options: original.options })
    await ask('撤销修复')
    expect(saved().questions[0]).toEqual(edited)
    expect(JSON.stringify(store.results)).toBe(before)
  })

  it('corrects adjacent figures by content mapping, saves the draft and never discloses the hidden figure or solution', async () => {
    const [good] = parseQuestions('应用题\n1. 根据下表计算。\n解：保密步骤。')
    const row = { ...good, explanationFigureAssetIds: ['input', 'secret-table'] }
    const { ask, store, saved } = fixture(row, '图表.docx')
    vi.mocked(importStudyFile).mockResolvedValue(doc([{ ...good, figureAssetIds: ['i'], explanationFigureAssetIds: ['s'] }]))
    vi.mocked(prepareQuestionFigureAssets).mockResolvedValue({ assets: [{ ...source, id: 'unrelated' }], byId: new Map([['i', 'input'], ['s', 'secret-table']]) })
    const result = await ask('这题是不是少了一张图')
    expect(result?.answer).toContain('题图从 0 张调整为 1 张')
    expect(result?.answer).not.toMatch(/保密步骤|解析图|secret-table/)
    expect(store.quizQuestions[0]).toMatchObject({ figureAssetIds: ['input'], explanationFigureAssetIds: ['secret-table'] })
    expect(store.persistQuizDraft).toHaveBeenCalledOnce()
    expect(store.answers[row.id]).toBe('B')
    expect(db.add).not.toHaveBeenCalled()
    await ask('撤销修复')
    expect(saved().questions[0]).toEqual(row)
    expect(store.quizQuestions[0].figureAssetIds).toBeUndefined()
  })

  it('refuses a same-size original replaced between suggestion and consent', async () => {
    const { ask } = fixture({ ...missing, answer: 'A' })
    expect((await ask())?.answer).toContain('暂未修改')
    const replacement = new Blob([text.replace('甲', '戊')])
    expect(replacement.size).toBe(source.blob.size)
    db.getAllFromIndex.mockResolvedValue([{ ...source, blob: replacement }])
    expect((await ask('确认修复'))?.answer).toContain('已变化')
    expect(db.put).not.toHaveBeenCalled()
  })

  it('keeps ambiguous matches and missing conditions unresolved', async () => {
    const { ask } = fixture(missing, '样例.docx')
    vi.mocked(importStudyFile).mockResolvedValue(doc([original, { ...original, id: 'another' }]))
    expect((await ask())?.answer).toContain('多个候选')
    const [referenced] = parseQuestions('应用题\n1. 根据下表计算。\n解：略')
    const absent = fixture(referenced, '样例.docx')
    vi.mocked(importStudyFile).mockResolvedValue(doc([referenced]))
    expect((await absent.ask())?.answer).toContain('未找到题图或表格')
    expect(db.put).not.toHaveBeenCalled()
  })

  it.each(['reset', 'abort', 'switch', 'edit'])('cannot write stale work after %s', async reason => {
    const { store, check, ask } = fixture()
    const control = new AbortController()
    vi.mocked(importStudyFile).mockImplementation(async () => {
      if (reason === 'abort') control.abort()
      if (reason === 'reset') check.reset()
      if (reason === 'switch') store.activeQuestionIndex++
      if (reason === 'edit') store.currentSet.questions[0].stem = '新修改'
      return doc([original])
    })
    await ask(query, control.signal)
    expect(check.action.value).toBe('')
    expect(db.put).not.toHaveBeenCalled()
  })

  it.each(['source', 'row'])('compares the stored %s again inside the write transaction', async changed => {
    const { saved, ask } = fixture()
    if (changed === 'source') db.file.mockResolvedValueOnce({ ...source, createdAt: 99 })
    else db.read.mockResolvedValueOnce({ ...saved(), questions: [{ ...missing, stem: '新修改' }] })
    expect((await ask())?.answer).toContain('已变化')
    expect(db.put).not.toHaveBeenCalled()
  })
})
