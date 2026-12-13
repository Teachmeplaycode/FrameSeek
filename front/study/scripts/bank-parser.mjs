// Private stdin/stdout bridge. No paths, web requests or browser storage.
import { readFileSync } from 'node:fs'
import { needsConditionImage } from '../src/services/importers/conditionReference.ts'
import { parseQuestions } from '../src/services/parser/questionParser.ts'
import { withoutFencedCode } from '../src/services/parser/markdownFences.ts'
import { canConfirmQuestionAnswer, hasChoiceLabelGap, hasCompleteChoiceOptions } from '../src/services/questions/questionTypes.ts'
import { isChoiceQuestion } from '../src/services/questions/visualQuestion.ts'
import { hasPendingWordMath, validateFormulaText } from '../src/services/questions/formulaValidation.ts'
import { studyMathParts } from '../src/services/questions/mathText.ts'
import { parseRichTextBlocks } from '../src/services/questions/richTextBlocks.ts'

const text = readFileSync(0, 'utf8')
const rows = parseQuestions(text).map((q, i) => {
  // Keep the original source block, including any Word anchors, until Python has bound the images.
  const values = [q.stem, ...q.options.map(o => o.text), q.type === 'code' ? '' : q.answer, q.explanation || '']
  const tables = values.flatMap(parseRichTextBlocks).filter(b => b.kind === 'table').map(b => [b.headers, ...b.rows])
  const formulas = values.flatMap(value => studyMathParts(withoutFencedCode(value), false, false))
    .filter(part => part.type === 'math')
  const invalid = hasPendingWordMath(q) || formulas.some(part =>
    validateFormulaText(part.source, '', q.id, i, { infer: false }).length > 0)
  return {
    question: q, tables, formulas: formulas.map(part => part.source), invalid,
    needsConditionImage: needsConditionImage(q.stem, q.passage),
    incompleteOptions: (isChoiceQuestion(q) && (!hasCompleteChoiceOptions(q.options) || hasChoiceLabelGap(q.options))) ||
      (['reading', 'passage_cloze'].includes(q.type) && q.options.length === 1),
    confirmed: canConfirmQuestionAnswer(q),
  }
})
process.stdout.write(JSON.stringify(rows))
