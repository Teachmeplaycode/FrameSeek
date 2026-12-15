import { ref } from 'vue'
import type { useReviewStore } from '../../stores/review'
import type { ParsedQuestion, StudyAsset, StudySet } from '../../types'
import { getStoredStudySet, listStudyAssets, updateSourceQuestion } from '../db/indexedDb'
import { prepareQuestionFigureAssets } from '../importers/figureAssets'
import { invalidateGenerated } from '../importers/questionExplanation'
import { importStudyFile } from '../importers/fileImporter'
import { buildQuestionsFromImport } from '../importers/importedQuestions'
import { missingCondition, planSourceRepair, sameFigures, sourceCandidates, sourceFigureFields, stemKey } from '../importers/sourceIntegrity'
import { questionFigureFields, questionFigureIds } from '../questions/questionFigureFields'
import { hasChoiceLabelGap } from '../questions/questionTypes'
import type { TutorAskRequest, TutorAskResult } from './questionTutor'

type Store = ReturnType<typeof useReviewStore>
type CheckRequest = Pick<TutorAskRequest, 'question' | 'prompt' | 'revealAnswer' | 'signal'>
type Action = '确认修复' | '撤销修复'
type Change = {
  source: StudyAsset
  before: ParsedQuestion
  after: ParsedQuestion
  assets: StudyAsset[]
  figuresOnly: boolean
  position: string
}

const stale = '题库、原件或当前题已变化。请重新核查，以免覆盖其他修改。'
const local = (answer: string): TutorAskResult => ({ answer, provider: 'local-source' })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const labels = (q: ParsedQuestion) => q.options.map(o => o.label).filter(l => /^[A-H]$/.test(l)).join('、') || '无'
async function unchangedSource(a: StudyAsset, b: StudyAsset) {
  if (a.id !== b.id || a.studySetId !== b.studySetId || a.createdAt !== b.createdAt || a.blob.size !== b.blob.size) return false
  if (a.blob === b.blob) return true
  const [left, right] = await Promise.all([a.blob.arrayBuffer(), b.blob.arrayBuffer()])
  const bytes = new Uint8Array(right)
  return new Uint8Array(left).every((byte, i) => byte === bytes[i])
}

const clean = (text: string) => text.trim().replace(/[。！？!?]+$/, '')

export function isSourceCheckPrompt(prompt: string) {
  const text = clean(prompt).replace(/\s+/g, '')
  return /^(?:确认修复|撤销修复)$/.test(text) ||
    /(?:核查|检查|核对|对照|查看|查一下|复查|比对|修复).{0,10}(?:原文|原件|源文件|原题|导入|缺图|缺项|题干|题图|图表归属)/.test(text) ||
    /(?:少|缺|漏|丢|没有|看不到|找不到|没显示|没导入).{0,6}(?:图|下表|表格|条件表|数据表|选项|题干|条件|材料)|(?:缺图|缺项|漏项)/.test(text) ||
    /(?:图|表格|条件表|选项|题干|材料).{0,9}(?:缺失|缺了|丢了|少了|漏了|没了|不见|未显示|没显示|不完整|切错|混在解析|放错|归错|没导入)/.test(text)
}

function describe(change: Change, reveal: boolean) {
  const { before, after } = change
  const parts = []
  if (!same(before.options, after.options)) {
    parts.push(labels(before) === labels(after) ? '按原件恢复选项文字' : '选项从 ' + labels(before) + ' 调整为 ' + labels(after))
  }
  if (before.stem !== after.stem) parts.push('按原件恢复题干边界')
  if (before.answer !== after.answer) parts.push('同步原件中的评分依据')
  if (!sameFigures(before, after)) {
    parts.push('题图从 ' + (before.figureAssetIds?.length ?? 0) + ' 张调整为 ' + (after.figureAssetIds?.length ?? 0) + ' 张')
    if (reveal) parts.push('解析图从 ' + (before.explanationFigureAssetIds?.length ?? 0) + ' 张调整为 ' + (after.explanationFigureAssetIds?.length ?? 0) + ' 张')
  }
  return change.position + '，' + parts.join('，') + '。'
}

