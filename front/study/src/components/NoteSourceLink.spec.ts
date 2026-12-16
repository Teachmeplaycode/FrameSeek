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

it('opens only the chosen hosted passage for its original signed-in account', async () => {
  const signedIn = vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { wrapper, postMessage, access } = setup('account-A')
  await wrapper.setProps({ source: { ...citation, studyScope: 'account-B', ranges } })
  expect(wrapper.find('select').exists()).toBe(false)
  await wrapper.setProps({ source: { ...citation, studyScope: 'account-A', ranges } })
  const menu = wrapper.get('select')
  await menu.setValue('原文第 2 段')
  expect(postMessage).toHaveBeenCalledWith({
    channel: 'frameseek-study', type: 'open-note', study_scope: 'account-A',
    noteRef: { ...citation, ranges: [[10, 20]] },
  }, window.location.origin)
  signedIn.mockReturnValue(false)
  await menu.setValue('原文第 1 段')
  signedIn.mockReturnValue(true)
  access.mockReturnValue('account-B')
  await menu.setValue('原文第 1 段')
  expect(postMessage).toHaveBeenCalledTimes(1)
})

it('hides hosted references on desktop or in a signed-out frame', async () => {
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(false)
  for (const scope of ['', 'account-A']) {
    const { wrapper } = setup(scope)
    await wrapper.setProps({ source: { ...citation, studyScope: 'account-A', ranges } })
    expect(wrapper.find('select').exists()).toBe(false)
    wrapper.unmount()
  }
})
