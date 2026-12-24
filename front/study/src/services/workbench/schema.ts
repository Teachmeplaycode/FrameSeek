import type { ParsedQuestion } from '../../types'
import { isSoftware, validSoftware, type SoftwareBlock } from './software'

// The model chooses data and controls. Rendering, file access and actions stay in the client.
export type ExerciseFile = { name: string; content: string; editable: boolean }
export type FileBlock = { kind: 'files'; label: string; files: ExerciseFile[] }
export type ShellBlock = { kind: 'terminal'; label: string; files: ExerciseFile[] }
export type TreeBlock = { kind: 'tree'; label: string; values: number[] }
export type Interval = {
  key: string; length: string; start: string; unit: string; limit: number
  initial?: Record<string, number>
}
export type TableBlock = { kind: 'table'; label: string; columns: string[]; rows: (string | null)[][]; interval?: Interval }
export type TextBlock = { kind: 'text'; label: string; placeholder: string }
export type Block = FileBlock | ShellBlock | TreeBlock | TableBlock | SoftwareBlock
  | { kind: 'order' | 'select'; label: string; items: string[] }
  | TextBlock

export type Workbench = { title: string; task: string; layout: 'side' | 'top'; blocks: Block[]; followUp?: TextBlock }
export type PracticeView = { hidden?: number[]; followOpen?: boolean }
// The optional question always comes last, even when the layout changes. Never
// index into work or the photo slots using a filtered list of visible blocks.
export function allBlocks(sheet: Workbench): Block[] {
  return sheet.followUp ? [...sheet.blocks, sheet.followUp] : sheet.blocks
}
// Indices belong to the frozen list of blocks. Input values never become part of a template.
export type Work = string[][]
export type SavedWorkbench = { sheet: Workbench; work: Work }

function record(value: unknown, keys: string): value is Record<string, unknown> {
  const allowed = keys.split(' ')
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === allowed.length && allowed.every(k => Object.hasOwn(value, k))
}

function shortText(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && Array.from(value).length <= max
}

function list(value: unknown, max: number, min = 1): value is unknown[] {
  return Array.isArray(value) && value.length >= min && value.length <= max
}

function validInterval({ columns, rows, interval: view }: TableBlock) {
  if (!view || !(record(view, 'key length start limit unit') || record(view, 'key length start limit unit initial'))
    || !shortText(view.unit, 12) || !Number.isInteger(view.limit) || view.limit < 2 || view.limit > 1_000_000
    || columns.length > 6 || new Set(columns.map(c => c.trim())).size !== columns.length || rows.length < 2) return false
  const refs = [view.key, view.length, view.start].map(c => columns.indexOf(c))
  if (refs.includes(-1) || new Set(refs).size !== 3) return false
  const [key, length, start] = refs
  const names = new Set<string>()
  const spans: [number, number][] = []
  const initial = view.initial
  if ('initial' in view && (!initial || typeof initial !== 'object' || Array.isArray(initial)
    || Object.keys(initial).length !== rows.length)) return false
  let total = 0
  for (const row of rows) {
    const name = row[key], size = row[length]
    if (!shortText(name, 32) || name !== name.trim() || names.has(name) || !size || !/^[1-9][0-9]{0,6}$/.test(size)
      || row[start] !== null || row.filter(c => c === null).length !== 1) return false
    names.add(name)
    total += Number(size)
    if (initial) {
      const pos = initial[name]
      if (!Object.hasOwn(initial, name) || !Number.isInteger(pos) || pos < 0 || pos + Number(size) > view.limit) return false
      spans.push([pos, pos + Number(size)])
    }
  }
  spans.sort((a, b) => a[0] - b[0])
  return total <= view.limit && (!initial || spans.some(([pos], i) => i > 0 && spans[i - 1][1] > pos))
}

export function isReference(b: Block) {
  return (b.kind === 'files' && !b.files.some(f => f.editable))
    || (b.kind === 'table' && !b.rows.some(row => row.includes(null)))
}

export function validBlock(input: unknown): input is Block {
  if (!input || typeof input !== 'object') return false
  const value = input as Record<string, unknown>
  if (!shortText(value.label, 60)) return false
  const kind = value.kind
  if (isSoftware(value as Block)) return validSoftware(value)
  switch (kind) {
    case 'terminal':
    case 'files': {
      if (!record(value, 'kind label files') || !list(value.files, 6)) return false
      const names = new Set<string>()
      for (const file of value.files) {
        if (!record(file, 'name content editable') || typeof file.name !== 'string'
          || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,89}$/.test(file.name)
          || typeof file.content !== 'string' || Array.from(file.content).length > 6000
          || typeof file.editable !== 'boolean' || (kind === 'terminal' && file.editable)
          || names.has(file.name.toLowerCase())) return false
        names.add(file.name.toLowerCase())
      }
      return true
    }
    case 'table': {
      if (!(record(value, 'kind label columns rows') || record(value, 'kind label columns rows interval'))
        || !list(value.columns, 10) || !list(value.rows, 20)) return false
      const width = value.columns.length
      return value.columns.every(c => shortText(c, 60)) && value.rows.every(row => list(row, width, width)
        && row.every(c => c === null || (typeof c === 'string' && Array.from(c).length <= 200)))
        && (!('interval' in value) || validInterval(value as TableBlock))
    }
    case 'tree':
      return record(value, 'kind label values') && list(value.values, 12, 2)
        && value.values.every(n => typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= 999)
        && new Set(value.values).size === value.values.length
    case 'order':
    case 'select':
      return record(value, 'kind label items') && list(value.items, kind === 'select' ? 8 : 12, 2)
        && value.items.every(v => shortText(v, 100)) && new Set(value.items).size === value.items.length
    case 'text':
      return record(value, 'kind label placeholder') && shortText(value.placeholder, 120)
    default:
      return false
  }
}

export function validWorkbench(value: unknown): value is Workbench {
  return (record(value, 'title task layout blocks') || record(value, 'title task layout blocks followUp'))
    && shortText(value.title, 70) && shortText(value.task, 4000)
    && (value.layout === 'side' || value.layout === 'top') && list(value.blocks, 7)
    && value.blocks.every(validBlock) && value.blocks.some(block => !isReference(block))
    && (!('followUp' in value) || (validBlock(value.followUp) && value.followUp.kind === 'text'
      && value.blocks.length < 7 && !value.blocks.some(b => b.label === (value.followUp as TextBlock).label)))
    && Array.from(JSON.stringify(value)).length <= 24_000
}

// Imported tools are optional. Never let them hide a passage, answer key,
// prompt figure, choice, cloze or a programming judge.
export function supportsWorkbench(q: ParsedQuestion, value: unknown = q.workbench): value is Workbench {
  return q.type === 'short' && !q.options.length && !q.blankAnswers?.length && !q.passage && !q.visual
    && !q.figureAssetIds?.length && !q.programming && !('cloze' in q && q.cloze)
    && validWorkbench(value) && value.task.trim() === q.stem.trim()
}
