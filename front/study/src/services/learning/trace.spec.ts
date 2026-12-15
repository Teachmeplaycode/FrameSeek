import { describe, expect, it } from 'vitest'
import type { GradedQuestion } from '../../types'
import { withTable } from '../quiz/answerLayout'
import { buildLearningAttempt, parseLruTrace } from './trace'

const prompt = 'LRU 页面置换，3 个物理块，访问序列为 1,2,3,1,4。请填表。'
const trace = { capacity: 3, accesses: '1,2,3,1,4', orders: '1;1 2;1 2 3;1 2 3;2 3 4' }
const fifo = [[1], [1, 2], [1, 2, 3], [1, 2, 3], [2, 3, 4]]
const inputs = { topic: 'LRU', accesses: [1, 2, 3, 1, 4], capacity: 3 }
const table = [
  ['访问页', '顺序（最久→最近）'],
  ...fifo.map((order, i) => [String(inputs.accesses[i]), order.join('，')]),
]
function result(userAnswer: string | string[], stem = prompt): GradedQuestion {
  return {
    question: {
      id: 'private-id', type: 'calculation', sourceType: 'calculation', stem, answer: '', options: [],
      raw: 'private-document', confidence: 1, enabled: true, warnings: [],
    },
    userAnswer, expectedAnswer: 'private-answer', score: 0, status: 'wrong', detail: 'private-detail',
  }
}

describe('explicit LRU trace', () => {
  it('keeps repeated accesses, page zero and an incomplete prefix without inventing a strategy', () => {
    const parsed = parseLruTrace({ capacity: '3', accesses: '0，2→3、0 4', orders: '0\r\n0 2；0->2->3;0, 2, 3' })
    expect(parsed.attempt).toEqual({ ...inputs, accesses: [0, 2, 3, 0, 4], orders: [[0], [0, 2], [0, 2, 3], [0, 2, 3]] })
    expect(parseLruTrace({ ...trace, policy: 'fifo', missCount: '4' }).attempt)
      .toEqual({ ...inputs, orders: fifo, policy: 'fifo', miss_count: 4 })
    expect(parseLruTrace({ ...trace, policy: '', missCount: '' }).attempt).toEqual({ ...inputs, orders: fifo })
  })

  it.each([
    { orders: '' }, { orders: '1\n\n1 2 3' }, { orders: '1;1 1' }, { orders: '1 2 3' },
    { orders: '1;1 3' }, { orders: '1;1 2;1 2 3;1 2 3;2 3 4;1' }, { orders: '1;1 2;1 2 3 4' },
    { capacity: 0 }, { capacity: 65 }, { capacity: '3.1' }, { accesses: '1,,2,3' }, { accesses: '9999999999999999' },
    { accesses: '1 2 -3' }, { accesses: '1e3' }, { accesses: '1 '.repeat(257) }, { missCount: -1 },
  ])('rejects misaligned or out-of-bounds input %j', (patch) => {
    expect(parseLruTrace({ ...trace, ...patch }).error).toBeTruthy()
  })
})

