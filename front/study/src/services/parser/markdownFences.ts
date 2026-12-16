type FencedBlock = { start: number; end: number; code: string; language: string }

/** Offsets refer to the unmodified source. A shorter fence or a different marker is literal code. */
export function fencedBlocks(text: string): FencedBlock[] {
  if (!/`{3}|~{3}/.test(text)) return []
  const blocks: FencedBlock[] = []
  let open: { start: number; content: number; marker: string; language: string } | undefined
  for (const line of text.matchAll(/([^\r\n]*)(\r\n?|\n|$)/g)) {
    const value = line[1]
    if (!open) {
      const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(value)
      if (!match || (match[1][0] === '`' && match[2].includes('`'))) continue
      open = { start: line.index, content: line.index + line[0].length, marker: match[1], language: match[2].trim().split(/\s+/, 1)[0] }
    } else {
      const trimmed = value.trim()
      if (!trimmed.startsWith(open.marker) || !/^(`+|~+)$/.test(trimmed)) continue
      const code = text.slice(open.content, line.index).replace(/(?:\r\n?|\n)$/, '')
      blocks.push({ start: open.start, end: line.index + value.length, language: open.language, code })
      open = undefined
    }
  }
  if (open) blocks.push({ start: open.start, end: text.length, language: open.language, code: text.slice(open.content) })
  return blocks
}

export function withoutFencedCode(text: string): string {
  const blocks = fencedBlocks(text)
  if (!blocks.length) return text
  let start = 0
  const parts: string[] = []
  for (const block of blocks) {
    parts.push(text.slice(start, block.start))
    start = block.end
  }
  return parts.join('') + text.slice(start)
}

/** Each literal occupies one opaque line until question parsing and normalization finish. */
export function protectFences(source: string) {
  const blocks = fencedBlocks(source)
  if (!blocks.length) return { text: source, restore: (value: string) => value, isFence: () => false, hasFences: false }
  const literals = new Map<string, string>()
  const tokens = /\uE000\d+\uE001/g
  const reserved = new Set(source.match(tokens))
  let id = 0
  let start = 0
  const parts: string[] = []
  for (const block of blocks) {
    let token: string
    do {
      token = '\uE000' + id++ + '\uE001'
    } while (reserved.has(token))
    literals.set(token, source.slice(block.start, block.end))
    parts.push(source.slice(start, block.start), token)
    start = block.end
  }
  parts.push(source.slice(start))
  const restore = (value: string) => value.replace(tokens, token => literals.get(token) ?? token)
  const isFence = (line: string) => literals.has(line)
  return { text: parts.join(''), restore, isFence, hasFences: true }
}
