import { afterEach, expect, it, vi } from 'vitest'
import type { ImportedText, ParsedQuestion } from '../../types'
import { importPublicFile, reconcilePublicBank } from './publicImport'
import { importStudyFile } from './fileImporter'
import { aiRequest } from './aiImporter'

vi.mock('./fileImporter', () => ({ importStudyFile: vi.fn() }))
vi.mock('./aiImporter', () => ({ aiRequest: vi.fn() }))
vi.mock('../studyIdentity', () => ({ publicStudySignedIn: () => true }))
afterEach(() => vi.resetAllMocks())

const original: ParsedQuestion = {
  id: 'original', type: 'choice', stem: '选出偶数', answer: 'A',
  raw: '选出偶数 A. 4 B. 3', options: [{ label: 'A', text: '4' }, { label: 'B', text: '3' }],
  enabled: true, warnings: [], confidence: 1,
}
const proposed = { ...original, id: 'new', explanation: '4 能被 2 整除。' }
const doc: ImportedText = { title: '整数', sourceFile: 'sample.docx', text: original.raw, questions: [original] }

it('keeps original IDs, keys, options and figures even when the model misses or changes questions', () => {
  const illustrated = { ...original, stem: '根据下图选择', id: 'figure', figureAssetIds: ['image'] }
  const bank = { ...doc, questions: [original, illustrated] }
  const result = reconcilePublicBank(bank, [proposed])
  expect(result.questions?.[0]).toMatchObject({ ...original, explanation: proposed.explanation, explanationSource: 'ai' })
  expect(result.questions?.[1]).toMatchObject(illustrated)
  expect(result.importWarnings?.length).toBe(1)
  for (const changed of [{ answer: 'B' }, { options: original.options.slice(0, 1) }, { passage: '另一篇原文' }]) {
    expect(reconcilePublicBank(doc, [{ ...proposed, ...changed }]).questions?.[0]).toMatchObject(original)
    expect(reconcilePublicBank(doc, [{ ...proposed, ...changed }]).questions?.[0].explanation).toBeFalsy()
  }
  expect(reconcilePublicBank(doc, [proposed, proposed]).questions?.[0].explanation).toBeFalsy()
})

it('does not spend a model call on visual-only, complete or over-limit banks', async () => {
  for (const bank of [
    { ...doc, questions: [{ ...original, figureAssetIds: ['fig'] }] },
    { ...doc, questions: [proposed] },
    { ...doc, text: 'x'.repeat(16001), questions: [proposed] },
  ]) {
    vi.mocked(importStudyFile).mockResolvedValueOnce(bank)
    const result = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
    expect(result.questions).toEqual(bank.questions)
    expect(result.importWarnings ?? []).toEqual([])
  }
  expect(aiRequest).not.toHaveBeenCalled()
})

it('keeps a usable source bank on quota failure but never claims that a lecture generated exercises', async () => {
  vi.mocked(importStudyFile).mockResolvedValue(doc)
  vi.mocked(aiRequest).mockRejectedValue(new Error('今日提问次数已用完'))
  const file = new File([], 'sample.docx')
  const result = await importPublicFile(file, 'questions', true)
  expect(result.questions).toEqual(doc.questions)
  expect(aiRequest).not.toHaveBeenCalled()
  await expect(importPublicFile(file, 'material', true)).rejects.toThrow('提问次数已用完')
})

it('keeps a large parsed bank local and delegates only missing fields to the post-save queue', async () => {
  const bank = { ...doc, text: 'x'.repeat(17000), questions: [
    { ...original, id: 'missing', answer: '', answerNeedsReview: true }, original, { ...proposed, id: 'done' },
  ] }
  vi.mocked(importStudyFile).mockResolvedValue(bank)
  const result = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
  expect(result.importWarnings ?? []).toEqual([])
  expect(result.questions).toEqual(bank.questions)
  expect(aiRequest).not.toHaveBeenCalled()
})

