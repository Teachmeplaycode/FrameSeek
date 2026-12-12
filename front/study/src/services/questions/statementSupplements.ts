import type { ParsedQuestion } from '../../types'
import { codeStatementIssue, codeStatementLink, isCodeReferenceOnly } from './codeStatement'
import entries from './statementSupplements.json'

// An index title can collide across contests. Require both the canonical source
// and the title, and never apply a catalog entry to a modified exercise.
export function findStatementSupplement(question: ParsedQuestion) {
  if (question.originKind === 'source_variant' || !isCodeReferenceOnly(question)
    || question.programming?.tests?.length) return
  const url = codeStatementLink(question)?.url
  if (!url) return
  const title = (question.stem.split('\n')[0] + ' ' + (question.reference?.title ?? '')).toLowerCase()
  return entries.find(entry => entry.original === url && title.includes(entry.title.toLowerCase())
    && !codeStatementIssue(entry.stem, entry.samples))
}
