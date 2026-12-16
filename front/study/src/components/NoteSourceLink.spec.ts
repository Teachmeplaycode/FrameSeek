import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import * as identity from '../services/studyIdentity'
import NoteSourceLink from './NoteSourceLink.vue'

const citation = { rootId: 'local', documentId: 'doc', revision: 'v1' }
const ranges: [number, number][] = [[1, 4], [10, 20]]

function setup(scope = '') {
  const postMessage = vi.fn()
  vi.stubGlobal('parent', { postMessage })
  const access = vi.spyOn(identity, 'getStudyScope').mockReturnValue(scope)
  const wrapper = mount(NoteSourceLink, { props: { source: { ...citation, ranges } } })
  return { wrapper, postMessage, access }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('lets the reader choose a passage from older multi-range questions', async () => {
  const { wrapper, postMessage } = setup()
  const menu = wrapper.get('select')
  await menu.setValue('原文第 2 段')
  expect(postMessage).toHaveBeenCalledWith({
    channel: 'frameseek-study', type: 'open-note', noteRef: { ...citation, ranges: [[10, 20]] },
  }, window.location.origin)
  expect(menu.element.selectedIndex).toBe(0)
})

it('opens a single excerpt directly, and stops after an account change', async () => {
  const { wrapper, postMessage, access } = setup()
  await wrapper.setProps({ source: { ...citation, ranges: [[1, 4]] } })
  await wrapper.get('button').trigger('click')
  expect(postMessage.mock.calls[0]?.[0]?.noteRef.ranges).toEqual([[1, 4]])
  access.mockReturnValue(undefined)
  await wrapper.get('button').trigger('click')
  expect(postMessage).toHaveBeenCalledTimes(1)
})

it('hides local controls in an account-scoped frame', () => {
  expect(setup('web').wrapper.text()).toBe('')
})
