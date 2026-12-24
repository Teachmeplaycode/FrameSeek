import { expect, test } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const problem = {
  id: 'banker', type: 'short', enabled: true, options: [], answerSource: 'source',
  stem: '某系统有 10 台打印机，三个进程 P1、P2、P3 分别需要 8 台、7 台和 4 台。若已分配 4 台、2 台和 2 台，按银行家算法能安全分配吗？请说明分配过程。',
  answer: '可以。初始可用 2 台，安全序列为 P3 → P1 → P2。',
}
const intro = '先求出尚未分配的打印机数量。'
const conclusion = '因此可以先满足 P3，再依次满足 P1、P2。'
const js = 'const allocated = [4, 2, 2]\n10 - allocated.reduce((sum, n) => sum + n, 0)'
const capture = (page, file) => page.screenshot({ animations: 'disabled', path: test.info().outputPath(file + '.png') })

async function quizFixture(page, questions = [problem]) {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    // The project's headless Chrome launch disables WebGL for the home page.
    if (message.type() !== 'error' || message.text().startsWith('THREE.WebGLRenderer:')) return
    errors.push([message.location().url.split('?')[0], message.text()])
  })
  const sent = []
  const mock = new MockApi(page)
  await mock.install()
  await page.route('**/api/assist/status', route => route.fulfill({ json: { available: false, models: [] } }))
  await page.route('**/api/study/recall/api/language/review', route => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ json: {
      score: 85, issues: [], summary: '模拟评阅已收到作答。', referenceAnswer: problem.answer, model: '本地测试',
    } })
  })
  await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
  await page.goto('/')
  await expect(page).toHaveTitle(/帧寻|FrameSeek/)
  await openStudySection(page, 'quiz')
  const frame = page.frameLocator('iframe[title="学习工作台"]')
  // A phone has no second bar: the way to the shelf is on the page.
  await button(frame, page.viewportSize().width <= 760 ? '从题库选题' : '题库').click()
  const archive = { format: 'frameseek-study-bank', version: 1, exportedAt: 1, assets: [],
    studySet: { title: '操作系统', sourceFile: '练习.docx', questions } }
  await frame.locator('.library-page .page-head input[type=file]').setInputFiles({
    name: '练习.frameseek.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await button(frame, '保存并练习').click()
  await button(frame, '开始作答').click()
  const quiz = frame.locator('.quiz-page')
  await expect(quiz).toBeVisible()
  await expect(quiz.locator('h2').first()).not.toBeEmpty()
  await expect(page.locator('vite-error-overlay')).toHaveCount(0)
  await expect(frame.locator('vite-error-overlay')).toHaveCount(0)
  await quiz.getByRole('radio', { name: '逐题判' }).click()
  // With no draft yet a phone shows the answer alone, without the two tabs.
  const answer = page.viewportSize().width <= 760 ? quiz.locator('.answer-tabs__paper') : quiz.getByRole('tabpanel', { name: '正式答案' })
  const scratch = quiz.getByRole('tabpanel', { name: '草稿' })
  const tab = name => quiz.getByRole('tab', { name, exact: true }).click()
  return { quiz, frame, answer, scratch, tab, sent, errors }
}

// A self-contained, anonymous worksheet image for upload, paste and drop tests.
async function chart(page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 840
    canvas.height = 152
    const c = canvas.getContext('2d')
    c.fillStyle = '#ffffff'
    c.fillRect(0, 0, 840, 152)
    c.textAlign = 'center'
    for (const [i, p] of ['P3', 'P1', 'P2'].entries()) {
      const x = i * 280 + 140
      c.fillStyle = '#f1f5fb'
      c.fillRect(x - 105, 15, 210, 122)
      c.fillStyle = '#244368'
      c.font = 'bold 34px sans-serif'
      c.fillText(p, x, 62)
      if (i < 2) c.fillText('→', x + 140, 86)
      c.font = '24px sans-serif'
      c.fillText(['空闲  2 → 4', '空闲  4 → 8', '空闲  8 → 10'][i], x, 107)
    }
    return canvas.toDataURL('image/png').split(',')[1]
  })
  return { name: '安全序列.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') }
}

