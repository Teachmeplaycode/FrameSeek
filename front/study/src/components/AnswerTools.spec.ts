import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { useReviewStore } from '../stores/review'
import type { QuizQuestion } from '../types'
import AnswerAssist from './AnswerAssist.vue'
import DrawingPad from './DrawingPad.vue'
import MathAnswerFields from './MathAnswerFields.vue'
import QuizCard from './QuizCard.vue'

const question: QuizQuestion = {
  id: 'tools', type: 'short', sourceType: 'short', stem: '填表并说明。', options: [],
  raw: '', answer: '', enabled: true, warnings: [], confidence: 1,
}

function tool(wrapper: VueWrapper, label: string) {
  const button = wrapper.get('button.quiz-tool[aria-label="' + label + '"]')
  expect(button.attributes('title')).toContain(label)
  expect(button.get('svg').attributes('aria-hidden')).toBe('true')
  expect(button.text()).toBe('')
  return button
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('labels the next layout action and keeps scratch tools distinct from formal fields', async () => {
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  store.quizQuestions = [question]
  const wrapper = mount(QuizCard, { props: { question, index: 0, total: 1, value: '' }, global: { plugins: [pinia] } })
  try {
    await tool(wrapper, '上下排列').trigger('click')
    expect(store.answerWorkspaces.tools.conditions).toBe('top')
    await tool(wrapper, '左右排列').trigger('click')
    await tool(wrapper, '取消固定').trigger('click')
    expect(tool(wrapper, '固定题面').attributes('aria-pressed')).toBe('false')
    expect(wrapper.get('.answer-grid strong').text()).toContain('随卷提交')
    await tool(wrapper, '加一行').trigger('click')
    await tool(wrapper, '加一列').trigger('click')
    expect(store.answerWorkspaces.tools.table).toHaveLength(5)
    expect(store.answerWorkspaces.tools.table?.[0]).toHaveLength(4)
    await wrapper.findAll('[role=tab]')[1].trigger('click')
    expect(wrapper.text()).toContain('不交卷、不评分')
    expect(tool(wrapper, '便笺').attributes('aria-pressed')).toBe('true')
    expect(tool(wrapper, '草图').attributes('aria-pressed')).toBe('false')
    await tool(wrapper, '表格').trigger('click')
    await wrapper.get('.scratchpad button[aria-label="加一列"]').trigger('click')
    expect(store.answerWorkspaces.tools.scratchTable?.[0]).toHaveLength(4)
    await tool(wrapper, '时间轴').trigger('click')
    expect(tool(wrapper, '时间轴').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('.scratchpad button[aria-label="加一列"]').exists()).toBe(false)
    expect(wrapper.emitted('answer')).toHaveLength(2)
  } finally {
    wrapper.unmount()
  }
})

it('preserves board locks, the grid toggle and the effect of replacing a drawing', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const wrapper = mount(DrawingPad, { props: { modelValue: '' } })
  expect(tool(wrapper, '撤销').attributes('disabled')).toBeDefined()
  expect(tool(wrapper, '清空').attributes('disabled')).toBeDefined()
  await tool(wrapper, '坐标网格').trigger('click')
  expect(tool(wrapper, '坐标网格').attributes('aria-pressed')).toBe('true')
  wrapper.unmount()

  const media = mount(MathAnswerFields, { props: { modelValue: ['', '步骤', ''] }, global: { stubs: { DrawingPad: true } } })
  expect(media.get('button[aria-label="插入图片"]').isVisible()).toBe(true)
  await media.setProps({ type: 'drawing' })
  expect(tool(media, '上传作图图片').isVisible()).toBe(true)
  await media.setProps({ modelValue: ['', '步骤', 'data:image/png;base64,abc'] })
  expect(tool(media, '用图片替换画图').isVisible()).toBe(true)
  expect(media.get('[role=status]').text()).toContain('替换当前画图')
  await media.setProps({ modelValue: ['', '步骤', 'data:image/jpeg;base64,abc'] })
  expect(tool(media, '更换图片').isVisible()).toBe(true)
  await tool(media, '移除图片').trigger('click')
  expect(media.emitted('update:modelValue')).toEqual([[['', '步骤', '']]])
  media.unmount()
})

it('keeps hint limits, displayed penalties and explicit acceptance of continuations', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ text: '示例建议' })))
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  const writing = { ...question, type: 'writing' as const, sourceType: 'writing' as const }
  const wrapper = mount(AnswerAssist, { props: { question: writing, value: '开头' }, global: { plugins: [pinia] } })
  try {
    await tool(wrapper, '续写一句').trigger('click')
    await flushPromises()
    await tool(wrapper, '忽略续写').trigger('click')
    expect(store.hintUsage.tools).toBeUndefined()
    await tool(wrapper, '续写一句').trigger('click')
    await flushPromises()
    await tool(wrapper, '接受续写').trigger('click')
    expect(wrapper.emitted('insert')).toEqual([['示例建议']])
    expect(wrapper.text()).toContain('本题计分 ×0.85')
    expect(wrapper.text()).toContain('下次 ×0.70')
    for (const label of ['给个提示', '更具体一点', '更具体一点']) {
      await tool(wrapper, label).trigger('click')
      await flushPromises()
    }
    expect(tool(wrapper, '提示已用完').attributes('disabled')).toBeDefined()
    expect(wrapper.get('.assist-tools small').text()).toContain('提示已用完')
    expect(store.hintUsage.tools).toBe(4)
    expect(wrapper.text()).toContain('本题计分 ×0.40')
  } finally {
    wrapper.unmount()
  }
})
