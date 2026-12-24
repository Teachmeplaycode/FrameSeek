import type { ParsedQuestion, QuestionOption, QuestionType } from '../../types'
import { inspectChoiceLabels, normalizeBlankStem, repairQuestionStructure, splitGluedChoiceOptions } from '../questions/questionTypes'
import {
  annotatedAnswerMarker, hasAnnotatedSections, isMissingPrompt, letteredOptions, parseAnnotatedLines,
  parseWithFences, readMarkedParts, specializedPromptType, type FenceCheck,
} from './annotatedQuestions'

type Block = {
  title: string
  body: string[]
  raw: string
}

const ANSWER_PATTERN = annotatedAnswerMarker
const NUMBERED_PATTERN = /^\s*(?:#{1,6}\s*)?(?:(?:\d+[.)．。、]?)|(?:[（(]\d+[）)])|[①②③④⑤⑥⑦⑧⑨⑩]|(?:[一二三四五六七八九十]+[、.)．。]))\s*(.+?)\s*$/
const OPTION_PREFIX_PATTERN = /^\s*([A-Ha-hＡ-Ｈａ-ｈ])\s*[.．、]\s*(.+)\s*$/
const TRUE_FALSE_PATTERN = /^[√×xX对错正确错误TＦFtf]+$/
const BLANK_PATTERN = /_{2,}|（\s*）|\(\s*\)|\s{4,}/
const QUESTION_HINTS = [
  '什么',
  '为什么',
  '哪些',
  '哪几',
  '简述',
  '请',
  '任务',
  '目的',
  '包括',
  '区别',
  '过程模型',
  '内容',
  '方法',
  '原因',
]

export function parseQuestions(input: string): ParsedQuestion[] {
  return parseWithFences(input, parseSource).map(inspectChoiceLabels)
}

function parseSource(input: string, isLiteral: FenceCheck): ParsedQuestion[] {
  const text = normalizeSource(input)
  if (!text) return []
  if (text.split('\n').some((line) => annotatedAnswerMarker.test(line)) || hasAnnotatedSections(text)) {
    const annotated = parseAnnotatedLines(text, isLiteral)
    if (annotated.length) return annotated.map(repairQuestionStructure)
  }

  const blocks = splitNumberedBlocks(text)
  const parsed = blocks.length > 0 ? blocks.map((block, i) => parseBlock(block, i, isLiteral)) : parseUnnumbered(text, isLiteral)

  return parsed.map((question, index) => repairQuestionStructure({
    ...question,
    id: question.id || createId(index),
  }))
}

function normalizeSource(text: string): string {
  return text
    .replace(/\u00A0/g, ' ')
    .replace(/(?<=\S)[ \t]$/gm, '')
    .trim()
}

function splitNumberedBlocks(text: string): Block[] {
  const lines = text.split('\n')
  const blocks: Block[] = []
  let current: Block | null = null

  let nestedParts = false
  for (const line of lines) {
    // Keep legacy banks numbered entirely with (1) or ①, but allow those labels inside a regular question.
    if (current && /^\s*(?:[（(]1[）)]|①)/.test(line) && /^\s*(?:#{1,6}\s*)?(?:\d+|[一二三四五六七八九十]+[、.])/.test(current.raw)) {
      nestedParts = true
    }
    const numbered = nestedParts && /^\s*(?:[（(]\d+[）)]|[①-⑳])/.test(line) ? null : line.match(NUMBERED_PATTERN)
    if (numbered) {
      if (current) blocks.push(current)
      nestedParts = false
      current = {
        title: specializedPromptType(numbered[1]) ? numbered[1] : cleanMarkdown(numbered[1]),
        body: [],
        raw: line,
      }
      continue
    }

    if (current) {
      current.body.push(line)
      current.raw += `\n${line}`
    }
  }

  if (current) blocks.push(current)
  return blocks
}

function parseBlock(block: Block, index: number, isLiteral: FenceCheck): ParsedQuestion {
  const answerLineIndex = block.body.findIndex(line => ANSWER_PATTERN.test(line))
  const marked = answerLineIndex >= 0
  const { prompt: contentBeforeAnswer, answer, explanation } = readMarkedParts(block.body, answerLineIndex, false)
  const prose = contentBeforeAnswer.filter(line => line.trim() && !isLiteral(line))
  const options = parseOptions(prose)
  const specialty = options.length < 2 && specializedPromptType(block.title)
  const candidate = marked || specialty ? answer : stripOptionLines(prose).join('\n').trim()
  const type = inferType(block.title, options, candidate)
  // A single prose line can be a legacy unlabelled key. Structured input belongs to the prompt.
  const continuation = contentBeforeAnswer.some(isLiteral) || prose.length > 1 ||
    /[:：]$/.test(block.title) || /^\s*(?:[（(]\d+[）)]|[①-⑳]|已知|假设|条件[:：]|给定|设有)/.test(prose[0] ?? '')
  const keepBody = specialty || (type === 'short' && (marked || continuation))
  const inferredAnswer = keepBody && !marked ? '' : candidate
  const warnings = createWarnings(type, options, inferredAnswer)
  const title = specialty ? block.title : cleanQuestionStem(block.title, type)

  return {
    id: createId(index),
    type,
    stem: [title, ...(keepBody ? contentBeforeAnswer : contentBeforeAnswer.filter(isLiteral))].join('\n').trim(),
    options: type === 'short' ? [] : options,
    answer: specialty || (marked && type === 'short') ? inferredAnswer : cleanAnswer(inferredAnswer),
    ...(explanation ? { explanation } : {}),
    raw: block.raw.trim(),
    confidence: confidenceFor(type, options, inferredAnswer, marked),
    warnings,
    enabled: true,
  }
}

function parseUnnumbered(text: string, isLiteral: FenceCheck): ParsedQuestion[] {
  const lines = text.split('\n')

  const questions: ParsedQuestion[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index].trim()
    if (BLANK_PATTERN.test(line)) {
      let next = index + 1
      while (next < lines.length && !lines[next].trim()) next++
      if (lines[next] && !isLiteral(lines[next])) {
        const answer = lines[next].trim()
        questions.push(makeQuestion(questions.length, 'blank', line, [], answer, [line, answer]))
        index = next + 1
        continue
      }
    }

    if (isLikelyPrompt(line) || isMissingPrompt(line)) {
      const body: string[] = []
      let cursor = index + 1
      let marked = false
      while (cursor < lines.length) {
        const item = lines[cursor].trim()
        if (ANSWER_PATTERN.test(item)) marked = true
        else if ((!marked && isMissingPrompt(item)) || BLANK_PATTERN.test(item) ||
          (marked ? /[？?]$/.test(item) : isLikelyPrompt(item))) break
        body.push(lines[cursor++])
      }

      questions.push(parseBlock({ title: line, body, raw: [line, ...body].join('\n') }, questions.length, isLiteral))
      index = cursor
      continue
    }

    index += 1
  }

  return questions
}

function makeQuestion(
  index: number,
  type: QuestionType,
  stem: string,
  options: QuestionOption[],
  answer: string,
  raw: string[],
): ParsedQuestion {
  const warnings = createWarnings(type, options, answer)

  return {
    id: createId(index),
    type,
    stem: cleanQuestionStem(stem, type),
    options,
    answer: cleanAnswer(answer),
    raw: raw.join('\n').trim(),
    confidence: confidenceFor(type, options, answer, Boolean(answer)),
    warnings,
    enabled: true,
  }
}

function parseOptions(lines: string[]): QuestionOption[] {
  const compact = letteredOptions(lines, true)
  if (compact.length >= 2) {
    return splitGluedChoiceOptions(compact
      .map(({ label, text }) => ({ label, text: cleanMarkdown(text).trim() }))
      .filter((option) => option.text.length > 0))
  }

  return splitGluedChoiceOptions(lines
    .map((line) => line.match(OPTION_PREFIX_PATTERN))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({
      label: match[1].normalize('NFKC').toUpperCase(),
      text: cleanMarkdown(match[2]).trim(),
    })))
}

