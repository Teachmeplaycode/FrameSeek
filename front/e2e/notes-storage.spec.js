import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { MockApi } from './mock-api.js'

test('storage settings and a saved PDF back up only on confirmation, share briefly, then fall back offline', async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await new MockApi(page).install()
  const requests = []
  await page.route('**/api/settings', route => route.fulfill({ json: { groups: [
    { id: 'storage', fields: [
      { name: 'OBS_ENABLED', type: 'select', label: '云端同步', default: '0', options: [{ value: '0', label: '仅保存在本地' }, { value: '1', label: '启用 OBS' }] },
      { name: 'OBS_SECRET_KEY', type: 'secret', label: '秘密访问密钥（SK）' },
    ] },
  ], values: { LLM_API_KEY: { configured: true }, OBS_ENABLED: { value: '1' }, OBS_SECRET_KEY: { configured: true } } } }))
  const bytes = Buffer.from('%PDF-1.7\n%%EOF')
  const item = { id: 'stored', mode: 'obs', size: bytes.length, name: '笔记.pdf', created: Date.now(),
    sha256: createHash('sha256').update(bytes).digest('hex') }
  await page.route('**/api/storage/*', route => {
    const method = route.request().url().split('/').pop()
    const body = route.request().postDataJSON()
    requests.push(method)
    if (method === 'list') return route.fulfill({ json: { mode: 'obs', reason: 'ready', items: [] } })
    if (method === 'upload') {
      expect(body).toEqual({ name: item.name, base64: bytes.toString('base64'), mode: 'obs' })
      return route.fulfill({ json: { mode: 'obs', item } })
    }
    if (method === 'share') {
      expect(body).toEqual({ id: item.id, mode: 'obs', expires: 3600 })
      return route.fulfill({ json: { url: '/api/storage/shared#placeholder', local_only: true, token: 'temporary-fixture' } })
    }
    if (method === 'download') {
      expect(body).toEqual({ token: 'temporary-fixture' })
      return route.fulfill({ body: bytes, headers: { 'X-Content-Sha256': item.sha256, 'X-Storage-Mode': 'local',
        'X-File-Name': encodeURIComponent(item.name) } })
    }
    throw new Error(method)
  })
  await page.goto('/#/settings/storage')
  await expect(page.getByRole('tab', { name: '备份与迁移' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#set-OBS_ENABLED')).toHaveValue('1')
  await expect(page.locator('#set-OBS_SECRET_KEY')).toHaveValue('')
  const button = name => page.getByRole('button', { name, exact: true })
  await button('打开备份与迁移').click()
  const dialog = page.getByRole('dialog', { name: '备份与迁移' })
  await dialog.getByLabel('选择备份文件').setInputFiles({ name: item.name, mimeType: 'application/pdf', buffer: bytes })
  await expect(button('确认上传到 OBS')).toBeEnabled()
  expect(requests).toEqual(['list'])
  await button('确认上传到 OBS').click()
  await dialog.getByLabel('分享有效期').selectOption('3600')
  await button('限时分享').click()
  const code = dialog.getByLabel('限时分享内容')
  await expect(code).toHaveValue('temporary-fixture')
  await dialog.getByLabel('领取码').fill(await code.inputValue())
  await button('领取文件').click()
  await expect(dialog.getByRole('status')).toContainText('本地副本')
  await expect(button('下载副本')).toBeEnabled()
  expect(requests).toEqual(['list', 'upload', 'share', 'download'])
  await page.screenshot({ path: info.outputPath('pdf.png'), animations: 'disabled' })
})
