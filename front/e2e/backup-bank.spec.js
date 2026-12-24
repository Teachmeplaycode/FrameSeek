import { test, expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

async function openBank(page, hosted) {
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
  await openStudySection(page, 'practice')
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
  return { calls, errors, button, banks, backupButton, embed, archive: () => backup, setCorrupt: value => { corrupt = value } }
}

for (const hosted of [false, true]) {
  test(`${hosted ? 'web' : 'desktop'} bank backup requires confirmation and restores a separate local copy`, async ({ page }, info) => {
    const { calls, errors, button, banks, backupButton, embed, archive: bytes, setCorrupt } = await openBank(page, hosted)
    const before = await banks()
    expect(before).toHaveLength(1)
    await backupButton.click()
    const dialog = page.getByRole('dialog', { name: '备份与迁移' })
    await expect(dialog).toContainText('测试题库.frameseek.json')
    await expect(button('确认上传到云端存储')).toBeEnabled()
    expect(calls.every(action => action === 'list')).toBe(true)
    await page.screenshot({ path: info.outputPath('mock-obs-confirm.png'), animations: 'disabled' })
    await button('确认上传到云端存储').click()
    await expect(button('拉取')).toBeEnabled()
    expect(calls.filter(action => action === 'upload')).toHaveLength(1)
    const archive = JSON.parse(bytes().toString('utf8'))
    expect(archive.format).toBe('frameseek-study-bank')
    expect(archive.studySet).not.toHaveProperty('id')
    expect(archive.studySet).not.toHaveProperty('sourceAssetId')
    expect(archive.studySet.questions[0].stem).toContain('三加二')
    expect(archive.assets).toHaveLength(0)
    setCorrupt(true)
    await button('拉取').click()
    await expect(dialog.getByRole('alert')).toContainText('文件与备份不一致')
    await expect(button('预览导入题库')).toHaveCount(0)
    setCorrupt(false)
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

test('filtered mistake backup crops the shared page, excludes student data and reopens as a new exercise', async ({ page }, info) => {
  const { calls, errors, button, banks, embed, archive } = await openBank(page, false)
  const [original] = await banks()
  // Simulate an existing scan with two questions on one page and private answers.
  await embed.locator('html').evaluate(async (_, studySetId) => {
    const read = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
    const canvas = document.createElement('canvas')
    canvas.width = 120
    canvas.height = 80
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'blue'
    ctx.fillRect(0, 0, 120, 40)
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 40, 120, 40)
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    const bytes = await blob.arrayBuffer()
    const db = await read(indexedDB.open('review-slide-tool'))
    const tx = db.transaction(['studySets', 'assets', 'mistakes'], 'readwrite')
    const sets = tx.objectStore('studySets')
    const bank = await read(sets.get(studySetId))
    // Match the original file: temporary WebKit databases cannot store a Blob directly.
    const assets = tx.objectStore('assets')
    const source = await read(assets.get(bank.sourceAssetId))
    const file = 'bytes' in source ? { bytes, bytesType: blob.type } : { blob }
    const now = Date.now()
    assets.put({ id: 'private-page', studySetId, mimeType: 'image/png', width: 120, height: 80, ...file, createdAt: now })
    bank.questions = ['概念题', '未选中的题目'].map((stem, i) => {
      const id = 'private-question-' + i
      tx.objectStore('mistakes').put({ id: studySetId + '::' + id, studySetId, questionId: id, wrongCount: 3,
        firstWrongAt: now, lastWrongAt: now, lastAnswer: 'private-student', lastStatus: 'wrong', lastScore: 0,
        reason: i ? 'memory' : 'concept', note: 'private-note', correctStreak: 0, resolved: false })
      return { id, type: 'short', stem, answer: '', raw: 'private-source', options: [], warnings: [],
        enabled: true, confidence: 1, sourceVideoId: 'private-video', visual: {
          source: 'ocr', assetId: 'private-page', pageWidth: 120, pageHeight: 80, pageNumber: 1, confidence: 1,
          lineIds: ['private-line'], box: { x: 0, y: i / 2, width: 1, height: 0.5 },
        } }
    })
    sets.put(bank)
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = reject })
    db.close()
  }, original.id)
  await page.reload()
  await openStudySection(page, 'mistakes')
  const cards = embed.locator('.mistake-card')
  await expect(cards).toHaveCount(2)
  await embed.locator('.mistakes-filters').getByRole('button', { name: /概念不清/ }).click()
  await expect(cards).toHaveCount(1)
  const exportSelected = embed.getByRole('button', { name: '备份筛选的错题' })
  await expect(exportSelected).toContainText('1')
  await page.screenshot({ path: info.outputPath('mistake-filter.png'), animations: 'disabled' })
  await exportSelected.click()
  const dialog = page.getByRole('dialog', { name: '备份与迁移' })
  await expect(dialog).toContainText('错题练习（1 题）.frameseek.json')
  expect(calls).not.toContain('upload')
  await button('确认上传到云端存储').click()
  await expect(button('拉取')).toBeEnabled()
  const text = archive().toString('utf8')
  expect(text).not.toMatch(/private-|未选中的题目|lastAnswer|wrongCount|测试题库|sourceVideoId/)
  const { studySet, assets } = JSON.parse(text)
  expect(studySet.questions).toHaveLength(1)
  expect(assets).toHaveLength(1)
  expect(assets[0]).toMatchObject({ width: 120, height: 40, mimeType: 'image/png' })
  const onlyBlue = await page.evaluate(async dataUrl => {
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0)
    return ctx.getImageData(0, 0, image.width, image.height).data.every((byte, i) => byte === (i % 4 < 2 ? 0 : 255))
  }, assets[0].dataUrl)
  expect(onlyBlue).toBe(true)
  await button('拉取').click()
  await expect(dialog.getByRole('status')).toContainText('校验通过')
  page.once('dialog', confirmation => confirmation.accept())
  await button('预览导入题库').click()
  await expect(page.locator('.study-chat__result')).toContainText('错题练习（1 题）')
  expect(await banks()).toHaveLength(2)
  await button('打开题库').click()
  await embed.getByRole('button', { name: '保存并练习' }).click()
  await embed.getByRole('button', { name: '开始作答' }).click()
  await expect.poll(() => embed.locator('.quiz-page .question-visual img').first().evaluate(img => img.naturalHeight)).toBe(40)
  await page.screenshot({ path: info.outputPath('mistake-copy.png'), animations: 'disabled' })
  expect(errors).toEqual([])
})