async function sendPhoto(doc, file, kind) {
  await doc.evaluate((node, { kind, encoded }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], '图.png', { type: 'image/png' }))
    const rect = node.getBoundingClientRect()
    const event = new Event(kind, { bubbles: true, cancelable: true })
    Object.assign(event, { dataTransfer: transfer, clipboardData: transfer, clientX: rect.x + 20, clientY: rect.y + 18 })
    node.dispatchEvent(event)
  }, { kind, encoded: file.buffer.toString('base64') })
}

async function insertCalculation(page, panel, code = js) {
  const doc = panel.locator('.ProseMirror')
  await doc.focus()
  await page.keyboard.insertText(intro + conclusion)
  for (const _ of conclusion) await page.keyboard.press('ArrowLeft')
  await button(panel, '插入代码块').click()
  const block = doc.locator('.calc')
  await expect(block.locator('.cm-content')).toBeFocused()
  await expect(doc.locator(':scope > p')).toHaveText([intro, conclusion])
  await block.getByLabel('计算语言').selectOption('javascript')
  await block.locator('.cm-content').focus()
  await page.keyboard.insertText(code)
  await block.locator('.cm-content').press('ControlOrMeta+Enter')
  await expect(block.locator('.output pre')).toHaveText('2')
  return block
}

test('a short answer mixes prose, live code and a photo in order through reload, submission and review', async ({ page }) => {
  const { quiz, frame, answer, scratch, tab, sent, errors } = await quizFixture(page)
  const doc = answer.locator('.ProseMirror')
  const block = await insertCalculation(page, answer)
  expect(sent).toHaveLength(0)
  await expect(answer.locator('.answer-editor__hint:visible')).toHaveText('Esc 返回正文')
  await capture(page, 'inline-code')
  await button(block, '插入结果').click()
  await page.keyboard.insertText(' 台可用。')
  await expect(doc.locator(':scope > p')).toHaveText([intro, '2 台可用。', conclusion])
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button(answer, '插入图片').click()])
  await picker.setFiles(await chart(page))
  const picture = doc.locator('.photo img')
  await expect(picture).toBeVisible()
  const src = await picture.getAttribute('src')
  expect(src).toMatch(/^data:image\/jpeg;base64,/)
  await expect(doc.locator(':scope > p').last()).toHaveText(conclusion)
  const order = () => doc.evaluate(node => [...node.children].map(el => el.querySelector('.calc') ? 'code'
    : el.querySelector('.photo') ? 'image' : el.textContent).filter(Boolean))
  expect(await order()).toEqual([intro, 'code', '2 台可用。', 'image', conclusion])
  await doc.locator('.photo').evaluate(node => node.scrollIntoView({ block: 'center' }))
  await capture(page, 'inline-mixed')
  await button(answer, '预览效果').click()
  await expect(answer.locator('.answer-editor__preview code')).toHaveText(js)
  await expect(answer.locator('.answer-editor__preview img')).toHaveAttribute('src', src)
  await button(answer, '返回编辑').click()
  await tab('草稿')
  await scratch.locator('.ProseMirror').fill('不提交的草稿')
  await button(scratch, '更多插入').click()
  await scratch.getByRole('menuitem', { name: '代码块', exact: true }).click()
  await scratch.getByLabel('计算语言').selectOption('javascript')
  await scratch.locator('.cm-content').focus()
  await page.keyboard.insertText('101 + 202')
  await button(scratch, '运行').click()
  await expect(scratch.locator('.output pre')).toHaveText('303')
  await tab('正式答案')
  await expect(picture).toHaveAttribute('src', src)
  await page.reload()
  await openStudySection(page, 'quiz')
  await expect(block.locator('.cm-content')).toContainText('allocated.reduce')
  await expect(block.locator('.output')).toHaveCount(0)
  await expect(picture).toHaveAttribute('src', src)
  expect(await order()).toEqual([intro, 'code', '2 台可用。', 'image', conclusion])
  await tab('草稿')
  await expect(scratch.locator('.cm-content')).toContainText('101 + 202')
  await tab('正式答案')
  await button(quiz, '交卷预览').click()
  const preview = frame.getByRole('dialog', { name: '交卷预览' })
  await expect(preview.locator('img')).toHaveAttribute('src', src)
  await expect(preview).not.toContainText(/不提交的草稿|101 \+ 202|base64|附作答图/)
  await expect(preview.locator('code')).toHaveText(js)
  await capture(page, 'inline-preview')
  await button(preview, '关闭交卷预览').click()
  await quiz.locator('.submit-btn').click()
  const review = frame.locator('.result-review .math-answer-view')
  await expect(review.locator('img')).toHaveAttribute('src', src)
  await expect(review.locator('.answer-parts > :last-child')).toContainText(conclusion)
  await expect(review.locator('code')).toHaveText(js)
  await expect(review).not.toContainText(/base64|附作答图|不提交的草稿/)
  expect(sent).toHaveLength(1)
  expect(sent[0].answer).toContain('```javascript\n' + js + '\n```')
  expect(sent[0].answer).not.toMatch(/base64|不提交的草稿|101 \+ 202/)
  expect(sent[0].image).toBe(src)
  await capture(page, 'inline-review')
  expect(errors).toEqual([])
})

