import type { ParsedQuestion } from '../../types'
import { parseRichTextBlocks } from '../questions/richTextBlocks'

// Require a directional reference, a figure number or a concrete reference verb.
// In particular, "数据表" and "基本表项" are terms, not references to a missing table.
const REFERENCE_PATTERNS = [
  /(?:上|下|左|右|附)\s*(图)(?![书像形论解])/g,
  /(?:上|下|左|右|附)\s*(表)(?![面达示现述项化])/g,
  /(?:见|如|参看|参照|结合|观察|根据|按照|该|此|本|(?<!数)据)\s*(?:题\s*)?([图表])(?=\s*(?:所示|所列|中|可知|计算|回答|分析|判断|求|说明|写出|选择|确定|推断|完成|[，。,:：、]|$))/g,
  /([图表])\s*(?:\(\s*)?[0-9一二三四五六七八九十]+(?:[-－—.][0-9一二三四五六七八九十]+)*(?![级阶维次个])/g,
]

export function referencesCondition(text: string, hasTable = false): boolean {
  const prompt = text.normalize('NFKC')
  if (/(?:figure|diagram|graph)\s+(?:above|below|\d)/i.test(prompt)) return true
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
