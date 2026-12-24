import { describeWire, givenWires, validWires } from './graph'
import { describeChords, validChords } from './keyboard'
import { validPoints, type Dot } from './curve'

// What professional software is made of, reduced to what has to be understood: a node graph, the
// keyboard, a panel of settings, a curve, things that belong together. Data only, as everywhere
// in schema.ts. The rules are the backend's (backend/modules/study/software_tools.py); both sides
// are tested with software.cases.json.
export type NodesBlock = {
  kind: 'nodes'; label: string
  nodes: { name: string; inputs: string[]; outputs: string[] }[]
  links: [string, string, string, string][]
}
export type KeysBlock = { kind: 'keys'; label: string; actions: string[] }
export type NumberField = { type: 'number'; name: string; min: number; max: number; step: number; value: number; unit: string }
export type ParamField = NumberField
  | { type: 'choice'; name: string; options: string[]; value: string }
  | { type: 'switch'; name: string; value: boolean }
export type ParamsBlock = { kind: 'params'; label: string; fields: ParamField[] }
export type CurveBlock = { kind: 'curve'; label: string; x: string; y: string; points: Dot[] }
export type MatchBlock = { kind: 'match'; label: string; left: string[]; right: string[] }
export type SoftwareBlock = NodesBlock | KeysBlock | ParamsBlock | CurveBlock | MatchBlock

const KINDS = ['nodes', 'keys', 'params', 'curve', 'match']
export const isSoftware = (block: { kind: string }): block is SoftwareBlock => KINDS.includes(block.kind)

type Data = Record<string, unknown>
function shape(value: unknown, keys: string): value is Data {
  const allowed = keys.split(' ')
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === allowed.length && allowed.every(k => Object.hasOwn(value, k))
}
const word = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value === value.trim() && Array.from(value).length <= max
const words = (value: unknown, min: number, max: number, length: number): value is string[] =>
  Array.isArray(value) && value.length >= min && value.length <= max && value.every(v => word(v, length)) && new Set(value).size === value.length
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000

function validField(field: unknown) {
  const type = (field as Data | null)?.type
  if (type === 'switch') return shape(field, 'type name value') && word(field.name, 24) && typeof field.value === 'boolean'
  if (type === 'choice') {
    return shape(field, 'type name options value') && word(field.name, 24) && words(field.options, 2, 8, 24)
      && field.options.includes(field.value as string)
  }
  return type === 'number' && shape(field, 'type name min max step value unit') && word(field.name, 24)
    && [field.min, field.max, field.step, field.value].every(finite) && typeof field.unit === 'string' && Array.from(field.unit).length <= 8
    && Number(field.step) > 0 && Number(field.min) <= Number(field.value) && Number(field.value) <= Number(field.max)
    && Number(field.max) > Number(field.min) && (Number(field.max) - Number(field.min)) / Number(field.step) <= 10_000
}

export function validSoftware(value: Data): boolean {
  if (!word(value.label, 60)) return false
  switch (value.kind) {
    case 'nodes': {
      if (!shape(value, 'kind label nodes links') || !Array.isArray(value.nodes) || value.nodes.length < 2 || value.nodes.length > 10
        || !value.nodes.every(n => shape(n, 'name inputs outputs') && word(n.name, 24)
          && words(n.inputs, 0, 6, 20) && words(n.outputs, 0, 6, 20) && n.inputs.length + n.outputs.length > 0)
        || new Set(value.nodes.map(n => n.name)).size !== value.nodes.length
        || !Array.isArray(value.links) || value.links.length > 16
        || !value.links.every(l => Array.isArray(l) && l.length === 4 && l.every(part => typeof part === 'string'))) return false
      const block = value as unknown as NodesBlock
      const inputs = block.nodes.reduce((sum, n) => sum + n.inputs.length, 0)
      return block.nodes.some(n => n.outputs.length) && inputs > block.links.length
        && givenWires(block).every(w => !w.includes('-')) && validWires(block, [])
    }
    case 'keys': return shape(value, 'kind label actions') && words(value.actions, 1, 8, 60)
    case 'params':
      return shape(value, 'kind label fields') && Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= 10
        && value.fields.every(validField) && new Set(value.fields.map(f => f.name)).size === value.fields.length
    case 'curve':
      return shape(value, 'kind label x y points') && word(value.x, 20) && word(value.y, 20) && Array.isArray(value.points)
        && value.points.every(p => Array.isArray(p) && p.length === 2) && validPoints(value.points as Dot[])
    case 'match':
      return shape(value, 'kind label left right') && words(value.left, 2, 8, 60)
        && words(value.right, value.left.length, value.left.length + 3, 60)
    default: return false
  }
}

