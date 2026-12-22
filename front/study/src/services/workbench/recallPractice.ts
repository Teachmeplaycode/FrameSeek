import type { KnowledgePoint } from '../../types'
import { knowledgeRecallText } from '../knowledge/recitation'

export const recallStyles = {
  auto: '自动适配',
  reasoning: '概念辨析',
  application: '应用推演',
}
export type RecallStyle = keyof typeof recallStyles

export function recallPrompt(point: KnowledgePoint, style: RecallStyle, previous?: string) {
  const focus = {
    auto: '按内容选择最有助于理解的题型和作答方式，可使用表格、排序、操作或短答。',
    reasoning: '以易混淆的概念或常见误解出一道辨析题，让我判断并说明理由。',
    application: '出一道具体的情境应用题，让我动手计算、推演过程或解决问题。给齐必要数据。',
  }
  const text = [
    '只考查以下知识点，出一道两分钟左右能完成的检索练习。' + focus[style],
    '不要直接展示笔记或答案。题目要自洽，独立于笔记也能理解并评阅。',
    previous && '换个情境和问法，避免重复上一题：' + Array.from(previous).slice(0, 350).join(''),
    '知识点：' + point.title,
    point.chapter && '所属章节：' + point.chapter,
    knowledgeRecallText(point),
  ].filter(Boolean).join('\n')
  return Array.from(text).slice(0, 4000).join('')
}
