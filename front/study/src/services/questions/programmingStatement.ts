import type { ParsedQuestion } from '../../types'

export interface StatementPart { label?: string; text: string }

const SECTION = /^[ \t]*(输入格式|输出格式|输入说明|输出说明|输入描述|输出描述|数据范围|约束条件|约束|说明|提示|注意|备注)[ \t]*[：:][ \t]*/u
const SAMPLES = /(?:^|\n)[ \t]*(?:样例|示例|输入样例|样例输入)[ \t]*[\d一二三四五]*[ \t]*[：:]?[ \t]*(?=\n)/u
const SAMPLE_WORDS = /(?:^|\n)[ \t]*(?:样例|示例|输入|输出){1,2}[ \t]*[\d一二三四五]*[ \t]*[：:]?[ \t]*(?=\n|$)/gu
const squeeze = (text: string) => text.split(/\s+/u).filter(Boolean).join(' ')

/** Samples written at the end of a task are dropped only when the very same ones stand below it. */
function withoutSamples(body: string, shown: { input: string; expected: string }[]) {
  const at = shown.length ? body.search(SAMPLES) : -1
  if (at < 0) return body
  const written = squeeze(body.slice(at).replace(SAMPLE_WORDS, '\n'))
  return written === squeeze(shown.map(({ input, expected }) => `${input}\n${expected}`).join('\n')) ? body.slice(0, at) : body
}

/** The task of a programming question: its title, then what it says under 输入格式, 输出格式 and the like. */
export function programmingStatement(question: Pick<ParsedQuestion, 'stem' | 'programming'>): { title: string; parts: StatementPart[] } {
  const { stem } = question
  // Only lift an isolated heading. Preserve code, indentation and every line of the task.
  const heading = stem.match(/^([\p{L}\p{N}][\p{L}\p{N} ·—-]{1,79})\r?\n\s*\n(?=\S)/u)
  const title = heading?.[1] ?? '题目描述'
  const body = withoutSamples(heading ? stem.slice(heading[0].length) : stem,
    (question.programming?.tests ?? []).filter(test => test.public))
  if (/^[ \t]*(?:```|~~~)/m.test(body)) return { title, parts: [{ text: body }] }
  const parts: StatementPart[] = [{ text: '' }]
  for (const line of body.split('\n')) {
    const section = line.match(SECTION)
    if (section) parts.push({ label: section[1], text: line.slice(section[0].length) })
    else parts[parts.length - 1].text += `\n${line}`
  }
  return {
    title,
    parts: parts.map(part => ({ ...part, text: part.text.replace(/^(?:[ \t]*\r?\n)+/u, '').trimEnd() })).filter(part => part.label || part.text),
  }
}