function stripOptionLines(lines: string[]): string[] {
  return lines.filter((line) => !OPTION_PREFIX_PATTERN.test(line))
}

function inferType(stem: string, options: QuestionOption[], answer: string): QuestionType {
  const compactAnswer = normalizeAnswerToken(answer)
  if (options.length >= 2) return 'choice'
  if (TRUE_FALSE_PATTERN.test(compactAnswer)) return 'true_false'
  if (BLANK_PATTERN.test(stem)) return 'blank'
  return specializedPromptType(stem) ?? 'short'
}

function createWarnings(type: QuestionType, options: QuestionOption[], answer: string): string[] {
  const warnings: string[] = []

  if (!answer.trim()) warnings.push('未识别到标准答案')
  if (type === 'choice' && options.length < 2) warnings.push('选择题选项少于 2 个')
  if (type === 'blank' && !BLANK_PATTERN.test(answer) && splitAnswer(answer).length === 0) {
    warnings.push('填空答案可能需要手动拆分')
  }

  return warnings
}

function confidenceFor(
  type: QuestionType,
  options: QuestionOption[],
  answer: string,
  hasAnswerMarker: boolean,
): number {
  let score = 0.52
  if (hasAnswerMarker) score += 0.22
  if (answer.trim()) score += 0.14
  if (type === 'choice' && options.length >= 4) score += 0.12
  if (type === 'true_false') score += 0.1
  if (type === 'blank') score += 0.06
  return Math.min(0.98, Number(score.toFixed(2)))
}

function isLikelyPrompt(line: string): boolean {
  if (line.length > 90) return false
  if (/[？?]/.test(line)) return true
  return QUESTION_HINTS.some((hint) => line.includes(hint)) && /[。:：]?$/.test(line)
}

function cleanQuestionStem(text: string, type?: QuestionType): string {
  const cleaned = cleanMarkdown(text)
  if (type === 'blank') {
    const normalized = normalizeBlankStem(cleaned)
    return normalized.replace(/[ \t]+/g, ' ').trim()
  }
  return cleaned.replace(/[ \t]+/g, ' ').trim()
}

function cleanAnswer(text: string): string {
  return cleanMarkdown(text)
    .replace(/^答案\s*[:：]\s*/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function cleanMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
}

function normalizeAnswerToken(answer: string): string {
  return answer.replace(/\s+/g, '').replace(/答案[:：]/, '').trim()
}

function splitAnswer(answer: string): string[] {
  return answer.split(/[、,，;；\s]+/).filter(Boolean)
}

function createId(index: number): string {
  return `q_${Date.now().toString(36)}_${index.toString(36)}`
}
