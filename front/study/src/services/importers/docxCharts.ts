import type JSZip from 'jszip'
import { CHART_MISSING, CHART_TABLE_ONLY } from './conditionReference'

const CHART = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
type Chart = { lines: string[]; imageId?: string }

function children(node: Element, name: string) {
  return Array.from(node.children).filter(child => child.namespaceURI === CHART && child.localName === name)
}

function points(node?: Element) {
  if (!node) return
  const list = Array.from(node.getElementsByTagNameNS(CHART, 'pt'))
  if (!list.length || list.length > 2000) return
  const count = node.getElementsByTagNameNS(CHART, 'ptCount')[0]?.getAttribute('val')
  if (count != null && Number(count) !== list.length) return
  const values: string[] = []
  for (const pt of list) {
    const index = Number(pt.getAttribute('idx') ?? -1)
    const value = children(pt, 'v')[0]?.textContent?.trim()
    if (!value || !Number.isInteger(index) || index < 0 || index >= list.length || values[index] !== undefined) return
    values[index] = value
  }
  return values
}

// Do not imply the original colours, layout or scale survived. This is a
// labelled reconstruction of a simple single-series, zero-based column chart.
function redraw(doc: Document, title: string, rows: string[][]) {
  const bars = doc.getElementsByTagNameNS(CHART, 'barChart')
  if (bars.length !== 1 || rows.length > 12 || children(bars[0], 'barDir')[0]?.getAttribute('val') !== 'col' ||
    !['clustered', 'standard'].includes(children(bars[0], 'grouping')[0]?.getAttribute('val') ?? '')) return
  if (['logBase', 'min', 'max', 'dispUnits', 'axPos3D', 'view3D', 'trendline', 'errBars', 'dPt'].some(
    tag => doc.getElementsByTagNameNS(CHART, tag).length)) return
  if (Array.from(doc.getElementsByTagNameNS(CHART, 'orientation')).some(el => el.getAttribute('val') !== 'minMax')) return
  if (Array.from(doc.getElementsByTagNameNS(CHART, 'numFmt')).some(el => el.getAttribute('formatCode') !== 'General')) return
  if (Array.from(doc.getElementsByTagNameNS(CHART, 'formatCode')).some(el => el.textContent !== 'General')) return
  if (!rows.every(([key, value]) => key.length <= 12 && /^\d+(?:\.\d+)?$/.test(value) &&
    value.length <= 14 && Number(value) > 0)) return
  const canvas = document.createElement('canvas')
  const width = canvas.width = Math.max(600, rows.length * 120 + 48)
  canvas.height = 350
  const g = canvas.getContext('2d')
  if (!g) return
  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, width, canvas.height)
  g.fillStyle = '#183551'
  g.font = 'bold 21px sans-serif'
  g.fillText(title, 24, 32, width - 245)
  g.fillStyle = '#526475'
  g.font = '16px sans-serif'
  g.textAlign = 'right'
  g.fillText('依据 Word 图表数据重绘', width - 24, 32)
  const max = Math.max(...rows.map(row => Number(row[1])))
  const step = (width - 48) / rows.length
  const bar = Math.min(step * 0.56, 96)
  g.fillRect(24, 294, width - 48, 1)
  g.textAlign = 'center'
  g.font = '19px sans-serif'
  rows.forEach(([name, value], index) => {
    const x = 24 + step * (index + 0.5)
    const height = Number(value) / max * 204
    g.fillStyle = '#266fac'
    g.fillRect(x - bar / 2, 294 - height, bar, height)
    g.fillStyle = '#183551'
    g.fillText(name, x, 326, step - 12)
    g.fillText(value, x, 282 - height, step - 12)
  })
  return canvas.toDataURL('image/png').split(',')[1]
}

