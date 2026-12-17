import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StudySet, ParsedQuestion } from '../../types'
import { repairQuestionStructure } from '../questions/questionTypes'
import { collectQuestionImages, countQuestionImages } from '../assist/questionTutor'
import { applyExplanation, explainBatch, explanationVersion, retainAlignedExplanation, explanationState, explanationSummary, fillExplanations } from './questionExplanation'

const row = (id: string): ParsedQuestion => ({
  id, type: 'choice', stem: '计算整数 1 + 1', answer: 'B', raw: '', confidence: 1,
  warnings: [], enabled: true, options: [{ label: 'A', text: '1' }, { label: 'B', text: '2' }],
})
function bank(...ids: string[]) {
  return { id: 'saved-set', origin: 'questions', aiSupplemented: true, questions: ids.map(row) } as StudySet
}
function fill(set: StudySet, current?: string, signal = new AbortController().signal) {
  return fillExplanations(set, {}, signal, () => current, async results => {
    for (const q of set.questions) {
      const task = results.get(q.id)
      if (task) applyExplanation(q, task)
    }
  })
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
describe('explanation queue', () => {
  it.each([4, 8])('sends one prompt and all %i pictured choices in order without expanding tutor requests', async (count) => {
    const ids = ['prompt', ...'ABCDEFGH'.slice(0, count)]
    const urls = Object.fromEntries([...ids, 'solution'].map(id => [id, 'data:image/png;base64,' + btoa(id)]))
    const q: ParsedQuestion = { ...row('pictures'), stem: '哪张图与题图 1 相同？',
      options: ids.slice(1).map((label, i) => ({ label, text: '见题图 ' + (i + 2) })),
      figureAssetIds: ids, explanationFigureAssetIds: ['solution'] }
    const explanation = q.options.map(({ label }) => label === 'B'
      ? 'B（正确）：图形与题图完全一致。' : label + '（错误）：图形与题图不同。').join('\n')
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ explanation }))
    vi.stubGlobal('fetch', fetch)
    const [task] = await explainBatch('set', [q], urls)
    expect(task).toMatchObject({ status: 'complete', text: explanation })
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]
    expect(url).toContain('/assist/explain-figure')
    const payload = JSON.parse(String(init.body))
    expect(payload.images).toEqual(ids.map((id, i) => ({ label: '题干附图 ' + (i + 1), dataUrl: urls[id] })))
    expect(payload.options).toEqual(q.options.map(opt => opt.label + '. ' + opt.text))
    expect(countQuestionImages(q, urls, undefined, false)).toBe(4)
    expect(await collectQuestionImages(q, urls, undefined, false)).toEqual(payload.images.slice(0, 4))
  })

  it('never sends a partial set or uses solution figures as prompt images', async () => {
    const ids = ['prompt', ...'ABCDEFGH', 'extra']
    const urls = Object.fromEntries([...ids, 'solution'].map(id => [id, 'data:image/png;base64,' + btoa(id)]))
    const fetch = vi.fn(async () => Response.json({ explanation: '不应调用' }))
    vi.stubGlobal('fetch', fetch)
    for (const figureAssetIds of [ids, ['prompt', 'A', 'B', 'C', 'missing'], ['prompt', 'solution']]) {
      const q = { ...row('invalid'), figureAssetIds, explanationFigureAssetIds: ['solution'] }
      const [task] = await explainBatch('set', [q], urls)
      expect(task.status).toBe('retry')
      expect(task.reason).toContain(figureAssetIds.length > 9 ? '最多支持 9 张' : '题图不完整')
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('shares the pixel budget across a cropped prompt and eight full-size choices', async () => {
    const ids = [...'ABCDEFGH']
    const urls = Object.fromEntries(['page', ...ids].map(id => [id, 'blob:' + id]))
    const q: ParsedQuestion = { ...row('crop'), figureAssetIds: ids, visual: {
      source: 'ocr', assetId: 'page', pageNumber: 1, pageWidth: 4000, pageHeight: 4000,
      box: { x: 0, y: 0, width: 0.5, height: 0.5 }, lineIds: [], confidence: 1,
    } }
    vi.stubGlobal('Image', class {
      naturalWidth = 4000
      naturalHeight = 4000
      async decode() {}
    })
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), drawImage } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,aW1hZ2U=')
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('', { status: 413 }))
    vi.stubGlobal('fetch', fetch)
    const [task] = await explainBatch('set', [q], urls)
    expect(task).toMatchObject({ status: 'retry', reason: '题图合计过大，请缩小后重试' })
    expect(drawImage).toHaveBeenCalledTimes(9)
    expect(drawImage.mock.calls[0].slice(1, 5)).toEqual([0, 0, 2000, 2000])
    const pixels = drawImage.mock.calls.reduce((n, args) => n + args[7] * args[8], 0)
    expect(pixels).toBeLessThanOrEqual(4 * 1600 ** 2)
    expect(pixels).toBeGreaterThan(9 * 1000 ** 2)
    const images = JSON.parse(String(fetch.mock.calls[0][1].body)).images
    expect(images[0].label).toBe('题干截图')
    expect(images[8].label).toBe('题干附图 8')
  })

  it('sends the saved question type and only prompt images for illustrated verdicts', async () => {
    const q: ParsedQuestion = { ...row('judge'), type: 'true_false', stem: '图中有四格。', options: [],
      answer: 'True', figureAssetIds: ['figure'], explanationFigureAssetIds: ['solution'] }
    const figure = 'data:image/png;base64,aW1hZ2U='
    const solution = 'data:image/png;base64,c29sdXRpb24='
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ explanation: '两行两列。' }))
    vi.stubGlobal('fetch', fetch)
    const [task] = await explainBatch('set', [q], { figure, solution })
    expect(task.status).toBe('complete')
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]
    expect(url).toContain('/assist/explain-figure')
    expect(JSON.parse(String(init.body))).toMatchObject({
      type: 'true_false', answer: 'True', images: [{ label: '题干附图', dataUrl: figure }],
    })
  })

  it('uses prompt tables when explaining answers without leaking solution-only evidence into practice', async () => {
    const table = '甲班 | 乙班\n--- | ---\n10 | 20'
    const stem = '根据下表，求总人数。'
    const answer = '由表可知，总人数为30人。'
    const make = (id: string, fields: Partial<ParsedQuestion>): ParsedQuestion => ({
      ...row(id), type: 'short', options: [], stem, answer, ...fields,
    })
    const set = bank()
    set.questions = [
      make('stem', { stem: stem + '\n' + table }),
      make('passage', { passage: table }),
      make('answer', { stem: '列出两班人数并求和。', answer: table + '\n\n' + answer }),
      make('hidden', { answer: table + '\n\n' + answer }),
      make('diagram', { passage: table, answer: '根据图甲计算，得30人。' }),
      make('empty', { passage: '甲 | 乙\n--- | ---' }),
    ]
    const sent: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const ids = JSON.parse(String(init.body)).questions.map((q: ParsedQuestion) => q.id)
      sent.push(...ids)
      return Response.json({ explanations: Object.fromEntries(ids.map((id: string) => [id, '10 与 20 相加得 30。'])) })
    })
    await fill(set)
    expect(sent).toEqual(['stem', 'passage', 'answer'])
    expect(explanationSummary(set)).toMatchObject({ done: 3, failed: 0 })
    for (const q of set.questions.slice(3)) expect(explanationState(q).reason).toBe('缺少原题图表')
  })

  it('prioritizes active, retries missing IDs alone, preserves original text, resumes without repaying for successes', async () => {
    const set = bank('a', 'b', 'c', 'd')
    set.questions[3].explanation = '原文'
    const calls: string[][] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const ids = JSON.parse(String(init.body)).questions.map((q: ParsedQuestion) => q.id)
      calls.push(ids)
      const explanations = Object.fromEntries(ids.filter((id: string) => id !== 'b' || calls.length > 2).map((id: string) => [id, '题解 ' + id]))
      return Response.json({ explanations })
    })
    await fill(set, 'c')
    await fill(structuredClone(set))
    expect(calls).toEqual([['c'], ['a', 'b'], ['b']])
    expect(set.questions.map(q => q.explanation)).toEqual(['题解 a', '题解 b', '题解 c', '原文'])
    expect(explanationSummary(set).done).toBe(4)
  })
  it('reports unanswered, missing-figure and failed rows independently, never loops on reload', async () => {
    const set = bank('1', '2', '3', '4')
    set.questions[1].answerNeedsReview = true
    set.questions[2].stem = '如下图所示'
    set.questions[3].figureAssetIds = ['lost']
    const fetch = vi.fn(async () => Response.json({ explanations: { '1': '   ' } }))
    vi.stubGlobal('fetch', fetch)
    await fill(set)
    expect(explanationSummary(set)).toMatchObject({ total: 4, done: 0, failed: 2 })
    expect(explanationState(set.questions[2]).reason).toContain('缺少原题图表')
    expect(explanationState(set.questions[3]).reason).toContain('题图不完整')
    await fill(structuredClone(set))
    expect(fetch).toHaveBeenCalledTimes(3)
  })
  it('joins manual and batch requests by bank and version and rejects edited fields', async () => {
    const q = row('a')
    const fetch = vi.fn(async () => Response.json({ explanations: { a: '旧题解' } }))
    vi.stubGlobal('fetch', fetch)
    const [a, b] = await Promise.all([explainBatch('set', [q], {}), explainBatch('set', [q], {})])
    expect(fetch).toHaveBeenCalledOnce()
    expect(a).toEqual(b)
    expect(applyExplanation({ ...q, answer: 'A' }, a[0])).toBe(false)
    expect(applyExplanation({ ...q, explanation: '手改' }, a[0])).toBe(false)
    expect(applyExplanation({ ...q, figureAssetIds: ['changed'] }, a[0])).toBe(false)
    expect(applyExplanation({ ...q, explanationEdited: true }, a[0])).toBe(false)
  })
  it('retains completed rows on cancellation and continues only missing rows after restart', async () => {
    const set = bank('1','2')
    const controller = new AbortController()
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      if (++calls === 2) controller.abort()
      return Response.json({ explanations: { '1': '第一题', '2': '第二题' } })
    })
    await expect(fill(set, '1', controller.signal)).rejects.toThrow()
    expect(explanationSummary(set).done).toBe(1)
    await fill(set)
    expect(calls).toBe(3)
    expect(explanationSummary(set).done).toBe(2)
  })
  it('degrades a timed out batch to single rows, keeping errors bounded', async () => {
    const set = bank('1','2')
    const fetch = vi.fn().mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockImplementation(async () => Response.json({ explanations: { '1': '解析' } }))
    vi.stubGlobal('fetch', fetch)
    await fill(set)
    expect(explanationSummary(set)).toMatchObject({ done: 1, failed: 1 })
    expect(set.questions[1].explanationTask?.attempts).toBe(3)
  })
})

