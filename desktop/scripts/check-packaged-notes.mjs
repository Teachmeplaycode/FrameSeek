// Test the installed renderer, preload and main process against disposable notes.
// Use the frontend's locked Playwright. Nothing here ships in the application.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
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
  let firstNote, firstFrame

  // Run through the installed preload. Keep IDs and the app profile out of logs.
  const ipc = page => (method, ...args) => page.evaluate(({ method, args }) =>
    window.frameSeekDesktop.library[method](...args), { method, args })

  async function makeFrame(page) {
    // Produce an actual JPEG without a network request or a platform-specific codec.
    const encoded = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 120
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#143545'
      ctx.fillRect(0, 0, 240, 120)
      ctx.fillStyle = '#fff'
      ctx.font = '20px sans-serif'
      ctx.fillText('Frame  00:04', 32, 65)
      return canvas.toDataURL('image/jpeg').split(',')[1]
    })
    const call = ipc(page)
    const { rootId } = firstNote
    await call('importFile', rootId, '关键帧.jpg', encoded)
    await assert.rejects(call('importFile', rootId, '关键帧.jpg', encoded), /EXISTS/)
    await assert.rejects(call('importFile', rootId, '伪装.png', encoded), /FORMAT/)
    firstFrame = await call('readAsset', rootId, '关键帧.jpg')
    assert.equal(firstFrame.mime, 'image/jpeg')
    assert.ok(firstFrame.assetId && firstFrame.revision && firstFrame.base64 === encoded)
    assert.ok((await readFile(join(folders[0], '关键帧.jpg'))).equals(Buffer.from(encoded, 'base64')))
    console.log('Imported a synthetic keyframe and rejected overwrite and wrong type.')
  }

  async function verifyRestart(page, button) {
    const call = ipc(page)
    const { rootId, documentId, revision } = firstNote
    const current = await call('readById', rootId, documentId)
    const history = await call('history', rootId, documentId)
    assert.equal(history.length, 2)
    assert.ok(history[0].revision === current.revision && history[1].revision === revision)
    await button('更多操作').click()
    await page.getByRole('menuitem', { name: '版本历史', exact: true }).click()
    const versions = page.getByRole('dialog', { name: '版本历史' })
    await versions.getByLabel('选择历史版本').selectOption(revision)
    await expect(versions.getByLabel('历史版本原文')).toHaveValue(firstNote.text.replaceAll('\r\n', '\n'))
    await expect(versions.getByLabel('历史版本原文')).not.toBeEditable()
    if (screenshots) await page.screenshot({ path: join(screenshots, 'history.png') })
    await button('关闭版本历史').click()
    await button('配图.md').click()
    const images = page.getByRole('article').getByRole('img')
    await expect.poll(() => images.evaluateAll(nodes => nodes.map(n => n.naturalWidth))).toEqual([240, 120])
    if (screenshots) await page.screenshot({ path: join(screenshots, 'attachments.png') })
    const frame = await call('readAsset', rootId, firstFrame.path)
    assert.ok(frame.assetId === firstFrame.assetId && frame.revision === firstFrame.revision)
    await assert.rejects(call('readAsset', rootId, '未找到.jpg'), /MISSING/)
    await assert.rejects(call('readAsset', rootId, '../关键帧.jpg'), /INVALID_PATH/)
    await assert.rejects(call('readAsset', rootId, '主动内容.svg'), /FORMAT/)
    console.log('Restart: prior revision, keyframe and SVG rendered. Active SVG and traversal refused.')
  }

  async function verifyLifecycle(app, page) {
    const call = ipc(page)
    const { rootId, documentId, path, revision } = firstNote
    const current = await call('readById', rootId, documentId)
    await assert.rejects(call('move', rootId, path, '复盘.md', revision), /CONFLICT/)
    await call('move', rootId, path, '复盘.md', current.revision)
    const past = await call('readById', rootId, documentId, revision)
    assert.equal(past.path, '复盘.md')
    assert.equal(past.text, firstNote.text)
    const reconnected = join(base, '重连 课堂')
    await rename(folders[0], reconnected)
    await assert.rejects(call('history', rootId, documentId), /OFFLINE/)
    await assert.rejects(call('readAsset', rootId, firstFrame.path), /OFFLINE/)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, reconnected)
    const roots = await call('pickRoots')
    assert.ok(roots.length === 2 && roots[0].id === rootId && roots[0].name === '重连 课堂')
    assert.ok((await call('readById', rootId, documentId)).revision === current.revision)
    assert.ok((await call('readAsset', rootId, firstFrame.path)).assetId === firstFrame.assetId)
    assert.equal((await call('forgetRoot', rootId)).length, 1)
    await assert.rejects(call('readById', rootId, documentId, revision), /UNKNOWN_ROOT/)
    await assert.rejects(call('readAsset', rootId, firstFrame.path), /UNKNOWN_ROOT/)
    assert.equal((await call('search', 'LRU')).length, 0)
    assert.equal(await readFile(join(reconnected, '复盘.md'), 'utf8'), revised)
    assert.ok((await readFile(join(reconnected, firstFrame.path))).equals(Buffer.from(firstFrame.base64, 'base64')))
    assert.equal(await readFile(files[1], 'utf8'), '外部更新')
    console.log('Protected move preserved history. Offline, reconnect, revoke and retained files OK.')
  }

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
      // Both launches use a fresh origin. Dismiss optional setup before it can cover the file picker.
      await page.evaluate(() => {
        localStorage.setItem('zhenxun.guide.v1', '1')
        sessionStorage.setItem('frameseek.envSetupDismissed', '1')
      })
      await page.reload()
      await expect(page).toHaveTitle(/FrameSeek/)
      const button = name => page.getByRole('button', { name, exact: true })
      const article = page.getByRole('article')
      await button('笔记').click()
      if (!restart) {
        // Report only the comparison, never file IDs, serial numbers or user paths.
        const metadata = await app.evaluate(async (_, file) => {
          const fs = process.getBuiltinModule('fs/promises')
          const pathStat = await fs.lstat(file, { bigint: true })
          const handle = await fs.open(file, 'r')
          try {
            const stat = await handle.stat({ bigint: true })
            return { uv: process.versions.uv, sameVolume: pathStat.dev === stat.dev,
              zeroPathVolume: pathStat.dev === 0n, low32Matches: BigInt.asUintN(32, pathStat.dev) === stat.dev,
              sameInode: pathStat.ino === stat.ino, sameBirth: pathStat.birthtimeNs === stat.birthtimeNs }
          } finally {
            await handle.close()
          }
        }, files[0])
        console.log('Packaged file metadata', JSON.stringify(metadata))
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
        await verifyRestart(page, button)
        await notes.last().click()
        await expect(article).toContainText('另一篇同名笔记')
      } else {
        await expect(article).toContainText('访问页号')
        const call = ipc(page)
        const [root] = await call('listRoots')
        firstNote = await call('read', root.id, '内存管理.md')
        await call('checkpoint', root.id, firstNote.documentId, firstNote.revision)
        await makeFrame(page)
        await button('思维导图').click()
        await button('修改标题 页面置换').click()
        await page.getByLabel('新标题').fill('LRU 页面置换')
        await button('应用到草稿').click()
        await expect(button('保存文件')).toBeEnabled()
        assert.equal(await readFile(files[0], 'utf8'), original)
        await button('保存文件').click()
        await expect(button('保存文件')).toBeDisabled()
        await expect(button('笔记助手')).toBeEnabled()
      }
      await expect.poll(() => readFile(files[0], 'utf8')).toBe(revised)
      assert.equal(await readFile(files[1], 'utf8'), control)
      assert.deepEqual(errors, [])
      if (screenshots) await page.screenshot({ path: join(screenshots, restart ? 'restart.png' : 'save.png') })
      if (restart) {
        const note = await page.evaluate(async () => {
          const api = window.frameSeekDesktop.library
          return api.read((await api.listRoots())[1].id, '内存管理.md')
        })
        await writeFile(files[1], '外部更新')
        await assert.rejects(page.evaluate(doc => window.frameSeekDesktop.library.save(
          doc.rootId, doc.path, '过期草稿', doc.revision), note), /CONFLICT/)
        assert.equal(await readFile(files[1], 'utf8'), '外部更新')
        console.log('External change protected from a stale IPC save.')
        await verifyLifecycle(app, page)
        assert.deepEqual(errors, [])
      }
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
    await writeFile(join(folders[0], '配图.md'), '# 观察证据\n\n![关键帧](关键帧.jpg)\n\n![流程](流程.svg)')
    await writeFile(join(folders[0], '流程.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="90" height="16" fill="teal"/></svg>')
    await writeFile(join(folders[0], '主动内容.svg'), '<svg onload="void 0"/>')
    await session(false)
    await session(true)
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
