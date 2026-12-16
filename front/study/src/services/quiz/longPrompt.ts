const WIDE = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60]/u
const MATH_LINE = /(?:\$\$?|\\\(|\\\[)/
const MULTILINE_MATH = [
  /\$\$[\s\S]*\n[\s\S]*?\$\$/,
  /\\\[[\s\S]*\n[\s\S]*?\\\]/,
  /\\begin\{(?:align|aligned|gather|gathered|equation|array|cases|matrix|pmatrix|bmatrix)\*?\}[\s\S]*\n[\s\S]*?\\end\{/,
]
const QUESTION_MARKERS = [
  /[（(]\s*(\d{1,2}|[a-zA-Z]|[ivxIVX]{1,4})\s*[）)]/g,
  /[①-⑳]/g,
  /^\s*(\d{1,2})[.、．)）]\s+/gm,
  /^\s*([一二三四五六七八九十]{1,3})[、.．]\s*/gm,
]

const VISUAL_LONG = 200
const VISUAL_QUESTIONS = 120
const VISUAL_SHORT = 80
const MIN_LINES = 7

function normalize(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim()
}

function countQuestionMarkers(content: string): number {
  const markers = new Set<string>()
  for (const pattern of QUESTION_MARKERS) {
    for (const match of content.matchAll(pattern)) {
      markers.add((match[1] ?? match[0]).toLowerCase())
    }
  }
  return markers.size
}

function hasMultilineMath(content: string, lines: string[]): boolean {
  if (MULTILINE_MATH.some((pattern) => pattern.test(content))) return true
  return lines.filter((line) => line.trim().length > 0 && MATH_LINE.test(line)).length >= 2
}

function hasTable(content: string, lines: string[]): boolean {
  if (/<table[\s>][\s\S]*?<\/table>/i.test(content)) return true
  const pipeLines = lines.filter((line) => line.includes('|'))
  if (pipeLines.length >= 2 && pipeLines.some((line) => /^\s*\|?\s*:?-{3,}/.test(line))) return true
  return lines.filter((line) => line.trim().length > 0 && line.includes('\t')).length >= 2
}

export function isLongPrompt(stem: string, material?: string): boolean {
  const content = normalize(`${stem ?? ''}\n${material ?? ''}`)
  if (!content) return false

  const lines = content.split('\n')
  if (lines.filter((line) => line.trim().length > 0).length >= MIN_LINES) return true

  // Separators, punctuation and digit sequences also occupy space on the page.
  let visualLength = 0
  for (const char of content.replace(/\s+/g, ' ')) {
    visualLength += WIDE.test(char) ? 1 : .5
    if (visualLength >= VISUAL_LONG) return true
  }
  if (visualLength < VISUAL_SHORT) return false
  if (visualLength >= VISUAL_QUESTIONS && countQuestionMarkers(content) >= 2) return true
  return hasMultilineMath(content, lines) || hasTable(content, lines)
}