it('drops a stale generated result, never spends twice when another tab has already covered the next question', async () => {
  const set = bank('q1', 'q2')
  const q = set.questions[0]
  const fetch = vi.fn(async () => Response.json({ explanations: { q1: '版本一', q2: '另一题' } }))
  vi.stubGlobal('fetch', fetch)
  applyExplanation(q, (await explainBatch(set.id, [q], {}))[0])
  q.answer = 'A'
  expect(explanationSummary(set).done).toBe(0)
  const live = structuredClone(set)
  live.questions[1].explanation = '手工编辑'
  await fillExplanations(set, {}, new AbortController().signal, () => 'q1', async rows => {
    if (rows.get('q1')) applyExplanation(q, rows.get('q1')!)
  }, async () => live)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(explanationState(q).attempts).toBe(1)
})

it('reuses the completed explanation only when opening a bank merely aligns its numbered blanks', async () => {
  const q: ParsedQuestion = { ...row('q'), type: 'blank', stem: '包含 ① 和 ② 两项。 ① 是基础。',
    answer: '①甲 ②乙', answerSource: 'source', options: [], blankAnswers: [['甲'], ['乙']],
    explanation: '含义和顺序。', explanationSource: 'ai' }
  const original = explanationVersion(q)
  q.explanationTask = { version: original, attempts: 2, status: 'complete' }
  const repaired = repairQuestionStructure(q)
  expect(repaired.stem).not.toBe(q.stem)
  const kept = retainAlignedExplanation(q, repaired)
  expect(explanationState(kept)).toMatchObject({ attempts: 2, status: 'complete' })
  expect(q.explanationTask.version).toBe(original)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await fill({ ...bank(), questions: [kept] })
  expect(fetch).not.toHaveBeenCalled()

  for (const delta of [
    { answer: '①乙 ②甲' }, { blankAnswers: [['乙'], ['甲']] },
    { figureAssetIds: ['new'] }, { stem: '①____和②____分别表示什么？' },
    { passage: '新条件' }, { explanationTask: { ...q.explanationTask, version: 'stale' } },
  ]) {
    const changed = { ...repaired, ...delta }
    expect(retainAlignedExplanation(q, changed)).toBe(changed)
    expect(explanationState(changed).status).toBe('pending')
  }
})

it('identifies a diagram without a usable prompt in an older bank', () => {
  const missing = { ...row('q'), type: 'short' as const, stem: '题目见原图', answer: '', options: [],
    answerNeedsReview: true, figureAssetIds: ['diagram'] }
  expect(explanationState(missing).reason).toBe('原题条件待核对')
  expect(explanationState({ ...missing, stem: '根据图计算等待时间。' }).reason).toBe('标答缺失或待核对')
})

it('offers retries only for actionable gaps and keeps review items in the original order', () => {
  const set = bank('done', 'missing', 'no-prompt', 'ignored')
  const [done, missing, absent, ignored] = set.questions
  done.explanation = '题解'
  missing.answerNeedsReview = true
  absent.stem = ''
  ignored.ignored = true
  const summary = explanationSummary(set)
  expect(summary).toMatchObject({ done: 1, total: 3, canRetry: false })
  expect(summary.blocked.map(q => q.id)).toEqual(['missing', 'no-prompt'])
  missing.answerNeedsReview = false
  expect(explanationSummary(set)).toMatchObject({ canRetry: true, blocked: [absent] })
})
