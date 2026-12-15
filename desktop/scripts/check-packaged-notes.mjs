// Test the installed renderer, preload and main process against disposable notes.
// Use the frontend's locked Playwright. Nothing here ships in the application.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import runtime from '../src/runtime.js'

const { _electron, expect } = createRequire(new URL('../../front/package.json', import.meta.url))('@playwright/test')

export async function checkPackagedNotes({ executablePath, root, env, screenshots }) {
  const base = await mkdtemp(join(root, '帧寻 笔记-'))
  const profile = join(base, 'profile')
  const folders = ['课堂', '复习'].map(name => join(base, name, '操作系统'))
  const files = folders.map(dir => join(dir, '内存管理.md'))
  const original = '\uFEFF# 操作系统\r\n\r\n## 页面置换\r\n\r\n访问页号 📚\r\n'
  const revised = original.replace('页面置换', 'LRU 页面置换')
  const control = '# 另一篇同名笔记'
  const errors = []

  async function session(restart) {
    const app = await _electron.launch({
      executablePath, cwd: base, args: ['--user-data-dir=' + profile, '--disable-webgl'],
      env: { ...env, FRAMESEEK_PORT: String(await runtime.findFreePort()) },
    })
    try {
      const info = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, profile: app.getPath('userData') }))
      assert.equal(info.packaged, true)
      assert.equal(await realpath(info.profile), await realpath(profile))
      const page = await app.firstWindow()
      page.setDefaultTimeout(15000)
      page.on('pageerror', e => errors.push(e.message))
      await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 60000 })
      await page.evaluate(() => localStorage.setItem('zhenxun.guide.v1', '1'))
      await page.reload()
      await expect(page).toHaveTitle(/FrameSeek/)
      const button = name => page.getByRole('button', { name, exact: true })
      const article = page.getByRole('article')
      await button('笔记').click()
      if (!restart) {
        // Mock just the OS picker. The real IPC bridge registers both folders.
        await app.evaluate(({ dialog }, filePaths) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
        }, folders)
        await button('打开文件夹').click()
      } else {
        const second = button('操作系统 · 2')
        await expect(second).toBeVisible()
        if (await second.getAttribute('aria-expanded') === 'false') await second.click()
      }
      const notes = button('内存管理.md')
      await expect(notes).toHaveCount(2)
      await notes.first().click()
      if (restart) {
        await expect(article).toContainText('LRU 页面置换')
        await notes.last().click()
        await expect(article).toContainText('另一篇同名笔记')
      } else {
        await expect(article).toContainText('访问页号')
        await button('思维导图').click()
        await button('修改标题 页面置换').click()
        await page.getByLabel('新标题').fill('LRU 页面置换')
        await button('应用到草稿').click()
        await expect(button('保存文件')).toBeEnabled()
        assert.equal(await readFile(files[0], 'utf8'), original)
        await button('保存文件').click()
        await expect(button('保存文件')).toBeDisabled()
      }
      await expect.poll(() => readFile(files[0], 'utf8')).toBe(revised)
      assert.equal(await readFile(files[1], 'utf8'), control)
      assert.deepEqual(errors, [])
      if (screenshots) await page.screenshot({ path: join(screenshots, restart ? 'restart.png' : 'save.png') })
      console.log(restart ? 'Restored both roots and read distinct notes after restart.' :
        'Packaged notes: draft, mind map, IPC save, BOM, CRLF and untouched namesake OK.')
    } finally {
      await app.close()
    }
  }

  try {
    for (const dir of [profile, ...folders]) await mkdir(dir, { recursive: true })
    await writeFile(files[0], original)
    await writeFile(files[1], control)
    await session(false)
    await session(true)
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
