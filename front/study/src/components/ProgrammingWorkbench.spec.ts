import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { beforeEach, expect, it, vi } from 'vitest'
import type { CodeRunResult, QuizQuestion } from '../types'
import { runCode } from '../services/judge/codeJudge'
import ProgrammingWorkbench from './ProgrammingWorkbench.vue'

const controls = vi.hoisted(() => ({
  format: vi.fn(), complete: vi.fn(), accept: vi.fn(), dismiss: vi.fn(),
  updateWorkspace: vi.fn(), reviewCode: vi.fn(), writeLocal: vi.fn(),
  publicStudyMode: vi.fn(), publicStudySignedIn: vi.fn(),
}))
vi.mock('../services/studyIdentity', () => controls)
vi.mock('../stores/review', () => ({
  useReviewStore: () => ({ ...controls, answerWorkspaces: {}, codeReviews: {}, assetUrls: {} }),
}))
vi.mock('../services/db/browserStorage', () => ({ readLocal: () => 'off', writeLocal: controls.writeLocal }))
vi.mock('../services/judge/codeJudge', () => ({ runCode: vi.fn() }))

const editor = defineComponent({
  name: 'EditorStub',
  emits: ['assistStatus', 'formatted'],
  setup(_, { expose }) {
    expose(controls)
    return () => h('div', { class: 'code-editor-host' })
  },
})
const sample = { input: '2 3', expected: '5', public: true }
const hidden = { input: '1 4', expected: '5', public: false }
const result: CodeRunResult = { verdict: 'accepted', passed: 1, total: 1, durationMs: 8, cases: [] }

function fixture(tests = [sample, hidden]) {
  const question: QuizQuestion = {
    id: 'code', type: 'code', sourceType: 'code', stem: '输入两个数，输出它们的和。',
    options: [], raw: '', answer: '', confidence: 1, warnings: [], enabled: true,
    programming: { language: 'python', tests },
  }
  const wrapper = mount(ProgrammingWorkbench, {
    attachTo: document.body,
    props: { question, language: 'python', modelValue: 'print(5)', locked: false, index: 0, total: 2 },
    global: { stubs: { CodeEditor: editor, CodeRunPanel: true, CodeReviewPanel: true, QuestionFigures: true } },
  })
  const tool = (label: string) => {
    const button = wrapper.get('button.quiz-tool[aria-label="' + label + '"]')
    expect(button.attributes('title')).toBe(label)
    expect(button.text()).toBe('')
    expect(button.classes()).not.toContain('mini-command')
    expect(button.get('svg').attributes('aria-hidden')).toBe('true')
    return button
  }
  return { wrapper, question, tool }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(runCode).mockResolvedValue(result)
})