it('forwards chat instructions only when generating new exercises', async () => {
  vi.mocked(importStudyFile).mockResolvedValue(doc)
  vi.mocked(aiRequest).mockResolvedValue({ questions: [proposed] })
  await importPublicFile(new File([], 'notes.txt'), 'material', true, undefined, '只出一道题')
  expect(JSON.parse(String(vi.mocked(aiRequest).mock.calls[0][1]?.body))).toEqual({
    text: doc.text, mode: 'material', instruction: '只出一道题',
  })
})

it('keeps model-extracted rows and unassigned pictures for review when local parsing found no rows', async () => {
  const bank = { ...doc, questions: [], figureAssets: [{ id: 'fig', width: 50, height: 50, dataUrl: 'data:image/png;base64,AA==', mimeType: 'image/png' }] }
  vi.mocked(importStudyFile).mockResolvedValue(bank)
  vi.mocked(aiRequest).mockResolvedValue({ questions: [proposed] })
  const imported = await importPublicFile(new File([], 'sample.docx'), 'questions', true)
  expect(imported.questions).toMatchObject([{ id: 'new', answerNeedsReview: true, verification: { status: 'needs_review' } }])
  expect(imported.unassignedFigureAssetIds).toEqual(['fig'])
})

const saleTable = '| 门店 | 销量 |\n| --- | --- |\n| 甲 | 12 |\n| 乙 | 27 |'
const promptFigure = { id: 'source', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 80, height: 40 }
const boundFigure = { ...promptFigure, id: 'bound' }
const figureRow = { ...proposed, stem: '下图有几个圆？', figureAssetIds: ['bound'], materialSection: 0 }
const word = new File([], '讲义.docx')
const material = () => importPublicFile(word, 'material', true, undefined, '根据图和表各出一题')

it('grounds new exercises in the supplied image and original table, never an answer image or a model locator', async () => {
  const text = '门店分布 🟢\n\n' + saleTable
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text, questions: [{ ...original, explanationFigureAssetIds: ['solution'] }],
    figureAssets: [promptFigure, { ...promptFigure, id: 'solution', dataUrl: 'data:image/png;base64,CA==' }],
    unassignedFigureAssetIds: ['source'] })
  vi.mocked(aiRequest).mockResolvedValue({ questions: [
    { ...figureRow, sourceVideoId: 'foreign', noteSource: { rootId: 'other' } },
    { ...proposed, stem: '根据下表判断销量。', materialSection: 1 },
  ], figureAssets: [boundFigure] })
  const imported = await material()
  const [path, request] = vi.mocked(aiRequest).mock.calls[0]
  expect(path).toBe('/organize-document')
  const body = JSON.parse(String(request?.body))
  expect(body).toMatchObject({ instruction: '根据图和表各出一题', table_sections: [1], images: [{ section: 0, dataUrl: promptFigure.dataUrl }] })
  expect(body.text).toContain(saleTable)
  expect(body.section_lengths.reduce((x: number, y: number) => x + y, 2)).toBe(Array.from(body.text).length)
  expect(body).not.toHaveProperty('sourceFile')
  expect(imported.figureAssets).toEqual([boundFigure])
  expect(imported.unassignedFigureAssetIds).toBeUndefined()
  const [first, second] = imported.questions!
  expect(first.figureAssetIds).toEqual(['bound'])
  for (const key of ['materialSection', 'sourceVideoId', 'noteSource']) expect(first).not.toHaveProperty(key)
  expect(second.stem).toContain(saleTable)
  expect(second.verification?.status).not.toBe('needs_review')
})

it('keeps a table-only document grounded, including original chart labels and units', async () => {
  const title = '【Word 图表数据，柱状图按原始数值重绘】\n图表标题：销量\n数值轴：单位：万件'
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text: title + '\n' + saleTable })
  vi.mocked(aiRequest).mockResolvedValue({ questions: [{ ...proposed, stem: '根据下表判断销量。', materialSection: 0 }] })
  const row = (await material()).questions![0]
  expect(row.stem).toContain('单位：万件')
  expect(row.stem).toContain(saleTable)
  expect(row.verification?.status).not.toBe('needs_review')
})

