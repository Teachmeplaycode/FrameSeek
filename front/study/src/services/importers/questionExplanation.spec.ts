import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StudySet, ParsedQuestion } from '../../types'
import { applyExplanation, explainBatch, explanationState, explanationSummary, fillExplanations } from './questionExplanation'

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
afterEach(() => vi.unstubAllGlobals())
describe('explanation queue', () => {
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
