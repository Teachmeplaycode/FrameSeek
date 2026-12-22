import { fencedBlocks } from '../parser/markdownFences'
import type { CalcLanguage } from './calculate'

// A human-readable reference keeps existing text-only exports useful. The image
// itself stays in the existing attachment slot, never in Markdown or prompts.
export const PHOTO_LINE = '（附作答图）'

export function photoOffset(text: string) {
  if (!text.includes(PHOTO_LINE)) return -1
  const code = fencedBlocks(text)
  for (const line of text.matchAll(/^（附作答图）$/gm)) {
    if (!code.some(block => block.start <= line.index && line.index < block.end)) return line.index
  }
  return -1
}

export function photoParts(text: string) {
  const index = photoOffset(text)
  return index < 0 ? [text, ''] as const : [
    text.slice(0, index).replace(/\n$/, ''), text.slice(index + PHOTO_LINE.length).replace(/^\n/, ''),
  ] as const
}

export function calculationLanguage(language: string): CalcLanguage | undefined {
  switch (language.toLowerCase()) {
    case 'python': case 'py': return 'python'
    case 'javascript': case 'js': return 'javascript'
    case 'cpp': case 'c++': return 'cpp'
  }
}

export function formatCalculation(source: string, lang: CalcLanguage) {
  // Trailing spaces and blank lines are part of an editable program.
  let size = 3
  for (const match of source.matchAll(/^[ \t]*(`{3,})[ \t]*$/gm)) size = Math.max(size, match[1]!.length + 1)
  const fence = '`'.repeat(size)
  return fence + lang + '\n' + source + '\n' + fence
}

export function editableCalculations(text: string) {
  return fencedBlocks(text).flatMap(block => {
    const lang = calculationLanguage(block.language)
    // Unclosed fences may still be prose in progress. Never consume their tails.
    if (!lang || block.code.length > 24_000 || !/\n[ \t]*(?:`{3,}|~{3,})[ \t]*$/.test(text.slice(block.start, block.end))) return []
    return [{ ...block, lang }]
  })
}

// Word counts include the source itself, never the fence or its language label.
// A blank calculation can be kept as a draft without counting as an answer.
function replaceCalculations(text: string, countOnly: boolean) {
  const blocks = editableCalculations(text)
  if (!blocks.length) return text
  const parts: string[] = []
  let offset = 0
  for (const block of blocks) {
    parts.push(text.slice(offset, block.start))
    if (countOnly) parts.push(block.code)
    else if (block.code.trim()) parts.push(text.slice(block.start, block.end))
    offset = block.end
  }
  parts.push(text.slice(offset))
  return parts.join('')
}

export function countableAnswer(text: string, hasPhoto: boolean) {
  return replaceCalculations(hasPhoto ? photoParts(text).join('\n') : text, true)
}

export function withoutEmptyCalculations(text: string) {
  return replaceCalculations(text, false)
}

// Keep blank cells editable in the live draft, but omit them from grading.
export function submittedAnswer(type: string, value: string | string[]) {
  if (!['short', 'proof', 'calculation', 'reading'].includes(type)) return value
  if (typeof value === 'string') return withoutEmptyCalculations(value)
  if (value[0] !== '' || value.length < 3) return value
  const text = withoutEmptyCalculations(value[1] ?? '')
  return text === value[1] ? value : ['', text, ...value.slice(2)]
}
