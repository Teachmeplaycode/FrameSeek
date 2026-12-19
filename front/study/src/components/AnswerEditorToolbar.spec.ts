import { enableAutoUnmount, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { h } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AnswerEditorToolbar from './AnswerEditorToolbar.vue'
import MathSymbolPalette, { type MathSymbolGroup } from './MathSymbolPalette.vue'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.useRealTimers()
  document.body.innerHTML = ''
})

const button = (wrapper: VueWrapper<any>, label: string) => wrapper.find<HTMLButtonElement>(`button[aria-label="${label}"]`)
const isDisabled = (target: DOMWrapper<HTMLButtonElement>) => target.element.disabled
const labels = (wrapper: VueWrapper<any>, scope = '') =>
  wrapper.findAll(`${scope} button`).map((item) => item.attributes('aria-label'))

/** True when pressing the element would leave the editor's focus and selection alone. */
function keepsFocus(element: Element) {
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  element.dispatchEvent(event)
  return event.defaultPrevented
}

describe('AnswerEditorToolbar', () => {
  const full = {
    title: '输入你的答案', hasContent: true, canUndo: true, canRedo: true,
    showHistory: true, showFormat: true, showSymbols: true, showPreview: true, showExpand: true, showCopy: true, showClear: true,
  }
  const mountToolbar = (props = {}, slots = {}) =>
    mount(AnswerEditorToolbar, { props: { ...full, ...props }, slots, attachTo: document.body })

  it('shows the title and requirement, and can hide the title alone', async () => {
    const wrapper = mountToolbar({ requirement: '不少于800字' })
    expect(wrapper.get('.ae-toolbar__title').text()).toBe('输入你的答案')
    expect(wrapper.get('.ae-toolbar__requirement').text()).toBe('题干要求：不少于800字')

    await wrapper.setProps({ hideTitle: true })
    expect(wrapper.find('.ae-toolbar__title').exists()).toBe(false)
    expect(wrapper.find('.ae-toolbar__requirement').exists()).toBe(true)

    await wrapper.setProps({ requirement: '' })
    expect(wrapper.find('.ae-toolbar__heading').exists()).toBe(false)
  })

  it('enables undo and redo independently', async () => {
    const wrapper = mountToolbar({ canRedo: false })
    expect(isDisabled(button(wrapper, '撤销'))).toBe(false)
    expect(isDisabled(button(wrapper, '重做'))).toBe(true)
    expect(button(wrapper, '撤销').attributes('title')).toContain('⌘Z / Ctrl+Z')
    expect(button(wrapper, '重做').attributes('title')).toContain('⌘⇧Z / Ctrl+Y')
    await button(wrapper, '撤销').trigger('click')
    await button(wrapper, '重做').trigger('click')
    expect(wrapper.emitted('undo')).toHaveLength(1)
    expect(wrapper.emitted('redo')).toBeUndefined()

    await wrapper.setProps({ canUndo: false, canRedo: true })
    expect(isDisabled(button(wrapper, '撤销'))).toBe(true)
    await button(wrapper, '重做').trigger('click')
    expect(wrapper.emitted('redo')).toHaveLength(1)
  })

  it('emits the everyday format commands', async () => {
    const wrapper = mountToolbar()
    for (const label of ['加粗', '斜体', '有序分点', '无序要点', '行内公式']) await button(wrapper, label).trigger('click')
    expect(wrapper.emitted('command')).toEqual([['bold'], ['italic'], ['orderedList'], ['bulletList'], ['inlineMath']])

    await wrapper.setProps({ showSymbols: false })
    expect(button(wrapper, '行内公式').exists()).toBe(false)
  })

  it('never takes focus from the editor when pressed', async () => {
    const wrapper = mountToolbar({ canUndo: false }, { extra: () => h('button', { 'aria-label': '填入正式答案' }, '填入') })
    await button(wrapper, '更多插入').trigger('click')
    const all = wrapper.findAll('button')
    expect(all.length).toBeGreaterThan(20)
    for (const item of all) expect(keepsFocus(item.element), item.attributes('aria-label')).toBe(true)
    // Disabled buttons let the press through to the bar itself.
    expect(keepsFocus(wrapper.get('[role="toolbar"]').element)).toBe(true)
  })

  it('runs every structural command from the more menu', async () => {
    const wrapper = mountToolbar()
    const trigger = button(wrapper, '更多插入')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)

    const expected = {
      三级小标题: 'heading', 引用块: 'quote', 行内代码: 'inlineCode', 代码块: 'codeBlock', 块级公式: 'blockMath',
      插入表格: 'table', 分隔线: 'rule', 增加缩进: 'indent', 减少缩进: 'outdent',
    }
    for (const [label, command] of Object.entries(expected)) {
      await trigger.trigger('click')
      expect(trigger.attributes('aria-expanded')).toBe('true')
      expect(labels(wrapper, '[role="menu"]')).toEqual(Object.keys(expected))
      await button(wrapper, label).trigger('click')
      expect(wrapper.emitted('command')?.at(-1)).toEqual([command])
      expect(wrapper.find('[role="menu"]').exists()).toBe(false)
    }
  })

  it('closes the more menu on an outside press or Escape', async () => {
    const wrapper = mountToolbar()
    const outerKeydown = vi.fn()
    document.body.addEventListener('keydown', outerKeydown)

    await button(wrapper, '更多插入').trigger('click')
    await wrapper.get('[role="menu"]').trigger('pointerdown')
    expect(wrapper.find('[role="menu"]').exists()).toBe(true)
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)

    await button(wrapper, '更多插入').trigger('click')
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
    expect(outerKeydown).not.toHaveBeenCalled()

    // With the menu closed, Escape belongs to the page again.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(outerKeydown).toHaveBeenCalledTimes(1)
    document.body.removeEventListener('keydown', outerKeydown)
  })

  it('moves focus into the menu for keyboard users only', async () => {
    const wrapper = mountToolbar()
    const editor = document.body.appendChild(document.createElement('textarea'))
    const trigger = button(wrapper, '更多插入')

    const pointerClick = async () => {
      trigger.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      await wrapper.vm.$nextTick()
    }
    editor.focus()
    await pointerClick()
    expect(wrapper.find('[role="menu"]').exists()).toBe(true)
    expect(document.activeElement).toBe(editor)
    await pointerClick()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)

    trigger.element.focus()
    await trigger.trigger('keydown', { key: 'ArrowDown' })
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('三级小标题'))
    const menu = wrapper.get('[role="menu"]')
    await menu.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('引用块')
    await menu.trigger('keydown', { key: 'End' })
    expect(document.activeElement?.getAttribute('aria-label')).toBe('减少缩进')
    await menu.trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  })

  it('is one Tab stop with arrow, Home and End navigation that skips disabled buttons', async () => {
    const wrapper = mountToolbar({ canRedo: false }, { extra: () => h('button', { 'aria-label': '填入正式答案' }, '填入') })
    const bar = wrapper.get('[role="toolbar"]')
    const stops = () => bar.findAll('button').filter((item) => item.element.tabIndex === 0 && !isDisabled(item as never))
      .map((item) => item.attributes('aria-label'))
    const press = async (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await wrapper.vm.$nextTick()
      return document.activeElement?.getAttribute('aria-label')
    }
    expect(stops()).toEqual(['撤销'])
    button(wrapper, '撤销').element.focus()
    expect(await press('ArrowRight')).toBe('加粗')
    expect(stops()).toEqual(['加粗'])
    expect(await press('ArrowLeft')).toBe('撤销')
    expect(await press('ArrowLeft')).toBe('清空内容')
    expect(await press('Home')).toBe('撤销')
    expect(await press('End')).toBe('清空内容')

    // The remembered stop moves on when its button becomes unavailable.
    await wrapper.setProps({ hasContent: false })
    expect(stops()).toEqual(['撤销'])
  })

  it('reflects the symbols, preview and enlarged states', async () => {
    const wrapper = mountToolbar()
    const symbols = button(wrapper, '常用符号与公式')
    expect(symbols.attributes('aria-expanded')).toBe('false')
    expect(button(wrapper, '预览效果').attributes('aria-pressed')).toBe('false')
    expect(button(wrapper, '专注放大').attributes('aria-pressed')).toBe('false')
    await symbols.trigger('click')
    await button(wrapper, '预览效果').trigger('click')
    await button(wrapper, '专注放大').trigger('click')

    await wrapper.setProps({ symbolsOpen: true, expanded: true })
    expect(symbols.attributes('aria-expanded')).toBe('true')
    expect(button(wrapper, '退出放大').attributes('aria-pressed')).toBe('true')
    await button(wrapper, '退出放大').trigger('click')

    await button(wrapper, '更多插入').trigger('click')
    await wrapper.setProps({ previewMode: true })
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
    expect(button(wrapper, '返回编辑').attributes('aria-pressed')).toBe('true')
    // There is no selection to format while the preview is showing.
    for (const label of ['加粗', '更多插入', '常用符号与公式']) expect(isDisabled(button(wrapper, label))).toBe(true)
    await button(wrapper, '返回编辑').trigger('click')

    expect(wrapper.emitted('toggleSymbols')).toHaveLength(1)
    expect(wrapper.emitted('togglePreview')).toHaveLength(2)
    expect(wrapper.emitted('toggleExpand')).toHaveLength(2)
  })

  it('confirms a copy for 1.5 seconds once the host reports success', async () => {
    vi.useFakeTimers()
    const wrapper = mountToolbar()
    await button(wrapper, '复制内容').trigger('click')
    expect(wrapper.emitted('copy')).toHaveLength(1)
    expect(button(wrapper, '已复制').exists()).toBe(false)

    await wrapper.setProps({ copied: true })
    expect(button(wrapper, '已复制').exists()).toBe(true)
    expect(wrapper.get('[role="status"]').text()).toBe('已复制')
    await vi.advanceTimersByTimeAsync(1499)
    expect(button(wrapper, '已复制').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(button(wrapper, '复制内容').exists()).toBe(true)

    await button(wrapper, '复制内容').trigger('click')
    expect(button(wrapper, '已复制').exists()).toBe(true)

    await wrapper.setProps({ hasContent: false })
    expect(button(wrapper, '已复制').exists()).toBe(false)
  })

  it('switches between clearing and restoring', async () => {
    const wrapper = mountToolbar()
    await button(wrapper, '清空内容').trigger('click')
    expect(wrapper.emitted('clear')).toHaveLength(1)

    await wrapper.setProps({ hasContent: false })
    expect(isDisabled(button(wrapper, '清空内容'))).toBe(true)

    await wrapper.setProps({ canRestoreClear: true })
    expect(button(wrapper, '清空内容').exists()).toBe(false)
    await button(wrapper, '撤销清空').trigger('click')
    expect(wrapper.emitted('restoreClear')).toHaveLength(1)

    await wrapper.setProps({ hasContent: true })
    expect(button(wrapper, '撤销清空').exists()).toBe(false)
    expect(isDisabled(button(wrapper, '清空内容'))).toBe(false)
  })

  it('keeps only the core tools when compact, plus a way out of active modes', async () => {
    const wrapper = mountToolbar({ compact: true })
    expect(labels(wrapper)).toEqual(['撤销', '重做', '有序分点', '无序要点', '常用符号与公式', '复制内容', '清空内容'])
    await wrapper.setProps({ previewMode: true, expanded: true })
    expect(labels(wrapper)).toEqual(expect.arrayContaining(['返回编辑', '退出放大']))
  })

  it('drops editing tools when read-only and disables them when disabled', async () => {
    const wrapper = mountToolbar({ readonly: true }, { 'math-tools': '<button aria-label="插入分数">a/b</button>' })
    expect(labels(wrapper)).toEqual(['预览效果', '专注放大', '复制内容'])

    await wrapper.setProps({ readonly: false, disabled: true })
    const enabled = wrapper.findAll<HTMLButtonElement>('button').filter((item) => !isDisabled(item))
      .map((item) => item.attributes('aria-label'))
    expect(enabled).toEqual(['插入分数', '预览效果', '专注放大', '复制内容'])
    await button(wrapper, '加粗').trigger('click')
    await button(wrapper, '更多插入').trigger('click')
    expect(wrapper.emitted('command')).toBeUndefined()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
  })

  it('hosts formula shortcuts and tells them when editing is locked', async () => {
    const insert = vi.fn()
    const wrapper = mountToolbar({ showFormat: false }, {
      'math-tools': ({ disabled }: { disabled: boolean }) => h('button', { 'aria-label': '插入分数', disabled, onClick: insert }),
    })
    expect(labels(wrapper).slice(0, 4)).toEqual(['撤销', '重做', '插入分数', '常用符号与公式'])
    await button(wrapper, '插入分数').trigger('click')
    expect(insert).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ disabled: true })
    expect(isDisabled(button(wrapper, '插入分数'))).toBe(true)
  })
})

