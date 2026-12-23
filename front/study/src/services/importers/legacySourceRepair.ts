import type { ParsedQuestion } from '../../types'
import { annotatedAnswerMarker } from '../parser/annotatedQuestions'
import { inspectBlankAnswer, normalizeBlankStem, splitBlankAnswerGroups } from '../questions/blankAnswers'
import { orderedChoice, orderedChoiceWarning } from '../questions/orderedChoice'
import { sameFigures, stemKey } from './sourceIntegrity'

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const placeholder = (q: ParsedQuestion) => q.type === 'short' && q.figureAssetIds?.length &&
  /^(?:第\s*\d+\s*题（题目见原图）|题目见原图)$/.test(q.stem)
const sameContext = (a: ParsedQuestion, b: ParsedQuestion) =>
  a.type === b.type && a.sourceSection === b.sourceSection && a.passage === b.passage
const RECOVERED_OPEN_SECTIONS = new Set([
  '分析题', '设计题', '综合题', '综合应用题', '案例分析题', '案例题', '名词解释题', '辨析题', '改错题', '操作题', '实验题',
])
const TYPE_LABELS: Record<string, string> = {
  short: '简答题', calculation: '计算题', drawing: '作图题', proof: '证明题',
}

function isLegacyMisclassifiedOpenSection(q: ParsedQuestion, original: ParsedQuestion) {
  return q.type === 'true_false'
    && (!q.sourceSection || q.sourceSection === '判断题' || q.sourceSection === '是非题')
    && Boolean(original.sourceSection && RECOVERED_OPEN_SECTIONS.has(original.sourceSection))
    && original.type !== 'true_false'
    && !q.options.length && !original.options.length
    && q.passage === original.passage
    && stemKey(q) === stemKey(original)
}

/** Preserve the literal prompt and first key line, including circled numbers and spacing. */
export function blankAnchor(q: ParsedQuestion) {
  if (q.type !== 'blank') return
  const lines = q.raw.split('\n')
  const at = lines.findIndex(line => annotatedAnswerMarker.test(line))
  if (at > 0) return lines.slice(0, at + 1).join('\n')
}

export function legacyMatch(q: ParsedQuestion, original: ParsedQuestion, byId: Map<string, string>) {
  if (isLegacyMisclassifiedOpenSection(q, original)) return true
  if (!sameContext(q, original)) return false
  if (placeholder(q) && placeholder(original)) {
    return q.raw === original.raw && same(q.figureAssetIds, original.figureAssetIds?.map(id => byId.get(id)))
  }
  return q.type === 'blank' && !!blankAnchor(q) && (q.raw === original.raw ||
    original.raw.startsWith(q.raw.trimEnd() + '\n') && /^\s*[②-⑩]/.test(original.raw.slice(q.raw.trimEnd().length)))
}

export function missingSourceKey(original: ParsedQuestion) {
  if (original.answerSource !== 'missing' || original.answer || !original.answerNeedsReview) return
  if (placeholder(original)) return '原件仅有题号和图，缺少题干或标答'
  if (original.type === 'choice' && original.raw.split('\n').some(line => line.match(annotatedAnswerMarker)?.[1] === '')) {
    return '原件选择题标答为空'
  }
}

