import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import EssayPaper from './EssayPaper.vue'

type EssayPaperProps = {
  modelValue: string
  language?: 'zh' | 'en'
  stem: string
  disabled?: boolean
}

function mountPaper(props: Partial<EssayPaperProps> = {}) {
  return mount(EssayPaper, {
    props: {
      modelValue: props.modelValue ?? '',
      stem: props.stem ?? '请围绕校园生活写一篇作文。',
      language: props.language,
      disabled: props.disabled,
    },
  })
}

describe('EssayPaper', () => {
  it('renders a labelled Chinese paper with effective characters and the requested length', () => {
    const wrapper = mountPaper({
      language: 'zh',
      stem: '请写一篇不少于800字的作文。',
      modelValue: '你好，世界！',
    })
    expect(wrapper.classes()).toContain('essay-box')
    expect(wrapper.find('label.essay-box textarea').exists()).toBe(true)
    expect(wrapper.get('.essay-box__title').text()).toContain('用中文写作')
    expect(wrapper.get('.essay-box__count').text()).toContain('4')
    expect(wrapper.get('.essay-box__requirement').text()).toContain('不少于800字')
    expect(wrapper.get('textarea').attributes('lang')).toBe('zh')
    expect(wrapper.get('textarea').attributes('maxlength')).toBeUndefined()
  })

  it('counts English words and shows the requested word count', () => {
    const wrapper = mountPaper({
      language: 'en',
      stem: 'Write at least 120 words.',
      modelValue: 'Hello world, it is fine.',
    })
    expect(wrapper.get('.essay-box__title').text()).toContain('用英文写作')
    expect(wrapper.get('.essay-box__count').text()).toContain('5')
    expect(wrapper.get('.essay-box__requirement').text()).toContain('120 words')
    expect(wrapper.get('textarea').attributes('lang')).toBe('en')
  })

  it('keeps the original prompt when no language is supplied', () => {
    const wrapper = mountPaper({ stem: '写一篇作文。' })
    expect(wrapper.get('.essay-box__title').text()).toContain('输入你的作文')
    expect(wrapper.get('textarea').attributes('lang')).toBeUndefined()
    expect(wrapper.find('.essay-box__requirement').exists()).toBe(false)
  })

  it('emits the raw string, never truncates, and warns above 12000 characters', async () => {
    const long = 'a'.repeat(12001)
    const wrapper = mountPaper({ language: 'zh', modelValue: long })
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toHaveLength(12001)
    expect(wrapper.get('.essay-box__limit').text()).toContain('12000')
    expect(wrapper.get('.essay-box__limit').text()).toContain('送评上限')
    await wrapper.get('textarea').setValue('第一行\n第二行')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['第一行\n第二行'])
  })

  it('lets Tab and Escape bubble without preventing their default action', () => {
    const wrapper = mountPaper({ language: 'en' })
    let bubbled = 0
    wrapper.element.addEventListener('keydown', () => { bubbled += 1 })
    for (const key of ['Tab', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      wrapper.get('textarea').element.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(bubbled).toBe(2)
  })

  it('keeps composition input intact', async () => {
    const wrapper = mountPaper({ language: 'zh' })
    const textarea = wrapper.get('textarea')
    await textarea.trigger('compositionstart')
    await textarea.setValue('中文输入')
    await textarea.trigger('compositionend')
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['中文输入'])
  })

  it('counts Unicode code points at the submission boundary', () => {
    const wrapper = mountPaper({ modelValue: '文'.repeat(11999) + '𠮷', stem: '不超过12000字' })
    expect(wrapper.find('.essay-box__limit').exists()).toBe(false)
    expect(wrapper.get('.essay-box__requirement').text()).toBe('题干要求：不超过12000字')
  })

  it('honours disabled without dropping the draft', () => {
    const wrapper = mountPaper({ language: 'en', disabled: true, modelValue: 'Draft text' })
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
    expect((wrapper.get('textarea').element as HTMLTextAreaElement).value).toBe('Draft text')
  })
})
