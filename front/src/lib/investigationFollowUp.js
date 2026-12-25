// Continue only a completed turn from this source. Never parse model prose,
// guess clocks, repeat an export request or replace a missing reference image.
export function investigationFollowUp(input, message, jobId, rootId) {
  const result = message?.investigation
  if (!jobId || !result?.goal || message.status !== 'done' || message.dismissed ||
    (message.source?.id || message.jobId || rootId) !== jobId) return null
  const follow = input.replace(/\s+/g, '').replace(/[呢啊吧。？?！!]+$/, '').replace(/^(?:请|帮我|麻烦|再|只)+/, '')
  const goal = { order: result.order || result.goal.order, context: result.goal.context, start: result.start, end: result.end }
  if (/^(?:第一次|首次|最早)$/.test(follow)) goal.order = 'first'
  else if (/^(?:最后一次|末次|最晚)$/.test(follow)) goal.order = 'last'
  else if (/^(?:全部|每一次|所有片段)$/.test(follow)) goal.order = 'all'
  else if (/^补查(?:最大的?)?(?:空白|间隔|缺口)$/.test(follow) && result.channel === 'visual' && result.gaps?.length) {
    const [a, b] = result.gaps[0]
    goal.start = Math.max(a, result.start)
    goal.end = Math.min(b, result.end)
  } else if (result.anchor != null && /^(?:看看|看下|查查|检查|复查)(?:前后|附近)(?:发生了什么|的?画面)?$/.test(follow)) {
    goal.start = Math.max(result.start, result.anchor - 6)
    goal.end = Math.min(result.end, result.anchor + 6)
    goal.context = 'both'
  } else if (result.anchor != null && /^补查(?:最后一段|后面|后续)$/.test(follow)) {
    goal.start = result.anchor
    goal.order = 'last'
  } else return null
  if (!(goal.end - goal.start >= .3)) return null
  if (result.photo) {
    const { image, review } = message.lookup || {}
    if (!image?.id || !review) return null
    return { goal, question: input, images: [image], review: { region: review.region } }
  }
  if (!Number.isSafeInteger(result.reference_id) || result.reference_id < 1) return null
  return { goal: { ...goal, prior: result.reference_id }, question: input }
}

export function investigationPrompts(message, jobId) {
  const result = message?.investigation
  if (!result) return []
  const prompts = []
  if (result.anchor != null) {
    prompts.push(result.order === 'first' ? '最后一次呢？' : '第一次呢？')
    if (result.goal?.context !== 'both') prompts.push('再看看前后')
  }
  const [a, b] = result.gaps?.[0] || []
  if (b - a >= 1) prompts.push('补查最大空白')
  return prompts.filter(q => investigationFollowUp(q, message, jobId, jobId))
}
