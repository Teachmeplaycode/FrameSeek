import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import App from './App.vue'
import { useReviewStore } from './stores/review'

// The library and its draft reader must work without loading the formula renderer.
vi.mock('katex', () => { throw new Error('Unexpected KaTeX import on the landing page') })
const loadPreview = vi.hoisted(() => vi.fn(() => { throw new Error('Preview chunk unavailable') }))
vi.mock('./slides/PreviewSlide.vue', () => loadPreview())

it('opens the embedded library without preview assets and reports a failed page load', async () => {
  const host = document.createElement('iframe')
  document.body.append(host)
  vi.stubGlobal('parent', host.contentWindow)
  vi.stubGlobal('scrollTo', vi.fn())
  const pinia = createPinia()
  const store = useReviewStore(pinia)
  vi.spyOn(store, 'init').mockResolvedValue(undefined)
  const errorHandler = vi.fn()
  const wrapper = mount(App, { global: { plugins: [pinia], config: { errorHandler } } })
  try {
    // Which page to open is the host's to say. Before that there is none that could take a tap.
    await flushPromises()
    expect(wrapper.find('nav, .view').exists()).toBe(false)
    window.dispatchEvent(new MessageEvent('message', { origin: location.origin, source: host.contentWindow,
      data: { channel: 'frameseek-study', type: 'open-library', requestId: 'shelf' } }))
    await vi.waitFor(() => expect(wrapper.get('.library-page h1').text()).toBe('我的题库'))
    expect(loadPreview).not.toHaveBeenCalled()

    store.unlockTo(1)
    // Part of a page can get lost on a poor line, so it is asked for again before that is said.
    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain('学习页面加载失败'), { timeout: 5000 })
    expect(wrapper.get('[role="alert"] button').text()).toBe('重新加载')
    expect(errorHandler).toHaveBeenCalledOnce()
    expect(loadPreview).toHaveBeenCalled()

    store.openLibrary()
    await vi.waitFor(() => expect(wrapper.get('.library-page h1').text()).toBe('我的题库'))
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  } finally {
    wrapper.unmount()
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
