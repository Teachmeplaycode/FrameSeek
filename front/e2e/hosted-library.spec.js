import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

const original = '# 观察记录\n\n[[#第一天|跳到第一天]]\n\n## 第一天\n\n雏鸟张嘴。'
const edited = original.replace('雏鸟张嘴。', '亲鸟入镜，雏鸟张嘴。')

async function webNotes(page) {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.publicDemo = true
  await mock.install()
  const account = { scope: 'member-a' }
  const versions = [{ rootId: 'birds', documentId: 'nest', path: '鸟巢.md', text: original, revision: 'v1' }]
  const writes = []
  await page.route('**/api/health', route => route.fulfill({ json: {
    ok: true, public: true, user: { name: account.scope }, study_scope: account.scope, library_enabled: true,
  } }))
  await page.route('**/api/library/*', route => {
    const request = route.request()
    const method = request.url().split('/').pop()
    const scope = request.headers()['x-study-scope']
    const { args } = request.postDataJSON()
    const respond = json => route.fulfill({ json })
    if (method === 'save') writes.push({ scope, args })
    if (scope !== account.scope) return route.fulfill({ status: 409, json: { detail: 'ACCOUNT_CHANGED 账号已切换' } })
    if (method === 'listRoots') return respond(scope === 'member-a' ? [{ id: 'birds', name: '自然观察' }] : [])
    const latest = versions.at(-1)
    expect(args[0]).toBe(latest.rootId)
    switch (method) {
      case 'list':
        return respond([{ name: latest.path, path: latest.path, guard: latest.revision, kind: 'file', editable: true }])
      case 'read':
        expect(args[1]).toBe(latest.path)
        return respond(latest)
      case 'trash':
        if (args[2] !== latest.revision) return route.fulfill({ status: 409, json: { detail: 'STALE_ENTRY 请刷新后重新操作' } })
        versions.length = 0
        return respond(true)
      case 'history':
        expect(args[1]).toBe(latest.documentId)
        return respond(versions.map(({ revision }, i) => ({ revision, updatedAt: 1000 * i })).reverse())
      case 'readById':
        expect(args[1]).toBe(latest.documentId)
        return respond(args.length === 2 ? latest : versions.find(item => item.revision === args[2]))
      case 'save':
        if (args[3] !== latest.revision) return route.fulfill({ status: 409, json: { detail: 'CONFLICT 文件已变更' } })
        versions.push({ ...latest, text: args[2], revision: 'v' + (versions.length + 1) })
        return respond(versions.at(-1))
      default:
        throw new Error('Unexpected library call: ' + method)
    }
  })
  const button = name => page.getByRole('button', { name, exact: true })
  await page.goto('/')
  await button('笔记').click()
  await button('鸟巢.md').click()
  await expect(page.getByRole('article')).toContainText('雏鸟张嘴。')
  return { button, account, versions, writes, source: page.getByRole('textbox', { name: '笔记源码' }) }
}

test('web notes preserve Markdown across an inline edit and restore a past revision only after saving', async ({ page }) => {
  const { button, source, versions, writes } = await webNotes(page)
  await button('即时编辑').click()
  await page.getByRole('article').getByText('雏鸟张嘴。').click()
  await source.fill('亲鸟入镜，雏鸟张嘴。')
  await button('完成本段').click()
  await button('保存文件').click()
  await expect.poll(() => versions.at(-1).text).toBe(edited)
  await button('更多操作').click()
  await page.getByRole('menuitem', { name: '版本历史' }).click()
  const history = page.getByRole('dialog', { name: '版本历史' })
  const preview = history.getByLabel('历史版本原文')
  await expect(preview).toHaveValue(edited)
  await expect(preview).not.toBeEditable()
  await history.getByLabel('选择历史版本').selectOption('v1')
  await expect(preview).toHaveValue(original)
  await button('恢复到草稿').click()
  await expect(source).toHaveValue(original)
  expect(versions.map(item => item.text)).toEqual([original, edited])
  await button('保存文件').click()
  await expect.poll(() => versions.length).toBe(3)
  expect(writes).toEqual([
    { scope: 'member-a', args: ['birds', '鸟巢.md', edited, 'v1'] },
    { scope: 'member-a', args: ['birds', '鸟巢.md', original, 'v2'] },
  ])
})

test('an old tab sends its original scope and never retries a rejected draft as the next member', async ({ page }) => {
  const { button, account, source, writes, versions } = await webNotes(page)
  await button('源码').click()
  await source.fill('上一个账号的草稿')
  // Another tab switched the session before this tab received its notification.
  account.scope = 'member-b'
  page.on('dialog', dialog => dialog.accept())
  await button('保存文件').click()
  await expect(page.locator('.member-chip')).toContainText('member-b')
  await button('笔记').click()
  await expect(button('新建笔记目录')).toBeVisible()
  await expect(button('鸟巢.md')).toHaveCount(0)
  await expect(source).toHaveCount(0)
  expect(writes).toEqual([{ scope: 'member-a', args: ['birds', '鸟巢.md', '上一个账号的草稿', 'v1'] }])
  expect(versions).toHaveLength(1)
})

