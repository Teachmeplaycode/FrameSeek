import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import QuestionFigures from './QuestionFigures.vue'

it('keeps original figure numbers and indicates missing or broken images instead of relabeling the next one', async () => {
  const view = mount(QuestionFigures, { props: { assetIds: ['a', 'b'], assetUrls: { b: 'blob:b' } } })
  expect(view.text()).toContain('题图 1 暂未载入')
  expect(view.get('img').attributes('alt')).toBe('题图 2')
  expect(view.text()).toContain('题图 2')
  await view.get('img').trigger('error')
  expect(view.text()).toContain('题图 2 暂未载入')
  await view.setProps({ assetUrls: { a: 'blob:a', b: 'blob:recovered' } })
  expect(view.findAll('img').map(img => img.attributes('alt'))).toEqual(['题图 1', '题图 2'])
  expect(view.text()).not.toContain('暂未载入')
})