test('independent code blocks support selection, keyboard completion, undo and switching questions', async ({ page }) => {
  const other = { ...problem, id: 'other', stem: '进程分配时如何判断任务能否继续？' }
  const { quiz, frame, answer, sent, errors } = await quizFixture(page, [problem, other])
  const doc = answer.locator('.ProseMirror')
  const blocks = doc.locator('.calc')
  const first = blocks.first()
  await button(answer, '插入代码块').click()
  await expect(button(first, '运行')).toBeDisabled()
  await expect(quiz.locator('.quiz-bar__status')).toContainText('已答 0')
  await first.getByLabel('计算语言').selectOption('javascript')
  await first.locator('.cm-content').pressSequentially('console.')
  const menu = frame.locator('.cm-tooltip-autocomplete')
  await expect(menu).toBeVisible()
  await expect(menu).toContainText('log')
  await capture(page, 'inline-completion')
  await page.keyboard.type('lo')
  await expect(menu.locator('[aria-selected=true]')).toContainText('log')
  await page.keyboard.press('Tab')
  await expect(first.locator('.cm-content')).toHaveText('console.log()')
  await page.keyboard.insertText('10 - 4 - 2 - 2')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(first.locator('.output pre')).toHaveText('2')
  await page.keyboard.press('Escape')
  await expect(doc).toBeFocused()
  const code = 'print(2 + 2)'
  await page.keyboard.insertText('再释放两台。' + code)
  for (const _ of code) await page.keyboard.press('Shift+ArrowLeft')
  await button(answer, '插入代码块').click()
  await expect(blocks).toHaveCount(2)
  const second = blocks.last()
  await expect(second.locator('.cm-content')).toHaveText(code)
  await expect(second.getByLabel('计算语言')).toHaveValue('python')
  await second.getByLabel('计算语言').selectOption('cpp')
  await expect(second.locator('.cm-content')).toHaveText(code)
  await second.getByLabel('计算语言').selectOption('python')
  await expect(first.locator('.output pre')).toHaveText('2')
  await button(second, '在代码块后继续写').click()
  await page.keyboard.insertText('接着满足 P1。')
  await button(second, '删除代码块').click()
  await expect(blocks).toHaveCount(1)
  await button(answer, '撤销').click()
  await expect(second.locator('.cm-content')).toHaveText(code)
  await button(answer, '重做').click()
  await expect(blocks).toHaveCount(1)
  await button(answer, '撤销').click()
  await expect(blocks).toHaveCount(2)
  await button(quiz.locator('.quiz-bar'), '下一题').click()
  await expect(blocks).toHaveCount(0)
  await button(quiz.locator('.quiz-bar'), '上一题').click()
  await expect(blocks).toHaveCount(2)
  await expect(first.getByLabel('计算语言')).toHaveValue('javascript')
  await expect(second.locator('.cm-content')).toHaveText(code)
  await expect(doc.locator(':scope > p')).toHaveText(['', '再释放两台。', '接着满足 P1。'])
  await expect(blocks.locator('.output')).toHaveCount(0)
  expect(sent).toHaveLength(0)
  expect(errors).toEqual([])
})