it('accepts an image-only page but does not retain source OCR boxes on generated questions', async () => {
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text: '', ocr: { sourceKind: 'image', mode: 'auto',
    pages: [{ pageNumber: 1, assetId: 'source', width: 80, height: 40, lines: [] }], assets: [promptFigure] } })
  vi.mocked(aiRequest).mockResolvedValue({ questions: [figureRow], figureAssets: [boundFigure] })
  const imported = await material()
  expect(imported.ocr).toBeUndefined()
  expect(imported.questions?.[0].figureAssetIds).toEqual(['bound'])
  expect(JSON.parse(String(vi.mocked(aiRequest).mock.calls[0][1]?.body)).images[0].dataUrl).toBe(promptFigure.dataUrl)
})

it('rejects foreign images, cross-page references, changed tables and invalid section indices', async () => {
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text: '材料\n\n' + saleTable, figureAssets: [promptFigure] })
  for (const bad of [
    { questions: [figureRow], figureAssets: [{ ...boundFigure, dataUrl: 'https://example.invalid/not-the-source' }] },
    { questions: [{ ...figureRow, materialSection: 1 }], figureAssets: [boundFigure] },
    { questions: [{ ...figureRow, materialSection: -1 }] },
    { questions: [{ ...proposed, stem: '根据下表判断\n' + saleTable.replace('27', '99'), materialSection: 1 }] },
    { questions: [{ ...proposed, stem: '根据下图判断', materialSection: 0 }] },
  ]) {
    vi.mocked(aiRequest).mockResolvedValueOnce(bad)
    await expect(material()).rejects.toThrow()
  }
})

it('does not submit unreadable, missing, or oversized graphics as plain text', async () => {
  for (const partial of [
    { text: '〔原件附图〕' }, { text: '【Word 图表数据缺失，请核对原图】' },
    { figureAssets: Array.from({ length: 9 }, (_, i) => ({ ...promptFigure, id: String(i) })) },
    { importWarnings: ['1 张 Word 内嵌图片无法读取或超过导入容量。'] },
  ]) {
    vi.mocked(importStudyFile).mockResolvedValueOnce({ ...doc, ...partial })
    await expect(material()).rejects.toThrow()
  }
  expect(aiRequest).not.toHaveBeenCalled()
})

it.each(['参考答案', '解析', '答案与解析'])('does not send standalone %s images or tables as material', async heading => {
  const { bindDocxFigures } = await import('./docxFigures')
  const assets = [promptFigure, { ...promptFigure, id: 'answer', dataUrl: 'data:image/png;base64,AQ==' }]
  const html = '<p>示例<img src="data:,source"></p><h2>' + heading + '</h2><p><img src="data:,answer"></p>'
  const bound = bindDocxFigures(html, assets, [])
  expect(bound.unassignedFigureAssetIds).toEqual(['source', 'answer'])
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text: '示例\n\n' + heading + '\n\n' + saleTable, figureAssets: assets, ...bound })
  vi.mocked(aiRequest).mockResolvedValue({ questions: [figureRow], figureAssets: [boundFigure] })
  await material()
  const body = JSON.parse(String(vi.mocked(aiRequest).mock.calls[0][1]?.body))
  expect(body.images.map((i: { dataUrl: string }) => i.dataUrl)).toEqual([promptFigure.dataUrl])
  expect(body.text).not.toContain('乙')
  expect(body.table_sections).toEqual([])
})

it('retains ordinary table titles and units with the correct original cells across separate paragraphs', async () => {
  const text = '这是两张口径不同的表。\n\n表 1 年度收入\n\n金额单位：万元\n\n' + saleTable + '\n\n季度收入（元）\n\n' + saleTable
  vi.mocked(importStudyFile).mockResolvedValue({ ...doc, text })
  vi.mocked(aiRequest).mockResolvedValue({ questions: [1, 2].map(materialSection =>
    ({ ...proposed, stem: '根据下表判断。', materialSection })) })
  const [first, second] = (await material()).questions!
  expect(first.stem).toContain('表 1 年度收入')
  expect(first.stem).toContain('金额单位：万元')
  expect(first.stem).not.toContain('季度收入')
  expect(second.stem).toContain('季度收入（元）')
  expect(second.stem).not.toContain('万元')
  expect(second.stem).toContain(saleTable)
})