describe('MathSymbolPalette', () => {
  const symbol = (id: string, name: string, glyph: string, latexInput: string, keywords?: string[]) =>
    ({ id, name, symbol: glyph, latexInput, textBefore: glyph, keywords })
  const groups: MathSymbolGroup[] = [
    { id: 'common', label: '常用', items: [
      symbol('fraction', '分数', 'fraction', '\\frac{#0}{#?}', ['分式']),
      symbol('pi', '圆周率', 'π', '\\pi', ['pi']),
    ] },
    { id: 'calculus', label: '微积分', items: [
      symbol('integral', '不定积分', '∫dx', '\\int #0\\,\\mathrm{d}x', ['积分']),
      symbol('limit', '极限', 'lim', '\\lim_{x \\to #?} #0'),
    ] },
    { id: 'logic', label: '关系逻辑', items: [symbol('geq', '大于等于', '≥', '\\geq')] },
    { id: 'greek', label: '希腊字母', items: [
      symbol('pi-greek', '圆周率', 'π', '\\pi', ['pi']),
      symbol('Alpha', 'Alpha', 'Α', '\\mathrm{A}'),
      symbol('alpha', 'alpha', 'α', '\\alpha', ['阿尔法']),
    ] },
  ]
  const mountPalette = (props = {}) => mount(MathSymbolPalette, { props: { groups, ...props }, attachTo: document.body })
  const names = (wrapper: VueWrapper<any>) => wrapper.findAll('.math-palette__item').map((item) => item.attributes('title'))
  const selectedTab = (wrapper: VueWrapper<any>) => wrapper.findAll('[role="tab"][aria-selected="true"]').map((tab) => tab.text())

  it('starts on the first or requested category and switches by click or arrow key', async () => {
    const wrapper = mountPalette()
    expect(selectedTab(wrapper)).toEqual(['常用'])
    expect(names(wrapper)).toEqual(['分数', '圆周率'])
    expect(wrapper.get('button[aria-label="插入分数"] .math-palette__fraction').text()).toBe('ab')

    await wrapper.findAll('[role="tab"]')[1].trigger('click')
    expect(names(wrapper)).toEqual(['不定积分', '极限'])
    await wrapper.get('[role="tablist"]').trigger('keydown', { key: 'ArrowRight' })
    expect(selectedTab(wrapper)).toEqual(['关系逻辑'])
    expect(document.activeElement?.textContent?.trim()).toBe('关系逻辑')

    await wrapper.setProps({ activeGroupId: 'greek' })
    expect(selectedTab(wrapper)).toEqual(['希腊字母'])
    await wrapper.setProps({ activeGroupId: 'gone' })
    expect(selectedTab(wrapper)).toEqual(['常用'])
  })

  it.each([
    ['积分', ['不定积分']],
    ['微积', ['不定积分', '极限']],
    ['大于', ['大于等于']],
    ['极限', ['极限']],
    ['阿尔法', ['alpha']],
    ['ALPHA', ['Alpha', 'alpha']],
    ['frac', ['分数']],
    ['\\geq', ['大于等于']],
    ['pi', ['圆周率']],
  ])('finds %s across categories', async (query, expected) => {
    const wrapper = mountPalette()
    await wrapper.get('input').setValue(query)
    expect(names(wrapper)).toEqual(expected)
    expect(selectedTab(wrapper)).toEqual([])
  })

  it('explains an empty search and returns to the category when a tab is picked', async () => {
    const wrapper = mountPalette()
    await wrapper.get('input').setValue('不存在的符号')
    expect(wrapper.get('.math-palette__empty').text()).toContain('未找到匹配符号')
    await wrapper.findAll('[role="tab"]')[2].trigger('click')
    expect(wrapper.get('input').element.value).toBe('')
    expect(names(wrapper)).toEqual(['大于等于'])
  })

  it('selects a symbol without taking focus', async () => {
    const wrapper = mountPalette()
    const item = button(wrapper, '插入圆周率')
    expect(keepsFocus(item.element)).toBe(true)
    await item.trigger('click')
    expect(wrapper.emitted('select')).toEqual([[groups[0].items[1]]])

    await wrapper.setProps({ disabled: true })
    await item.trigger('click')
    expect(isDisabled(item)).toBe(true)
    expect(wrapper.emitted('select')).toHaveLength(1)
  })

  it('picks the best match on Enter, but not while an input method is composing', async () => {
    const wrapper = mountPalette()
    const input = wrapper.get('input')
    await input.trigger('keydown', { key: 'Enter' })
    await input.setValue('极限')
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(wrapper.emitted('select')).toBeUndefined()
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.emitted('select')).toEqual([[groups[1].items[1]]])
  })

  it('clears the search on the first Escape and closes on the next', async () => {
    const wrapper = mountPalette()
    const input = wrapper.get('input')
    await input.setValue('积分')
    await input.trigger('keydown', { key: 'Escape' })
    expect(input.element.value).toBe('')
    expect(wrapper.emitted('close')).toBeUndefined()
    await input.trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('close')).toHaveLength(1)

    await button(wrapper, '插入分数').trigger('keydown', { key: 'Escape' })
    await button(wrapper, '关闭符号面板').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(3)
  })

  it('can hide the search box', () => {
    expect(mountPalette({ searchable: false }).find('input').exists()).toBe(false)
  })
})
