import type { ImportedText, ImportedOcrAsset } from '../../types'
import { parseRichTextBlocks, type RichBlock } from '../questions/richTextBlocks'
import { questionFigureIds } from '../questions/questionFigureFields'
import { isSolutionHeading } from './docxFigures'
import { aiRequest } from './aiImporter'
import { CHART_MISSING, CHART_TABLE_ONLY } from './conditionReference'
import type { NoteExercise, NoteImage } from './noteExercise'
import { inspectImportedRow } from './sourceIntegrity'

type Table = Extract<RichBlock, { kind: 'table' }>
function markdown(table: Table) {
  const line = (row: string[]) => '| ' + row.map(s => s.replace(/\|/g, '\\|')).join(' | ') + ' |'
  return [line(table.headers), line(table.headers.map(() => '---')), ...table.rows.map(line)].join('\n')
}

type Section = { text: string; table?: Table }
type Picture = { section: number; asset: ImportedOcrAsset; alt: string }

// Word commonly puts a caption and a separate units line immediately above
// a table. Stop at sentences, other tables and code fences.
function splitCaption(text: string): [string, string] {
  const start = text.lastIndexOf('【Word 图表数据，柱状图按原始数值重绘】')
  if (start >= 0) return [text.slice(0, start), text.slice(start).trim() + '\n']
  const lines = text.trimEnd().split('\n')
  const caption: string[] = []
  while (lines.length && caption.length < 2) {
    const last = lines.at(-1)!.trim()
    if (!last) { lines.pop(); continue }
    if (last.startsWith('【资料表 ') || last.startsWith('~~~') || last.length > 120 ||
      /[。！？!?]$/.test(last) && !/单位|[Uu]nits?[:：]/.test(last)) break
    if (caption.length && !/单位|[Uu]nits?[:：]/.test(caption[0])) break
    caption.unshift(last)
    lines.pop()
  }
  return caption.length ? [lines.join('\n'), caption.join('\n') + '\n'] : [text, '']
}

// Preserve units and title alongside the source table. The model chooses a
// section, while the browser supplies its actual cells, including empty ones.
function documentSections(source: ImportedText) {
  const pictures: Picture[] = []
  const sections: Section[] = []
  if (source.ocr && source.ocr.sourceKind !== 'text') {
    const { pages, assets } = source.ocr
    if (!pages.length || pages.length !== (source.ocr.totalPages ?? pages.length)) throw new Error('原页不完整，请检查 PDF 或图片。')
    const byId = new Map(assets.map(asset => [asset.id, asset]))
    for (const page of pages) {
      const asset = byId.get(page.assetId)
      if (!asset) throw new Error('原页图像缺失，请重新导入。')
      const content = page.lines.map(line => line.text).join('\n').trim()
      if (page.candidates?.some(q => q.answer?.trim()) || content.split('\n').some(isSolutionHeading) ||
        /(?:参考答案|正确答案|答案解析)\s*[:：]/.test(content)) {
        throw new Error('原页含答案，请改用「整理原题」或选择不含答案的讲义页。')
      }
      const alt = '资料第 ' + page.pageNumber + ' 页'
      pictures.push({ section: sections.length, asset, alt })
      sections.push({ text: content || alt })
    }
    return { sections, pictures }
  }
  if (source.text.includes('〔原件附图〕') || source.text.includes(CHART_MISSING) || source.text.includes(CHART_TABLE_ONLY) ||
    source.importWarnings?.some(w => /无法读取|未能提取/.test(w))) {
    throw new Error('资料含未能完整读取的图表。请把图表转为内嵌图片并另存为 DOCX，或使用对应的 PDF 页面。')
  }
  const solutions = new Set([...(source.solutionFigureAssetIds ?? []),
    ...(source.questions?.flatMap(q => q.explanationFigureAssetIds ?? []) ?? [])])
  for (const asset of source.figureAssets ?? []) {
    if (!solutions.has(asset.id)) pictures.push({ section: 0, asset, alt: '资料图 ' + (pictures.length + 1) })
  }
  // The printed key can also contain tables. Never treat an answer appendix
  // as a source of problems, even if no original question could be parsed.
  const lines = source.text.split('\n')
  const appendix = lines.findIndex(isSolutionHeading)
  const material = appendix < 0 ? source.text : lines.slice(0, appendix).join('\n')
  const prose: string[] = []
  for (const block of parseRichTextBlocks(material)) {
    if (block.kind === 'table' && block.rows.length) {
      const before = prose.at(-1) ?? ''
      const [body, caption] = splitCaption(before)
      // A shared document heading may also introduce the first illustration.
      if (caption && !(pictures.length && !body && !sections.length && !caption.includes('【Word 图表数据'))) {
        prose[prose.length - 1] = body
      }
      sections.push({ text: caption + markdown(block), table: block })
      prose.push('【资料表 ' + sections.length + '】')
    } else if (block.kind === 'text') {
      prose.push(block.text)
    } else if (block.kind === 'code') {
      prose.push('~~~' + block.language + '\n' + block.code + '\n~~~')
    } else {
      prose.push(markdown(block))
    }
  }
  const text = prose.join('\n').trim()
  if (pictures.length || text.replace(/【资料表 \d+】/g, '').trim()) sections.unshift({ text: text || '资料配图' })
  return { sections, pictures }
}

