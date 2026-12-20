import { describe, expect, it } from 'vitest'
import type { KnowledgePoint, ParsedQuestion } from '../../types'
import { knowledgeRows, mergeKnowledge } from './publicKnowledge'

function point(id: string, title: string, extra: Partial<KnowledgePoint> = {}): KnowledgePoint {
  return { id, title, summary: title, chapter: '', keyPoints: [], terms: [], importance: 1, related: [], prerequisites: [], ...extra }
}

describe('whole-bank knowledge', () => {
  it('joins graph edges in either direction and keeps every question across repeated topic names', () => {
    const first = point('a', '时间复杂度', { keyPoints: ['增长率'] })
    const later = point('b', '时间 复杂度', { keyPoints: ['增长率', '高阶项'], importance: 3 })
    const collision = point('a', '递归', { prerequisites: ['b'] })
    const { knowledge, questionLinks } = mergeKnowledge([
      { knowledge: [first], questionLinks: { q1: ['a', 'a'] },
        titleLinks: { a: { related: ['递归', '无此点'], prerequisites: ['时间复杂度'] } } },
      { knowledge: [later, collision], questionLinks: { q2: ['b'], q3: ['a', 'b'] },
        titleLinks: { a: { related: ['时间复杂度'], prerequisites: ['时间复杂度'] } } },
    ])
    expect(knowledge).toHaveLength(2)
    const recursion = knowledge[1]
    expect(recursion.id).not.toBe('a')
    expect(knowledge[0]).toMatchObject({ keyPoints: ['增长率', '高阶项'], importance: 3, related: [recursion.id], prerequisites: [] })
    expect(recursion).toMatchObject({ related: [], prerequisites: ['a'] })
    expect(questionLinks).toEqual({ q1: ['a'], q2: ['a'], q3: [recursion.id, 'a'] })
    expect(first.keyPoints).toEqual(['增长率'])
    expect(first.related).toEqual([])
  })

  it('handles more than 200 references to one topic without discarding later questions', () => {
    const batches = Array.from({ length: 12 }, (_, i) => ({
      knowledge: [point('group' + i, '分页')],
      questionLinks: Object.fromEntries(Array.from({ length: 30 }, (_, j) => ['bank-' + (i * 30 + j), ['group' + i]])),
    }))
    const result = mergeKnowledge(batches)
    expect(result.knowledge).toHaveLength(1)
    expect(Object.keys(result.questionLinks)).toHaveLength(360)
    expect(result.questionLinks['bank-359']).toEqual(['group0'])
  })

  it('keeps prompts bounded and excludes raw documents, drafts and explanations', () => {
    const q: ParsedQuestion = { id: 'q', type: 'choice', stem: '题干', answer: 'A', raw: '私有原文',
      options: [{ label: 'A', text: '选项' }], explanation: '未发送', warnings: [], enabled: true, confidence: 1 }
    const [one, two] = knowledgeRows([q, { ...q, stem: '文'.repeat(800), answer: '答'.repeat(400) }])
    expect(one).toEqual({ id: 'q', stem: '题干\nA. 选项', answer: 'A' })
    expect(two.stem).toHaveLength(500)
    expect(two.answer).toHaveLength(300)
    const [unicode] = knowledgeRows([{ ...q, stem: '文'.repeat(499) + '🧪', answer: '答'.repeat(299) + '🧪' }])
    expect(unicode.stem).toBe('文'.repeat(499))
    expect(unicode.answer).toBe('答'.repeat(299))
  })
})
