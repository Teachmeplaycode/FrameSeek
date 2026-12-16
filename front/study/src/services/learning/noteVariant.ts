import { listStudyAssets } from '../db/indexedDb'
import { blobToDataUrl } from '../db/bankArchive'
import { aiRequest } from '../importers/aiImporter'
import { bindNoteExercise, type NoteExercise } from '../importers/noteExercise'
import { stemKey } from '../importers/sourceIntegrity'
import { frameSeekBase } from '../recallApi'
import { getStudyScope, publicStudySignedIn } from '../studyIdentity'
import { isPracticeQuestion } from '../questions/questionTypes'
import type { ImportedText, ParsedQuestion } from '../../types'

/** A variant starts from the saved question, never the learner's answer or the current note. */
export async function noteVariant(setId: string, question: ParsedQuestion, signal: AbortSignal): Promise<ImportedText> {
  const source = question.noteSource
  const scope = getStudyScope()
  const check = () => {
    signal.throwIfAborted()
    if (scope === undefined || getStudyScope() !== scope || (scope && !publicStudySignedIn()) ||
        source?.studyScope !== (scope || undefined)) throw new Error('学习账号已变化，请重新打开原题。')
  }
  check()
  if (!source || !isPracticeQuestion(question)) throw new Error('请先核对原题与笔记来源。')
  const ids = question.figureAssetIds || []
  const assets = ids.length ? await listStudyAssets(setId) : []
  const images = await Promise.all(ids.map(async id => {
    const asset = assets.find(item => item.id === id)
    if (!asset) throw new Error('原题配图已丢失，请先核对题目。')
    return { section: 0, dataUrl: await blobToDataUrl(asset.blob, asset.mimeType) }
  }))
  const text = [question.passage, question.stem, ...question.options.map(option => option.label + '. ' + option.text)]
    .filter(Boolean).join('\n\n')
  const material = { text, section_lengths: [Array.from(text).length], images }
  const instruction = '基于这道题的考点换一组条件或提问角度，生成 1 道独立变式。禁止复述原题。保留必要图表，给出答案和完整解析。'
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal }
  check()
  let batch: NoteExercise
  if (scope) {
    batch = await aiRequest<NoteExercise>('/organize-notes', { ...init, body: JSON.stringify({ ...material, instruction }) })
  } else {
    const base = frameSeekBase()
    if (base === undefined) throw new Error('请在帧寻工作台创建变式。')
    const response = await fetch(base + '/api/study/questions', {
      ...init, body: JSON.stringify({ material, instruction, question_count: 1, verify: true }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data) throw new Error(typeof data?.detail === 'string' ? data.detail : '生成失败，请稍后重试。')
    batch = data
  }
  check()
  const result = bindNoteExercise(batch, [source])
  const row = result.questions[0]
  if (result.questions.length !== 1 || stemKey(row) === stemKey(question) || row.id === question.id) {
    throw new Error('本次未生成独立变式，已保留原题，请重试。')
  }
  return { ...result, title: '笔记变式练习', sourceFile: '笔记变式.txt', text: '',
    questions: [{ ...row, originKind: 'ai_generated', sourceTag: '笔记变式' }] }
}
