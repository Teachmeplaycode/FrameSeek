import { test, expect } from '@playwright/test'
import { MockApi, openSettings } from './mock-api.js'

async function start(page) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await new MockApi(page).install()
  await page.goto('/')
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(dialog.locator('.settings-close')).toBeFocused()
  return dialog
}

async function move(page, key, target) {
  await page.keyboard.press(key)
  await expect(target).toBeFocused()
}

test('设置侧栏双向遍历，跳过隐藏或禁用的控件，并在弹窗首尾循环', async ({ page }) => {
  const dialog = await start(page)
  const model = dialog.getByRole('tab', { name: '云端 API' })
  const study = dialog.getByRole('button', { name: /学习入口/ })
  const theme = dialog.getByRole('button', { name: /主题：/ })
  const docs = dialog.getByRole('button', { name: '使用文档' })
  const close = dialog.locator('.settings-close')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeEnabled()
  for (const target of [docs, theme, study, model, save]) await move(page, 'Shift+Tab', target)
  await move(page, 'Tab', model)
  await move(page, 'ArrowDown', dialog.getByRole('tab', { name: '本地 Ollama 与环境' }))
  await move(page, 'Home', model)
  for (const target of [study, theme, docs, close]) await move(page, 'Tab', target)
  await move(page, 'Tab', dialog.getByRole('button', { name: 'DeepSeek', exact: true }))
  await move(page, 'Shift+Tab', close)
  await theme.evaluate(node => { node.disabled = true })
  await docs.evaluate(node => { node.style.visibility = 'hidden' })
  await move(page, 'Shift+Tab', study)
  await move(page, 'Tab', close)
  await move(page, 'Escape', page.locator('.workspace-rail__settings'))
})

test('设置表单保留输入、折叠栏和单选组的键盘操作', async ({ page }) => {
  const dialog = await start(page)
  const model = dialog.locator('#set-LLM_MODEL')
  await model.fill('test-model')
  const vision = dialog.locator('summary', { hasText: '独立视觉模型' })
  await move(page, 'Tab', vision)
  await move(page, 'Tab', dialog.locator('summary', { hasText: '语音转写' }))
  await move(page, 'Shift+Tab', vision)
  await move(page, 'Shift+Tab', model)
  await expect(model).toHaveValue('test-model')

  await dialog.getByRole('tab', { name: '用途分配' }).click()
  await dialog.locator('summary', { hasText: '默认出题偏好' }).click()
  const dynamic = dialog.locator('#study-pref-dynamic-ui')
  const choices = dialog.getByRole('radiogroup', { name: '默认出题模型' })
  await dynamic.focus()
  await move(page, 'Tab', choices.locator(':checked'))
  const before = await choices.locator(':checked').inputValue()
  await page.keyboard.press('ArrowRight')
  await expect(choices.locator(':checked')).not.toHaveValue(before)
  await move(page, 'Shift+Tab', dynamic)
})

test('手机设置目录与详情切换时焦点跟随当前层', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const dialog = await start(page)
  const close = dialog.locator('.settings-close')
  const model = dialog.getByRole('tab', { name: '云端 API' })
  const back = dialog.getByRole('button', { name: '返回设置目录' })
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await move(page, 'Tab', model)
  await move(page, 'Enter', back)
  await expect(save).toBeEnabled()
  await move(page, 'Tab', close)
  await move(page, 'Shift+Tab', back)
  await move(page, 'Shift+Tab', save)
  await move(page, 'Tab', back)
  await move(page, 'Enter', model)
  await move(page, 'Shift+Tab', close)
  await move(page, 'Escape', page.locator('.workspace-rail__settings'))
})
