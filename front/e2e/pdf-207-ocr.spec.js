import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'
import { openStudySection } from './study-nav.js'

// Match the two-column synthetic document in backend/tests/study/test_document_regions.py.
// The default run needs no OCR service, account, model or filesystem fixture.
async function example(page) {
  const [dataUrl, explanation] = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 600
    canvas.height = 800
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, 600, 800)
    ctx.font = '14px sans-serif'
    for (const [left, index, color, key] of [[32, 1, 'red', 'A'], [340, 2, 'green', 'B']]) {
      ctx.fillStyle = 'black'
      ctx.fillText(index + '. Which color is shown in figure ' + index + '?', left, 65)
      ctx.fillText('Consider the area inside the box.', left, 86)
      ctx.fillText('A. Red   B. Green', left, 224)
      ctx.fillText('Answer: ' + key, left, 270)
      ctx.fillText('Explanation: See the blue chart.', left, 300)
      ctx.fillStyle = color
      ctx.fillRect(left, 105, 140, 90)
      ctx.fillStyle = 'blue'
      ctx.fillRect(left, 322, 130, 76)
    }
    const paper = canvas.toDataURL()
    canvas.width = 130
    canvas.height = 76
    ctx.fillStyle = 'blue'
    ctx.fillRect(0, 0, 130, 76)
    return [paper, canvas.toDataURL()]
  })
  const candidates = [1, 2].map(index => ({
    id: 'q' + index, pageNumber: 1, type: 'choice', engine: 'pdf_text',
    stem: 'Which color is shown in figure ' + index + '?\nConsider the area inside the box.',
    options: [{ label: 'A', text: 'Red' }, { label: 'B', text: 'Green' }],
    answer: index === 1 ? 'A' : 'B', explanation: 'See the blue chart.',
    hasPromptFigure: true, explanationFigureAssetIds: ['blue'], raw: '', confidence: 1,
    ignored: false, warnings: ['请对照原页核对题图和答案的框选范围。'], reviewState: 'needs_review',
    visual: { source: 'ocr', pageNumber: 1, assetId: 'page', pageWidth: 600, pageHeight: 800,
      figureBox: { x: (index === 1 ? 32 : 340) / 600, y: 105 / 800, width: 140 / 600, height: 90 / 800 },
      box: { x: index === 1 ? 0.05 : 0.56, y: 0.06, width: 0.42, height: 0.23 }, lineIds: [], confidence: 1 },
  }))
  return {
    title: '双栏题图', sourceFile: '双栏题图.pdf', text: candidates.map(q => q.stem).join('\n'),
    figureAssets: [{ id: 'blue', width: 130, height: 76, mimeType: 'image/png', dataUrl: explanation }],
    ocr: { mode: 'auto', sourceKind: 'pdf', status: 'complete', processedPages: 1, totalPages: 1,
      pages: [{ assetId: 'page', pageNumber: 1, engine: 'pdf_text', width: 600, height: 800, lines: [], candidates }],
      assets: [{ id: 'page', width: 600, height: 800, mimeType: 'image/png', dataUrl }] },
  }
}

// Read only pixels inside the displayed crop. The underlying image is the original
// page and includes both columns and both answers.
async function colors(image) {
  return image.evaluate(async img => {
    await img.decode()
    const area = img.parentElement.getBoundingClientRect()
    const paper = img.getBoundingClientRect()
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(area.width)
    canvas.height = Math.ceil(area.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, paper.left - area.left, paper.top - area.top, paper.width, paper.height)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    const found = new Set()
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 200 && pixels[i + 1] < 50 && pixels[i + 2] < 50) found.add('red')
      if (pixels[i + 1] > 90 && pixels[i] < 50 && pixels[i + 2] < 50) found.add('green')
      if (pixels[i + 2] > 200 && pixels[i] < 50 && pixels[i + 1] < 50) found.add('blue')
    }
    return [...found]
  })
}

for (const hosted of [false, true]) {
  const mode = hosted ? 'web' : 'desktop'
  test(mode + ' PDF review keeps separate columns, selectable answers and post-submission diagrams', async ({ page }, info) => {
    await page.addInitScript(() => localStorage.setItem('zhenxun.guide.v1', '1'))
    const mock = new MockApi(page)
    mock.publicDemo = hosted
    await mock.install()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const scope = hosted ? 'synthetic-ocr-test' : undefined
    if (hosted) await page.route('**/api/health', route => route.fulfill({ json: {
      ok: true, public: true, user: { name: '练习测试' }, study_scope: scope,
    } }))
    const result = await example(page)
    await page.route('**/api/study/recall/api/ocr/**', async route => {
      expect(route.request().headers()['x-study-scope']).toBe(scope)
      return route.fulfill({ json: result })
    })
    await page.goto('/')
    const button = name => page.getByRole('button', { name, exact: true })
    await openStudySection(page, 'practice')
    await button(hosted ? '导入现成题库' : '导入资料出题').click()
    const embed = page.frameLocator('iframe[title="学习工作台"]')
    const command = name => embed.getByRole('button', { name, exact: true })
    if (!hosted) await embed.getByRole('radio', { name: '现成题库' }).click()
    await embed.getByRole('checkbox', { name: /用 AI (辅助整理|整理题干)/ }).uncheck()
    await embed.getByLabel('选择题库文件').setInputFiles({
      name: '双栏题图.pdf', mimeType: 'application/pdf', buffer: Buffer.from('synthetic-pdf'),
    })
    const rows = embed.locator('.question-editor')
    await expect(rows).toHaveCount(2)
    await expect(command('保存并练习')).toBeDisabled()
    for (const [index, color] of [[0, 'red'], [1, 'green']]) {
      const row = rows.nth(index)
      await expect.poll(() => colors(row.locator('.question-visual img'))).toEqual([color])
      await expect(row.getByRole('button', { name: '放大解析图 1' })).toHaveCount(1)
    }
    await page.screenshot({ path: info.outputPath('pdf-207-' + mode + '-review.png'), animations: 'disabled' })
    await rows.first().getByRole('button', { name: '确认题框' }).click()
    await expect(command('待确认 1')).toBeVisible()
    await command('保存并练习').click()
    await expect(embed.getByText(/可用的 1 道题/)).toBeVisible()
    await command('开始作答').click()
    const card = embed.locator('.quiz-card')
    await expect(card).toContainText('Which color is shown in figure 1?')
    await expect.poll(() => colors(card.locator('.question-visual img'))).toEqual(['red'])
    const figure = await card.locator('.question-visual').boundingBox()
    expect(figure.width / figure.height).toBeCloseTo(140 / 90, 1)
    await expect(card.getByRole('group', { name: '解析图' })).toHaveCount(0)
    await expect(card).not.toContainText('blue chart')
    const red = card.getByRole('button', { name: /Red/ })
    await expect(red).toBeInViewport({ ratio: 1 })
    await red.click()
    await expect(red).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: info.outputPath('pdf-207-' + mode + '-practice.png'), animations: 'disabled' })
    await command('交卷').click()
    await expect(embed.locator('.result-hero__score')).toContainText('100')
    if (await command('显示答案').isVisible()) await command('显示答案').click()
    const answer = embed.locator('.answer-explanation')
    await expect(answer).toContainText('See the blue chart.')
    await expect.poll(() => colors(answer.locator('img'))).toEqual(['blue'])
    await answer.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('pdf-207-' + mode + '-solution.png'), animations: 'disabled' })
    expect(errors).toEqual([])
  })
}
