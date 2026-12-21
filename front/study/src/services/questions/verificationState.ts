import type { ParsedQuestion } from '../../types'

export type QuestionTrustBadge = 'none' | 'verified' | 'needs_review'

export type TrustBadgeMeta = {
  kind: Exclude<QuestionTrustBadge, 'none'>
  label: string
  title: string
}

/**
 * Three-state exception badge rule (S0-1):
 * - 'needs_review': verification failed/incomplete or answer flagged for review (unless manually confirmed).
 * - 'verified': cross-verified by independent blind solve, SymPy math proof, sandbox code judge,
 *   source grounding, or explicit manual confirmation. Never shown for basic-checked-only items.
 * - 'none': passed baseline structural checks (default silent state, avoids badge noise & false certainty).
 */
export function getQuestionTrustBadge(question: Pick<ParsedQuestion, 'verification' | 'answerNeedsReview'>): QuestionTrustBadge {
  const v = question.verification
  if (v?.manuallyConfirmed) return 'verified'
  if (v?.status === 'needs_review' || question.answerNeedsReview) return 'needs_review'
  if (!v || v.status === 'basic_checked') return 'none'
  if (v.status === 'verified' || v.status === 'auto_fixed') {
    const hasExplicitDeepSignal = Boolean(v.blindSolved || v.mathOk || v.codeOk || v.groundingOk)
    const explicitlyNoDeepCheck = v.blindSolved === false
      && v.mathChecked === false
      && v.codeChecked === false
      && v.groundingChecked === false
    if (hasExplicitDeepSignal || !explicitlyNoDeepCheck) return 'verified'
  }
  return 'none'
}

export function isAnswerUnverified(question: Pick<ParsedQuestion, 'verification' | 'answerNeedsReview'>): boolean {
  return getQuestionTrustBadge(question) === 'needs_review'
}

export function trustBadgeMeta(question: Pick<ParsedQuestion, 'verification' | 'answerNeedsReview'>): TrustBadgeMeta | null {
  const kind = getQuestionTrustBadge(question)
  if (kind === 'none') return null
  if (kind === 'verified') {
    const v = question.verification
    const parts: string[] = []
    if (v?.manuallyConfirmed) parts.push('已人工确认')
    if (v?.blindSolved && v.blindMatch !== false) parts.push('独立盲解通过')
    if (v?.mathOk) parts.push('公式验算通过')
    if (v?.codeOk) parts.push('代码用例通过')
    if (v?.groundingOk) parts.push('素材溯源一致')
    return {
      kind: 'verified',
      label: '已交叉验证',
      title: parts.length ? `本题已交叉验证（${parts.join(' · ')}）` : '本题已交叉验证',
    }
  }
  return {
    kind: 'needs_review',
    label: '答案待核对',
    title: '本题标准答案尚未完成交叉验真，判分仅供参考，答错不计入错题本',
  }
}
