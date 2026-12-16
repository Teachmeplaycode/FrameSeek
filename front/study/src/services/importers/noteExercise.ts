import type { ImportedText, ParsedQuestion } from '../../types'
import { getStudyScope, publicStudySignedIn } from '../studyIdentity'
import { aiRequest } from './aiImporter'
import { readTextFile } from './fileImporter'

type Citation = NonNullable<ParsedQuestion['noteSource']>
export type NoteImage = { section: number; dataUrl: string; alt?: string }
export type NoteSelection = { sources: Citation[]; images: NoteImage[] }
export type NoteExercise = Pick<ImportedText, 'knowledge' | 'figureAssets'> & {
  questions: (ParsedQuestion & { materialSection: number })[]
}

export function hostedNoteSource(input: unknown, scope: string, file: File): Citation {
  const source = input as Partial<Citation> | null
  const opaque = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,128}$/.test(value)
  const { rootId, documentId, revision, ranges } = source ?? {}
  if (!opaque(rootId) || !opaque(documentId) || !opaque(revision) || source?.studyScope !== undefined ||
      !/\.(?:md|markdown|txt)$/i.test(file.name) || !Array.isArray(ranges) || !ranges.length || ranges.length > 128 ||
      !ranges.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isSafeInteger)
        && pair[0] >= 0 && pair[0] < pair[1])) {
    throw new Error('笔记引用无效，请重新选择笔记。')
  }
  return { rootId, documentId, revision, studyScope: scope, ranges: ranges.map(([start, end]) => [start, end]) }
}

export function hostedSelection(input: unknown, scope: string, file: File): NoteSelection {
  const data = input as Partial<NoteSelection> | null
  if (!Array.isArray(data?.sources) || !data.sources.length || data.sources.length > 128 ||
      !Array.isArray(data.images) || data.images.length > 8) throw new Error('笔记选段或配图数量不正确。')
  const sources = data.sources.map(item => {
    const ref = hostedNoteSource(item, scope, file)
    if (ref.ranges.length !== 1) throw new Error('每段笔记只能对应一个选区。')
    return ref
  })
  const images = data.images.map(({ section, dataUrl, alt }) => {
    if (!Number.isSafeInteger(section) || !sources[section] || typeof dataUrl !== 'string' ||
        !/^data:image\/(?:png|jpeg|webp);base64,/.test(dataUrl)) throw new Error('选段配图无效。')
    return { section, dataUrl, ...(typeof alt === 'string' && { alt: alt.slice(0, 180) }) }
  })
  return { sources, images }
}

export function bindNoteExercise(batch: NoteExercise, sources: Citation[]) {
  if (!batch.questions?.length) throw new Error('没有生成可用练习，请重新选择笔记。')
  const questions = batch.questions.map(({ materialSection, noteSource: _untrusted, sourceVideoId: _video, ...question }) => {
    const source = Number.isSafeInteger(materialSection) && sources[materialSection]
    if (!source) throw new Error('未能核对题目来源，请重新出题。')
    const { rootId, documentId, revision, studyScope, ranges } = source
    const noteSource: Citation = { rootId, documentId, revision, ranges: ranges.map(([a, b]) => [a, b]), ...(studyScope && { studyScope }) }
    return { ...question, noteSource }
  })
  return { questions, figureAssets: batch.figureAssets, knowledge: batch.knowledge }
}

export async function importHostedNotes(file: File, selection: NoteSelection, instruction?: string, signal?: AbortSignal): Promise<ImportedText> {
  const { sources, images } = selection
  const check = () => {
    signal?.throwIfAborted()
    const scope = getStudyScope()
    if (!scope || !publicStudySignedIn() || sources.some(source => source.studyScope !== scope)) throw new Error('笔记所属账号已变化。')
  }
  check()
  const text = await readTextFile(file)
  if (!text.trim() || Array.from(text).length > 16_000) throw new Error('请选择 1 至 16000 字的笔记。')
  // File import normally trims and normalizes text. Here each local UTF-16
  // selection must match exactly before sending Python its code-point counts.
  let cursor = 0
  const lengths = sources.map(({ ranges: [[start, end]] }, i) => {
    if (i && text.slice(cursor, cursor + 2) !== '\n\n') throw new Error('笔记分段不一致。')
    if (i) cursor += 2
    const fragment = text.slice(cursor, cursor + end - start)
    cursor += end - start
    return Array.from(fragment).length
  })
  if (cursor !== text.length) throw new Error('笔记范围已变化，请重新选择。')
  check()
  const batch = await aiRequest<NoteExercise>('/organize-notes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ text, section_lengths: lengths, ...(images.length && { images }), instruction }),
  })
  check()
  return { title: file.name.replace(/\.[^.]+$/, ''), sourceFile: file.name, text: '', ...bindNoteExercise(batch, sources),
    importWarnings: ['根据选定的笔记生成，请对照原文核对答案。'] }
}
