import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { MockApi } from './mock-api.js'

for (const hosted of [false, true]) {
  test(`${hosted ? 'web' : 'desktop'} bank backup requires confirmation and restores a separate local copy`, async ({ page }, info) => {
    await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
    const mock = new MockApi(page)
    mock.publicDemo = hosted
    await mock.install()
    const scope = hosted ? 'study-banks-test' : undefined
    if (hosted) {
      await page.route('**/api/health', route => route.fulfill({ json: {
        ok: true, public: true, user: { name: '练习测试' }, study_scope: scope,
      } }))
    }
    const calls = []
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    let backup
    let item
    let corrupt = false
    await page.route('**/api/storage/*', route => {
      const request = route.request()
      const action = request.url().split('/').pop()
      expect(request.headers()['x-study-scope']).toBe(scope)
      const body = request.postDataJSON()
      calls.push(action)
      if (action === 'list') return route.fulfill({ json: { mode: 'obs', items: item ? [item] : [] } })
      if (action === 'upload') {
        const { name, base64 } = body
        backup = Buffer.from(base64, 'base64')
        item = { id: 'mock-bank', name, size: backup.length, mode: 'obs',
          created: Date.now(), sha256: createHash('sha256').update(backup).digest('hex') }
        return route.fulfill({ json: { mode: 'obs', item } })
      }
      if (action === 'download') {
        expect(body).toEqual({ id: item.id, mode: 'obs' })
        return route.fulfill({ body: corrupt ? Buffer.alloc(backup.length) : backup, headers: {
          'X-File-Name': encodeURIComponent(item.name), 'X-Content-Sha256': item.sha256, 'X-Storage-Mode': 'obs',
        } })
      }
      throw new Error('unexpected storage operation ' + action)
    })
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    await button('学习练习').click()
    await button(hosted ? '导入现成题库' : '导入资料出题').click()
    const embed = page.frameLocator('iframe[title="学习工作台"]')
    const backupButton = embed.getByRole('button', { name: '备份题库', exact: true })
    if (!hosted) await embed.getByRole('radio', { name: '现成题库' }).click()
    await embed.getByRole('checkbox', { name: /用 AI (辅助整理|整理题干)/ }).uncheck()
    await embed.getByLabel('选择题库文件').setInputFiles({
      name: '测试题库.txt', mimeType: 'text/plain', buffer: Buffer.from('一、选择题\n1. 三加二等于几？\nA. 5\nB. 6\n答案：A'),
    })
    await expect(embed.locator('.question-editor')).toHaveCount(1)
    const banks = () => embed.locator('html').evaluate(async (_, scope) => {
      const read = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      const db = await read(indexedDB.open(scope ? 'study::' + scope + ':review-slide-tool' : 'review-slide-tool'))
      try {
        const sets = await read(db.transaction('studySets').objectStore('studySets').getAll())
        return sets.map(set => ({ id: set.id, title: set.title, answer: set.questions[0].answer }))
      } finally { db.close() }
    }, scope)
    const before = await banks()
    expect(before).toHaveLength(1)
    await backupButton.click()
    const dialog = page.getByRole('dialog', { name: '备份与迁移' })
    await expect(dialog).toContainText('测试题库.frameseek.json')
    await expect(button('确认上传到 OBS')).toBeEnabled()
    expect(calls.every(action => action === 'list')).toBe(true)
    await page.screenshot({ path: info.outputPath('mock-obs-confirm.png'), animations: 'disabled' })
    await button('确认上传到 OBS').click()
    await expect(button('拉取')).toBeEnabled()
    expect(calls.filter(action => action === 'upload')).toHaveLength(1)
    const archive = JSON.parse(backup.toString('utf8'))
    expect(archive.format).toBe('frameseek-study-bank')
    expect(archive.studySet).not.toHaveProperty('id')
    expect(archive.studySet).not.toHaveProperty('sourceAssetId')
    expect(archive.studySet.questions[0].stem).toContain('三加二')
    expect(archive.assets).toHaveLength(0)
    corrupt = true
    await button('拉取').click()
    await expect(dialog.getByRole('alert')).toContainText('文件与备份不一致')
    await expect(button('预览导入题库')).toHaveCount(0)
    corrupt = false
    const preview = async accept => {
      await button('拉取').click()
      await expect(dialog.getByRole('status')).toContainText('校验通过')
      const confirmed = new Promise(resolve => page.once('dialog', async ask => {
        const text = ask.message()
        if (accept) await ask.accept()
        else await ask.dismiss()
        resolve(text)
      }))
      await button('预览导入题库').click()
      expect(await confirmed).toContain('测试题库（副本）')
    }
    await preview(false)
    await expect(backupButton).toBeVisible()
    expect(await banks()).toEqual(before)
    await backupButton.click()
    await preview(true)
    await expect(page.locator('.study-chat__result')).toContainText('测试题库（副本）')
    const after = await banks()
    expect(after).toHaveLength(2)
    expect(after).toContainEqual(before[0])
    expect(after.find(row => row.id !== before[0].id)).toMatchObject({ title: '测试题库（副本）', answer: 'A' })
    await page.screenshot({ path: info.outputPath('mock-obs-copy.png'), animations: 'disabled' })
    await button('打开题库').click()
    await expect(embed.getByRole('textbox', { name: '题干' })).toHaveValue(/三加二等于几/)
    expect(calls.filter(action => action === 'upload')).toHaveLength(1)
    expect(errors).toEqual([])
  })
}
