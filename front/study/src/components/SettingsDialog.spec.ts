import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { readUiPrefs } from '../services/db/uiPrefs'
import { useReviewStore } from '../stores/review'
import SettingsDialog from './SettingsDialog.vue'

vi.mock('../services/importers/aiImporter', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/importers/aiImporter')>(),
  aiRequest: vi.fn().mockResolvedValue({}),
}))

afterEach(() => { vi.unstubAllGlobals() })

it('shows the migrated default view and saves a new choice independently of grading', async () => {
  const storage = new Map([['review.ui-prefs', JSON.stringify({ quizNav: 'strip', gradingMode: 'instant', autoAdvance: false })]])
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
  })
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  store.settingsTab = 'interface'
  const wrapper = mount(SettingsDialog, { global: { plugins: [pinia], stubs: { teleport: true } } })
  try {
    await flushPromises()
    const views = wrapper.get('[role="radiogroup"]')
    expect(views.attributes('aria-label')).toBe('选题栏默认视图')
    expect(views.text()).not.toMatch(/刻度条|横条|40 题/)
    const choices = views.findAll('[role="radio"]')
    expect(choices.map(option => option.findAll('.nav-preview svg').length)).toEqual([3, 1, 1])
    expect(choices.map(option => option.get('strong').text())).toEqual(['自动', '题号网格', '题目列表'])
    expect(choices[0].text()).toContain('12 题')
    expect(choices[2].attributes('aria-checked')).toBe('true')
    await choices[1].trigger('click')
    expect(store.uiPrefs.quizNav).toBe('numbers')
    await flushPromises()
    expect(wrapper.get('[role="radio"][aria-checked="true"] strong').text()).toBe('题号网格')
    expect(readUiPrefs()).toEqual({ quizNav: 'numbers', gradingMode: 'instant', autoAdvance: false })
    await wrapper.findAll('[role="radio"]')[0].trigger('click')
    expect(readUiPrefs().quizNav).toBe('auto')
    await wrapper.findAll('[role="radio"]')[2].trigger('click')
    expect(readUiPrefs().quizNav).toBe('list')
  } finally {
    wrapper.unmount()
  }
})
