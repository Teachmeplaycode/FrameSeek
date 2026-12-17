import JSZip from 'jszip'
import { afterEach, expect, it, vi } from 'vitest'
import { parseStudyBankArchive, serializeStudyBankArchive } from '../db/bankArchive'
import { importedAssetsToStudyAssets } from './ocrVisuals'
import { importStudyFile } from './fileImporter'
import { buildQuestionsFromImport } from './importedQuestions'
import { parseRichTextBlocks } from '../questions/richTextBlocks'

// Vitest uses the Node entry. Exercise Mammoth's own browser reader, as in Vite.
vi.mock('mammoth', async () => {
  const entry = 'mammoth/mammoth.browser.js'
  return { default: (await import(/* @vite-ignore */ entry)).default }
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006'
const p = (text: string, extra = '') => `<w:p><w:r><w:t>${text}</w:t>${extra}</w:r></w:p>`
const graphic = (part: string, uri: string) => `<w:drawing><wp:inline><wp:extent cx="2700000" cy="1200000"/><wp:docPr id="1" name="图"/><a:graphic><a:graphicData uri="${drawing}/${uri}">${part}</a:graphicData></a:graphic></wp:inline></w:drawing>`
const chart = graphic('<c:chart r:id="chart"/>', 'chart')
const picture = graphic('<pic:pic><pic:blipFill><a:blip r:embed="png"/></pic:blipFill></pic:pic>', 'picture')
const points = (values: string[]) => '<c:ptCount val="2"/>' + values.map((v, idx) => `<c:pt idx="${idx}"><c:v>${v}</c:v></c:pt>`).join('')
const series = '<c:ser><c:tx><c:v>销售量</c:v></c:tx><c:cat><c:strRef><c:strCache>' +
  points(['甲店', '乙店']) + '</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>' +
  points(['12', '27']) + '</c:numCache></c:numRef></c:val></c:ser>'
const table = '<w:tbl>' + [['门店', '数量'], ['甲店','12'],['乙店','27']].map(row =>
  '<w:tr>' + row.map(v => '<w:tc>' + p(v) + '</w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>'

async function read(body: string, chartData = series, title = '', axes = '') {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="chart" Type="${rel}/chart" Target="charts/chart1.xml"/><Relationship Id="png" Type="${rel}/image" Target="media/a.png"/></Relationships>`)
  zip.file('word/charts/chart1.xml', `<c:chartSpace xmlns:c="${drawing}/chart" xmlns:a="${drawing}/main"><c:chart>${title}<c:plotArea><c:barChart>${chartData}</c:barChart>${axes}</c:plotArea></c:chart></c:chartSpace>`)
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${rel}" xmlns:a="${drawing}/main" xmlns:wp="${drawing}/wordprocessingDrawing" xmlns:pic="${drawing}/picture" xmlns:c="${drawing}/chart"><w:body>${p('一、单选题')}${body}</w:body></w:document>`)
  zip.file('word/media/a.png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', { base64: true })
  const bytes = await zip.generateAsync({ type: 'arraybuffer' })
  vi.stubGlobal('Image', class { naturalWidth = 1; naturalHeight = 1; async decode() {} })
  const imported = await importStudyFile(Object.assign(new File([bytes], '题目.docx'), { arrayBuffer: async () => bytes }))
  return { imported, rows: buildQuestionsFromImport(imported) }
}
const answers = p('A. 甲店') + p('B. 乙店') + p('正确答案：B')
it('retains a native Word chart data table next to its own prompt', async () => {
  const { rows } = await read(p('1. 根据下图，哪家销量最高？') + p('', chart) + answers + p('2. 根据下表，哪家销量最高？') + table + answers)
  expect(rows).toHaveLength(2)
  for (const q of rows) {
    expect(parseRichTextBlocks(q.stem)).toContainEqual(expect.objectContaining({ kind: 'table', rows: [['甲店','12'],['乙店','27']] }))
    expect(q.answer).toBe('B')
  }
})
it('keeps picture-only choices and never leaks the solution image into practice', async () => {
  const { rows, imported } = await read(p('1. 哪张图中有两个圆？') + p('A. ', picture) + p('B. ', picture) + p('正确答案：B', picture))
  expect(imported.figureAssets).toHaveLength(3)
  expect(rows[0].figureAssetIds).toHaveLength(2)
  expect(rows[0].explanationFigureAssetIds).toHaveLength(1)
  expect(rows[0].options.map(o => o.text)).toEqual(['见题图 1', '见题图 2'])
  expect(rows[0].answer).toBe('B')
})
it('flags a chart with missing data even when the text never mentions a chart', async () => {
  const { rows } = await read(p('1. 哪家销量最高？') + p('', chart) + answers, '')
  expect(rows[0].verification?.status).toBe('needs_review')
})
it('keeps values in their source columns when a Word cell spans rows or columns', async () => {
  const merged = '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>' + p('地区') +
    '</w:tc><w:tc>' + p('数量') + '</w:tc></w:tr>' +
    '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' + p('北区') + '</w:tc><w:tc>' +
    p('甲店') + '</w:tc><w:tc>' + p('12') + '</w:tc></w:tr>' +
    '<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>' +
    p('乙店') + '</w:tc><w:tc>' + p('27') + '</w:tc></w:tr></w:tbl>'
  const { rows } = await read(p('1. 根据下表，哪家销量最高？') + merged + answers)
  expect(parseRichTextBlocks(rows[0].stem)).toContainEqual({
    kind: 'table', headers: ['地区', '', '数量'], rows: [['北区', '甲店', '12'], ['', '乙店', '27']],
  })
})

it('preserves picture options placed in adjacent table cells', async () => {
  const choices = '<w:tbl><w:tr><w:tc>' + p('A. ', picture) + '</w:tc><w:tc>' +
    p('B. ', picture) + '</w:tc></w:tr></w:tbl>'
  const { rows } = await read(p('1. 选择其中一张。') + choices + p('答案：A'))
  expect(rows[0].stem).toBe('选择其中一张。')
  expect(rows[0].options.map(o => o.text)).toEqual(['见题图 1', '见题图 2'])
})

it('retains chart data and the two image roles across a bank archive round trip', async () => {
  const { rows, imported } = await read(p('1. 选择图片。') + p('A. ', picture) + p('B. ', picture) +
    p('正确答案：B', picture) + p('2. 销量最高的是？') + p('', chart) + answers)
  const bank = { id: 'one', createdAt: 1, updatedAt: 1, title: '图表', sourceFile: '图表.docx', questions: rows }
  const assets = importedAssetsToStudyAssets(imported.figureAssets!, bank.id)
  const copy = parseStudyBankArchive(await serializeStudyBankArchive(bank, assets))
  const [q, chartQ] = copy.studySet.questions
  expect(q.options).toEqual(rows[0].options)
  expect(q.figureAssetIds).toEqual(copy.assets.slice(0, 2).map(a => a.id))
  expect(q.explanationFigureAssetIds).toEqual([copy.assets[2].id])
  expect(new Uint8Array(await copy.assets[0].blob.arrayBuffer())).toEqual(new Uint8Array(await assets[0].blob.arrayBuffer()))
  expect(chartQ.stem).toContain('| 乙店 | 27 |')
})

it('preserves Word line breaks between a prompt, choices and the solution', async () => {
  const { rows } = await read(p('1. 选出数量。', '<w:br/><w:t>A. 12</w:t><w:br/><w:t>B. 27</w:t><w:br/><w:t>正确答案：B</w:t>'))
  expect(rows[0]).toMatchObject({ stem: '选出数量。', options: [{ text: '12' }, { text: '27' }], answer: 'B' })
})

it('refuses to misalign chart values when a point is missing, even with an unrelated picture', async () => {
  const { rows } = await read(p('1. 销量最高的是？', picture) + p('', chart) + answers, series.replace('<c:v>27</c:v>', ''))
  expect(rows[0].stem).not.toContain('| 甲店 |')
  expect(rows[0].verification?.status).toBe('needs_review')
  expect(rows[0].figureAssetIds).toHaveLength(1)
})

it('renders only a supported simple bar chart with source labels, a visible disclosure and retained values', async () => {
  const fillText = vi.fn()
  const fillRect = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect, fillText } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==')
  const prompt = p('1. 根据下图，哪家销量最高？') + p('', chart) + answers
  const basic = '<c:barDir val="col"/><c:grouping val="clustered"/>' + series
  const { rows } = await read(prompt, basic)
  expect(rows[0].figureAssetIds).toHaveLength(1)
  expect(rows[0].answerNeedsReview).toBeFalsy()
  expect(rows[0].stem).toContain('| 乙店 | 27 |')
  expect(fillText.mock.calls.map(args => args[0])).toEqual(expect.arrayContaining(['甲店', '乙店', '12', '27', expect.stringContaining('重绘')]))
  for (const data of [basic.replace('clustered', 'stacked'), basic.replace('12', '-12'), basic + '<c:logBase val="2"/>']) {
    const { rows: unsupported } = await read(prompt, data)
    expect(unsupported[0].figureAssetIds).toBeUndefined()
    expect(unsupported[0].verification?.status).toBe('needs_review')
    expect(unsupported[0].stem).toContain('| 乙店 | 27 |')
  }
})

it('keeps Word chart and axis titles in both the question and the redrawn figure', async () => {
  const fillText = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), fillText } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==')
  const prompt = p('1. 根据下图，哪家销量最高？') + p('', chart) + answers
  const basic = '<c:barDir val="col"/><c:grouping val="clustered"/>' + series
  const rich = (text: string) => '<c:title><c:tx><c:rich><a:p>' + text + '</a:p></c:rich></c:tx></c:title>'
  const title = rich('<a:r><a:t>春季</a:t></a:r><a:r><a:t>门店销量</a:t></a:r>')
  const cache = '<c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>单位：万件</c:v></c:pt></c:strCache>'
  const axes = '<c:catAx>' + rich('<a:r><a:t>门店名称</a:t></a:r>') + '</c:catAx>' +
    '<c:valAx><c:title><c:tx><c:strRef><c:f>Sheet1!A1</c:f>' + cache + '</c:strRef></c:tx></c:title></c:valAx>'
  const { rows: [q] } = await read(prompt, basic, title, axes)
  expect(q.figureAssetIds).toHaveLength(1)
  expect(q.verification?.status).not.toBe('needs_review')
  for (const label of ['春季门店销量', '门店名称', '单位：万件']) {
    expect(q.stem).toContain(label)
    expect(fillText.mock.calls.some(([text]) => text.includes(label))).toBe(true)
  }
  expect(q.stem).not.toContain('Sheet1')
  for (const broken of [axes.replace(cache, ''), axes.replace('val="1"', 'val="2"')]) {
    const { rows: [unsafe] } = await read(prompt, basic, title, broken)
    expect(unsafe.figureAssetIds).toBeUndefined()
    expect(unsafe.verification?.status).toBe('needs_review')
    expect(unsafe.stem).toContain('春季门店销量')
    expect(unsafe.stem).toContain('| 乙店 | 27 |')
  }
})
