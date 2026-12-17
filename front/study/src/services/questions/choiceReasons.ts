import type { ParsedQuestion } from '../../types'
import { normalizeAnswer } from '../grading/normalize'
import { publicStudyMode } from '../studyIdentity'
import { orderedChoice } from './orderedChoice'
import { isChoiceQuestion } from './visualQuestion'

type Reason = { label: string; correct: boolean; reason: string }

// The printed key is authoritative. Never accept an AI verdict which changes it.
export function choiceReasons(q: ParsedQuestion, text = q.explanation): Reason[] | undefined {
  if (!text || !isChoiceQuestion(q) || q.options.length < 2 || orderedChoice(q)) return
  const key = normalizeAnswer(q.answer).toUpperCase()
  const labels = q.options.map(o => o.label.trim().toUpperCase())
  if (!key || ![...key].every(label => labels.includes(label))) return
  const reasons = new Map<string, Reason>()
  for (const line of text.trim().split(/\n+|[；;](?=\s*[A-H][项（(])/u)) {
    const part = line.match(/^\s*([A-H])\s*项?\s*[（(]?(正确|错误)[）)]?\s*[:：，,]\s*(.+?)\s*$/iu)
    if (!part) continue
    const label = part[1].toUpperCase()
    const correct = part[2] === '正确'
    if (!labels.includes(label) || reasons.has(label) || key.includes(label) !== correct) return
    const reason = part[3]
    const compact = normalizeAnswer(reason)
    if (compact.length < 3 || /^(?:[a-h]项?)?(?:不?符合题意|不?符合要求|正确|错误|选项[正错]确?|答案[是为]?[a-h]+|其余错误)$/u.test(compact)) return
    reasons.set(label, { label, correct, reason })
  }
  if (reasons.size === labels.length) return labels.map(label => reasons.get(label)!)
}

// Public banks can contain earlier answer-only imports. Never trigger an automatic
// migration of private, offline banks or replace a learner's own explanation.
export function needsOptionReasons(q: ParsedQuestion) {
  return publicStudyMode() && !q.explanationEdited && isChoiceQuestion(q) && q.options.length >= 2 && !orderedChoice(q)
}

export function explanationComplete(q: ParsedQuestion, text = q.explanation) {
  return Boolean(text?.trim() && (!needsOptionReasons(q) || choiceReasons(q, text)))
}