test('a pasted scratch photo transfers with code, and a second photo cannot overwrite the answer', async ({ page }) => {
  const { answer, scratch, tab, errors } = await quizFixture(page)
  const photo = await chart(page)
  await answer.locator('.ProseMirror').fill('正式作答')
  await tab('草稿')
  const scratchDoc = scratch.locator('.ProseMirror')
  await scratchDoc.focus()
  await page.keyboard.insertText('验证序列')
  await sendPhoto(scratchDoc, photo, 'paste')
  const img = scratchDoc.locator('.photo img')
  await expect(img).toBeVisible()
  const src = await img.getAttribute('src')
  await button(scratch, '插入代码块').click()
  await scratch.locator('.cm-content').focus()
  await page.keyboard.insertText('print(2)')
  await button(scratch, '填入正式答案').click()
  const doc = answer.locator('.ProseMirror')
  const formalImg = doc.locator('.photo img')
  await expect(formalImg).toHaveAttribute('src', src)
  await expect(doc.locator('.cm-content')).toHaveText('print(2)')
  await expect(doc.locator(':scope > p').first()).toHaveText('正式作答')
  await sendPhoto(doc, photo, 'paste')
  await expect(answer.getByRole('alert')).toContainText('每个作答区可插入一张图片')
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button(answer, '更换图片').click()])
  await picker.setFiles('e2e/fixtures/frame.jpg')
  await expect(formalImg).not.toHaveAttribute('src', src)
  const replaced = await formalImg.getAttribute('src')
  await tab('草稿')
  await expect(img).toHaveAttribute('src', src)
  await button(scratch, '仅填入文字和代码').click()
  await expect(formalImg).toHaveAttribute('src', replaced)
  await expect(doc.locator('.cm-content')).toHaveCount(2)
  await button(answer, '清空内容').click()
  await expect(doc.locator('.answer-block')).toHaveCount(0)
  await button(answer, '撤销清空').click()
  await expect(formalImg).toHaveAttribute('src', replaced)
  await expect(doc.locator('.cm-content')).toHaveCount(2)
  await button(answer, '移除图片').click()
  await expect(formalImg).toHaveCount(0)
  await sendPhoto(doc, photo, 'drop')
  await expect(formalImg).toHaveAttribute('src', src)
  await formalImg.click()
  await expect(answer.getByRole('dialog')).toBeVisible()
  await button(answer, '关闭图片预览').click()
  await expect(answer.getByRole('dialog')).toBeHidden()
  expect(errors).toEqual([])
})

