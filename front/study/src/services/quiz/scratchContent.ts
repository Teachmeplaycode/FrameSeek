function hasText(value: string | undefined): boolean {
  return (value ?? '').trim().length > 0
}

function hasCell(rows: string[][] | undefined): boolean {
  return rows?.some((row) => row.some((cell) => cell.trim().length > 0)) ?? false
}

export function hasScratchContent(workspace?: {
  notes?: string
  sketch?: string
  timeline?: string[][]
  scratchTable?: string[][]
}): boolean {
  if (!workspace) return false
  return hasText(workspace.notes)
    || hasText(workspace.sketch)
    || hasCell(workspace.timeline)
    || hasCell(workspace.scratchTable)
}
