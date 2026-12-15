import type { GradedQuestion } from '../../types'
import { parseRichTextBlocks } from '../questions/richTextBlocks'

// Match modules/learning/diagnosis.py. No prompt, attachment, answer text or
// private review excerpt is part of this request.
export type LearningAttempt = {
  topic: string
  accesses?: number[]
  capacity?: number
  orders?: number[][]
  policy?: 'lru' | 'fifo'
  miss_count?: number
  mistake?: 'concept' | 'procedure' | 'calculation' | 'resource_release'
  evidence?: string
}

type TraceInput = {
  accesses: string
  capacity: string | number
  orders: string
  policy?: '' | LearningAttempt['policy']
  missCount?: string | number
}

function whole(value: string | number) {
  const raw = String(value).trim()
  const n = Number(raw)
  return /^\d+$/.test(raw) && Number.isSafeInteger(n) ? n : NaN
}

function pages(raw: string, limit: number) {
  const values = raw.trim().split(/\s*(?:[,，、→]|->)\s*|\s+/, limit + 1).map(whole)
  return values.length <= limit && values.every(Number.isSafeInteger) ? values : undefined
}

export function parseLruTrace(input: TraceInput): { attempt: LearningAttempt; error?: never } | { error: string; attempt?: never } {
  const capacity = whole(input.capacity)
  if (!(capacity >= 1 && capacity <= 64)) return { error: '页框数应为 1 至 64 的整数。' }
  const accesses = pages(input.accesses, 256)
  if (!accesses) return { error: '请填写至多 256 个访问页号，用空格或逗号分隔。' }
  const rows = input.orders.trim().split(/\r?\n|[;；]/, 257)
  if (rows.length > accesses.length) return { error: '顺序表行数不能超过访问次数。' }
  const seen = new Set<number>()
  const orders: number[][] = []
  for (const [index, raw] of rows.entries()) {
    seen.add(accesses[index])
    const row = pages(raw, capacity)
    if (!row || row.length !== Math.min(capacity, seen.size) || new Set(row).size !== row.length
      || row.some(page => !seen.has(page))) {
      return { error: '请核对第 ' + (index + 1) + ' 行，从首次访问开始，按最久到最近列出已访问的驻留页，不重复或跳行。' }
    }
    orders.push(row)
  }
  const attempt: LearningAttempt = { topic: 'LRU', capacity, accesses, orders }
  if (input.policy === 'fifo' || input.policy === 'lru') attempt.policy = input.policy
  if (input.missCount !== undefined && String(input.missCount).trim()) {
    const count = whole(input.missCount)
    if (!Number.isSafeInteger(count)) return { error: '缺页次数应为非负整数。' }
    attempt.miss_count = count
  }
  return { attempt }
}

function promptInputs(stem: string) {
  const attempt: LearningAttempt = { topic: 'LRU' }
  const capacities = [...stem.matchAll(/(?<![\d.-])(\d+)\s*个?\s*(?:物理块|物理页框|页框|页帧)|(?:页框数|物理块数|容量)\s*[为是=:：]?\s*(\d+)(?![\d.])/g)]
  if (capacities.length === 1) {
    const capacity = whole(capacities[0][1] ?? capacities[0][2])
    if (capacity >= 1 && capacity <= 64) attempt.capacity = capacity
  }
  const sequences = stem.split(/访问序列|访问串|引用串|引用序列|页面走向/)
  if (sequences.length === 2) {
    const raw = sequences[1].replace(/^\s*[为是]?\s*[:：=]?\s*/, '').split(/[。；;\n]|[,，]\s*(?=[\u4e00-\u9fff])/u)[0]
    const ids = pages(raw, 256)
    if (ids) attempt.accesses = ids
  }
  return attempt
}