const decimals = (n: number) => /e-(\d+)$/.test(String(n)) ? Number(String(n).split('e-')[1]) : (String(n).split('.')[1] ?? '').length
/** The nearest value the control can take, written the way the control shows it. */
export function settle(field: NumberField, value: number) {
  const places = Math.max(decimals(field.step), decimals(field.min))
  const steps = Math.round((Math.min(field.max, Math.max(field.min, value)) - field.min) / field.step)
  return Math.min(field.max, field.min + steps * field.step).toFixed(Math.min(places, 6))
}
/** What a control starts with, and what an untouched one is compared to. */
export const initialParam = (field: ParamField) =>
  field.type === 'number' ? String(field.value) : field.type === 'switch' ? (field.value ? 'on' : 'off') : field.value
export function changedParam(field: ParamField, cell = '') {
  return cell !== '' && (field.type === 'number' ? Number(cell) !== field.value : cell !== initialParam(field))
}
const shownParam = (field: ParamField, value: string) =>
  field.type === 'number' ? value + (field.unit && ' ' + field.unit) : field.type === 'switch' ? (value === 'on' ? '开' : '关') : value

export const readPoints = (cells: string[]): Dot[] => cells.map(c => c.split(',').map(Number) as Dot)
export const writePoints = (points: Dot[]) => points.map(p => p.join(','))
const showPoints = (points: Dot[]) => points.map(([x, y]) => `(${x}, ${y})`).join(' ')
const changedCurve = (block: CurveBlock, cells: string[]) => cells.length > 0 && cells.join(' ') !== writePoints(block.points).join(' ')

export function validSoftwareWork(block: SoftwareBlock, row: string[]) {
  switch (block.kind) {
    case 'nodes': return row.length <= 16 && validWires(block, row)
    case 'keys': return row.length <= block.actions.length && row.every(c => !c || validChords(c))
    case 'params': return row.length <= block.fields.length && row.every((cell, i) => {
      const field = block.fields[i]!
      return !cell || (field.type === 'number' ? /^-?\d{1,7}(\.\d{1,6})?$/.test(cell) && Number(cell) >= field.min && Number(cell) <= field.max
        : field.type === 'choice' ? field.options.includes(cell) : cell === 'on' || cell === 'off')
    })
    case 'curve': return row.every(c => /^[01](\.\d{1,2})?,[01](\.\d{1,2})?$/.test(c)) && validPoints(readPoints(row))
    case 'match': {
      const used = row.filter(Boolean)
      return row.length <= block.left.length && new Set(used).size === used.length && used.every(c => /^\d{1,2}$/.test(c) && Number(c) < block.right.length)
    }
  }
}

export function softwareProgress(block: SoftwareBlock, cells: string[]): [number, number] {
  switch (block.kind) {
    case 'keys': return [cells.filter(Boolean).length, block.actions.length]
    case 'match': return [cells.filter(Boolean).length, block.left.length]
    default: return [softwareAnswer(block, cells) ? 1 : 0, 1]
  }
}

/** The answer as the reviewer reads it. What was there from the start is never counted as an answer. */
export function softwareAnswer(block: SoftwareBlock, cells: string[]): string {
  switch (block.kind) {
    case 'nodes': return cells.map(link => describeWire(block, link)).join('\n')
    case 'keys': return cells.some(Boolean) ? block.actions.map((a, i) => `${a}：${cells[i] ? describeChords(cells[i]!) : '未作答'}`).join('\n') : ''
    case 'params': return block.fields.some((f, i) => changedParam(f, cells[i])) ? block.fields.map((field, i) => {
      const start = initialParam(field)
      return `${field.name} = ${shownParam(field, cells[i] || start)}（${changedParam(field, cells[i]) ? '初始 ' + shownParam(field, start) : '未改动'}）`
    }).join('\n') : ''
    case 'curve': return changedCurve(block, cells) ? `${block.x} → ${block.y}：${showPoints(readPoints(cells))}` : ''
    case 'match': return cells.some(Boolean) ? block.left.map((l, i) => `${l} → ${cells[i] ? block.right[Number(cells[i])] : '未配对'}`).join('\n') : ''
  }
}

export function softwareMaterial(block: SoftwareBlock): string {
  switch (block.kind) {
    case 'nodes': return [block.label, ...block.nodes.map(n => `${n.name}（输入 ${n.inputs.join('、') || '无'}；输出 ${n.outputs.join('、') || '无'}）`),
      ...givenWires(block).map(w => '已连 ' + describeWire(block, w))].join('\n')
    case 'keys': return block.label + '\n' + block.actions.join('\n')
    case 'params': return block.label + '\n' + block.fields.map(f => `${f.name} 初始 ${shownParam(f, initialParam(f))}`
      + (f.type === 'number' ? `，范围 ${f.min} 至 ${f.max}` : f.type === 'choice' ? '，可选 ' + f.options.join('、') : '')).join('\n')
    case 'curve': return `${block.label}\n${block.x} → ${block.y}，初始 ${showPoints(block.points)}`
    case 'match': return `${block.label}\n${block.left.join('、')}\n${block.right.join('、')}`
  }
}
