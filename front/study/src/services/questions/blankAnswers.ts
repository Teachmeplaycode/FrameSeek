import type { ParsedQuestion } from '../../types'
import { isVisualOnlyQuestion } from './visualQuestion'

type BlankInput = Pick<ParsedQuestion, 'type' | 'stem' | 'answer' | 'blankAnswers' | 'visual'>
const REVIEW_PREFIX = '填空答案待核对：'

const UNICODE_BLANK_RE = /[＿─━]{2,}/g
const INLINE_SPACE_BLANK_RE = /(?<=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:）)])(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])(?=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:（(])/g
const LINE_END_SPACE_BLANK_RE = /(?<=[\u4e00-\u9fffA-Za-z0-9，。；：、,.!?;:）)])(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])(?=\n|$)/g
const LINE_EDGE_SPACE_BLANK_RE = /(?:(?<=称为)|(?<=叫做)|(?<=叫作)|(?<=称作)|(?<=记为)|(?<=定义为)|(?<=为)|(?<=是)|(?<=的)|(?<=采用)|(?<=使用)|(?<=利用)|(?<=通过)|(?<=由)|(?<=在)|(?<=有)|(?<=分为)|(?<=包括))(?:(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000])\n[ \t\u00a0\u2000-\u200a\u3000]*|[ \t\u00a0\u2000-\u200a\u3000]*\n(?:[ \t\u00a0\u2000-\u200a\u3000]{2,}|[\t\u3000]))(?=系统|策略|算法|机制|结构|技术|方式|阶段|步骤|特点|指标|功能|管理|调度|状态|模式|操作|控制|队列|进程|线程|作业|内存|设备|文件|硬件|软件|[，。；：、])/g
const EMPTY_PAREN_BLANK_RE = /（\s*）|(?<![A-Za-z0-9_])\(\s+\)|\(\s{2,}\)|【\s*】|\[\s{2,}\]/g
const SINGLE_CJK_SPACE_BLANK_RE = /(?<=[\u4e00-\u9fff]) (?=[\u4e00-\u9fff，。；：、])/g
const NUMBERED_ANSWER_SPLIT_RE = /(?:^|[\s;；,，、/]+)(?:第\s*[一二三四五六七八九十\d]+\s*空\s*[:：]?|空\s*\d+\s*[:：]?|[（(]\s*\d{1,2}\s*[)）]\s*[:：.]?|[①②③④⑤⑥⑦⑧⑨⑩]\s*[:：.]?|\d{1,2}\s*(?:\.(?!\d)|[．、)）])\s*)/g

function splitAliasGroup(part: string): string[] {
  const cleaned = part.trim().replace(/^[；;、,，]+|[；;、,，]+$/g, '').trim()
  if (!cleaned) return []
  const aliases = cleaned.split(/\s*[|｜]\s*|\s+或\s+|\s+\/\s+/).map((item) => item.trim()).filter(Boolean)
  return aliases.length ? aliases : [cleaned]
}

const slotMarker = /第\s*([\d０-９零〇一二三四五六七八九十百]+)\s*空\s*[:：]?/
export const namedBlankKey = new RegExp('^\\s*' + slotMarker.source)

function slotIndex(label: string) {
  if (/^[\d０-９]+$/.test(label)) return Number(label.normalize('NFKC'))
  const digits = '零一二三四五六七八九'
  if (label.length === 1 && label !== '十') return digits.indexOf(label)
  const tens = label.match(/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/)
  return tens ? 10 * digits.indexOf(tens[1] || '一') + digits.indexOf(tens[2] || '零') : NaN
}

/** Word exports can list slots out of order. Never allocate by an untrusted slot number. */
export function readNamedBlankKeys(answer: string) {
  if (!namedBlankKey.test(answer)) return
  const marks = [...answer.matchAll(new RegExp(slotMarker.source, 'g'))]
  const entries = marks.map((match, i) => ({
    slot: slotIndex(match[1]),
    value: answer.slice(match.index! + match[0].length, marks[i + 1]?.index).trim().replace(/[；;、,，]+$/, '').trim(),
  })).sort((a, b) => a.slot - b.slot)
  const valid = entries.every(({ slot, value }, i) => slot === i + 1 && value)
  return { valid, values: entries.map(entry => entry.value), groups: entries.map(entry => splitAliasGroup(entry.value)) }
}

