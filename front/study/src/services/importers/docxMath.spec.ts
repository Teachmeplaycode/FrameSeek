import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { convertDocxMath } from './docxMath'
import { MATH_NS } from './omml'

const path = 'word/document.xml'
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const run = (text: string) => '<q:r><q:t>' + text + '</q:t></q:r>'
const math = (xml: string) => '<q:oMath>' + xml + '</q:oMath>'
const frac = (props = '') => '<q:f>' + props + '<q:num>' + run('8') + '</q:num><q:den>' + run('3') + '</q:den></q:f>'

async function docx(body: string) {
  const archive = new JSZip()
  archive.file(path, '<w:document xmlns:w="' + word + '" xmlns:q="' + MATH_NS + '"><w:body>' + body + '</w:body></w:document>')
  archive.file('word/media/fig.bin', new Uint8Array([0, 42, 255]))
  return archive.generateAsync({ type: 'arraybuffer' })
}

async function read(input: ArrayBuffer) {
  const zip = await JSZip.loadAsync(input)
  const xml = await zip.file(path)!.async('string')
  return new DOMParser().parseFromString(xml, 'application/xml')
}

describe('Word equations before Mammoth', () => {
  it('reuses the input when there is no Office Math', async () => {
    const source = await docx('<w:p><w:r><w:t>oMath</w:t></w:r></w:p>')
    expect(await convertDocxMath(source)).toBe(source)
  })

  it('preserves a display group, table, embedded runs, spaces and media without altering the source', async () => {
    const rad = '<q:rad><q:deg>' + run('3') + '</q:deg><q:e>' + frac() + '</q:e></q:rad>'
    const subSup = '<q:sSubSup><q:e>' + run('a') + '</q:e><q:sub>' + run('n') + '</q:sub><q:sup>' + run('2') + '</q:sup></q:sSubSup>'
    const source = await docx('<w:tbl><w:tr><w:tc><w:p><q:oMathPara>' + math(rad) + math(subSup)
      + '</q:oMathPara></w:p></w:tc><w:tc><w:p><w:r><w:t>答：</w:t>' + math(frac()) + '<w:t>。</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
    const result = await convertDocxMath(source)
    const doc = await read(result)
    expect((await read(source)).getElementsByTagNameNS(MATH_NS, 'oMath')).toHaveLength(3)
    expect(Array.from(doc.getElementsByTagNameNS(word, 'tc'), c => c.textContent))
      .toEqual(['\\(\\sqrt[3]{\\frac{8}{3}}\\)\\(a_{n}^{2}\\)', '答：\\(\\frac{8}{3}\\)。'])
    expect(doc.getElementsByTagNameNS(word, 'r')).toHaveLength(3)
    expect(doc.getElementsByTagNameNS(word, 't')[0].getAttribute('xml:space')).toBe('preserve')
    const media = (await JSZip.loadAsync(result)).file('word/media/fig.bin')!
    expect(Array.from(await media.async('uint8array'))).toEqual([0, 42, 255])
  })

  it('flags stacked values, incomplete fractions and matrices without guessing', async () => {
    const stacked = frac('<q:fPr><q:type q:val="noBar"/></q:fPr>')
    const partial = '<q:f><q:num>' + run('5') + '</q:num><q:den/></q:f>'
    const matrix = '<q:m>' + [['1', '2'], ['3', '4']].map(row => '<q:mr>'
      + row.map(cell => '<q:e>' + run(cell) + '</q:e>').join('') + '</q:mr>').join('') + '</q:m>'
    const input = await docx('<w:p>' + math(stacked) + math(partial) + math(matrix) + '</w:p>')
    expect((await read(await convertDocxMath(input))).documentElement.textContent)
      .toBe('【公式待核对】83【公式待核对】5【公式待核对】[[1, 2], [3, 4]]')
  })
})
