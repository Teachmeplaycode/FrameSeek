const PURE_NUMBER_QUERY = /^(?:#|第)?\s*(\d+)\s*(?:题)?$/

function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

export function matchesQuestionSearch(
  query: string,
  number: number,
  stem: string,
  typeLabel: string,
): boolean {
  const normalizedQuery = normalizeSearchText(query)
  if (!normalizedQuery) return true

  const pureNumberMatch = PURE_NUMBER_QUERY.exec(normalizedQuery)
  if (pureNumberMatch) {
    return Number.parseInt(pureNumberMatch[1] ?? '', 10) === number
  }

  return (
    normalizeSearchText(stem).includes(normalizedQuery) ||
    normalizeSearchText(typeLabel).includes(normalizedQuery)
  )
}
