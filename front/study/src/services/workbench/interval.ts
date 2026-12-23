import type { TableBlock } from './schema'

// The frozen column names + unique row key identify a field. Its cell is the
// same slot used by plain tables, even if a view presents columns differently.
export function intervalBindings(table: TableBlock) {
  const view = table.interval!
  const columns = table.columns
  const key = columns.indexOf(view.key)
  const length = columns.indexOf(view.length)
  const start = columns.indexOf(view.start)
  const fields = table.rows.map((row, r) => {
    const id = row[key]!
    const size = Number(row[length])
    return { id, size, row, index: r * columns.length + start, max: view.limit - size }
  })
  const columnsShown = [key, ...columns.map((_, i) => i).filter(i => i !== start && i !== key)]
  const starter = table.rows.flatMap(row => row.map((_, col) =>
    col === start && view.initial ? String(view.initial[row[key]!]) : ''))
  return { view, fields, columnsShown, starter }
}

export function changeCell(table: TableBlock, cells: string[], index: number, value: string) {
  const starter = table.interval ? intervalBindings(table).starter : []
  const next = [...(cells.length ? cells : starter)]
  while (next.length <= index) next.push('')
  next[index] = value
  // Simply opening a view or returning to an unchanged template earns no credit.
  return starter.length && starter.every((v, i) => v === next[i]) ? [] : next
}

export type Binding = ReturnType<typeof intervalBindings>
export function intervalState(binding: Binding, cells: string[]) {
  const { view, fields, starter } = binding
  const rows = fields.map(field => {
    const raw = (cells.length ? cells : starter)[field.index] ?? ''
    const valid = /^[0-9]+$/.test(raw) && Number(raw) <= field.max
    const start = valid ? Number(raw) : null
    return { ...field, raw, start, invalid: !!raw && !valid, overlaps: [] as { start: number; size: number }[] }
  })
  const invalid = rows.find(r => r.invalid)
  let notice = invalid ? invalid.id + ' 的' + view.start + '应为 0–' + invalid.max + ' 的整数。' : ''
  // Half-open spans. Touching endpoints are valid, including at the upper limit.
  for (const [i, row] of rows.entries()) {
    if (row.start === null) continue
    for (const other of rows.slice(i + 1)) {
      if (other.start === null) continue
      const start = Math.max(row.start, other.start)
      const end = Math.min(row.start + row.size, other.start + other.size)
      if (end <= start) continue
      const overlap = { start, size: end - start }
      row.overlaps.push(overlap)
      other.overlaps.push(overlap)
      if (!notice) notice = row.id + ' 与 ' + other.id + ' 在 ' + start + '–' + end + ' ' + view.unit + ' 重叠。'
    }
  }
  return { rows, notice, complete: rows.every(row => row.start !== null) }
}

export function scale(limit: number) {
  // Always mark both endpoints, including prime limits. Bound the count even
  // for million-unit address spaces.
  const power = 10 ** Math.floor(Math.log10(limit / 4))
  const step = [1, 2, 2.5, 3, 5, 10].map(n => Math.ceil(n * power)).find(n => n >= limit / 4)!
  const ticks = [0]
  for (let i = step; i <= limit - step * .55; i += step) ticks.push(i)
  ticks.push(limit)
  return { ticks, grid: step <= 5 ? 1 : step / 4 }
}