test('math input remains editable alongside a live block and an uploaded diagram on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { quiz, answer, sent, errors } = await quizFixture(page, [{ ...problem, type: 'calculation' }])
  const doc = answer.getByRole('textbox', { name: '计算过程', exact: true })
  await doc.focus()
  await page.keyboard.insertText('可用量为 $10-(4+2+2)$。')
  await expect(doc.locator('math-field')).toHaveCount(1)
  await button(answer, '插入代码块').click()
  const block = doc.locator('.calc')
  await block.getByLabel('计算语言').selectOption('javascript')
  await block.locator('.cm-content').focus()
  await page.keyboard.insertText('10 - (4 + 2 + 2)')
  await button(block, '运行').click()
  await expect(block.locator('.output pre')).toHaveText('2')
  await block.scrollIntoViewIfNeeded()
  await expect(button(block, '运行')).toBeInViewport()
  await expect(button(block, '插入结果')).toBeInViewport()
  await capture(page, 'inline-mobile')
  await button(block, '插入结果').click()
  await page.keyboard.insertText(' 台可用。')
  await expect(doc.locator(':scope > p').last()).toHaveText('2 台可用。')
  await sendPhoto(doc, await chart(page), 'paste')
  await expect(doc.locator('.photo img')).toBeVisible()
  await expect(doc.locator('math-field')).toHaveCount(1)
  await expect(block.locator('.cm-content')).toHaveText('10 - (4 + 2 + 2)')
  for (const area of [quiz, doc, answer, block, block.locator('header')]) {
    expect(await area.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  }
  await doc.locator('.photo').evaluate(node => node.scrollIntoView({ block: 'center' }))
  await capture(page, 'inline-mobile-mixed')
  expect(sent).toHaveLength(0)
  expect(errors).toEqual([])
})

test('code errors, stop and retry stay in the block, and changing the program invalidates output', async ({ page }) => {
  const { answer, errors, sent } = await quizFixture(page)
  const doc = answer.locator('.ProseMirror')
  await doc.focus()
  await page.keyboard.insertText(intro)
  await button(answer, '插入代码块').click()
  const block = doc.locator('.calc')
  const input = block.locator('.cm-content')
  await block.getByLabel('计算语言').selectOption('javascript')
  await input.focus()
  await page.keyboard.insertText('throw new Error("请重新计算")')
  await button(block, '运行').click()
  await expect(block.getByRole('alert')).toContainText('请重新计算')
  await expect(button(block, '插入结果')).toHaveCount(0)
  await input.press('ControlOrMeta+a')
  await page.keyboard.insertText('while (true) {}')
  await button(block, '运行').click()
  await button(block, '停止').click()
  await expect(block.locator('.output')).toHaveCount(0)
  await input.press('ControlOrMeta+a')
  await page.keyboard.insertText('10 - 8')
  await button(block, '运行').click()
  await expect(block.locator('.output pre')).toHaveText('2')
  await input.press('End')
  await page.keyboard.insertText(' + 2')
  await expect(block.locator('.output')).toHaveCount(0)
  await button(block, '运行').click()
  await expect(block.locator('.output pre')).toHaveText('4')
  await expect(doc.locator(':scope > p')).toHaveText([intro, ''])
  expect(sent).toHaveLength(0)
  expect(errors).toEqual([])
})

test.describe('short answers on narrow touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } })

  test('the toolbar fits two rows and leaves the inserted result in view', async ({ page }) => {
    const { answer, errors } = await quizFixture(page)
    const doc = answer.locator('.ProseMirror')
    await doc.tap()
    await page.keyboard.insertText('初始可用量')
    await button(answer, '插入代码块').tap()
    const block = doc.locator('.calc')
    await block.getByLabel('计算语言').selectOption('javascript')
    await block.locator('.cm-content').tap()
    await page.keyboard.insertText('10 - (4 + 2 + 2)')
    await button(block, '运行').tap()
    await button(block, '插入结果').tap()
    await page.keyboard.insertText(' 台可用。')
    const last = doc.locator(':scope > p').last()
    await expect(last).toHaveText('2 台可用。')
    await expect(last).toBeInViewport({ ratio: 0.9 })
    await capture(page, 'inline-touch')
    for (const width of [360, 320, 390]) {
      await page.setViewportSize({ width, height: 800 })
      const toolbar = answer.locator('.ae-toolbar')
      await expect.poll(() => toolbar.evaluate(node => {
        const tops = Array.from(node.querySelectorAll('button'), button => Math.round(button.getBoundingClientRect().top))
        return new Set(tops).size
      })).toBe(2)
      expect(await toolbar.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
    }
    expect(errors).toEqual([])
  })
})