it.each([false, true])('public code questions keep editing and samples without offering execution (signed in: %s)', async (signedIn) => {
  controls.publicStudyMode.mockReturnValue(true)
  controls.publicStudySignedIn.mockReturnValue(signedIn)
  const { wrapper, tool, question } = fixture()
  await flushPromises()
  expect(wrapper.text()).toContain('样例 1')
  expect(wrapper.text()).toContain('不运行代码')
  expect(wrapper.find('[aria-label="辅助补全"]').exists()).toBe(false)
  expect(wrapper.find('.programming-input-toolbar').exists()).toBe(false)
  expect(wrapper.findAll('button').map(button => button.text())).not.toContain('运行代码')
  expect(wrapper.findAll('button').map(button => button.text())).not.toContain('提交代码')
  expect(wrapper.find('.console-toggle').exists()).toBe(false)
  await tool('整理格式').trigger('click')
  expect(controls.format).toHaveBeenCalledOnce()
  const action = wrapper.find('.programming-actions button')
  expect(action.exists()).toBe(signedIn)
  if (signedIn) {
    expect(action.text()).toBe('AI 静态评阅')
    await action.trigger('click')
    expect(controls.reviewCode).toHaveBeenCalledWith(question)
  } else {
    expect(wrapper.text()).toContain('登录')
    expect(controls.reviewCode).not.toHaveBeenCalled()
  }
  expect(runCode).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('exposes the icon names, editor commands, assist state and completion shortcuts', async () => {
  const { wrapper, tool } = fixture()
  await flushPromises()
  const field = wrapper.getComponent(editor)
  expect(tool('整理格式').attributes('aria-keyshortcuts')).toBe('Shift+Alt+F')
  await tool('整理格式').trigger('click')
  expect(controls.format).toHaveBeenCalledOnce()
  expect(tool('辅助补全').attributes('aria-pressed')).toBe('false')
  await tool('辅助补全').trigger('click')
  expect(tool('辅助补全').attributes('aria-pressed')).toBe('true')
  expect(controls.writeLocal).toHaveBeenCalledWith('review.programming-assist', 'on')
  await tool('补一步').trigger('click')
  expect(controls.complete).toHaveBeenCalledOnce()
  field.vm.$emit('assistStatus', { phase: 'loading' })
  await flushPromises()
  expect(tool('补一步').attributes('disabled')).toBeDefined()
  expect(wrapper.get('[role=status]').text()).toBe('正在补全…')
  field.vm.$emit('assistStatus', { phase: 'ready', message: 'next()' })
  await flushPromises()
  expect(wrapper.get('.programming-completion code').text()).toBe('next()')
  expect(tool('接受').attributes('aria-keyshortcuts')).toBe('Tab')
  expect(tool('忽略').attributes('aria-keyshortcuts')).toBe('Escape')
  await tool('接受').trigger('click')
  await tool('忽略').trigger('click')
  expect(controls.accept).toHaveBeenCalledOnce()
  expect(controls.dismiss).toHaveBeenCalledOnce()
  await tool('辅助补全').trigger('click')
  expect(wrapper.find('.programming-completion').exists()).toBe(false)
  expect(controls.writeLocal).toHaveBeenLastCalledWith('review.programming-assist', 'off')
  wrapper.unmount()
})

it('keeps navigation, run and submit text and preserves input across console toggles', async () => {
  const { wrapper, tool, question } = fixture()
  expect(wrapper.findAll('.programming-tabs button').map(b => b.text())).toEqual(['题目', '代码与结果'])
  const modes = wrapper.findAll('.programming-input-toolbar button')
  expect(modes.map(b => b.text())).toEqual(['样例输入', '自定义输入'])
  const actions = wrapper.findAll('.programming-actions button')
  expect(actions.map(b => b.text())).toEqual(['运行代码', '提交代码'])
  await actions[0].trigger('click')
  await flushPromises()
  expect(runCode).toHaveBeenLastCalledWith('python', 'print(5)', [sample])
  await modes[1].trigger('click')
  await wrapper.get('textarea').setValue('6 7')
  expect(controls.updateWorkspace).toHaveBeenLastCalledWith('code', { code: { input: '6 7', mode: 'custom', tab: 'code' } })
  const close = tool('收起输入与运行结果')
  expect(close.attributes('aria-expanded')).toBe('true')
  const ids = close.attributes('aria-controls')?.split(' ') ?? []
  expect(ids).toHaveLength(2)
  const targets = ids.map(id => wrapper.get('[id="' + id + '"]'))
  await close.trigger('click')
  expect(tool('展开输入与运行结果').attributes('aria-expanded')).toBe('false')
  expect(targets.every(el => !el.isVisible())).toBe(true)
  await tool('展开输入与运行结果').trigger('click')
  expect(targets.every(el => el.isVisible())).toBe(true)
  expect(wrapper.get('textarea').element.value).toBe('6 7')
  await actions[0].trigger('click')
  await flushPromises()
  expect(runCode).toHaveBeenLastCalledWith('python', 'print(5)', [{ input: '6 7', public: true }])
  await actions[1].trigger('click')
  await flushPromises()
  expect(runCode).toHaveBeenLastCalledWith('python', 'print(5)', [sample, hidden])
  expect(wrapper.emitted('submit')).toEqual([[question, { language: 'python', source: 'print(5)', result }]])
  wrapper.unmount()
})

it('retains the AI review action for questions without tests and respects the existing lock', async () => {
  const { wrapper, tool, question } = fixture([])
  await tool('辅助补全').trigger('click')
  await wrapper.setProps({ locked: true })
  expect(tool('整理格式').attributes('disabled')).toBeDefined()
  expect(tool('补一步').attributes('disabled')).toBeDefined()
  expect(wrapper.findAll('.programming-actions button').every(b => b.attributes('disabled') !== undefined)).toBe(true)
  await wrapper.setProps({ locked: false })
  const review = wrapper.get('.programming-actions .btn-dark')
  expect(review.text()).toBe('AI 评判')
  await review.trigger('click')
  expect(controls.reviewCode).toHaveBeenCalledWith(question)
  expect(runCode).not.toHaveBeenCalled()
  wrapper.unmount()
})