describe('submitted process evidence', () => {
  it('reads only the canonical answer table, including when the row order happens to match FIFO', () => {
    const value = withTable(['', '我的答案。', 'data:image/png;base64,private-image'], table)
    expect(buildLearningAttempt(result(value))).toEqual({ ...inputs, orders: fifo })
    expect(buildLearningAttempt(result(withTable('采用策略：FIFO\n缺页次数：4', table))))
      .toEqual({ ...inputs, orders: fifo, policy: 'fifo', miss_count: 4 })
  })

  it('discards final frames, choice labels, unknown orientation, stale or ambiguous rows', () => {
    for (const rows of [
      [['访问页', '物理页框'], ...table.slice(1)],
      [['访问页', '最近→最久'], ...table.slice(1)],
      [table[0], ...table.slice(2)], [table[0], ...table.slice(1, 4), ['1', ''], table[5]],
      [table[0], table[1], ['3', '1,2']],
    ]) {
      expect(buildLearningAttempt(result(withTable('FIFO 与 LRU 比较', rows)))).toEqual(inputs)
    }
    expect(buildLearningAttempt(result('最终页框：2 3 4'))).toEqual(inputs)
    expect(buildLearningAttempt(result(['A', 'B']))).toEqual(inputs)
    expect(buildLearningAttempt(result(withTable('', table), prompt.replace('3 个物理块，', ''))))
      .toEqual({ topic: 'LRU', accesses: inputs.accesses })
  })

  it('never mines answer keys, comments or unsupported prompts for a topic or a method', () => {
    const item = result('LRU、FIFO', '自定义课程：private-name')
    item.expectedAnswer = '银行家算法'
    expect(buildLearningAttempt(item)).toBeNull()
    expect(buildLearningAttempt({ ...result('1'), status: 'correct' })).toBeNull()
    expect(buildLearningAttempt(result('4', 'LRU 算法缺页次数？'))).toEqual({ topic: 'LRU' })
    expect(buildLearningAttempt(result('4', '访问序列为 2, 1。' + prompt))).toEqual({ topic: 'LRU', capacity: 3 })
  })

  it('does not use fenced examples as explicit policy, or confuse two possible order columns', () => {
    const example = '~~~\n采用策略：FIFO\n缺页次数：2\n~~~'
    expect(buildLearningAttempt(result(withTable(example, table)))).toEqual({ ...inputs, orders: fifo })
    const ambiguous = table.map((row, i) => [...row, i === 0 ? '对照（最久到最近）' : row[1]])
    expect(buildLearningAttempt(result(withTable('', ambiguous)))).toEqual(inputs)
    expect(buildLearningAttempt(result(withTable('', table), prompt.replace('3 个物理块', '1.3 个物理块'))))
      .toEqual({ topic: 'LRU', accesses: inputs.accesses })
  })

  it('uses an identified issue only from the code that was actually submitted', () => {
    const item = result('private code\nprivate line', '请实现 binary search。')
    item.question.type = 'code'
    item.codeReview = {
      source: 'stale', language: 'python', model: 'private', reviewedAt: 0, verdict: 'wrong',
      run: null, suggestion: '', score: 0, summary: 'private', requirements: [], issues: [{ line: 2, message: 'private' }],
    }
    expect(buildLearningAttempt(item)).toEqual({ topic: '二分查找' })
    item.codeReview.source = String(item.userAnswer)
    expect(buildLearningAttempt(item)).toEqual({ topic: '二分查找', mistake: 'procedure', evidence: '代码评审在第 2 行标出问题。' })
  })

  it('maps a grounded grading issue to a fixed reason without leaking text or attachments', () => {
    const item = result(['', 'private data，继续运行 P2', 'data:image/jpeg;base64,private'], '银行家算法如何避免死锁？')
    expect(buildLearningAttempt(item)).toEqual({ topic: '银行家算法' })
    item.languageReview = {
      summary: 'private-summary', referenceAnswer: 'private-key', score: 0, model: 'local',
      issues: [{ original: '继续运行 P2', reason: '未释放资源，private-submission', suggestion: 'private' }],
    }
    expect(buildLearningAttempt(item)).toMatchObject({ topic: '银行家算法', mistake: 'resource_release', evidence: expect.any(String) })
    expect(JSON.stringify(buildLearningAttempt(item))).not.toContain('private')
    item.languageReview.issues[0].reason = '这一步没有计算错误。'
    expect(buildLearningAttempt(item)).toEqual({ topic: '银行家算法' })
    item.languageReview.issues[0].reason = '步骤错误'
    item.languageReview.issues[0].original = '不存在的步骤'
    expect(buildLearningAttempt(item)).toEqual({ topic: '银行家算法' })
  })
})
