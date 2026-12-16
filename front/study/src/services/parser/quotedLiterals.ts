// Keep in sync with question_candidates._LITERALS. Only mask balanced, single-line
// literals. An apostrophe in "don't" must not hide an answer later on the line.
const literal = /(?<!\\)"(?:\\.|[^"\\\r\n])*"|(?<![a-zA-Z0-9\\])[furbFURB]{0,2}'(?:\\.|[^'\\\r\n])*'|(?<!\\)`(?:\\.|[^`\\\r\n])*`|“[^“”\r\n]*”|‘[^‘’\r\n]*’/g

/** Search this copy for labels, then slice the original using the same UTF-16 offsets. */
export function maskQuotedLiterals(text: string) {
  return text.replace(literal, value => '\uFFFC'.repeat(value.length))
}

// Mirror question_candidates._ANSWER_INSTRUCTION. Preserve offsets for any
// actual answer printed after the options on the same line.
const answerInstruction = new RegExp(
  '(?:' + /\b(?:choose|select|pick|mark|circle|write|give|enter|state|provide)\s+/.source
  + /(?:(?:the|your|an?|one|all)\s+)?/.source
  + /(?:(?:correct|incorrect|best|right|wrong|final|(?:most\s+)?appropriate)\s+)?answers?/.source
  + '|' + /(?:选择|选出|圈出|找出|写出|给出|填写|填入)\s*(?:(?:你的|您的|正确的?|错误的?|最佳的?)\s*)?答案/.source + ')'
  + /(?=\s*(?:$|[:：]\s*(?:$|_{2,}|A\s*[.)）、．。]\s*\S)))/.source,
  'gi',
)

export function maskPromptReferences(text: string) {
  return maskQuotedLiterals(text).replace(answerInstruction, value => '\uFFFC'.repeat(value.length))
}