function submittedTrace(stem: string, working: string) {
  const prompt = promptInputs(stem)
  const { accesses, capacity } = prompt
  if (!accesses || !capacity || !working.includes('|')) return prompt

  // Only a submitted table with explicit direction and aligned access/step
  // markers counts. The physical layout of page frames says nothing about age.
  const blocks = parseRichTextBlocks(working)
  const tables = blocks.filter(block => block.kind === 'table')
  if (tables.length !== 1) return prompt
  const [{ headers, rows }] = tables
  const ordered = headers.map(h => /最久(?:未使用)?(?:→|->|到|至)最近/.test(h.replace(/\s/g, '')))
  if (ordered.filter(Boolean).length !== 1) return prompt
  const order = ordered.indexOf(true)
  const step = headers.findIndex(h => /^(?:步骤|步号|序号|访问次序)$/.test(h))
  const page = headers.findIndex(h => /^(?:访问页(?:面|号)?|页号)$/.test(h))
  if ((page < 0 && step < 0) || !rows.length || rows.length > accesses.length) return prompt
  if (rows.some((row, i) => !row[order] || /[;；]/.test(row[order])
    || (page >= 0 && whole(row[page]) !== accesses[i]) || (step >= 0 && whole(row[step]) !== i + 1))) return prompt

  const prose = blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n')
  const policies = [...prose.matchAll(/^[ \t]*(?:我采用|采用策略|置换策略)[ \t]*[：:]?[ \t]*(FIFO|LRU)[。 \t]*$/gim)]
  const counts = [...prose.matchAll(/^[ \t]*缺页次数[ \t]*[：:为][ \t]*(\d+)[。 \t]*$/gm)]
  return parseLruTrace({
    accesses: accesses.join(' '), capacity, orders: rows.map(row => row[order]).join('\n'),
    policy: policies.length === 1 ? (policies[0][1].toLowerCase() === 'fifo' ? 'fifo' : 'lru') : '',
    missCount: counts.length === 1 ? counts[0][1] : undefined,
  }).attempt ?? prompt
}

const topics: [RegExp, string][] = [
  [/\bLRU\b|最近最久未使用/i, 'LRU'],
  [/银行家算法/, '银行家算法'],
  [/死锁/, '死锁'],
  [/二分查找|折半查找|\bbinary search\b/i, '二分查找'],
  [/链表反转|反转(?:单)?链表|\breverse linked list\b/i, '链表反转'],
  [/进程调度/, '进程调度'],
  [/动态规划|\bdynamic programming\b/i, '动态规划'],
]

function reviewedStep(result: GradedQuestion, topic: string, working: string): LearningAttempt {
  for (const issue of result.languageReview?.issues ?? []) {
    if (!issue.original?.trim() || !working.includes(issue.original.trim())) continue
    const reason = issue.reason?.trim()
    if (!reason) continue
    if (topic === '银行家算法' && /^(?:没有|未|忘记|漏掉)(?:及时)?(?:释放|归还)(?:已分配的?)?资源/.test(reason)) {
      return { topic, mistake: 'resource_release', evidence: '判题指出进程结束后漏了归还资源这一步。' }
    }
    if (/^(?:计算错误|计算有误|算错)/.test(reason)) {
      return { topic, mistake: 'calculation', evidence: '判题指出作答中的计算有误。' }
    }
    if (/^(?:概念混淆|混淆了|概念错误)/.test(reason)) {
      return { topic, mistake: 'concept', evidence: '判题指出作答中存在概念混淆。' }
    }
    if (/^(?:步骤错误|步骤有误|顺序错误|顺序有误)/.test(reason)) {
      return { topic, mistake: 'procedure', evidence: '判题指出解题步骤或顺序有误。' }
    }
  }
  const review = result.codeReview
  if (result.question.type === 'code' && review && review.source === result.userAnswer && review.verdict !== 'correct') {
    const lines = review.source.split('\n')
    const issue = review.issues.find(({ line }) => line !== null && Number.isInteger(line) && line > 0 && lines[line - 1]?.trim())
    if (issue) return { topic, mistake: 'procedure', evidence: '代码评审在第 ' + issue.line + ' 行标出问题。' }
  }
  return { topic }
}

export function buildLearningAttempt(result: GradedQuestion): LearningAttempt | null {
  if (result.status !== 'wrong' && result.status !== 'partial') return null
  const { stem, type } = result.question
  const topic = topics.find(([pattern]) => pattern.test(stem))?.[1]
  if (!topic) return null
  // The canonical answer of the math workspace is ['', working, image].
  // Never use the draft, the optional scratch table or the model reference.
  const open = type === 'short' || type === 'calculation' || type === 'proof' || type === 'drawing'
  const working = !open ? '' : Array.isArray(result.userAnswer) ? result.userAnswer[1] ?? '' : result.userAnswer
  return topic === 'LRU' ? submittedTrace(stem, working) : reviewedStep(result, topic, working)
}