function chartData(xml: string, addImage: (png: string) => string | undefined): Chart | undefined {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.querySelector('parsererror')) return
  const series = Array.from(doc.getElementsByTagNameNS(CHART, 'ser'))
  if (!series.length || series.length > 32) return
  const headers = ['类别']
  const rows: string[][] = []
  for (const item of series) {
    const names = points(children(item, 'cat')[0])
    const values = points(children(item, 'val')[0])
    if (!names || !values || names.length !== values.length) return
    if (!rows.length) names.forEach(name => rows.push([name]))
    if (rows.length !== names.length || names.some((n, i) => n !== rows[i][0])) return
    const label = children(item, 'tx')[0]?.getElementsByTagNameNS(CHART, 'v')[0]?.textContent?.trim()
    headers.push(label || `系列 ${headers.length}`)
    values.forEach((value, i) => rows[i].push(value))
  }
  const line = (cells: string[]) => '| ' + cells.map(v => v.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')).join(' | ') + ' |'
  let imageId: string | undefined
  if (series.length === 1) {
    try {
      const png = redraw(doc, headers[1], rows)
      if (png) imageId = addImage(png)
    } catch { /* The browser may have no canvas support. Keep the source values. */ }
  }
  const note = imageId ? '【Word 图表数据，柱状图按原始数值重绘】' : CHART_TABLE_ONLY
  return { imageId, lines: [note, line(headers), line(headers.map(() => '---')), ...rows.map(line)] }
}

// Native Office charts have no image for Mammoth to export. Only read local,
// unambiguous category/value pairs. Never open a linked workbook or infer gaps.
export async function restoreChartData(zip: JSZip, doc: Document) {
  const charts = Array.from(doc.getElementsByTagNameNS(CHART, 'chart'))
  if (!charts.length) return false
  const rels = await zip.file('word/_rels/document.xml.rels')?.async('string')
  const paths = new Map<string, string>()
  const relationships = rels ? new DOMParser().parseFromString(rels, 'application/xml') : undefined
  if (relationships) {
    for (const rel of relationships.getElementsByTagNameNS('*', 'Relationship')) {
      const target = rel.getAttribute('Target') ?? ''
      const id = rel.getAttribute('Id')
      if (id && rel.getAttribute('Type') === REL + '/chart' && rel.getAttribute('TargetMode') !== 'External'
        && /^(?:\/word\/)?charts\/[\w.-]+\.xml$/.test(target)) {
        paths.set(id, target.startsWith('/') ? target.slice(1) : 'word/' + target)
      }
    }
  }
  // Add an in-memory image relationship so the usual image validation,
  // positioning, question/solution split and archive logic still apply.
  let addedBytes = 0
  function addImage(png: string) {
    if (!relationships || addedBytes + png.length > 25 * 1024 * 1024) return
    addedBytes += png.length
    const id = 'chart_' + crypto.getRandomValues(new Uint32Array(3)).join('_')
    const image = relationships.createElementNS(relationships.documentElement.namespaceURI, 'Relationship')
    image.setAttribute('Id', id)
    image.setAttribute('Type', REL + '/image')
    image.setAttribute('Target', 'media/' + id + '.png')
    relationships.documentElement.append(image)
    zip.file('word/media/' + id + '.png', png, { base64: true })
    return id
  }
  const cache = new Map<string, Chart>()
  for (const chart of charts) {
    let drawing: Element | null = chart
    while (drawing && !(drawing.namespaceURI === WORD && drawing.localName === 'drawing')) drawing = drawing.parentElement
    if (!drawing) continue
    const path = paths.get(chart.getAttributeNS(REL, 'id') ?? '')
    if (path && !cache.has(path)) {
      let data
      try {
        const xml = await zip.file(path)?.async('string')
        if (xml) data = chartData(xml, addImage)
      } catch { /* Leave the rest of the document usable if this part is damaged. */ }
      cache.set(path, data ?? { lines: [CHART_MISSING] })
    }
    const data = path ? cache.get(path) : undefined
    const fragment = doc.createDocumentFragment()
    if (data?.imageId) {
      const picture = doc.createElementNS(WORD, 'w:pict')
      const image = doc.createElementNS('urn:schemas-microsoft-com:vml', 'v:imagedata')
      image.setAttributeNS(REL, 'r:id', data.imageId)
      picture.append(image)
      fragment.append(picture)
    }
    for (const line of data?.lines ?? [CHART_MISSING]) {
      fragment.append(doc.createElementNS(WORD, 'w:br'))
      const text = doc.createElementNS(WORD, 'w:t')
      text.textContent = line
      fragment.append(text)
    }
    fragment.append(doc.createElementNS(WORD, 'w:br'))
    drawing.replaceWith(fragment)
  }
  if (addedBytes && relationships) {
    zip.file('word/_rels/document.xml.rels', new XMLSerializer().serializeToString(relationships))
  }
  return true
}
