import * as CFB from 'cfb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { importStudyFile } from './fileImporter'
import { aiImportFile, startAiImport } from './aiImporter'
import { finishDocumentInspection } from './inspectedQuestionBank'
import { buildQuestionsFromImport } from './importedQuestions'
import { importPublicFile } from './publicImport'

function wordContainer(body: Uint8Array, table?: Uint8Array) {
  const root = CFB.utils.cfb_new()
  CFB.utils.cfb_add(root, 'WordDocument', body)
  if (table) CFB.utils.cfb_add(root, '1Table', table)
  return new File([new Uint8Array(CFB.write(root, { type: 'array' }))], '练习.DOC', { type: 'application/msword' })
}

// A Word 97 main story, with a compressed piece and a Unicode one. Footnotes follow ccpText.
function binaryDoc(encrypted = false, invalid = false) {
  const word = new Uint8Array(4096)
  const fib = new DataView(word.buffer)
  fib.setUint16(0, 0xa5ec, true)
  fib.setUint16(2, 0xc1, true)
  fib.setUint16(10, encrypted ? 0x300 : 0x200, true)
  const first = '1. 1 + 1 = '
  const tail = '几？\r答案：2\r'
  const unicode = tail + '注释内容'
  word.set(new TextEncoder().encode(first), 1024)
  const clx = new Uint8Array(33)
  const pieces = new DataView(clx.buffer)
  clx[0] = 2
  pieces.setUint32(1, 28, true)
  pieces.setUint32(9, first.length, true)
  pieces.setUint32(13, first.length + unicode.length, true)
  pieces.setUint32(19, 0x40000000 + 2 * 1024, true)
  pieces.setUint32(27, invalid ? 4095 : 2048, true)
  fib.setUint32(76, first.length + tail.length, true)
  fib.setUint32(422, clx.length, true)
  for (let i = 0; i < unicode.length; i++) fib.setUint16(2048 + i * 2, unicode.charCodeAt(i), true)
  return wordContainer(word, clx)
}

const html = `<!DOCTYPE html><html><head><style>body {color: red}</style></head><body>
<p><strong>1、哪一个是偶数？</strong></p>
<div><span>A、</span> <span>3</span></div><div>B、4</div>
<span>正确答案：</span>
<span>B</span><br><div>解析：4 是偶数。</div>
<script>window.invalid = true</script></body></html>`
const expected = '1、哪一个是偶数？\nA、 3\nB、4\n正确答案： B\n解析：4 是偶数。'

afterEach(() => vi.restoreAllMocks())
describe('Word .doc intake', () => {
  it('recovers HTML from the WordDocument stream locally without uploading', async () => {
    const network = vi.spyOn(globalThis, 'fetch')
    const original = wordContainer(new TextEncoder().encode(html))
    const result = await importPublicFile(original, 'questions', false)
    expect(result).toMatchObject({ title: '练习', sourceFile: '练习.DOC', text: expected })
    const rows = buildQuestionsFromImport(result)
    expect(rows).toMatchObject([{ type: 'choice', stem: '哪一个是偶数？', answer: 'B', explanation: '4 是偶数。' }])
    expect(network).not.toHaveBeenCalled()
  })
  it('reads ordinary HTML exports, strips inactive content and flags missing visuals', async () => {
    const imported = await importStudyFile(new File([html], 'test.doc'))
    expect(imported.text).toEqual(expected)
    const visual = await importStudyFile(new File(['<html><p>1、求面积<img src="https://example.invalid/private"></p></html>'], 'demo.doc'))
    expect(visual.text).toContain('附图')
    expect(visual.importWarnings?.join('')).toContain('图片')
    expect(visual.text).not.toContain('https')
  })
  it('uses original DOC answers for unambiguous items omitted by model review', async () => {
    const original = new File(['<p>一、简答题</p><p>1. 什么是偶数？</p><p>答案：二的倍数</p><p>2. 举一例。</p><p>答案：四</p>'], 'sample.doc')
    const input = await importStudyFile(original)
    const [first] = buildQuestionsFromImport(input)
    const checked = await finishDocumentInspection({ ...input, questions: [first] }, original, new AbortController().signal)
    expect(checked.questions?.map(row => row.answer)).toEqual(['二的倍数', '四'])
  })
  it('reads a binary DOC main story without metadata or trailing stories', async () => {
    expect((await importStudyFile(binaryDoc())).text).toBe('1. 1 + 1 = 几？\n答案：2')
  })
  it('rejects an encrypted, damaged or mislabeled document with a recovery action', async () => {
    await expect(importStudyFile(binaryDoc(true))).rejects.toThrow('加密')
    await expect(importStudyFile(binaryDoc(false, true))).rejects.toThrow(/DOCX/i)
    await expect(importStudyFile(new File(['%PDF-aaaa'], 'bad.doc'))).rejects.toThrow(/另存为/)
  })
  it('honours cancellation and checks size before reading', async () => {
    const original = new File([html], 'sample.doc')
    const read = vi.spyOn(original, 'arrayBuffer')
    await expect(importStudyFile(original, undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    Object.defineProperty(original, 'size', { value: 25 * 1024 * 1024 + 1 })
    await expect(importStudyFile(original)).rejects.toThrow('25MB')
    expect(read).not.toHaveBeenCalled()
  })
  it('passes extracted text to AI jobs and leaves the source file intact', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'synthetic' }))
    const original = wordContainer(new TextEncoder().encode(html))
    await startAiImport(original, 'material', undefined, { requestId: 'one', signal: new AbortController().signal })
    const payload = network.mock.calls[0][1]?.body as FormData
    const file = payload.get('file') as File
    expect(file.name).toBe('练习.txt')
    expect(await file.text()).toBe(expected)
    const resume = await aiImportFile(original)
    expect(resume.name).toBe(file.name)
    expect(await resume.text()).toBe(expected)
    expect(original.name).toBe('练习.DOC')
  })
})

it('keeps local images and simple data tables in HTML-based Word exports without fetching links', async () => {
  const network = vi.spyOn(globalThis, 'fetch')
  const dot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const content = '<p>一、单选题</p><p>1. 根据下图，哪个正确？</p><p><img src="' + dot + '"></p>' +
    '<p>A. 甲</p><p>B. 乙</p><p>正确答案：A<img src="' + dot + '"></p>' +
    '<p>2. 根据下表，哪个数更大？</p><table><tr><th>甲</th><th>乙</th></tr><tr><td>12</td><td>27</td></tr></table>' +
    '<p>A. 甲</p><p>B. 乙</p><p>正确答案：B</p>'
  vi.stubGlobal('Image', class { naturalWidth = 1; naturalHeight = 1; async decode() {} })
  try {
    const imported = await importStudyFile(wordContainer(new TextEncoder().encode(content)))
    const [a, b] = buildQuestionsFromImport(imported)
    expect(imported.figureAssets?.map(img => img.dataUrl)).toEqual([dot, dot])
    expect(a.figureAssetIds).toEqual([imported.figureAssets![0].id])
    expect(a.explanationFigureAssetIds).toEqual([imported.figureAssets![1].id])
    expect(b.stem).toContain('| 甲 | 乙 |\n| --- | --- |\n| 12 | 27 |')
    expect(b.verification?.status).not.toBe('needs_review')
    expect(network).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})