function tidyBlankMarkers(text: string): string {
  return text
    .replace(/[ \t]*(_{2,})[ \t]*/g, ' $1 ')
    .replace(/(?<=_{2})[ \t]+([，。；：、,.!?;:])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩'
const ordinalList = (text: string) => text.match(/[①-⑩]/gu)?.join('') ?? ''

// A later sentence may explain the same numbered slots in any order.
function matchingOrdinals(stemLabels: string, labels: string) {
  return !!labels && labels === CIRCLED.slice(0, labels.length) && stemLabels.startsWith(labels)
    && [...stemLabels.slice(labels.length)].every(label => labels.includes(label))
}

/** A number inside a ruled area denotes one answer, even when Word splits the underline on both sides. */
function alignCircledBlanks(stem: string, answer: string) {
  const labels = ordinalList(answer)
  if (!matchingOrdinals(ordinalList(stem), labels) ||
    !/^\s*①/u.test(answer)) return stem
  // Require a physical gap next to each ordinal. An enumeration of facts is not an answer form.
  let seen = 0
  const candidate = stem.replace(/(_{2,}[ \t]*)?([①-⑩])([ \t]*_{2,})?/gu,
    (whole, left, label, right, index: number) => {
      if (++seen > labels.length) return whole
      if (!left && !right && !/[ \t\u3000]/.test(stem[index + 1] ?? '')
        && !/(?:[ \u00a0]{2}|[\t\u3000])$/.test(stem.slice(0, index))) return whole
      return label + '______'
    })
  if (candidate.match(/[①-⑩]_{2,}/gu)?.length !== labels.length ||
    candidate.match(/_{2,}/g)?.length !== labels.length) return stem
  return tidyBlankMarkers(candidate)
}

/** Normalize space-gap, Unicode underscore, and empty-parenthesis blanks in a fill-in-the-blank stem to visible ______ markers. */
export function normalizeBlankStem(stem: string, answer = ''): string {
  const source = stem.replace(/(?<=[。！？!?])[ \t\u00a0\u3000]+(?=\n|$)/g, '')
  let normalized = source
    .replace(UNICODE_BLANK_RE, '______')
    .replace(EMPTY_PAREN_BLANK_RE, '______')
    .replace(INLINE_SPACE_BLANK_RE, ' ______ ')
    .replace(LINE_END_SPACE_BLANK_RE, ' ______')
    .replace(LINE_EDGE_SPACE_BLANK_RE, ' ______ ')

  normalized = alignCircledBlanks(normalized, answer)
  const changed = normalized !== stem
  if (changed && /_{2,}/.test(normalized)) {
    normalized = tidyBlankMarkers(normalized)
  }

  let slotCount = normalized.match(/_{2,}/g)?.length ?? 0
  const inferredCount = answer.trim() ? (splitBlankAnswerGroups(answer, 0)?.length ?? 0) : 0

  if ((slotCount === 0 || inferredCount > slotCount) && SINGLE_CJK_SPACE_BLANK_RE.test(normalized)) {
    SINGLE_CJK_SPACE_BLANK_RE.lastIndex = 0
    const candidate = tidyBlankMarkers(normalized.replace(SINGLE_CJK_SPACE_BLANK_RE, ' ______ '))
    const candidateSlots = candidate.match(/_{2,}/g)?.length ?? 0
    if (candidateSlots > slotCount) {
      normalized = candidate
      slotCount = candidateSlots
    }
  }
  SINGLE_CJK_SPACE_BLANK_RE.lastIndex = 0

  return slotCount > 0 ? normalized : stem
}

/** Count visible blank slots in a fill-in-the-blank stem (underscores, empty parens, or multi-space gaps). */
export function countBlankSlots(stem: string, answer = ''): number {
  const normalized = normalizeBlankStem(stem, answer)
  return normalized.match(/_{2,}/g)?.length ?? 0
}

function hasUnbalancedBrackets(parts: string[]): boolean {
  const pairs: [string, string][] = [['(', ')'], ['（', '）'], ['[', ']'], ['{', '}']]
  return parts.some((part) => pairs.some(([open, close]) => (part.split(open).length - 1) !== (part.split(close).length - 1)))
}

/** Split a multi-blank answer string into per-blank alias groups across numbered and delimited answer formats. */
export function splitBlankAnswerGroups(answer: string, slotCount = 0): string[][] | undefined {
  const trimmed = answer.trim()
  if (!trimmed) return undefined
  if (slotCount === 1 && /^\d+(?:\s*[、，,]\s*\d+)+$/.test(trimmed)) return undefined
  const labels = ordinalList(trimmed)
  if (labels.length >= 2 && labels === CIRCLED.slice(0, labels.length) && trimmed.startsWith('①')) {
    const ordered = trimmed.split(/[①-⑩]/u).slice(1).map(part => splitAliasGroup(part.replace(/^\s*[:：.]\s*/u, '')))
    if (ordered.every(group => group.length > 0)) return ordered
  }

  // 1) Explicit numbered blank markers: (1)...(2)... / ①...②... / 1. ... 2. ... / 第一空：...第二空：...
  const markerMatches = [...trimmed.matchAll(NUMBERED_ANSWER_SPLIT_RE)]
  if (markerMatches.length >= 2) {
    const parts: string[] = []
    for (let idx = 0; idx < markerMatches.length; idx += 1) {
      const start = (markerMatches[idx].index ?? 0) + markerMatches[idx][0].length
      const end = idx + 1 < markerMatches.length ? (markerMatches[idx + 1].index ?? trimmed.length) : trimmed.length
      const seg = trimmed.slice(start, end).trim().replace(/^[；;、,，]+|[；;、,，]+$/g, '').trim()
      if (seg) parts.push(seg)
    }
    if (parts.length >= 2) {
      return parts.map(splitAliasGroup)
    }
  }

  // 2) Semicolon / newline separators (strongest blank delimiters in Chinese banks)
  const semiParts = trimmed.split(/[;；\n]+/).map((part) => part.trim()).filter(Boolean)
  if (semiParts.length >= 2 && !hasUnbalancedBrackets(semiParts)) {
    return semiParts.map(splitAliasGroup)
  }

  // 3) Enumeration / comma / slash delimiters
  const byPunct = trimmed.split(/[、,，;；\n]+/).map((part) => part.trim()).filter(Boolean)
  if (slotCount >= 2 && byPunct.length === slotCount && !hasUnbalancedBrackets(byPunct)) {
    return byPunct.map(splitAliasGroup)
  }
  // Spaces around a slash indicate aliases in a single answer group.
  if (/\s+\/\s+/.test(trimmed)) return undefined
  const bySlash = trimmed.split(/[、,，;；/\n]+/).map((part) => part.trim()).filter(Boolean)
  if (slotCount >= 2 && bySlash.length === slotCount && !hasUnbalancedBrackets(bySlash)) {
    return bySlash.map((part) => [part])
  }

  // 4) Whitespace-separated answers matching slot count or wide-space separated
  if (slotCount >= 2) {
    const bySpace = trimmed.split(/\s+/).map((part) => part.trim()).filter(Boolean)
    if (bySpace.length === slotCount && !hasUnbalancedBrackets(bySpace)) return bySpace.map((part) => [part])
  }
  const byWide = trimmed.split(/(?:[ \t\u00a0\u3000]{2,}|[\t\u3000])/).map((part) => part.trim()).filter(Boolean)
  if (byWide.length >= 2 && !hasUnbalancedBrackets(byWide) && (slotCount === 0 || (slotCount >= 2 && byWide.length >= slotCount))) {
    return byWide.map(splitAliasGroup)
  }

  // 5) Split short Chinese enumeration lists when stem has no explicit blank markers (slotCount === 0) or under-counted multi-blank
  // Never split a valid single-blank structured answer like "(1,2)" or "[0, 1]" when slotCount === 1.
  if (
    slotCount !== 1
    && byPunct.length >= 2
    && byPunct.length >= slotCount
    && !hasUnbalancedBrackets(byPunct)
    && byPunct.every((part) => part.length <= 32 && !part.includes('。'))
  ) {
    return byPunct.map(splitAliasGroup)
  }

  return undefined
}

/** Resolve ordered per-blank answer groups for a blank question, uncollapsing single-group storage mistakes. */
function resolveGroups(question: BlankInput, slotCount: number): string[][] {
  const existing = question.blankAnswers ?? []
  if (existing.length >= 2) return existing
  const inferred = question.answer.trim() ? splitBlankAnswerGroups(question.answer, slotCount) : undefined

  if (existing.length === 1) {
    const onlyGroup = existing[0]
    // Expand a collapsed list only when the answer text confirms each item in order.
    if (
      onlyGroup.length >= 2 && slotCount !== 1 && inferred?.length === onlyGroup.length
      && inferred.every((group, i) => group.length === 1 && group[0] === onlyGroup[i].trim())
    ) {
      return inferred
    }
    // Classic collapsed single string: [["ans1、ans2、ans3"]]
    if (onlyGroup.length === 1) {
      const fromText = question.answer.trim() ? inferred : splitBlankAnswerGroups(onlyGroup[0], slotCount)
      if (fromText && fromText.length >= 2) return fromText
    }
    return existing
  }

  if (inferred && inferred.length >= 2) return inferred
  return question.answer.trim() ? [[question.answer.trim()]] : []
}

// A missing key can still use the normal AI/self-assessment flow. A partial key
// must be reviewed before it is used as a reference, even for an older quiz draft.
export function inspectBlankAnswer(question: BlankInput) {
  if (question.type !== 'blank' || isVisualOnlyQuestion(question)) return
  const stem = normalizeBlankStem(question.stem, question.answer)
  const slots = stem.match(/_{2,}/g)?.length ?? 0
  const named = readNamedBlankKeys(question.answer)
  const groups = named?.groups ?? resolveGroups(question, slots)
  const empty = groups.some((group) => !group.some((alias) => alias.trim()))
  const mismatch = slots > 0 && groups.length > 0 && slots !== groups.length
  const labels = ordinalList(question.answer)
  const stemLabels = ordinalList(stem)
  const misnumbered = named?.valid === false || (labels.length >= 2 && stemLabels.length > 0 &&
    !matchingOrdinals(stemLabels, labels))
  const warning = misnumbered ? REVIEW_PREFIX + '题干与答案的空位编号不一致，请核对原文。'
    : empty ? REVIEW_PREFIX + '有空位缺少答案，请按顺序补齐。'
    : mismatch ? REVIEW_PREFIX + `题干有 ${slots} 个空，答案有 ${groups.length} 组。请按空位顺序用分号分隔答案。` : ''
  return { stem, slots, groups, inputCount: slots || groups.length || 1, warning, gradable: groups.length > 0 && !warning }
}

export function resolveBlankAnswers(question: BlankInput): string[][] {
  return inspectBlankAnswer(question)?.groups ?? question.blankAnswers ?? []
}

/** Mirror normalize_blank_repair for AI suggestions. Keep legacy delimiters for source answers. */
export function isExplicitBlankSuggestion(question: BlankInput, answer: string): boolean {
  const proposal = inspectBlankAnswer({ ...question, answer, blankAnswers: undefined })
  if (!proposal?.slots) return true
  const parts = answer.split(/[;；]/)
  return proposal.gradable && parts.length === proposal.slots && parts.every((part) => part.trim())
    && proposal.groups.every((group) => group.every((alias) =>
      !/^(?:未知|不确定|无法确定|无法判断|无法作答|依据不足|略|n\/a)[.。]*$/i.test(alias.trim())))
}

/** Refresh only the alignment diagnostic. A corrected key still needs explicit confirmation. */
export function withBlankReview<T extends ParsedQuestion>(question: T, blank = inspectBlankAnswer(question)): T {
  const warning = blank?.warning
  const previous = question.warnings.find((item) => item.startsWith(REVIEW_PREFIX))
  if (previous === (warning || undefined) && (!warning || question.answerNeedsReview)) return question
  const warnings = question.warnings.filter((item) => !item.startsWith(REVIEW_PREFIX))
  return warning ? { ...question, answerNeedsReview: true, warnings: [warning, ...warnings] } : { ...question, warnings }
}
