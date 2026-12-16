import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { MockApi, video } from './mock-api.js'

test('link a clip to the second namesake only, undo, detect conflict, save and reopen', async ({ page }, info) => {
  const api = new MockApi(page)
  await api.install()
  const data = (await readFile(new URL('./fixtures/playback.mp4', import.meta.url))).toString('base64')
  await page.addInitScript(data => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    const file = { rootId: 'class', documentId: 'd', revision: 'first', path: '章节.md',
      text: '# 记录\n\n## 片段\n第一次\n\n## 片段\n第二次\n\n<!-- 批注 -->\n\n~~~\n## 围栏内\n~~~' }
    window.file = file
    window.frameSeekDesktop = { library: {
      listRoots: async () => [{ id: 'class', name: '课堂' }],
      list: async () => [{ kind: 'file', name: file.path, path: file.path, editable: true }],
      read: async () => ({ ...file }), readById: async () => ({ ...file }),
      save: async (_, path, text) => ({ ...Object.assign(file, { text, revision: 'final' }) }),
      readAsset: async (id, path) => {
        if (id !== file.rootId || path !== '示例.mp4') throw new Error('附件不存在')
        return { mime: 'video/mp4', base64: data }
      },
    } }
  }, data)
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [{ id: 'lesson', title: '录像' }] } }))
  await page.route('**/api/link-jobs/lesson', route => route.fulfill({ json: { job_id: 'lesson', video: video({ title: '录像' }) } }))
  await page.goto('/')
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('笔记')
  await click('章节.md')
  await click('思维导图')
  const choose = async () => {
    await expect(page.locator('.outline-node')).toHaveCount(3)
    await page.getByRole('checkbox', { name: /片段/ }).last().check()
    await click('关联视频')
  }
  const dialog = page.getByRole('dialog', { name: '关联视频' })
  await choose()
  await expect(dialog).toContainText('第 6 行')
  await click('取消')
  const save = page.getByRole('button', { name: '保存文件' })
  await expect(save).toBeDisabled()
  await choose()
  await page.getByLabel('视频来源').selectOption({ label: '目录内的附件' })
  await page.getByLabel('相对路径').fill('示例.mp4')
  await page.getByLabel('开始秒数').fill('2')
  await page.getByLabel('结束秒数').fill('5')
  await page.screenshot({ path: info.outputPath('attach.png'), animations: 'disabled' })
  await click('应用到草稿')
  await expect(save).toBeEnabled()
  await click('撤销')
  await expect(save).toBeDisabled()
  await choose()
  await page.getByLabel('视频来源').selectOption({ label: '目录内的附件' })
  await page.getByLabel('相对路径').fill('示例.mp4')
  await page.getByLabel('开始秒数').fill('2')
  await page.getByLabel('结束秒数').fill('5')
  await page.evaluate(() => { window.file.revision = 'conflict' })
  await click('应用到草稿')
  await expect(dialog.getByRole('alert')).toContainText('已变化')
  await page.evaluate(() => { window.file.revision = 'first' })
  await click('应用到草稿')
  await save.click()
  await expect.poll(() => page.evaluate(() => window.file.text)).toMatch(/## 片段\n第一次\n\n## 片段\n\n!\[视频片段\].+#t=2,5\)\n\n第二次\n\n<!-- 批注 -->/)
  await choose()
  await dialog.getByRole('button', { name: /加载视频/ }).click()
  await expect.poll(() => dialog.locator('video').evaluate(el => el.currentTime)).toBe(2)
  await click('取消')
  await click('关联视频')
  await page.getByLabel('视频来源').selectOption({ label: '录像' })
  await page.getByLabel('开始秒数').fill('12')
  await click('应用到草稿')
  await save.click()
  await expect.poll(() => page.evaluate(() => window.file.text)).toContain('frameseek://video/lesson?ms=12000')
  await choose()
  await click('回看已关联视频 · 12 秒')
  await expect(page.getByRole('dialog', { name: '回看视频片段' })).toBeVisible()
})
