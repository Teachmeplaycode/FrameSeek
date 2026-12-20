import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('zhenxun.guide.v1', '1')
    const doc = { rootId: 'r', documentId: 'd', revision: 'v1', path: '内存.md',
      text: '# 内存管理\n\n[回放](frameseek://video/job1?ms=50000)\n\n![算法](a.py)\n\n![验证](b.py)' }
    window.linkedReads = []
    window.frameSeekDesktop = { library: {
      listRoots: async () => [{ id: 'r', name: '课程' }],
      list: async () => [{ kind: 'file', path: doc.path, name: doc.path, editable: true }],
      readById: async () => doc,
      read: async (rootId, path) => {
        if (path === doc.path) return doc
        window.linkedReads.push(path)
        if (path === 'a.py' && !window.finishRead) await new Promise(resolve => { window.finishRead = resolve })
        return { ...doc, path, documentId: path, text: 'print(1)' }
      },
    } }
  })
  const api = new MockApi(page)
  api.addSession('job1', { title: '内存管理' })
  api.source = { state: 'original', label: '原片' }
  await api.install()
  await page.goto('/')
})

for (const course of [false, true]) {
  test((course ? '课程' : '文件夹') + '出题中途取消不会继续读取附件或打开资料预览', async ({ page }) => {
    const button = name => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog')
    if (course) {
      await openStudySection(page, 'knowledge')
      await button('从目录建立').click()
      await dialog.getByLabel('课程名称').fill('操作系统')
      await button('确定').click()
      await button('用笔记出题').click()
      await dialog.getByRole('checkbox').check()
      await button('前往练习').click()
    } else {
      await button('笔记').click()
      await button('课程 的操作').click()
      await button('从文件夹出题').click()
      await button('全选 Markdown').click()
      await button('用所选文件出题').click()
    }
    await page.waitForFunction(() => !!window.finishRead)
    if (course) await dialog.getByRole('button', { name: '取消' }).click()
    else await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    // Let every continuation of the in-flight read run before checking the next read.
    await page.evaluate(() => { window.finishRead() })
    expect(await page.evaluate(() => window.linkedReads)).toEqual(['a.py'])
    await expect(dialog).toHaveCount(0)
    if (course) await button('用笔记出题').click()
    else {
      await button('课程 的操作').click()
      await button('从文件夹出题').click()
    }
    await dialog.getByRole('checkbox').check()
    await button(course ? '前往练习' : '用所选文件出题').click()
    await expect(page.getByRole('dialog', { name: '核对出题资料' })).toContainText('b.py')
    expect(await page.evaluate(() => window.linkedReads)).toEqual(['a.py', 'a.py', 'b.py'])
  })
}

test('原片未加载时，从笔记发起的提问使用引用时间', async ({ page }) => {
  let release
  const delayed = new Promise(resolve => { release = resolve })
  await page.route('**/api/link-jobs/job1/media', async route => { await delayed; await route.abort() })
  const button = name => page.getByRole('button', { name, exact: true })
  try {
    await button('笔记').click()
    await button('内存.md').click()
    await button('回看 00:50').click()
    await expect(page.getByText('正在加载原片…')).toBeVisible()
    await button('问这个片段').click()
    await expect(page.locator('.clip-chip')).toContainText('00:47.0 – 00:57.0')
  } finally { release() }
})
