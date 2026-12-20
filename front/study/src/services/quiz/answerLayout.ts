import type { AnswerLayout, QuizQuestion } from '../../types'
import { isMathImage, isMathQuestionType, mathResponse } from '../questions/mathResponse'
import { parseRichTextBlocks } from '../questions/richTextBlocks'
import { isLongPrompt } from './longPrompt'
import { isChoiceQuestion, isVisualOnlyQuestion } from '../questions/visualQuestion'

const COMPONENTS = new Set(['paper', 'table', 'timeline', 'drawing'])
const TABLE_REQUEST = /填(?:写|好|入|充)?(?:下列|下面的?|以下|如下|下|结果|空白|相应的?|该|此)?表(?:格|中|内)?|补(?:充|全|齐)(?:下列|下|该|此)?表|(?:列|制|绘制)(?:出)?(?:结果)?表格|(?:用|以)表格(?:形式)?(?:作答|写出|列出|表示|说明)|(?:complete|fill (?:in|out)) (?:the |this |following )*(?:table|chart)\b/iu
const DRAW_REQUEST = /(?:画出|绘制|作出[^，。]{0,12}图|作图|画图|绘出|画一[张个幅])|\b(?:sketch|draw|plot)\b/iu
const NEGATION = /(?:无[需须]|不[用必需]|不要求|不要|可不|不需要|无需再|do not|no need to)\s*$/iu

function explicitlyRequests(stem: string, pattern: RegExp) {
  return stem.split(/[。；;，,\n]/u).some((part) => {
    const index = part.search(pattern)
    return index >= 0 && !NEGATION.test(part.slice(0, index))
  })
}

// Resolve only references to the current prompt. No model field may supply
// answers, paths, components to execute, or a new set of required questions.
export function validLayout(question: QuizQuestion, assets: Record<string, string> = {}): AnswerLayout | undefined {
  const hint = question.answerLayout
  if (!hint || typeof hint !== 'object' || !['short', 'calculation', 'proof', 'drawing'].includes(question.type)
    || question.cloze || isVisualOnlyQuestion(question)) return
  if (Object.keys(hint).some((key) => !['components', 'refs', 'placement'].includes(key))
    || !Array.isArray(hint.components) || !hint.components.length || hint.components.length > COMPONENTS.size
    || hint.components.some((item) => !COMPONENTS.has(item))
    || new Set(hint.components).size !== hint.components.length
    || (hint.placement !== undefined && !['top', 'side'].includes(hint.placement))) return
  if (hint.refs !== undefined) {
    if (!Array.isArray(hint.refs)) return
    for (const ref of hint.refs) {
      if (ref === 'stem' && question.stem.trim()) continue
      if (typeof ref !== 'string' || !/^figure:(0|[1-9]\d*)$/.test(ref)) return
      const id = question.figureAssetIds?.[Number(ref.slice(7))]
      if (!id || !Object.hasOwn(assets, id) || !assets[id]) return
    }
  }
  return hint
}

export function hasLongStatement(question: QuizQuestion) {
  // Inline cloze fields belong to the passage, not a second answer column.
  if (question.type === 'code' || question.type === 'cloze'
    || (question.type === 'passage_cloze' && !isChoiceQuestion(question))) return false
  return isLongPrompt(question.stem, question.type === 'reading' ? question.passage : undefined)
}

export function answerPlan(question: QuizQuestion, assets?: Record<string, string>) {
  const hint = validLayout(question, assets)
  const open = !question.cloze && (question.type === 'short' || isMathQuestionType(question.type))
  const source = open ? parseRichTextBlocks(question.stem).filter((block) => block.kind === 'table') : []
  const table = open && explicitlyRequests(question.stem, TABLE_REQUEST)
  const drawing = question.type === 'drawing' || (open && explicitlyRequests(question.stem, DRAW_REQUEST))
  const scratch = hint?.components.find((name) => name !== 'paper' && !(name === 'table' && table) && !(name === 'drawing' && drawing))
  const long = hasLongStatement(question)
  const application = open && ['应用题', '分析题', '设计题'].includes(question.sourceSection ?? '')
  const conditions = long || open && Boolean(application || source.length || question.figureAssetIds?.length || question.visual || hint?.refs?.length || table || drawing)
  const defaultTool = open && /调度|周转时间|时间轴|甘特图|scheduling/iu.test(question.stem)
    ? 'timeline' : source.length && !table ? 'table' : 'notes'
  return {
    table, drawing, conditions,
    placement: long ? 'side' : hint?.placement ?? (conditions ? 'side' : 'flow'),
    scratch: scratch && scratch !== 'paper' ? scratch : defaultTool,
    source: source.find((block) => block.rows.some((cells) => cells.some((cell) => /^(?:_{2,}|[？?]|\s*)$/u.test(cell)))) ?? source[0],
  } as const
}

export type AnswerPlan = ReturnType<typeof answerPlan>

export function initialGrid(source?: AnswerPlan['source']) {
  // Headers and row identifiers are hints only. A blank template is never submitted.
  const width = Math.min(12, Math.max(2, source?.headers.length ?? 3))
  const height = Math.min(40, Math.max(1, source?.rows.length ?? 3))
  return Array.from({ length: height + 1 }, () => Array<string>(width).fill(''))
}

export function tableMarkdown(rows?: string[][]) {
  if (!rows?.length || !rows.some((row) => row.some((cell) => cell.trim()))) return ''
  const line = (row: string[]) => '| ' + row.map((cell) => cell.replaceAll('|', '\\|')).join(' | ') + ' |'
  return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n')
}

export function hasShortDrawing(question: { type: string }, value?: string | string[]) {
  return question.type === 'short' && Array.isArray(value) && isMathImage(value[2] ?? '')
}

// The persisted answer remains readable in older clients. Only remove our exact
// suffix when editing; handwritten text and older standalone tables stay intact.
export function withTable(value: string | string[] | undefined, rows?: string[][], editing = false) {
  const table = tableMarkdown(rows)
  if (!table) return value ?? ''
  const combine = (text: string) => {
    if (!editing) return text ? text + '\n\n' + table : table
    if (text === table) return ''
    return text.endsWith('\n\n' + table) ? text.slice(0, -table.length - 2) : text
  }
  return Array.isArray(value) ? ['', combine(value[1] ?? ''), value[2] ?? ''] : combine(value ?? '')
}

export function editorValue(question: QuizQuestion, value: string | string[] | undefined, table?: string[][]) {
  const normalized = isMathQuestionType(question.type) ? mathResponse(value, question.type)
    : isVisualOnlyQuestion(question) ? mathResponse(value) : value
  return withTable(normalized, table, true)
}
