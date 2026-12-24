import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import FileDrop from './FileDrop.vue'

const agent = (name: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(name)
const hint = '在浏览器打开'

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function ask() {
  const box = mount(FileDrop, { props: { busy: false } })
  await box.get('input').trigger('click')
  return box
}

it('shows the way out of an app whose window brings no file', async () => {
  agent('Mozilla/5.0 (Linux; Android 12) Chrome/116 Mobile Safari/537.36 MicroMessenger/8.0.50')
  const box = await ask()
  expect(box.text()).not.toContain(hint)
  await vi.advanceTimersByTimeAsync(3000)
  expect(box.text()).toContain(hint)
  await box.get('input').trigger('change')
  expect(box.text()).not.toContain(hint)
})

it('does not mistake somebody who changed their mind, nor a browser', async () => {
  agent('Mozilla/5.0 (Linux; Android 12) Chrome/116 Mobile Safari/537.36 MicroMessenger/8.0.50')
  const box = await ask()
  await box.get('input').trigger('cancel')
  await vi.advanceTimersByTimeAsync(3000)
  expect(box.text()).not.toContain(hint)
  agent('Mozilla/5.0 (Linux; Android 12) Chrome/116 Mobile Safari/537.36 MQQBrowser/14.5')
  const browser = await ask()
  await vi.advanceTimersByTimeAsync(3000)
  expect(browser.text()).not.toContain(hint)
})
