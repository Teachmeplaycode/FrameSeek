import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

const original = {
  name: '算术练习.txt', mimeType: 'text/plain',
  buffer: Buffer.from('一、选择题\n1. 三加二等于几？\nA. 5\nB. 6\n答案：A'),
}
const picture = readFileSync(new URL('./fixtures/frame.jpg', import.meta.url))
const doc = {
  name: '图文练习.doc', mimeType: 'application/msword',
  buffer: Buffer.from('<p>一、选择题</p><p>1. 看图选择正确的选项。<img src="data:image/jpeg;base64,' +
    picture.toString('base64') + '"></p><p>A. 甲</p><p>B. 乙</p><p>答案：A</p>'),
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const practice = page => page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '学习巩固' }).click()

async function openImport(page) {
  const mock = new MockApi(page)
  mock.publicDemo = true
  await mock.install()
  await page.route('**/api/health', route => route.fulfill({ json: {
    public: true, ok: true, user: null, oauth: [], study_scope: 'anonymous',
  } }))
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await page.goto('/')
  await practice(page)
  await page.getByRole('button', { name: '导入现成题库' }).click()
  return page.frameLocator('iframe[title="学习工作台"]')
}

async function stored(frame) {
  return frame.locator('html').evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('study::anonymous:review-slide-tool'))
    try {
      const tx = db.transaction(['studySets', 'assets'])
      const [banks, assets] = await Promise.all(['studySets', 'assets'].map(name => read(tx.objectStore(name).getAll())))
      return {
        banks: banks.map(({ id, sourceAssetId, questions }) => ({ id, sourceAssetId, figures: questions[0]?.figureAssetIds })),
        files: await Promise.all(assets.map(async row => {
          const bytes = row.bytes ?? await row.blob.arrayBuffer()
          const digest = await crypto.subtle.digest('SHA-256', bytes)
          return {
            id: row.id, bank: row.studySetId, mime: row.bytesType ?? row.blob.type,
            format: ['bytes', 'blob'].filter(key => key in row).join('+'),
            hash: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''),
          }
        })),
      }
    } finally { db.close() }
  })
}

test('the original DOC and its question image survive reloading the guest library', async ({ page }) => {
  const frame = await openImport(page)
  await frame.getByLabel('选择题库文件').setInputFiles(doc)
  const shown = () => frame.getByRole('img', { name: '题图 1' }).evaluate(img => img.naturalWidth)
  await expect.poll(shown).toBe(160)
  const records = await stored(frame)
  expect(records.banks).toHaveLength(1)
  const [{ id, sourceAssetId, figures }] = records.banks
  expect(figures).toHaveLength(1)
  expect(records.files).toEqual(expect.arrayContaining([
    { id: sourceAssetId, bank: id, mime: doc.mimeType, hash: hash(doc.buffer), format: expect.stringMatching(/^(bytes|blob)$/) },
    { id: figures[0], bank: id, mime: 'image/jpeg', hash: hash(picture), format: expect.stringMatching(/^(bytes|blob)$/) },
  ]))
  expect(records.files).toHaveLength(2)
  await page.reload()
  await practice(page)
  await page.getByRole('button', { name: '我的题库', exact: true }).click()
  await frame.getByTitle('练习', { exact: true }).click()
  await frame.getByRole('button', { name: '开始作答' }).click()
  await expect.poll(shown).toBe(160)
  expect(await stored(frame)).toEqual(records)
})

// Inject failures at the real transaction, independently of what a small test Blob can do.
async function intercept(page, mode) {
  await page.addInitScript(mode => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.transaction.db.name === 'frameseek-blob-check') {
        if (mode === 'cancel') throw new DOMException('Blob refused', 'DataCloneError')
        value = 'probe succeeded'
      }
      return put.call(this, value, ...args)
    }
    const add = IDBObjectStore.prototype.add
    window.assetWrites = []
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (this.name === 'assets') {
        window.assetWrites.push(value.blob ? 'blob' : 'bytes')
        if (mode === 'quota') throw new DOMException('Storage full', 'QuotaExceededError')
        if (mode === 'file' && value.blob) throw new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError')
      }
      return add.call(this, value, ...args)
    }
    if (mode === 'cancel') {
      const read = Blob.prototype.arrayBuffer
      Blob.prototype.arrayBuffer = async function () {
        if (this instanceof File && !window.resumeRead) await new Promise(resolve => { window.resumeRead = resolve })
        return read.call(this)
      }
    }
  }, mode)
}

test('a small probe can pass while the browser asynchronously rejects the original files', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await intercept(page, 'native')
  const frame = await openImport(page)
  await frame.getByLabel('选择题库文件').setInputFiles(doc)
  await expect(frame.locator('.question-editor')).toHaveCount(1)
  const { banks, files } = await stored(frame)
  expect(banks).toHaveLength(1)
  expect(files.map(row => row.hash).sort()).toEqual([hash(doc.buffer), hash(picture)].sort())
  const writes = await frame.locator('html').evaluate(() => window.assetWrites)
  expect(files[0].format).toBe(files[1].format)
  if (files[0].format === 'blob') expect(writes).toEqual(['blob', 'blob'])
  else expect([['blob', 'bytes', 'bytes'], ['blob', 'blob', 'bytes', 'bytes']]).toContainEqual(writes)
  expect(errors).toEqual([])
})

test('a refused File after a successful Blob probe rolls back and stores exactly one copy', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await intercept(page, 'file')
  const frame = await openImport(page)
  await frame.getByLabel('选择题库文件').setInputFiles(original)
  await expect(frame.locator('.question-editor')).toHaveCount(1)
  expect(await frame.locator('html').evaluate(() => window.assetWrites)).toEqual(['blob', 'bytes'])
  const { banks, files } = await stored(frame)
  expect(banks).toHaveLength(1)
  expect(files).toEqual([{ id: banks[0].sourceAssetId, bank: banks[0].id, mime: original.mimeType, hash: hash(original.buffer), format: 'bytes' }])
  expect(errors).toEqual([])
})

test('cancelling while the source is converted leaves no bank or file, and allows another import', async ({ page }) => {
  await intercept(page, 'cancel')
  const frame = await openImport(page)
  const input = frame.getByLabel('选择题库文件')
  await input.setInputFiles(original)
  await expect.poll(() => frame.locator('html').evaluate(() => Boolean(window.resumeRead))).toBe(true)
  await frame.getByRole('button', { name: '取消导入' }).click()
  await frame.locator('html').evaluate(() => window.resumeRead())
  await expect(frame.getByText('已取消导入')).toBeVisible()
  expect(await stored(frame)).toEqual({ banks: [], files: [] })
  await input.setInputFiles(original)
  await expect(frame.locator('.question-editor')).toHaveCount(1)
  expect((await stored(frame)).files).toHaveLength(1)
})

test('a quota error is actionable and never retried as a file compatibility failure', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await intercept(page, 'quota')
  const frame = await openImport(page)
  await frame.getByLabel('选择题库文件').setInputFiles(original)
  await expect(frame.getByText(/浏览器的存储空间满了/)).toBeVisible()
  await expect(frame.getByText('已保存到题库')).toHaveCount(0)
  expect(await frame.locator('html').evaluate(() => window.assetWrites)).toEqual(['blob'])
  expect(await stored(frame)).toEqual({ banks: [], files: [] })
  expect(errors).toEqual([])
})