function applySnapshot(store: Store, saved: StudySet, change: Change) {
  const { before, after } = change
  for (const bank of [store.currentSet, ...store.recentSets]) {
    if (!bank || bank.id !== saved.id || bank.sourceAssetId !== saved.sourceAssetId) continue
    const index = bank.questions.findIndex(q => q.id === before.id)
    if (index < 0 || !same(bank.questions[index], before)) continue
    bank.questions[index] = structuredClone(after)
    bank.unassignedFigureAssetIds = saved.unassignedFigureAssetIds
    bank.updatedAt = saved.updatedAt
  }
  const active = store.quizQuestions[store.activeQuestionIndex]
  if (!change.figuresOnly || store.slideIndex !== 3 || store.results.length || store.submitting ||
    active?.id !== before.id || active.raw !== before.raw || active.stem !== before.stem ||
    !same(active.options, before.options) || !sameFigures(active, before)) return false
  // Do not mutate a result or share question objects with a saved attempt.
  const visible = { ...active, ...sourceFigureFields(after) }
  invalidateGenerated(visible, true)
  store.quizQuestions[store.activeQuestionIndex] = visible
  return true
}

/** Local-only inspection. A handled query never falls through to online tutoring, including on read errors. */
export function useSourceCheck(store: Store | null) {
  const action = ref<Action | ''>('')
  let pending: Change | undefined
  let active: AbortController | undefined

  function reset() {
    active?.abort()
    active = undefined
    pending = undefined
    action.value = ''
  }

  async function handle(request: CheckRequest): Promise<TutorAskResult | null> {
    const prompt = clean(request.prompt)
    if (!isSourceCheckPrompt(prompt)) return null
    const bank = store?.currentSet
    const id = request.question.id
    if (!store || !bank || !bank.sourceAssetId) return local('这份题库没有保存原件，无法核对或复原本题。')
    if (!/\.(?:docx?|md|markdown|txt)$/i.test(bank.sourceFile)) {
      return local('当前原件暂不支持离线核查。本次没有上传文件，请在原件中核对本题。')
    }
    if (request.signal?.aborted) return local('已取消核查。')
    active?.abort()
    const controller = new AbortController()
    active = controller
    const cancel = () => controller.abort()
    request.signal?.addEventListener('abort', cancel, { once: true })
    const { signal } = controller
    const inRound = store.slideIndex === 3 && store.quizQuestions[store.activeQuestionIndex]?.id === id
    const current = () => !signal.aborted && store.currentSet === bank &&
      (!inRound || (store.slideIndex === 3 && store.quizQuestions[store.activeQuestionIndex]?.id === id))
    const unchanged = (q: ParsedQuestion) => current() && !store.submitting && same(bank.questions.find(item => item.id === id), q)

    try {
      const [saved, previous] = await Promise.all([getStoredStudySet(bank.id), listStudyAssets(bank.id)])
      const source = previous.find(a => a.studySetId === bank.id && a.id === bank.sourceAssetId)
      if (!source) return local('未找到这份题库保存的原件，无法复原本题。')
      const row = saved?.questions.find(item => item.id === id)
      if (!row || !saved || saved.sourceFile !== bank.sourceFile || saved.sourceAssetId !== source.id || !unchanged(row) ||
        (row.raw !== request.question.raw && stemKey(row) !== stemKey(request.question))) return local(stale)
      const isAction = prompt === '确认修复' || prompt === '撤销修复'
      const undo = prompt === '撤销修复'
      let change: Change
      if (isAction) {
        const proposal = pending
        if (!proposal || action.value !== prompt || !same(proposal.before, row) ||
          !await unchangedSource(proposal.source, source) || !unchanged(row)) return local(stale)
        if (undo && !request.revealAnswer && proposal.after.figureAssetIds?.some(ref => row.explanationFigureAssetIds?.includes(ref))) {
          return local('撤销会把隐藏图片放回题干，请在揭晓后再操作。')
        }
        change = proposal
      } else {
        const file = new File([source.blob], saved.sourceFile, { type: source.mimeType })
        const imported = await importStudyFile(file, { textOcrEnabled: false }, signal)
        if (!unchanged(row)) return local(stale)
        const rows = buildQuestionsFromImport(imported)
        const matches = sourceCandidates(row, rows)
        if (!matches.length) return local('未能在当前原件中定位相同题干和材料，无法核实。题库保持不变。')
        if (matches.length !== 1) return local('原件中有多个候选题，无法唯一定位。请先核对章节、题号和材料。')
        const original = { ...matches[0] }
        const position = '已定位到原件中第 ' + (rows.indexOf(matches[0]) + 1) + ' 道题'
        if (hasChoiceLabelGap(original.options)) return local(position + '。原件中可辨认的选项标号也不连续，不能据此补写缺项。')
        if (missingCondition(original)) {
          return local(position + (imported.importWarnings?.length
            ? '。部分图表未能可靠提取或定位，暂时无法判断原件是否缺图。'
            : '。原题提到图表，但对应位置未找到题图或表格。请核对原文件，未补写任何内容。'))
        }
        const { assets, byId } = await prepareQuestionFigureAssets(saved, imported, previous)
        if (!unchanged(row)) return local(stale)
        if (questionFigureIds(original).some(ref => !byId.has(ref))) return local(position + '。原图数据不可用，无法复验。')
        for (const f of questionFigureFields) original[f] = original[f]?.map(ref => byId.get(ref)!)
        const plan = planSourceRepair(row, original)
        if (!plan) {
          if (stemKey(row) !== stemKey(original) || !same(row.options, original.options) || !sameFigures(row, original) ||
            imported.importWarnings?.length) return local(position + '。存在无法安全核实的差异，已保留当前内容，请对照原件检查。')
          return local(position + '。题干、选项和已定位的题图与题库一致。当前题图 ' + (row.figureAssetIds?.length ?? 0) + ' 张。')
        }
        const required = new Set(questionFigureIds(plan.next))
        if (saved.questions.some(q => q.id !== id && questionFigureIds(q).some(ref =>
          required.has(ref) && !questionFigureIds(row).includes(ref)))) {
          return local(position + '。候选图片已被其他题目使用，无法安全确认归属。')
        }
        invalidateGenerated(plan.next, true)
        change = { source, before: row, after: plan.next, position, figuresOnly: plan.figuresOnly,
          assets: assets.filter(asset => required.has(asset.id)) }
        if (plan.confirm) {
          pending = change
          action.value = '确认修复'
          return local(describe(change, request.revealAnswer) + '可能涉及手动编辑或评分差异。暂未修改，确认修复后才会按原件更新。')
        }
      }

      const updated = await updateSourceQuestion(source, change.before, change.after, change.assets, signal, () => unchanged(row))
      if (!updated || !current()) return local(stale)
      const shown = applySnapshot(store, updated, change)
      pending = undo ? undefined : { ...change, before: change.after, after: change.before, assets: [] }
      action.value = undo ? '' : '撤销修复'
      const info = describe(change, request.revealAnswer) + (undo ? '已撤销修复。' : '已按原件修复并复验。')
      try {
        if (change.assets.length) await store.loadAssetUrls(updated.id)
        if (shown && current()) await store.persistQuizDraft()
      } catch {
        return local(info + '显示或草稿同步失败，请重新打开题库核对。')
      }
      return local(info + (shown ? '本轮已更新题图，保留现有作答。' : '本轮快照和历史答卷保持不变，下次重新练习生效。'))
    } catch {
      return local(signal.aborted ? '已取消核查。' : '本地原件读取、复验或保存失败，请重新核对题库。')
    } finally {
      request.signal?.removeEventListener('abort', cancel)
      if (active === controller) active = undefined
    }
  }
  return { action, handle, reset }
}
