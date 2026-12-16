// Keep in sync with question_candidates._LITERALS. Only mask balanced, single-line
// literals. An apostrophe in "don't" must not hide an answer later on the line.
const literal = /(?<!\\)"(?:\\.|[^"\\\r\n])*"|(?<![a-zA-Z0-9\\])[furbFURB]{0,2}'(?:\\.|[^'\\\r\n])*'|(?<!\\)`(?:\\.|[^`\\\r\n])*`|“[^“”\r\n]*”|‘[^‘’\r\n]*’/g

/** Search this copy for labels, then slice the original using the same UTF-16 offsets. */
export function maskQuotedLiterals(text: string) {
  return text.replace(literal, value => '\uFFFC'.repeat(value.length))
}
