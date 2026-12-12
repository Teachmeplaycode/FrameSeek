import type { CodeTest, ParsedQuestion, QuestionReference } from '../../types'

const pointer = /(?:请|需|先)?(?:点击|打开|访问|查看|参见|详见|见|前往|阅读|参考)\s*(?:下方|以下|对应|完整|原始|该|所附)?\s*(?:原题(?:链接|网页)?|原文链接|题目链接|外部链接|链接阅读|链接|网址)|(?:题面|题意|输入输出|样例|完整描述)(?:请)?(?:参见|详见|见|在|参考).{0,10}(?:链接|原题|https?:)|(?:open|see|visit|follow|refer to|read)\s+(?:the\s+)?(?:original\s+)?(?:problem\s+)?(?:link|page|statement)\b/i
const metadata = /(?:codeforces|\bCF\s*#?\d+[A-Z]|(?:手动补录题面|本地原文)|leetcode|洛谷|atcoder|牛客|公开题源|真题包|anki|考查算法标签|评级\s*\d+|rating\s*\d+)/i
const task = /求|计算|找出|判断|给定|给出|编写|实现|返回|构造|排序|打印|最大|最小|统计|输出.{0,15}(?:和|差|积|值|数|结果)|\b(?:given|find|print|compute|determine|calculate|write|return|construct|implement|sort|decide|output the)\b/i
const answerHeading = /^\s*(?:#{1,6}\s*)?(?:参考答案|答案|解答|解法|题解|参考代码|解析|solution|editorial|answer)\s*(?:[:：]|$)/im
const sampleHeading = /^(?:样例|示例|examples?|sample)(?:\s*#?\d+)?\s*[:：]?$/i
const headings = /^(样例|示例|(?:sample|example)\s*)?(输入|输出|input|output)(样例|示例|\s*sample)?(?:\s*#?\d+)?(?:\s*[:：]\s*(.*))?$/i

export function safeStatementLink(source?: QuestionReference) {
  if (!source) return
  try {
    const url = new URL(source.url)
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return { title: source.title || url.hostname, url: url.href }
  } catch { /* Missing or invalid source. */ }
}

export function codeStatementLink(q: ParsedQuestion) {
  const provided = safeStatementLink(q.reference)
  if (provided) return provided
  const match = q.stem.match(/(?:Codeforces|\bCF)\s*#?(\d{1,7})([A-Z]\d?)\b/i)
  if (match) return { title: match[0], url: 'https://codeforces.com/problemset/problem/' + match[1] + '/' + match[2].toUpperCase() }
}

/** Extract only explicitly labelled examples. Ordinary Input and Output sections describe the contract. */
export function statementSamples(text: string): CodeTest[] {
  const tests: CodeTest[] = []
  let sample = false
  let field: 'input' | 'expected' | undefined
  let input: string[] = [], output: string[] = []
  function flush() {
    const stdin = input.join('\n').trim()
    const expected = output.join('\n').trim()
    if (valuePresent(stdin) && valuePresent(expected) && stdin.length <= 32768 && expected.length <= 32768 && tests.length < 8) {
      tests.push({ input: stdin, expected, public: true })
    }
    input = []
    output = []
    field = undefined
  }
  const lines = text.replace(/([^\n])(?=(?:样例|示例)(?:输入|输出)\s*[:：])/g, '$1\n').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim().replace(/^#{1,6}\s*|^\*\*|\*\*$/g, '')
    if (sampleHeading.test(line)) { flush(); sample = true; continue }
    if (sample && (/^(?:注释|备注|提示|说明|样例说明|解释|notes?|explanation|constraints)\s*(?:[:：]|$)/i.test(line) || answerHeading.test(line))) break
    const heading = line.match(headings)
    if (heading && (sample || heading[1] || heading[3])) {
      sample = true
      field = /输入|input/i.test(heading[2]) ? 'input' : 'expected'
      if (field === 'input' && output.length) { flush(); field = 'input' }
      if (heading[4]) (field === 'input' ? input : output).push(heading[4])
    } else if (field && !/^```/.test(line)) {
      (field === 'input' ? input : output).push(raw)
    }
  }
  flush()
  return tests
}

const valuePresent = (value: string) => typeof value === 'string' && !/^(?:[\s.…_?？*]*|todo|tbd|略|待补充|同上)$/i.test(value.trim())
const usable = (test: CodeTest) => test.public !== false && valuePresent(test.input) && valuePresent(test.expected)
const selfContained = (text: string) => /(?:[a-z_]\w{0,80}\s*[(（][^()（）\n]{1,250}[)）]|(?:函数|\bfunction\b)[^。\n]{0,80}(?:参数|接收|输入|给定|takes?|accepts?|input))/i.test(text)
  && /(?:返回|returns?\b|->)\s*[:：]?\s*[\p{L}\p{N}_$+\-]/iu.test(text)

export function codeStatementIssue(text: string, tests: CodeTest[] = []) {
  if (!text.trim() || pointer.test(text)) return '请补充具体题意，不能只填写原题链接。'
  if (selfContained(text)) return ''
  const body = text.split(/(?:样例|示例|examples?\b|sample\s+(?:input|output))/i)[0]
  if (!task.test(body) || !/(?:输入|给定|读入|\b(?:given|input|read)\b)(?:格式|描述|说明)?[\s:：*]*[\p{L}\p{N}_$]/iu.test(body) ||
    !/(?:输出|打印|\b(?:output|print)\b)(?:格式|描述|说明)?[\s:：*]*[\p{L}\p{N}_$+\-]/iu.test(body)) return '请补充题目要求、输入和输出格式。'
  if (!(Array.isArray(tests) && tests.some(usable)) && !statementSamples(text).length) return '请在题面中写明“样例输入”和“样例输出”，并各附一组数据。'
  return ''
}

/** Restrict the completeness gate to public or imported problem records and explicit link stubs.
 * Local code exercises and images may legitimately use a different format. */
export function isCodeReferenceOnly(q: ParsedQuestion): boolean {
  if (!q || typeof q.stem !== 'string') return true
  if (q.type === 'short') {
    return /(?:Codeforces|(?:^|【)CF\s*#?\d+[A-Z])/i.test(q.stem) &&
      (pointer.test(q.stem) || /^(?:【|\[)?(?:Codeforces|CF)\s*#?\d+[A-Z]/i.test(q.stem) && !/[？?]|输出|返回|output|return/i.test(q.stem))
  }
  if (q.type !== 'code') return false
  if (pointer.test(q.stem) || /^https?:\/\/\S+$/i.test(q.stem.trim())) return true
  if (q.figureAssetIds?.length || (q.visual && q.visual.source !== 'synthetic_text')) return false
  const external = q.originKind === 'authoritative' || q.originKind === 'source_variant' || q.reference?.url ||
    metadata.test([q.sourceTag, q.sourceLabel, q.sourceLicense, q.stem].join(' '))
  return Boolean(external && codeStatementIssue(q.stem, q.programming?.tests))
}

/** A raw block can include an answer key. Never move it or a saved explanation into the problem. */
export function storedStatement(q: ParsedQuestion) {
  for (const source of [q.passage, q.raw]) {
    const text = source?.split(answerHeading)[0]?.trim()
    if (!text || text === q.stem || codeStatementIssue(text, q.programming?.tests)) continue
    if ([q.answer, q.explanation].some(key => key?.trim() && text.includes(key.trim()))) continue
    return text
  }
}

export function prepareCodeStatement(q: ParsedQuestion, text: string, fromStored = false): ParsedQuestion {
  const stem = text.trim()
  const tests = q.programming?.tests ?? []
  const warning = codeStatementIssue(stem, tests)
  if (warning) throw new Error(warning)
  const added = tests.some(usable) ? [] : statementSamples(stem)
  const next: ParsedQuestion = {
    ...q, type: 'code', stem,
    reference: codeStatementLink(q),
    sourceTag: fromStored ? '本地原文' : '手动补录题面',
    originKind: undefined,
    programming: { language: q.programming?.language ?? 'python', tests: [...tests, ...added.slice(0, Math.max(0, 8 - tests.length))] },
    warnings: q.warnings.filter(w => !w.includes('仅提供原题元数据与链接')),
    verification: q.verification?.status === 'needs_review' ? q.verification : undefined,
  }
  if (next.explanationSource === 'ai' && !next.explanationEdited) {
    delete next.explanation
    delete next.explanationSource
  }
  delete next.explanationTask
  if (!next.answer?.trim() && !next.verification && !next.warnings.length && !next.optionNeedsReview) {
    delete next.suggestedAnswer
    delete next.answerRepairNote
    delete next.answerNeedsReview
  }
  return next
}
