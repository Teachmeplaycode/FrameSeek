import { allBlocks, type Block, type Work, type Workbench } from './schema'
import type { LanguageReview } from '../../types'
import { photoOffset, PHOTO_LINE, withoutEmptyCalculations } from '../editor/answerBlocks'
import { isPreparedMathImage } from '../questions/mathPhoto'
import { isSoftware, softwareAnswer, softwareMaterial, softwareProgress, validSoftwareWork } from './software'
export * from './schema'

export function validFeedback(input: unknown): input is LanguageReview {
  const result = input as Partial<LanguageReview> | null
  return !!result && typeof result.score === 'number' && Number.isInteger(result.score)
    && result.score >= 0 && result.score <= 100 && typeof result.summary === 'string' && !!result.summary.trim()
    && typeof result.referenceAnswer === 'string' && !!result.referenceAnswer.trim() && typeof result.model === 'string'
    && Array.isArray(result.issues) && result.issues.every(item => typeof item?.reason === 'string'
      && typeof item.original === 'string' && typeof item.suggestion === 'string')
}

export function validWork(value: unknown, sheet: Workbench): value is Work {
  const blocks = allBlocks(sheet)
  if (!Array.isArray(value) || value.length > blocks.length) return false
  return value.every((row, index) => {
    const block = blocks[index]!
    if (!Array.isArray(row) || row.length > 200 || !row.every(cell => typeof cell === 'string')) return false
    if (!row.length) return true
    if (block.kind === 'text') {
      return row[0]!.length <= 12_000 && (row.length === 1 || (row.length === 2 && isPreparedMathImage(row[1]!)))
    }
    if (row.some(cell => cell.length > 24_000)) return false
    if (isSoftware(block)) return validSoftwareWork(block, row)
    switch (block.kind) {
      case 'tree':
        return row.length <= block.values.length && new Set(row).size === row.length
          && row.every((path, i) => /^r[LR]{0,11}$/.test(path) && (i ? row.slice(0, i).includes(path.slice(0, -1)) : path === 'r'))
      case 'order':
      case 'select':
        return row.length <= (block.kind === 'select' ? 1 : block.items.length) && new Set(row).size === row.length
          && row.every(s => block.items.some((_, i) => String(i) === s))
      case 'table': {
        const cells = block.rows.flat()
        return row.length <= cells.length && row.every((cell, i) => cell.length <= 240 && (cell === '' || cells[i] === null))
      }
      case 'files': return row.length <= block.files.length && row.every((cell, i) => cell === '' || block.files[i]?.editable)
      case 'terminal': return row.length <= 50 && row.every(s => s.length <= 320)
    }
  })
}

export function changeBlock(sheet: Workbench, work: Work, index: number, value: string[]): Work {
  return allBlocks(sheet).map((_, i) => index === i ? value : work[i] ?? [])
}

export function treePositions(values: number[]) {
  const nodes = new Map<string, number>()
  return values.map(value => {
    let slot = 'r'
    while (nodes.has(slot)) slot += value < nodes.get(slot)! ? 'L' : 'R'
    nodes.set(slot, value)
    return slot
  })
}

export function describeTree(values: number[], positions: string[]) {
  return positions.map((path, i) => {
    if (!i) return `根节点 ${values[i]}`
    const parent = positions.indexOf(path.slice(0, -1))
    return `${values[parent]} 的${path.endsWith('L') ? '左' : '右'}子节点为 ${values[i]}`
  }).join('\n')
}

