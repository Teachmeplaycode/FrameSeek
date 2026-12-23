import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'

test('Cmd/Ctrl+K opens global command palette and jumps across sessions and views', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.addSession('calc', { title: '多元函数微积分', author: '张老师' })
  mock.addSession('blender', { title: 'Blender 几何节点入门', author: '李老师' })
  await mock.install()
  await page.goto('/')

  // Open via keyboard shortcut (Control+k works cross-platform in headless Chromium)
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: '全局快捷搜索' })
  await expect(dialog).toBeVisible()

  const input = dialog.getByRole('combobox')
  await expect(input).toBeFocused()
  const listBox = await dialog.getByRole('listbox').boundingBox()
  expect(listBox.height).toBeGreaterThan(180)

  // Search for a historical session and open it with Enter
  await input.fill('几何节点')
  await expect(dialog.getByRole('option', { name: /Blender 几何节点入门/ })).toBeVisible()
  await expect(dialog.getByRole('option', { name: /多元函数微积分/ })).toHaveCount(0)
  await page.keyboard.press('Enter')

  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Blender 几何节点入门', exact: true })).toBeVisible()

  // Reopen with the button at the top and navigate to 学习巩固 (matches 错题本 keyword)
  await page.getByRole('group', { name: '常用工具' }).getByRole('button', { name: '快捷搜索' }).click()
  await expect(dialog).toBeVisible()
  await input.fill('错题本')
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '学习巩固' })).toHaveAttribute('aria-current', 'page')

  // Escape closes cleanly
  await page.keyboard.press('Control+k')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('Cmd/Ctrl+K searches cross-session messages, saved notes, and Study mistakes with highlight and direct jump', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  const mock = new MockApi(page)
  mock.addSession('os_lec', {
    title: '操作系统核心原理',
    messages: [
      { role: 'user', content: '请解释一下银行家算法' },
      { role: 'assistant', content: '在 [01:15] 介绍了银行家算法如何通过安全序列避免死锁。' },
    ],
    note: {
      title: '进程同步与死锁笔记',
      summary: '信号量 PV 操作与死锁预防总结',
      sections: [
        { id: 's1', title: '死锁避免策略', start: 75, end: 150, points: ['利用安全序列判定系统安全性'] },
      ],
    },
  })
  mock.addSession('other_lec', {
    title: '计算机网络入门',
    messages: [{ role: 'assistant', content: '三次握手建立 TCP 连接。' }],
  })
  await mock.install()
  await page.goto('/')

  // Seed Study IndexedDB ('review-slide-tool' v5 production schema) on the same origin with one mistake card
  await page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('review-slide-tool', 5)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('studySets')) {
        const s = db.createObjectStore('studySets', { keyPath: 'id' })
        s.createIndex('updatedAt', 'updatedAt')
      }
      if (!db.objectStoreNames.contains('attempts')) {
        const s = db.createObjectStore('attempts', { keyPath: 'id' })
        s.createIndex('studySetId', 'studySetId')
        s.createIndex('createdAt', 'createdAt')
      }
      if (!db.objectStoreNames.contains('reviewStats')) {
        const s = db.createObjectStore('reviewStats', { keyPath: 'id' })
        s.createIndex('studySetId', 'studySetId')
        s.createIndex('updatedAt', 'updatedAt')
      }
      for (const name of ['assets', 'knowledgeStats', 'mistakes', 'snapshots']) {
        if (!db.objectStoreNames.contains(name)) {
          const s = db.createObjectStore(name, { keyPath: 'id' })
          s.createIndex('studySetId', 'studySetId')
        }
      }
    }
    req.onsuccess = () => {
      const db = req.result
      const now = Date.now()
      const tx = db.transaction(['studySets', 'mistakes'], 'readwrite')
      tx.objectStore('studySets').put({
        id: 'set-os',
        title: '操作系统题库',
        sourceFile: 'os.docx',
        createdAt: now,
        updatedAt: now,
        questions: [{
          id: 'q-banker',
          type: 'choice',
          stem: '银行家算法用于死锁预防还是死锁避免？',
          options: [
            { label: 'A', text: '死锁预防' },
            { label: 'B', text: '死锁避免' },
          ],
          answer: 'B',
          explanation: '属于死锁避免策略。',
          raw: '银行家算法用于死锁预防还是死锁避免？',
          confidence: 1,
          warnings: [],
          enabled: true,
        }],
      })
      tx.objectStore('mistakes').put({
        id: 'set-os::q-banker',
        studySetId: 'set-os',
        questionId: 'q-banker',
        wrongCount: 2,
        firstWrongAt: now - 1000,
        lastWrongAt: now,
        lastAnswer: 'A',
        lastStatus: 'wrong',
        lastScore: 0,
        note: '容易和死锁预防混淆',
        correctStreak: 0,
        resolved: false,
      })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
    req.onerror = () => reject(req.error)
  }))

  // 1. Search by text that only exists in message body, note section, and Study mistake (NOT in session title!)
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: '全局快捷搜索' })
  const input = dialog.getByRole('combobox')
  await input.fill('银行家算法')

  // Wait for 180ms debounced async search results across 消息命中 & 错题
  await expect(dialog.locator('.command-palette__group-label', { hasText: '消息命中' })).toBeVisible()
  await expect(dialog.locator('.command-palette__group-label', { hasText: '错题' })).toBeVisible()
  await expect(dialog.locator('mark.command-palette__mark', { hasText: '银行家算法' }).first()).toBeVisible()

  // Selecting the message hit opens the target session directly
  await dialog.getByRole('option', { name: /操作系统核心原理.*银行家算法/ }).first().click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: '操作系统核心原理', exact: true })).toBeVisible()

  // 2. Search for saved note section text ('安全序列判定') and verify 笔记 group appears
  await page.keyboard.press('Control+k')
  await input.fill('安全序列判定')
  await expect(dialog.locator('.command-palette__group-label', { hasText: '笔记' })).toBeVisible()
  await expect(dialog.getByRole('option', { name: /进程同步与死锁笔记.*死锁避免策略/ })).toBeVisible()

  // 3. Search for mistake note text ('容易和死锁预防混淆') and click to jump straight to 错题本 with the card visible
  await input.fill('容易和死锁预防混淆')
  await expect(dialog.locator('.command-palette__group-label', { hasText: '错题' })).toBeVisible()
  await dialog.getByRole('option', { name: /银行家算法用于死锁预防还是死锁避免/ }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '学习巩固' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('navigation', { name: '学习模块切换' }).getByRole('button', { name: '错题本', exact: true })).toHaveAttribute('aria-current', 'page')
  const studyFrame = page.frameLocator('iframe[title="学习工作台"]')
  await expect(studyFrame.getByText('银行家算法用于死锁预防还是死锁避免？')).toBeVisible({ timeout: 10000 })
})
