import type { ParsedQuestion } from '../../types'
import { parseRichTextBlocks } from '../questions/richTextBlocks'

// Capture 图 and 表 separately: an embedded data table cannot supply a diagram.
const REFERENCE_PATTERNS = [
  // Explicit cues do not require a particular label or a verb after 图.
  /(?:上|下|左|右|附|见|如|参看|参照|结合|观察|根据|按照|(?<!数)据)\s*(?:题\s*)?(图)(?![书像形论解灵标层谱纸库案]|的定义)/g,
  /(?:上|下|左|右|附)\s*(表)(?![面达示现述项化])/g,
  /(?:见|如|参看|参照|结合|观察|根据|按|按照|由|该|此|本|(?<!数)据)\s*([图表])(?=\s*(?:所示|所列|中|可知|计算|回答|分析|判断|求|说明|写出|选择|确定|推断|完成|[，。,:：、]|$))/g,
  /([图表])\s*(?:\(\s*[a-zA-Z甲乙丙丁戊己庚辛壬癸]\s*\)|[a-zA-Z甲乙丙丁戊己庚辛壬癸](?=\s*(?:所示|所列|中|可知|[，。,:：、]|$)))/g,
  /([图表])\s*(?:\(\s*)?[0-9一二三四五六七八九十]+(?:[-－—.][0-9一二三四五六七八九十]+)*(?![级阶维次个])/g,
]

export function referencesCondition(text: string, hasTable = false): boolean {
  const prompt = text.normalize('NFKC')
  if (/\b(?:figure|image|diagram|chart|graph)\s+(?:above\b|below\b|shown\b|\d|\([a-z]\))/i.test(prompt) ||
    /\b(?:[Ff]igure|[Dd]iagram|[Cc]hart|[Gg]raph)\s+[A-Z]\b/.test(prompt) ||
    /\bshown in (?:the )?(?:following )?(?:figure|image|diagram|chart|graph)\b/i.test(prompt)) return true
  if (!hasTable && /\btable\s+(?:above\b|below\b|shown\b|\d)/i.test(prompt)) return true
  return REFERENCE_PATTERNS.some(pattern => {
    for (const match of prompt.matchAll(pattern)) if (!hasTable || match[1] === '图') return true
    return false
  })
}

/** Parse each field separately so fences and tables cannot spill into the next field. */
export function needsConditionImage(...fields: (string | undefined)[]): boolean {
  const blocks = fields.flatMap(text => text ? parseRichTextBlocks(text) : [])
  const hasTable = blocks.some(block => block.kind === 'table' && block.rows.length > 0)
  const dependsOnImage = (text: string) => referencesCondition(text.replace(/`[^`\n]*`/g, ''), hasTable)
  return blocks.some(block => {
    if (block.kind === 'code') return false
    if (block.kind === 'text') return dependsOnImage(block.text)
    return block.headers.some(dependsOnImage) || block.rows.some(row => row.some(dependsOnImage))
  })
}

/** Only a table visible before submission can supply the conditions for an answer. */
export function promptNeedsImage(q: Pick<ParsedQuestion, 'stem' | 'passage' | 'options'>): boolean {
  return needsConditionImage(q.stem, q.passage, ...q.options.map(option => option.text))
}