export async function generateDocumentExercise(source: ImportedText, instruction?: string, signal?: AbortSignal): Promise<ImportedText | undefined> {
  const { sections, pictures } = documentSections(source)
  const table_sections = sections.flatMap((s, i) => s.table ? [i] : [])
  if (!pictures.length && !table_sections.length) {
    if (source.figureAssets?.length || parseRichTextBlocks(source.text).some(b => b.kind === 'table' && b.rows.length)) {
      throw new Error('仅在答案区域找到图表，请提供不含答案的讲义或改用「整理原题」。')
    }
    return
  }
  const text = sections.map(s => s.text).join('\n\n')
  if (sections.length > 128 || Array.from(text).length > 16_000 || pictures.length > 8) {
    throw new Error('请分批选择资料，每次最多 16000 字、8 张图或原页、128 个选段。')
  }
  const images: NoteImage[] = pictures.map(({ section, asset, alt }) => {
    if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(asset.dataUrl)) throw new Error('请把资料配图转为 PNG、JPEG 或 WebP 静态图。')
    return { section, dataUrl: asset.dataUrl, alt }
  })
  const batch = await aiRequest<NoteExercise>('/organize-document', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ text, section_lengths: sections.map(s => Array.from(s.text).length), images, table_sections, instruction }),
  })
  signal?.throwIfAborted()
  const mismatch = '未能将生成的题目对应到原始图表，请重新选择资料或重试。'
  const assets = new Map(batch.figureAssets?.map(asset => [asset.id, asset]))
  const used = new Set<string>()
  const questions = batch.questions.map(({ materialSection, noteSource: _note, sourceVideoId: _video, visual: _visual, ...row }) => {
    const section = Number.isSafeInteger(materialSection) && sections[materialSection]
    if (!section) throw new Error(mismatch)
    for (const id of questionFigureIds(row)) {
      const asset = assets.get(id)
      if (!asset || !pictures.some(p => p.section === materialSection && p.asset.dataUrl === asset.dataUrl)) throw new Error(mismatch)
      used.add(id)
    }
    const copies = [row.stem, row.passage ?? ''].flatMap(parseRichTextBlocks).filter(b => b.kind === 'table')
    if (copies.some(t => !section.table || markdown(t) !== markdown(section.table))) throw new Error(mismatch)
    if (section.table) {
      const table = markdown(section.table)
      if (!copies.length) row.stem += '\n\n' + section.text
      else if (section.text !== table && !row.stem.includes(section.text)) throw new Error(mismatch)
      row.raw = row.stem
    }
    const checked = inspectImportedRow(row)
    if (checked.verification?.status === 'needs_review') throw new Error(mismatch)
    return checked
  })
  if (!questions.length) throw new Error(mismatch)
  const figureAssets = [...assets.values()].filter(a => used.has(a.id))
  return {
    title: source.title, sourceFile: source.sourceFile, text: '', questions, figureAssets, knowledge: batch.knowledge,
    importWarnings: ['AI 根据资料出题，已读取 ' + pictures.length + ' 张图或原页、' + table_sections.length + ' 张表。请核对参考答案。'],
  }
}
