import type { ParsedQuestion } from '../../types'

// The model chooses data and controls. Rendering, file access and actions stay in the client.
export type ExerciseFile = { name: string; content: string; editable: boolean }
export type FileBlock = { kind: 'files'; label: string; files: ExerciseFile[] }
export type ShellBlock = { kind: 'terminal'; label: string; files: ExerciseFile[] }
export type TreeBlock = { kind: 'tree'; label: string; values: number[] }
export type TableBlock = { kind: 'table'; label: string; columns: string[]; rows: (string | null)[][] }
export type Block = FileBlock | ShellBlock | TreeBlock | TableBlock
  | { kind: 'order' | 'select'; label: string; items: string[] }
  | { kind: 'text'; label: string; placeholder: string }

export type Workbench = { title: string; task: string; layout: 'side' | 'top'; blocks: Block[] }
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

export function isReference(b: Block) {
  return (b.kind === 'files' && !b.files.some(f => f.editable))
    || (b.kind === 'table' && !b.rows.some(row => row.includes(null)))
}

export function validBlock(input: unknown): input is Block {
  if (!input || typeof input !== 'object') return false
  const value = input as Record<string, unknown>
  if (!shortText(value.label, 60)) return false
  const kind = value.kind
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
      if (!record(value, 'kind label columns rows') || !list(value.columns, 10) || !list(value.rows, 20)) return false
      const width = value.columns.length
      return value.columns.every(c => shortText(c, 60)) && value.rows.every(row => list(row, width, width)
        && row.every(c => c === null || (typeof c === 'string' && Array.from(c).length <= 200)))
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
  return record(value, 'title task layout blocks') && shortText(value.title, 70) && shortText(value.task, 4000)
    && (value.layout === 'side' || value.layout === 'top') && list(value.blocks, 7)
    && value.blocks.every(validBlock) && value.blocks.some(block => !isReference(block))
    && Array.from(JSON.stringify(value)).length <= 24_000
}

// Imported tools are optional. Never let them hide a passage, answer key,
// prompt figure, choice, cloze or a programming judge.
export function supportsWorkbench(q: ParsedQuestion, value: unknown = q.workbench): value is Workbench {
  return q.type === 'short' && !q.options.length && !q.blankAnswers?.length && !q.passage && !q.visual
    && !q.figureAssetIds?.length && !q.programming && !('cloze' in q && q.cloze)
    && validWorkbench(value) && value.task.trim() === q.stem.trim()
}
