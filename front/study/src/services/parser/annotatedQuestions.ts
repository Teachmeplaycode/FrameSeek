import { maskQuotedLiterals } from './quotedLiterals'
import { withoutFencedCode, protectFences } from './markdownFences'
import { namedBlankKey, readNamedBlankKeys } from '../questions/blankAnswers'
import type { ParsedQuestion, QuestionType, ReadingWritingQuestionType } from '../../types'
import { countBlankSlots, hasCompleteChoiceOptions, isReadingWritingQuestionType, normalizeBlankStem, splitBlankAnswerGroups, splitGluedChoiceOptions } from '../questions/questionTypes'

export const annotatedAnswerMarker = /^\s*(?:参考答案|正确答案|标准答案|答案|回答|答|解|(?:reference\s+)?answer|solution)\s*[:：;；，]\s*(.*)$/i
const sectionMarker = /^\s*(?:#{1,6}\s*)?(?:[一二三四五六七八九十]+[、.．）)]\s*)?(单项选择|多项选择|单选|多选|选择|填空|判断|是非|简答|问答|编程|计算|论述|应用|分析|设计|综合应用|综合|案例分析|案例|名词解释|辨析|改错|操作|实验)题\s*(?:[（(][^\n）)]*[）)])?\s*[:：]?\s*$/
export const annotatedChapterHeading = /^\s*(?:#{1,6}\s*)?(?:第[一二三四五六七八九十百\d]+章(?:\s|[、：:]|$)|chapter\s+\d+\b)/i
const numberedMarker = /^\s*(?:#{1,6}\s*)?(\d+)\s*(?:[.．:：](?!\d)|[、)）])\s*(.+)$/
const typeMap: Record<string, QuestionType> = {
  单项选择: 'choice', 多项选择: 'choice', 单选: 'choice', 多选: 'choice', 选择: 'choice', 填空: 'blank', 判断: 'true_false', 是非: 'true_false',
  简答: 'short', 问答: 'short', 编程: 'code', 计算: 'calculation', 论述: 'short', 应用: 'short',
  分析: 'short', 设计: 'short', 综合: 'short', 综合应用: 'short', 案例分析: 'short', 案例: 'short',
  名词解释: 'short', 辨析: 'short', 改错: 'short', 操作: 'short', 实验: 'short',
}
const CUSTOM_OPEN_SECTIONS = new Set(['应用题', '分析题', '设计题', '综合题', '综合应用题', '案例分析题', '案例题', '名词解释题', '辨析题', '改错题', '操作题', '实验题'])
const BOOLEAN_ANSWER_PREFIX = /^(?:[√×对错]|正确|错误|true\b|false\b)/i
const MULTI_PART_PROMPT = /(?:^|\n)\s*(?:[（(]\s*[1-9]\s*[）)]|[①②③④⑤])/
const OPEN_ENDED_PROMPT_CUE = /(?:分析|设计|简述|试述|论述|说明|绘制|画出|推导|构造|编写|比较.*异同)/
const specializedSectionMarker = /^\s*(?:#{1,6}\s*)?(?:(?:[一二三四五六七八九十]+|\d+)[、.．)]\s*)?(?:(?:高数|高等数学|数学)\s*)?(计算|运算|作图|绘图|画图|证明)题\s*(?:[（(][^\n）)]*[）)])?\s*[:：]?\s*$/
const specializedAnalysisMarker = /^\s*(?:参考解析|解析|解题思路|评分标准|评分要点|评分细则|explanation)\s*[:：]\s*(.*)$/i
const languageSectionMarker = /^\s*(?:#{1,6}\s*)?(?:(?:[一二三四五六七八九十]+|\d+)[、.．)]\s*)?(?:(?:Part|Section)\s+[A-Z\d]+[.：:\s]+)?(?:英语\s*|English\s+)?(词汇拼写|词汇题?|阅读理解题?|阅读题|完形填空题?|英汉互译|翻译题?|写作题?|作文|Vocabulary|Reading(?:\s+Comprehension)?|Cloze(?:\s+Test)?|Translation|Writing)\s*(?:[（(][^\n）)]*[）)])?\s*[:：]?\s*$/i
const passageMarker = /^\s*(?:passage|text)\s+(?:\d+|[IVX]+|[A-Z])\s*[:：.]?\s*$/i
const labels: Record<QuestionType, string> = {
  choice: '选择题', true_false: '判断题', blank: '填空题', short: '简答题', code: '编程题', cloze: '挖空题',
  calculation: '计算题', drawing: '作图题', proof: '证明题',
  reading: '阅读理解', writing: '写作', passage_cloze: '完形填空', translation: '翻译', vocabulary: '词汇',
}

type Block = { lines: string[]; hint?: QuestionType; sourceSection?: string; passage: string; number: number }

function languageSectionType(line: string): ReadingWritingQuestionType | undefined {
  const heading = line.match(languageSectionMarker)?.[1].toLowerCase()
  if (!heading) return undefined
  if (/^(词汇|vocabulary)/.test(heading)) return 'vocabulary'
  if (/^(完形|cloze)/.test(heading)) return 'passage_cloze'
  if (/^(阅读|reading)/.test(heading)) return 'reading'
  if (/^(翻译|英汉互译|translation)/.test(heading)) return 'translation'
  return 'writing'
}

function specializedSectionType(line: string): QuestionType | undefined {
  const heading = line.match(specializedSectionMarker)?.[1]
  if (!heading) return undefined
  if (heading === '证明') return 'proof'
  return heading === '计算' || heading === '运算' ? 'calculation' : 'drawing'
}

export function annotatedQuestionSection(line: string) {
  const section = line.match(sectionMarker)?.[1]
  if (section) return { label: `${section}题`, type: typeMap[section] }
  const type = languageSectionType(line) ?? specializedSectionType(line)
  return type ? { label: labels[type], type } : undefined
}

export function specializedPromptType(line: string): QuestionType | undefined {
  const prompt = (line.match(numberedMarker)?.[2] ?? line).trim().replace(/^请\s*/, '')
  if (/^(?:作图|绘图|画图|画出|绘制|绘出)/.test(prompt)) return 'drawing'
  if (/^(?:证明|求证|试证|证[:：])/.test(prompt)) return 'proof'
  if (/^(?:计算(?!机)|求解|求出|求(?=函数|导数|极限|积分|下列|最大|最小|和|值|面积|体积|[:：\s]))/.test(prompt)) return 'calculation'
}

function isSpecializedType(type: QuestionType | undefined): boolean {
  return type === 'calculation' || type === 'drawing' || type === 'proof'
}

export function hasAnnotatedSections(text: string): boolean {
  return withoutFencedCode(text).split('\n').some((line) => annotatedQuestionSection(line))
}

export type FenceCheck = (line: string) => boolean

// A table can contain option labels, question numbers and even answer markers.
// Keep it opaque through splitting, type inference and rich-text normalization.
function protectTables(text: string) {
  const tables = new Map<string, string>()
  const lines = text.split('\n')
  const output: string[] = []
  const separator = /^(?=.*\|)\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
  const tokens = /\uE002\d+\uE003/g
  const reserved = new Set(text.match(tokens))
  let id = 0
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('|') || !separator.test(lines[i + 1] ?? '')) {
      output.push(lines[i])
      continue
    }
    const header = lines[i].match(annotatedAnswerMarker)?.[1] ?? lines[i].match(specializedAnalysisMarker)?.[1] ?? lines[i]
    const prefix = lines[i].slice(0, lines[i].length - header.length)
    const outerPipe = header.trimStart().startsWith('|')
    let end = i + 2
    while (end < lines.length && lines[end].includes('|')) {
      const label = annotatedAnswerMarker.test(lines[end]) || specializedAnalysisMarker.test(lines[end])
      if (label && (outerPipe || separator.test(lines[end + 1] ?? ''))) break
      end++
    }
    let token: string
    do {
      token = '\uE002' + id++ + '\uE003'
    } while (reserved.has(token))
    tables.set(token, [header, ...lines.slice(i + 1, end)].join('\n'))
    output.push(prefix + token)
    i = end - 1
  }
  return {
    text: output.join('\n'),
    isTable: (line: string) => tables.has(line),
    restore: (value: string) => value.replace(tokens, token => tables.get(token) ?? token),
  }
}

export function isMissingPrompt(stem: string): boolean {
  const text = stem.normalize('NFKC').replace(/[\s()【】\[\]*。.,、/:]/g, '')
  return /^(?:原题|题干|题目)?(?:(?:缺失(?:乱码)?|缺漏|乱码|无法识别)(?:省?略)?|省?略|\uFFFD+)$/.test(text)
}

export function parseWithFences(input: string, parse: (text: string, isLiteral: FenceCheck) => ParsedQuestion[]): ParsedQuestion[] {
  const source = protectFences(input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
  const tables = source.text.includes('|') ? protectTables(source.text) : undefined
  const questions = parse(tables?.text ?? source.text, line => source.isFence(line) || Boolean(tables?.isTable(line)))
  const restore = (value: string) => source.restore(tables?.restore(value) ?? value)
  return questions.map(question => {
    if (isMissingPrompt(question.stem)) {
      question.answerNeedsReview = true
      question.warnings.unshift('题干缺失、乱码或仅有占位符，请核对原题。')
    }
    if (!source.hasFences && !tables) return question
    return {
      ...question, stem: restore(question.stem), answer: restore(question.answer), raw: restore(question.raw),
      ...(question.explanation && { explanation: restore(question.explanation) }),
      ...(question.passage && { passage: restore(question.passage) }),
      ...(question.blankAnswers && { blankAnswers: question.blankAnswers.map(group => group.map(restore)) }),
      options: question.options.map(option => ({ ...option, text: restore(option.text) })),
    }
  })
}

export function parseAnnotatedQuestions(text: string): ParsedQuestion[] {
  return parseWithFences(text, parseAnnotatedLines)
}

/** A wrapped numbered key must continue the exact slot order printed in the prompt. */
function continuesBlankKey(block: Block, lines: string[], at: number) {
  const line = lines[at]
  if (!/^\s*[②-⑳]\s*\S/.test(line) || /_{2,}|＿{2,}|[（(]\s*[）)]/.test(line)) return false
  let following = at + 1
  while (following < lines.length && !lines[following].trim()) following++
  if (annotatedAnswerMarker.test(lines[following] ?? '')) return false

  const marker = block.lines.findIndex(item => annotatedAnswerMarker.test(item))
  if (marker <= 0) return false
  const slots = block.lines.slice(0, marker).join('\n').match(/[①-⑳]/g) ?? []
  if (slots.length < 2 || !slots.every((label, i) => label.charCodeAt(0) === '①'.charCodeAt(0) + i)) return false
  const key = [block.lines[marker].match(annotatedAnswerMarker)?.[1], ...block.lines.slice(marker + 1), line].join('\n').trim()
  const keys = key.match(/[①-⑳]/g) ?? []
  return key.startsWith('①') && keys.length <= slots.length && keys.every((label, i) => slots[i] === label) &&
    key.split(/[①-⑳]/).slice(1).every(part => part.trim())
}

export function parseAnnotatedLines(text: string, isLiteral: FenceCheck): ParsedQuestion[] {
  const blocks: Block[] = []
  let current: Block | undefined
  let hint: QuestionType | undefined
  let sourceSection: string | undefined
  let passage: string[] = []
  let number = 0
  let answerState: 'none' | 'bare' | 'present' = 'none'

  const lines = text.split('\n')
  for (const [at, line] of lines.entries()) {
    const section = annotatedQuestionSection(line)
    if (section || annotatedChapterHeading.test(line)) {
      if (current) blocks.push(current)
      current = undefined
      hint = section?.type
      sourceSection = section?.label
      passage = []
      number = 0
      answerState = 'none'
      continue
    }
    const sharedPassage = hint === 'reading' || hint === 'passage_cloze'
    if (sharedPassage && passageMarker.test(line)) {
      if (current) blocks.push(current)
      current = undefined
      passage = [line]
      answerState = 'none'
      continue
    }
    if (!line.trim() || isLiteral(line)) {
      if (current) current.lines.push(line)
      else if (passage.length) passage.push(line)
      continue
    }
    const numberedMatch = line.match(numberedMarker)
    const answerMarker = line.match(annotatedAnswerMarker)
    const numbered = Boolean(numberedMatch) || /^\s*编程题[一二三四五六七八九十\d]+/.test(line)
    if (sharedPassage && !current && !numbered) {
      if (answerMarker && passage.length) {
        current = { lines: passage, hint, sourceSection, passage: '', number: ++number }
        passage = []
      } else {
        passage.push(line)
        continue
      }
    }
    const detachedChoiceKey = hint === 'choice' && answerState === 'bare'
      && /^(?:[A-HＡ-Ｈ](?:[\s、,，]*[A-HＡ-Ｈ])*|[（(][1-8][）)](?:[\s、,，]*[（(][1-8][）)])*)$/i.test(line.trim())
    const nextUnnumbered = answerState !== 'none' && ['choice', 'blank', 'true_false'].includes(hint ?? '')
      && !answerMarker && !detachedChoiceKey && !specializedAnalysisMarker.test(line)
      && !(hint === 'blank' && namedBlankKey.test(line))
      && !(hint === 'blank' && current && answerState === 'present' && continuesBlankKey(current, lines, at))
    if (numbered || nextUnnumbered || (!current && hint)) {
      if (current) blocks.push(current)
      number = numberedMatch ? Number(numberedMatch[1]) : number + 1
      current = { lines: [], hint, sourceSection, passage: passage.join('\n').trim(), number }
      answerState = 'none'
    }
    if (!current) continue
    current.lines.push(line)
    if (answerMarker) answerState = answerMarker[1].trim() ? 'present' : 'bare'
    else if (detachedChoiceKey) answerState = 'present'
  }
  if (current) blocks.push(current)
  const hasUnsectionedKey = blocks.some(block => !block.hint && block.lines.some(line => annotatedAnswerMarker.test(line)))
  return blocks.filter((block) => isReadingWritingQuestionType(block.hint) || isSpecializedType(block.hint)
    || (!block.hint && specializedPromptType(block.lines[0] ?? ''))
    || block.lines.some((line) => annotatedAnswerMarker.test(line))
    || ((block.sourceSection || hasUnsectionedKey) && numberedMarker.test(block.lines[0] ?? ''))
    || isMissingPrompt(block.lines[0].match(numberedMarker)?.[2] ?? block.lines[0])
    || ((!block.hint || block.hint === 'short') && (block.lines.some(isLiteral)
      || MULTI_PART_PROMPT.test(block.lines.slice(1).join('\n'))))
    || hasNumberedChoiceOptions(block)).map((block, index) => parseBlock(block, index, isLiteral))
}

export function letteredOptions(lines: string[], allowLowercase = false) {
  const text = lines.join('\n')
  const pattern = allowLowercase
    ? /(?<![A-Za-zＡ-Ｚａ-ｚ])([A-Ha-hＡ-Ｈａ-ｈ])\s*[.．、]/g
    : /(?<![A-Za-zＡ-Ｚａ-ｚ])([A-HＡ-Ｈ])\s*[.．、]/g
  const labels = [...maskQuotedLiterals(text).matchAll(pattern)]
  return labels.map((match, index) => ({
    label: match[1].normalize('NFKC').toUpperCase(),
    text: text.slice(match.index + match[0].length, labels[index + 1]?.index).trim(),
  }))
}

function parseOptions(lines: string[]) {
  return splitGluedChoiceOptions(letteredOptions(lines))
}

/** The old parser treated option references after an unrecognised export key as more choices. */
export function wouldDropUnsectionedChoice(q: ParsedQuestion) {
  return q.type === 'choice' && (q.sourceSection === '单选题' || q.sourceSection === '多选题') &&
    !hasCompleteChoiceOptions(parseOptions(q.raw.split('\n').slice(1)))
}

const numericOptionPrefix = /^\s*[（(][1-8][）)]/

function parseNumericOptions(lines: string[]) {
  if (!numericOptionPrefix.test(lines[0] ?? '')) return []
  const rows = [...lines.join('\n').matchAll(/(?:^|\s)[（(]([1-8])[）)]\s*([\s\S]*?)(?=\s+[（(][1-8][）)]|$)/g)]
  if (rows.length < 2 || rows.some((row, index) => Number(row[1]) !== index + 1 || !row[2].trim())) return []
  return rows.map((row, index) => ({ label: 'ABCDEFGH'[index], text: row[2].trim() }))
}

function hasNumberedChoiceOptions(block: Block): boolean {
  if ((block.hint && block.hint !== 'choice') || !numberedMarker.test(block.lines[0] ?? '')) return false
  return hasCompleteChoiceOptions(parseOptions(block.lines.slice(1)))
}

const numericGrade = String.raw`[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]`
const gradedNumber = String.raw`[+-]?\d+(?:\.\d+)?\s*` + numericGrade
const gradedNumberedLine = new RegExp(String.raw`^\s*[（(](\d+)[）)]\s*` + gradedNumber
  + `(?:\\s*[、,，;；]\\s*${gradedNumber})*\\s*$`)

/** Detect a scored numeric answer list only when it matches all scored parts of the prompt. */
function implicitNumericAnswerIndex(block: Block): number {
  if (block.sourceSection !== '应用题') return -1
  const numberedAnswers = block.lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line)
  const first = numberedAnswers.findIndex(({ line }) => gradedNumberedLine.exec(line)?.[1] === '1')
  if (first <= 0) return -1
  const answers = numberedAnswers.slice(first)
  if (answers.length < 2 || answers.some(({ line }, index) => Number(gradedNumberedLine.exec(line)?.[1]) !== index + 1)) {
    return -1
  }
  const prompt = numberedAnswers.slice(0, first).map(({ line }) => line).join('\n')
  const questionMarks = [...prompt.matchAll(new RegExp(`[？?]\\s*${numericGrade}`, 'g'))].map((match) => match[1])
  const answerMarks = answers.flatMap(({ line }) => [...line.matchAll(new RegExp(numericGrade, 'g'))].map((match) => match[1]))
  return questionMarks.length === answerMarks.length && questionMarks.every((mark, index) => mark === answerMarks[index])
    ? answers[0].index : -1
}

/** A bare answer label starts an empty key, never an implicit answer from the prompt. */
export function readMarkedParts(lines: string[], markerIndex: number, specialized: boolean) {
  const analysisIndex = lines.findIndex((line, i) =>
    (specialized || (markerIndex >= 0 && i > markerIndex)) && specializedAnalysisMarker.test(line))
  function read(start: number, end: number, label: RegExp) {
    if (start < 0) return ''
    return [lines[start].replace(label, '$1'), ...lines.slice(start + 1, end > start ? end : undefined)].join('\n').trim()
  }
  return {
    prompt: lines.slice(0, Math.min(markerIndex < 0 ? lines.length : markerIndex, analysisIndex < 0 ? lines.length : analysisIndex)),
    answer: read(markerIndex, analysisIndex, annotatedAnswerMarker),
    explanation: read(analysisIndex, markerIndex, specializedAnalysisMarker),
  }
}

function parseBlock(block: Block, index: number, isLiteral: FenceCheck): ParsedQuestion {
  const markerIndex = block.lines.findIndex((line) => annotatedAnswerMarker.test(line))
  const implicitAnswerIndex = markerIndex < 0 ? implicitNumericAnswerIndex(block) : -1
  const inferredType = implicitAnswerIndex >= 0 ? 'calculation' : specializedPromptType(block.lines[0] ?? '')
  const typeHint = block.sourceSection && CUSTOM_OPEN_SECTIONS.has(block.sourceSection) ? inferredType ?? 'short' : block.hint
  const specialized = isSpecializedType(typeHint ?? inferredType)
  const parts = readMarkedParts(block.lines, markerIndex, specialized)
  const before = implicitAnswerIndex >= 0 ? parts.prompt.slice(0, implicitAnswerIndex) : parts.prompt
  const firstLine = before.shift() ?? ''
  const firstRaw = firstLine.match(numberedMarker)?.[2] ?? firstLine
  const first = firstRaw.replace(/^\s+/, '').replace(/(?<=\S)[ \t]$/, '')
  const optionLines = before.filter(line => line.trim() && !isLiteral(line))
  const letteredOptions = parseOptions(optionLines)
  const numericOptions = typeHint === 'choice' && !letteredOptions.length ? parseNumericOptions(optionLines) : []
  const detectedOptions = numericOptions.length ? numericOptions : letteredOptions
  const rawAnswer = implicitAnswerIndex >= 0
    ? block.lines.slice(implicitAnswerIndex).filter((line) => line.trim()).map((line) => line.trim()).join('\n')
    : parts.answer
  let type: QuestionType = typeHint ?? (detectedOptions.length >= 2 ? 'choice' : /^[√×]/.test(rawAnswer) ? 'true_false' : /_{2,}/.test(first) ? 'blank' : inferredType ?? 'short')
  let suggestedType: QuestionType | undefined
  const adjudicationWarnings: string[] = []
  let adjudicatedReview = false
  if (type === 'true_false') {
    const trimmedAnswer = rawAnswer.trim()
    const promptBody = [first, ...before].join('\n')
    const hasBooleanKey = BOOLEAN_ANSWER_PREFIX.test(trimmedAnswer)
    if (trimmedAnswer && !hasBooleanKey && (trimmedAnswer.length > 16 || /\n/.test(trimmedAnswer) || MULTI_PART_PROMPT.test(promptBody))) {
      type = inferredType ?? 'short'
      adjudicatedReview = true
      adjudicationWarnings.push('原分节为判断题，但答案非对/错格式，已按简答题保留，请核对题型')
    } else if (!trimmedAnswer && (MULTI_PART_PROMPT.test(promptBody) || OPEN_ENDED_PROMPT_CUE.test(first))) {
      suggestedType = inferredType ?? 'short'
      adjudicationWarnings.push('题干疑似需要文字或分步作答，请确认是否为判断题')
    }
  }
  const options = ['choice', 'reading', 'passage_cloze'].includes(type) ? detectedOptions : []
  const choice = type === 'choice' || ((type === 'reading' || type === 'passage_cloze') && options.length >= 2)
  let answer = rawAnswer
  let explanation = ''
  if (choice || type === 'true_false') {
    const token = rawAnswer.match(numericOptions.length
      ? /^([（(][1-8][）)](?:[\s、,，]+[（(][1-8][）)])*)/
      : choice ? /^([A-HＡ-Ｈ](?:[ \t　、,，]*[A-HＡ-Ｈ])*)(?![a-zＡ-Ｚａ-ｚ])/i : /^([√×对错])/)
    if (token) {
      const normalized = numericOptions.length
        ? [...token[1].matchAll(/[（(]([1-8])[）)]/g)].map((match) => numericOptions[Number(match[1]) - 1]?.label)
        : [token[1].normalize('NFKC').replace(/[\s、,，]/g, '').toUpperCase().replace('对', '√').replace('错', '×')]
      if (normalized.length && normalized.every(Boolean)) {
        answer = normalized.join('')
        explanation = rawAnswer.slice(token[0].length).trim().replace(specializedAnalysisMarker, '$1').replace(/^[（(]([\s\S]*)[）)]$/, '$1')
      }
    }
  } else if (type === 'blank') {
    const split = rawAnswer.search(/[\u3000\t]+[（(]| {2,}[（(]/)
    if (split >= 0) {
      answer = rawAnswer.slice(0, split).trim()
      explanation = rawAnswer.slice(split).trim().replace(/^[（(]([\s\S]*)[）)]$/, '$1')
    }
  }
  if (parts.explanation) explanation = [explanation, parts.explanation].filter(Boolean).join('\n')
  const optionPrefix = numericOptions.length ? numericOptionPrefix : /^\s*[A-HＡ-Ｈ]\s*[.．、]/
  const body = options.length ? before.filter(line => line.trim() && !optionPrefix.test(line))
    : type === 'blank' ? before.filter(line => line.trim()) : before
  const questionText = [first, ...body].join('\n').replace(/^\s+/, '')
  const rawStem = [block.passage, questionText].filter(Boolean).join('\n\n')
  const stem = type === 'blank' ? normalizeBlankStem(rawStem, answer) : rawStem.trim()
  const blankSlotCount = type === 'blank' ? countBlankSlots(stem) : 0
  const named = type === 'blank' ? readNamedBlankKeys(answer) : undefined
  // Preserve ambiguous markers for review. A single named key such as "甲、乙" cannot fill two blanks.
  if (named?.valid && (named.values.length !== 1 || !splitBlankAnswerGroups(named.values[0], blankSlotCount))) {
    answer = named.values.join('；')
  }
  const aliases = answer.match(/^(.+?)[（(]([^（）()]+)[）)]$/)
  const splitMulti = named?.groups ?? (type === 'blank' && answer.trim() ? splitBlankAnswerGroups(answer, blankSlotCount) : undefined)
  const blankAnswers = type === 'blank'
    ? !answer.trim()
      ? undefined
      : splitMulti && splitMulti.length >= 2
        ? splitMulti
        : [aliases ? [aliases[1].trim(), aliases[2].trim(), answer] : [answer]]
    : choice ? undefined : parseLanguageKeys(type, stem, answer)
  return {
    id: `q_${Date.now().toString(36)}_${index}`, type, ...(suggestedType ? { suggestedType } : {}), stem, options, answer, explanation, blankAnswers,
    sourceLabel: `${block.sourceSection && CUSTOM_OPEN_SECTIONS.has(block.sourceSection) ? block.sourceSection : labels[type]} ${block.number}`,
    ...(block.sourceSection ? { sourceSection: block.sourceSection } : {}),
    answerSource: answer ? 'source' : 'missing', raw: block.lines.join('\n'), confidence: answer ? (adjudicatedReview ? 0.65 : 0.95) : 0.5,
    ...((adjudicatedReview || (choice && markerIndex >= 0 && !answer.trim() && hasCompleteChoiceOptions(options))) ? { answerNeedsReview: true } : {}),
    warnings: [...adjudicationWarnings, ...(answer ? [] : ['未识别到标准答案'])], enabled: true,
  }
}

function parseLanguageKeys(type: QuestionType, stem: string, answer: string): string[][] | undefined {
  if (!answer || (type !== 'vocabulary' && type !== 'passage_cloze' && type !== 'translation')) return undefined
  const count = type === 'passage_cloze' ? Math.max(1, stem.match(/_{2,}/g)?.length ?? 0) : 1
  const groups = (count > 1 ? answer.split(/[；;]/) : [answer]).map((key) => key.split(/[|｜]/).map((word) => word.trim()).filter(Boolean))
  return groups.length === count && groups.every((group) => group.length) ? groups : undefined
}