test('mobile web notes follow a section link and keep the selection when toggling the tree', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { button, source, writes } = await webNotes(page)
  await button('跳到第一天').click()
  const selection = () => source.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))
  await expect.poll(selection).toBe('## 第一天')
  await button('切换文件夹').click()
  await expect(source).toBeHidden()
  await button('返回笔记').click()
  await expect(source).toBeVisible()
  expect(await selection()).toBe('## 第一天')
  expect(writes).toEqual([])
})

test('an account-change notification unmounts a dirty note before reloading the page', async ({ page }) => {
  const { button, account, source, writes } = await webNotes(page)
  await button('源码').click()
  await source.fill('甲的未保存草稿')
  account.scope = 'member-b'
  const dialogs = []
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss() })
  await page.evaluate(() => {
    const channel = new BroadcastChannel('frameseek-member')
    channel.postMessage({ type: 'changed' })
    channel.close()
  })
  await expect(page.locator('.member-chip')).toContainText('member-b')
  await expect(source).toHaveCount(0)
  expect(dialogs).toEqual([])
  expect(writes).toEqual([])
})

test('a selected reading passage becomes only that excerpt, with its scope shown before sending', async ({ page }) => {
  const { button } = await webNotes(page)
  const material = []
  await page.exposeFunction('receivedMaterial', text => material.push(text))
  await page.evaluate(() => {
    const NativeFile = window.File
    window.File = class extends NativeFile {
      constructor(parts, name, options) {
        super(parts, name, options)
        if (name === '鸟巢.md') void this.text().then(window.receivedMaterial)
      }
    }
  })
  const select = (line, text) => line.evaluate((element, text) => {
    const node = element.firstChild
    const offset = node.textContent.indexOf(text)
    window.getSelection().setBaseAndExtent(node, offset, node, offset + text.length)
  }, text)
  const article = page.getByRole('article')
  await select(article.getByText('第一天', { exact: true }), '第一天')
  await button('出题').click()
  await expect(page.getByRole('alert')).toContainText('请在源码中选取')
  expect(material).toEqual([])
  await select(article.getByText('雏鸟张嘴。'), '雏鸟')
  await button('出题').click()
  await expect(page.locator('.study-chat__attachment')).toContainText('选区 · 2 字')
  await expect.poll(() => material).toEqual(['雏鸟'])
})

test('a formatted selection cannot borrow the source of a different paragraph or a repeated phrase', async ({ page }) => {
  const { button, source, versions } = await webNotes(page)
  const text = '## 第一天\n\n**雏鸟**张嘴。\n\n## 第二天\n\n雏鸟张嘴。\n\n**再次**观察，再次观察。'
  await button('源码').click()
  await source.fill(text)
  await button('保存文件').click()
  await expect.poll(() => versions.at(-1).text).toBe(text)
  await expect(button('出题')).toBeEnabled()
  await button('分栏').click()
  const article = page.getByRole('article')
  for (const phrase of ['雏鸟', '再次']) {
    await article.locator('strong').filter({ hasText: phrase }).evaluate(strong => {
      window.getSelection().setBaseAndExtent(strong.firstChild, 0, strong.nextSibling, 2)
    })
    await button('出题').click()
    await expect(page.getByRole('alert')).toContainText('请在源码中选取', { timeout: 3000 })
    await expect(page.locator('.study-chat__attachment')).toHaveCount(0)
    await page.getByRole('alert').getByRole('button', { name: '关闭' }).click()
  }
  await article.getByText('雏鸟张嘴。', { exact: true }).last().evaluate(el => {
    window.getSelection().setBaseAndExtent(el.firstChild, 4, el.firstChild, 0)
  })
  await button('出题').click()
  await expect(page.locator('.study-chat__attachment')).toContainText('选区 · 4 字')
})

test('a longer inline edit followed by save keeps the next paragraph selectable', async ({ page }) => {
  const { button, source, versions } = await webNotes(page)
  await button('即时编辑').click()
  const article = page.getByRole('article')
  await article.getByText('第一天', { exact: true }).click()
  await source.fill('## 第一天的观察记录\n\n新增内容')
  await source.press('Control+s')
  await expect.poll(() => versions.at(-1).text).toContain('新增内容')
  await expect(button('保存文件')).toBeDisabled()
  await expect(button('出题')).toBeEnabled()
  await expect(source).toHaveCount(0)
  await expect(article).toContainText('新增内容')
  await article.getByText('雏鸟张嘴。').evaluate(el => {
    window.getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 2)
  })
  expect(await page.evaluate(() => window.getSelection().toString())).toBe('雏鸟')
  await button('出题').click()
  await expect(page.locator('.study-chat__attachment')).toContainText('选区 · 2 字')
})

test('a stale menu cannot delete a replacement at the same path', async ({ page }) => {
  const { button, versions } = await webNotes(page)
  await button('鸟巢.md 的操作').click()
  await expect(button('永久删除')).toBeVisible()
  versions.push({ ...versions[0], documentId: 'replacement', revision: 'v3', text: '新文件' })
  page.on('dialog', dialog => dialog.accept())
  await button('永久删除').click()
  await expect(page.getByRole('alert')).toContainText('请刷新后重新操作')
  expect(versions.at(-1).text).toEqual('新文件')
})
