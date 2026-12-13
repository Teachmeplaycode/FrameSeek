import { splitMath } from '../../../../src/lib/math.js'

export interface MathPart {
  type: 'text' | 'math'
  text: string
  source: string
  start: number
  end: number
  display?: boolean
}

// Recognize a small set of unmarked textbook expressions. Long names and arbitrary prose
// stay literal; explicit TeX delimiters support the full mathematical grammar.
const variable = '[A-Za-zα-ωΑ-Ω]'
const number = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)'
const base = `(?:${number}${variable}?|${variable}(?:\\(${variable}\\))?)`
const power = '(?:[⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]+|[₀-₉]+|[\\^_]\\{?[+-]?\\d+\\}?)'
const operand = `${base}(?:${power})?`
const expression = `(?<![\\w.])(?:${operand}(?:[ \\t]*[=<>≤≥≠≈+×÷−*/-][ \\t]*${operand})+|${base}${power})(?![\\w])`
const inlineExpressions = new RegExp(expression, 'gu')
const protectedText = /(`+)[\s\S]*?(?:\1(?!`)|$)|https?:\/\/[^\s<>]+/gu
const latexCommand = /\\[A-Za-z]+/u

function plain(source: string, start: number): MathPart {
  return { type: 'text', text: source, source, start, end: start + source.length }
}

function formula(text: string, source: string, start: number, display = false): MathPart {
  return { type: 'math', text, source, start, end: start + source.length, display }
}

function rawFormula(line: string, mathOnly: boolean) {
  if (!line || /[`$]/u.test(line)) return false
  // Strip commands and their textual arguments for detection only. The original source
  // goes to KaTeX, including units such as \text{立方米} and named operators.
  const literals = line.replace(/\\(?:text|mathrm|operatorname)\{[^{}]*\}/g, '')
    .replace(/\\[A-Za-z]+/g, '').replace(/\b(?:sin|cos|tan|log|ln|lim|exp|pi|dx)\b/gi, '')
  if (/[\p{Script=Han}]|[a-z]{3,}/iu.test(literals)) return false
  if (latexCommand.test(line)) return true
  return mathOnly && /^[\da-zA-Zα-ωΑ-Ω⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉∫∑∞√≤≥≈≠×÷−+*/=<>()^_{}.,' \t-]+$/u.test(line)
}

function unmarkedParts(source: string, start: number, mathOnly: boolean): MathPart[] {
  if (!source.trim() || /\$|\\[()[\]]/u.test(source)) return [plain(source, start)]
  const parts: MathPart[] = []
  let pos = 0
  for (const line of source.split('\n')) {
    const formulaText = line.trim()
    if (rawFormula(formulaText, mathOnly)) {
      parts.push(formula(line, line, start + pos))
    } else {
      let cursor = 0
      for (const match of line.matchAll(inlineExpressions)) {
        if (match.index > cursor) parts.push(plain(line.slice(cursor, match.index), start + pos + cursor))
        parts.push(formula(match[0], match[0], start + pos + match.index))
        cursor = match.index + match[0].length
      }
      if (cursor < line.length) parts.push(plain(line.slice(cursor), start + pos + cursor))
    }
    pos += line.length
    if (pos < source.length) parts.push(plain('\n', start + pos++))
  }
  return parts
}

// Code spans, fenced code and URLs can contain mathematical punctuation literally.
function plainParts(source: string, start: number, mathOnly: boolean): MathPart[] {
  const parts: MathPart[] = []
  let cursor = 0
  for (const match of source.matchAll(protectedText)) {
    if (match.index > cursor) parts.push(...unmarkedParts(source.slice(cursor, match.index), start + cursor, mathOnly))
    parts.push(plain(match[0], start + match.index))
    cursor = match.index + match[0].length
  }
  if (cursor < source.length) parts.push(...unmarkedParts(source.slice(cursor), start + cursor, mathOnly))
  return parts
}

export function studyMathParts(value: string, mathOnly = false, infer = true): MathPart[] {
  const parts: MathPart[] = []
  let cursor = 0
  for (const part of splitMath(value)) {
    if (part.type === 'text') {
      if (infer) parts.push(...plainParts(part.text, cursor, mathOnly))
      else parts.push(plain(part.text, cursor))
      cursor += part.text.length
    } else {
      // Only the single-dollar delimiter uses one character; the other three use two.
      const width = !part.display && value[cursor] === '$' ? 1 : 2
      const end = cursor + part.text.length + 2 * width
      parts.push(formula(part.text, value.slice(cursor, end), cursor, part.display))
      cursor = end
    }
  }
  return parts
}

export function hasStudyMath(value: string | undefined | null, mathOnly = false, infer = true): boolean {
  if (!value || !value.trim()) return false
  return studyMathParts(value, mathOnly, infer).some((part) => part.type === 'math')
}