function repairBlank(q: ParsedQuestion, original: ParsedQuestion) {
  const target = inspectBlankAnswer(original)
  if (!target?.gradable || !target.slots || q.answerSource !== 'source' || !q.answer || !q.blankAnswers?.length) return
  const lines = q.raw.split('\n')
  const at = lines.findIndex(line => annotatedAnswerMarker.test(line))
  if (at < 1 || !q.raw.trimEnd().endsWith(q.answer)) return
  const prompt = lines.slice(0, at).filter(line => line.trim()).join('\n')
    .replace(/^\s*(?:#{1,6}\s*)?\d+\s*(?:[.．:：](?!\d)|[、)）])\s*/, '')
  const continued = q.raw !== original.raw
  const trailing = /[。！？!?][ \t\u00a0\u3000]{2,}$/.test(prompt)
  const numeric = target.slots === 1 && /^\d+(?:\s*[、，,]\s*\d+)+$/.test(original.answer)
  if (!trailing && !numeric && !/^①.*②/s.test(original.answer)) return
  // Reconstruct only the known historical outputs, before or after opening a saved set.
  const oldStem = trailing ? original.stem + ' ______' : normalizeBlankStem(prompt)
  if (q.stem !== oldStem && q.stem !== original.stem) return
  if (continued) {
    const first = lines[at].match(annotatedAnswerMarker)?.[1].trim()
    if (!original.raw.startsWith(q.raw.trimEnd() + '\n') || first !== q.answer || !first.startsWith('①') ||
      !original.answer.startsWith(q.answer + '\n') || !/^\s*②/.test(original.answer.slice(q.answer.length)) ||
      !same(q.blankAnswers, [[q.answer]])) return
  } else if (q.answer !== original.answer || !same(q.blankAnswers, target.groups) &&
    !(numeric && same(q.blankAnswers, splitBlankAnswerGroups(q.answer)))) return

  const oldCount = oldStem.match(/_{2,}/g)?.length ?? 0
  const oldGroups = q.blankAnswers.length
  const mismatch = oldCount > 0 && oldCount !== oldGroups
  const warning = '填空答案待核对：题干有 ' + oldCount + ' 个空，答案有 ' + oldGroups + ' 组。请按空位顺序用分号分隔答案。'
  if (q.warnings.some(text => text !== warning) || Boolean(q.answerNeedsReview) !== mismatch) return
  // Opening an old set can normalize the stem and remove its warning while leaving the review bit set.
  if (mismatch && !q.warnings.length && (q.stem !== original.stem || !same(q.blankAnswers, target.groups))) return
  if (!continued && !mismatch && q.stem === original.stem && same(q.blankAnswers, target.groups)) return
  const next = { ...q, raw: original.raw, stem: original.stem, answer: original.answer, blankAnswers: target.groups,
    answerNeedsReview: undefined, warnings: [] }
  const details = []
  if (continued) details.push('补回跨段标答')
  if (q.stem !== original.stem) details.push(oldCount === target.slots ? '对齐圈号空位' : '空位 ' + oldCount + ' → ' + target.slots)
  if (oldGroups !== target.groups.length) details.push('答案组 ' + oldGroups + ' → ' + target.groups.length)
  if (!details.length) details.push('原件与 ' + target.slots + ' 个空位逐一相符，解除旧版待核对标记')
  return { next, detail: details.join('，') }
}

export function legacySourceChange(q: ParsedQuestion, original: ParsedQuestion) {
  if (isLegacyMisclassifiedOpenSection(q, original) && sameFigures(q, original) && !q.visual && !q.verification?.manuallyConfirmed) {
    const targetLabel = TYPE_LABELS[original.type] ?? original.type
    const restoredAnswer = q.answer.trim() && !/^[√×对错]$/.test(q.answer.trim()) ? q.answer : (original.answer || q.answer)
    return {
      next: {
        ...q,
        type: original.type,
        sourceSection: original.sourceSection,
        sourceLabel: original.sourceLabel ?? q.sourceLabel,
        answer: restoredAnswer,
        answerSource: restoredAnswer ? (q.answerSource === 'ai' ? 'ai' : original.answerSource ?? q.answerSource) : q.answerSource,
        suggestedType: undefined,
      },
      detail: `恢复原文分节「${original.sourceSection}」，题型由判断题修正为${targetLabel}`,
    }
  }
  if (!sameContext(q, original) || !sameFigures(q, original) || !same(q.options, original.options) ||
    q.verification || q.optionNeedsReview || q.visual || q.suggestedAnswer || q.suggestedOptions ||
    q.suggestedType || q.answerRepairNote || q.answerSource === 'ai') return

  const missing = missingSourceKey(original)
  if (missing && !q.answer && !q.answerNeedsReview && q.raw === original.raw && q.stem === original.stem &&
    !q.blankAnswers && q.warnings.every(text => original.warnings.includes(text))) {
    return { next: { ...q, answerNeedsReview: true, answerSource: original.answerSource,
      verification: original.verification, warnings: original.warnings }, detail: missing + '，标为待核对' }
  }
  if (original.answerSource !== 'source' || original.answerNeedsReview || original.verification?.status === 'needs_review') return
  if (q.type === 'blank') return repairBlank(q, original)
  if (q.type !== 'choice' || !orderedChoice(original)?.labels || q.raw !== original.raw || q.stem !== original.stem ||
    q.answer || !q.answerNeedsReview || q.answerSource !== 'missing') return
  const previous = '答案与选项不匹配：本地读到的答案为「' + original.answer.slice(0, 60) + '」。请对照原文核对。'
  if (!q.warnings.includes(previous) || q.warnings.some(text => text !== previous && text !== orderedChoiceWarning)) return
  return { next: { ...q, answer: original.answer, answerSource: original.answerSource, answerNeedsReview: undefined,
    warnings: [] }, detail: '按原件圈号顺序恢复分空选择标答' }
}
