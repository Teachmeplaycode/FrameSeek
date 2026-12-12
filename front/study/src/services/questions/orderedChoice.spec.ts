import { describe, expect, it } from 'vitest'
import { gradeQuestion, isScoreIncluded, ruleBasedScore } from '../grading/grader'
import { validateIntakeQuestion } from '../importers/intakeQuestion'
import { choiceConflict } from '../importers/sourceIntegrity'
import { questionExplanationInput, explanationBlock } from '../importers/questionExplanation'
import { parseQuestions } from '../parser/questionParser'
import { orderedChoice, orderedChoiceWarning } from './orderedChoice'
import { canConfirmQuestionAnswer, isPracticeQuestion } from './questionTypes'
import { applyQuestionExplanation } from './questionExplanation'

function quiz(answer = '①D  ②B', stem = '先取  ①   ；再取   ②    。') {
  const raw = ['一、选择题', '7．' + stem, 'A．圆形   B．方形', 'C．菱形    D．星形', '答，' + answer].join('\n')
  const [row] = parseQuestions(raw)
  validateIntakeQuestion(row)
  return { ...row, sourceType: 'choice' as const }
}

describe('ordered choice keys', () => {
  it('retains the numbered source, options and explanation input across intake', () => {
    const q = quiz()
    expect(q).toMatchObject({ type: 'choice', answer: '①D  ②B', answerSource: 'source', warnings: [] })
    expect(q.raw).toContain('答，①D  ②B')
    expect(q.options.map(o => o.label)).toEqual(['A', 'B', 'C', 'D'])
    expect(orderedChoice(q)).toEqual({ markers: ['①', '②'], labels: ['D', 'B'] })
    expect(isPracticeQuestion(q)).toBe(true)
    expect(explanationBlock(q)).toBe('')
    expect(questionExplanationInput(q).answer).toBe(q.answer)
  })

  it('scores each position independently, including unfilled and repeated letters', () => {
    const q = quiz()
    for (const [answer, score] of [[['D', 'B'], 1], [['B', 'D'], 0], [['D', 'D'], 0.5], [['', 'B'], 0.5]] as const) {
      const result = gradeQuestion(q, [...answer])
      expect(result).toMatchObject({ score, expectedAnswer: '①D；②B' })
      expect(ruleBasedScore(result)).toBe(score)
      expect(isScoreIncluded(result)).toBe(true)
    }
    expect(gradeQuestion(quiz('①：ｂ；②B'), ['B', 'B']).score).toBe(1)
  })

  it.each(['①D', '①D ①B', '②B ①D', '①D ③B', '①D ②E', '①D ②AB', '①D ②B？', 'DB'])(
    'keeps %s visible but ungraded if its alignment is ambiguous', answer => {
      const q = quiz(answer)
      expect(q).toMatchObject({ answer, answerNeedsReview: true, warnings: [orderedChoiceWarning] })
      expect(canConfirmQuestionAnswer(q)).toBe(false)
      expect(isPracticeQuestion(q)).toBe(false)
      const result = gradeQuestion(q, ['D', 'B'])
      expect(result.status).toBe('review')
      expect(isScoreIncluded(result)).toBe(false)
      expect(ruleBasedScore(result)).toBeUndefined()
    })

  it('does not transfer explanations across a swap, or sort the key when reconciling Word sources', () => {
    const q = quiz()
    const swapped = { ...quiz('①B ②D'), explanation: '错误顺序的解析' }
    expect(choiceConflict(q, swapped)).toBe(true)
    expect(applyQuestionExplanation(q, swapped)).toBe(false)
    expect(applyQuestionExplanation(q, { ...quiz('①d，②Ｂ'), explanation: '同序的解析' })).toBe(true)
  })

  it('keeps ordinary multiple-choice sets order independent, including numbered statements', () => {
    const q = quiz('BD', '判断以下说法：①甲在前。②乙在后。')
    expect(orderedChoice(q)).toBeUndefined()
    expect(gradeQuestion(q, ['D', 'B']).score).toBe(1)
    expect(gradeQuestion(q, ['B']).score).toBe(0)
    expect(choiceConflict(q, { ...q, answer: 'DB' })).toBe(false)
  })
})
