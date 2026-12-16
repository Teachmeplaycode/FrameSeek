import type { ParsedQuestion, QuestionOption, QuestionType } from '../../types'
import { inspectChoiceLabels, normalizeBlankStem, repairQuestionStructure, splitGluedChoiceOptions } from '../questions/questionTypes'
import { annotatedAnswerMarker, hasAnnotatedSections, parseAnnotatedLines, parseWithFences, specializedPromptType, type FenceCheck } from './annotatedQuestions'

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

function parseSource(input: string, isFence: FenceCheck): ParsedQuestion[] {
  const text = normalizeSource(input)
  if (!text) return []
  if (text.split('\n').some((line) => annotatedAnswerMarker.test(line)) || hasAnnotatedSections(text)) {
    const annotated = parseAnnotatedLines(text, isFence)
    if (annotated.length) return annotated.map(repairQuestionStructure)
  }

  const blocks = splitNumberedBlocks(text)
  const parsed = blocks.length > 0 ? blocks.map((block, i) => parseBlock(block, i, isFence)) : parseUnnumbered(text, isFence)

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

  for (const line of lines) {
    const numbered = line.match(NUMBERED_PATTERN)
    if (numbered) {
      if (current) blocks.push(current)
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

function parseBlock(block: Block, index: number, isFence: FenceCheck): ParsedQuestion {
  const nonEmptyBody = block.body.map((line) => line.trim()).filter(Boolean)
  const answerLineIndex = nonEmptyBody.findIndex((line) => ANSWER_PATTERN.test(line))
  const answerFromMarker = answerLineIndex >= 0 ? nonEmptyBody[answerLineIndex].match(ANSWER_PATTERN)?.[1] ?? '' : ''
  const contentBeforeAnswer = answerLineIndex >= 0 ? nonEmptyBody.slice(0, answerLineIndex) : nonEmptyBody
  const prose = contentBeforeAnswer.filter(line => !isFence(line))
  const options = parseOptions(prose)
  const bodyWithoutOptions = stripOptionLines(prose)
  const specialty = options.length < 2 && specializedPromptType(block.title)
  const inferredAnswer = specialty && answerLineIndex < 0 ? '' : answerFromMarker || bodyWithoutOptions.join('\n').trim()
  const type = inferType(block.title, options, inferredAnswer)
  const warnings = createWarnings(type, options, inferredAnswer)

  return {
    id: createId(index),
    type,
    stem: specialty ? [block.title, ...contentBeforeAnswer].join('\n')
      : [cleanQuestionStem(block.title, type), ...contentBeforeAnswer.filter(isFence)].join('\n'),
    options,
    answer: specialty ? inferredAnswer : cleanAnswer(inferredAnswer),
    raw: block.raw.trim(),
    confidence: confidenceFor(type, options, inferredAnswer, answerLineIndex >= 0),
    warnings,
    enabled: true,
  }
}

function parseUnnumbered(text: string, isFence: FenceCheck): ParsedQuestion[] {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

  const questions: ParsedQuestion[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    if (BLANK_PATTERN.test(line) && lines[index + 1] && !isFence(lines[index + 1])) {
      const answer = lines[index + 1]
      questions.push(makeQuestion(questions.length, 'blank', line, [], answer, [line, answer]))
      index += 2
      continue
    }

    if (isLikelyPrompt(line)) {
      const body: string[] = []
      let cursor = index + 1

      while (cursor < lines.length && !isLikelyPrompt(lines[cursor]) && !BLANK_PATTERN.test(lines[cursor])) {
        body.push(lines[cursor])
        cursor += 1
      }

      const question = makeQuestion(questions.length, 'short', line, [], body.filter(item => !isFence(item)).join('\n'), [line, ...body])
      question.stem = [question.stem, ...body.filter(isFence)].join('\n')
      questions.push(question)
      index = Math.max(cursor, index + 1)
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
  const optionText = lines.join('\n')
  const compactMatches = Array.from(
    optionText.matchAll(/(?<![A-Za-zＡ-Ｚａ-ｚ])([A-Ha-hＡ-Ｈａ-ｈ])\s*[.．、]\s*([\s\S]*?)(?=(?<![A-Za-zＡ-Ｚａ-ｚ])[A-Ha-hＡ-Ｈａ-ｈ]\s*[.．、]|$)/g),
  )

  if (compactMatches.length >= 2) {
    return splitGluedChoiceOptions(compactMatches
      .map((match) => ({
        label: match[1].normalize('NFKC').toUpperCase(),
        text: cleanMarkdown(match[2]).trim(),
      }))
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
  return cleaned.replace(/\s+/g, ' ').trim()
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