export function blockProgress(block: Block, cells: string[]): [number, number] {
  if (isSoftware(block)) return softwareProgress(block, cells)
  switch (block.kind) {
    case 'tree': return [Math.max(0, cells.length - 1), block.values.length - 1]
    case 'order': return [cells.length, block.items.length]
    case 'table': {
      const blanks = block.rows.flat().flatMap((v, i) => v === null ? [i] : [])
      return [blanks.filter(i => cells[i]?.trim()).length, blanks.length]
    }
    case 'files': {
      const files = block.files.flatMap((f, i) => f.editable ? [i] : [])
      return [files.filter(i => cells[i]?.trim() && cells[i]?.trim() !== block.files[i].content.trim()).length, files.length]
    }
    default: return [blockAnswer(block, cells) ? 1 : 0, 1]
  }
}

// The original starter and read-only panels are never counted as submitted work.
export function blockAnswer(block: Block, cells: string[]): string {
  if (!cells.length) return ''
  if (isSoftware(block)) return softwareAnswer(block, cells)
  switch (block.kind) {
    case 'text': {
      const text = withoutEmptyCalculations(cells[0] ?? '').trim()
      return cells[1] && isPreparedMathImage(cells[1]) && photoOffset(text) < 0
        ? [text, PHOTO_LINE].filter(Boolean).join('\n') : text
    }
    case 'files': return block.files.flatMap((f, i) => {
      const value = cells[i]
      return f.editable && value?.trim() && value.trim() !== f.content.trim() ? [`${f.name}\n${value}`] : []
    }).join('\n\n')
    case 'terminal': return cells.map(cmd => '$ ' + cmd).join('\n')
    case 'order':
    case 'select': return cells.map(s => block.items[Number(s)]).join(' → ')
    case 'tree': return describeTree(block.values, cells)
    case 'table': {
      const rows = block.rows.map((row, r) => row.map((cell, c) => cell ?? (cells[r * row.length + c]?.trim() || '未填')))
      return block.rows.flat().some((c, i) => c === null && cells[i]?.trim())
        ? [block.columns, ...rows].map(row => row.join(' | ')).join('\n') : ''
    }
  }
}

export function answerText(sheet: Workbench, work: Work) {
  return allBlocks(sheet).flatMap((block, i) => {
    const value = blockAnswer(block, work[i] ?? [])
    return value ? [`【${block.label}】\n${value}`] : []
  }).join('\n\n')
}

// Plain exercises still save a string. Photo answers extend the existing math
// format ['', text, image] with one slot for each block, including references.
export function practiceAnswer(sheet: Workbench, work: Work): string | string[] {
  const text = answerText(sheet, work)
  const photos = allBlocks(sheet).map((b, i) => b.kind === 'text' ? work[i]?.[1] ?? '' : '')
  return photos.some(Boolean) ? ['', text, ...photos] : text
}

export function practiceParts(sheet: Workbench, answer?: string | string[]) {
  const text = Array.isArray(answer) ? answer[1] ?? '' : answer ?? ''
  const images = Array.isArray(answer) ? allBlocks(sheet).flatMap((b, block) => {
    const image = answer[block + 2]
    return b.kind === 'text' && image && isPreparedMathImage(image) ? [{ block, image }] : []
  }) : []
  return { text, images }
}

export function materialText(sheet: Workbench) {
  return sheet.blocks.map(block => {
    if (isSoftware(block)) return softwareMaterial(block)
    switch (block.kind) {
      case 'files':
      case 'terminal': return block.files.map(f => `${f.name}（${f.editable ? '待完成' : '已提供'}）\n${f.content}`).join('\n')
      case 'tree': return `二叉搜索树插入顺序 ${block.values.join('、')}`
      case 'table': {
        const table = [block.columns, ...block.rows].map(row => row.map(c => c ?? '___').join(' | ')).join('\n')
        const view = block.interval
        if (!view) return table
        const given = view.initial ? '，待纠正的起点 ' + Object.entries(view.initial).map(([k, v]) => k + ' = ' + v).join('、') : ''
        return table + '\n范围 0–' + view.limit + ' ' + view.unit + given
      }
      case 'order':
      case 'select': return block.label + '  ' + block.items.join('、')
      case 'text': return block.label
    }
  }).join('\n\n')
}
