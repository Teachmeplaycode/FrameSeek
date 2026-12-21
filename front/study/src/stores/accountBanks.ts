import { defineStore } from 'pinia'
import { reactive, ref, watch } from 'vue'
import { checkAccount, downloadBank, listAccountBanks, publishBank, removeAccountBank, updateLink,
  type BankEntry } from '../services/db/accountBanks'
import { getStoredStudySet, listKnowledgeStats, listMistakes, listReviewStats, listStudySets } from '../services/db/indexedDb'
import { getStudyScope } from '../services/studyIdentity'
import type { StudySet } from '../types'
import { useReviewStore } from './review'

function reason(error: unknown) {
  if (error instanceof Error && !(error instanceof TypeError) && error.name !== 'TimeoutError') return error.message
  return '暂时连不上账号题库，请检查网络后重试。'
}

export const useAccountBanks = defineStore('account-banks', () => {
  const review = useReviewStore()
  const scope = getStudyScope()
  const controller = new AbortController()
  const { signal } = controller
  const items = ref<BankEntry[]>([])
  const loading = ref(false)
  const loaded = ref(false)
  const message = ref('')
  const errors = reactive<Record<string, string>>({})
  const busy = reactive<Record<string, string>>({})
  let generation = 0
  let uploading = false

  async function applySyncedBanksToStore(updatedBankIds: string[], studySetUpdatedIds: string[]) {
    if (signal.aborted || !updatedBankIds.length) return
    const currentId = review.currentSet?.id
    if (studySetUpdatedIds.length) {
      review.recentSets = await listStudySets()
      if (signal.aborted) return
    }
    if (currentId && updatedBankIds.includes(currentId)) {
      const [stats, mistakes, knowledgeStats, storedSet] = await Promise.all([
        listReviewStats(currentId),
        listMistakes(currentId),
        listKnowledgeStats(currentId),
        studySetUpdatedIds.includes(currentId) ? getStoredStudySet(currentId) : Promise.resolve(undefined),
      ])
      if (signal.aborted || review.currentSet?.id !== currentId) return
      review.reviewStats = stats
      review.mistakes = mistakes
      review.knowledgeStats = knowledgeStats
      if (storedSet) {
        const storedById = new Map(storedSet.questions.map((q) => [q.id, q]))
        const updatedQuestions = new Map<string, typeof storedSet.questions[number]>()
        review.currentSet.questions = review.currentSet.questions.map((q) => {
          const updated = storedById.get(q.id)
          if (!updated) return q
          const curVer = q.contentVersion ?? 1
          const nextVer = updated.contentVersion ?? 1
          const curAt = q.manualOverride?.confirmedAt ?? 0
          const nextAt = updated.manualOverride?.confirmedAt ?? 0
          if (nextVer > curVer || (nextVer === curVer && nextAt > curAt)) {
            updatedQuestions.set(q.id, updated)
            return updated
          }
          return q
        })
        if (updatedQuestions.size && review.quizQuestions.length) {
          const needsCloze = review.quizQuestions.some((q) => {
            const u = updatedQuestions.get(q.id)
            return Boolean(u && q.type === 'cloze' && q.cloze && q.answer.trim() !== u.answer.trim())
          })
          const clozeMod = needsCloze ? await import('../services/quiz/cloze') : undefined
          if (signal.aborted || review.currentSet?.id !== currentId) return
          let quizTouched = false
          review.quizQuestions = review.quizQuestions.map((q) => {
            const u = updatedQuestions.get(q.id)
            if (!u) return q
            quizTouched = true
            const ansChanged = q.answer.trim() !== u.answer.trim()
            if (ansChanged) {
              delete review.prefetchedReviews[q.id]
              delete review.codeReviews[q.id]
            }
            const nextCloze = ansChanged && q.type === 'cloze' && q.cloze && clozeMod
              ? clozeMod.generateCloze(u.answer, review.quizConfig.clozeRatio)
              : undefined
            if (nextCloze) {
              review.answers = { ...review.answers, [q.id]: Array(nextCloze.blanks.length).fill('') }
            }
            return {
              ...q,
              answer: u.answer,
              answerSource: u.answerSource,
              explanation: u.explanation,
              explanationSource: u.explanationSource,
              explanationEdited: u.explanationEdited,
              blankAnswers: u.blankAnswers,
              contentVersion: u.contentVersion,
              manualOverride: u.manualOverride,
              answerNeedsReview: undefined,
              verification: u.verification,
              ...(nextCloze ? { cloze: nextCloze } : {}),
            }
          })
          if (quizTouched && review.results.length === 0) {
            await review.persistQuizDraft(true)
          }
        }
      }
    }
    void review.loadSetSummaries()
  }

  async function syncEvents(backfillBankId?: string, reconcileBankId?: string) {
    if (signal.aborted) return
    try {
      const mod = await import('../services/db/learningEvents')
      mod.setLearningEventSyncListener((updated, setUpdated) => {
        void applySyncedBanksToStore(updated, setUpdated)
      })
      await mod.syncAccountLearningEvents(signal, {
        linkedBankIds: items.value.map((entry) => entry.id),
        backfillBankId,
        reconcileBankId,
      })
    } catch {
      // Offline or transient failures leave unsynced events in IndexedDB for the next sync.
    }
  }

  function blocked(set: StudySet) {
    return review.importing || review.answerBackfillBankId === set.id ||
      review.publicRepairQueue.some(row => row.id === set.id) ||
      (set.inspectedDocument && set.aiOrganization?.status !== 'complete') ||
      set.ocr?.status === 'processing' || (!set.questions.length && !set.knowledge?.length)
  }

  async function refresh() {
    if (loading.value || signal.aborted) return
    const version = generation
    loading.value = true
    try {
      const entries = await listAccountBanks(signal)
      checkAccount(scope)
      if (signal.aborted || version !== generation) return
      // Another tab may have completed or removed a link since this tab
      // last read IndexedDB. Reconcile only when the catalogue disagrees.
      const versions = new Map(entries.map(item => [item.id, item.revision]))
      if (!review.importing && review.recentSets.some(s => s.bankSync?.revision !== versions.get(s.id))) {
        const saved = await listStudySets()
        if (signal.aborted || version !== generation) return
        review.recentSets = saved
      }
      items.value = entries
      loaded.value = true
      message.value = ''
      void syncEvents()
    } catch (error) {
      if (!signal.aborted) message.value = reason(error)
    } finally {
      loading.value = false
      if (version !== generation && !signal.aborted) void refresh()
    }
  }

  function acknowledge(saved: StudySet) {
    // Only copy the link into the open editor, which may contain unsaved text.
    const current = review.currentSet
    if (current?.id === saved.id) current.bankSync = saved.bankSync
    review.recentSets = review.recentSets.map(row => row.id === saved.id ? saved : row)
  }

  async function upload(id: string, override?: string, automatic = false) {
    if (busy[id] || signal.aborted) return
    busy[id] = '正在同步'
    delete errors[id]
    try {
      checkAccount(scope)
      let set = await getStoredStudySet(id)
      if (!set) throw new Error('本机题库已移除，请刷新页面。')
      // A different tab may have removed the link or finished the upload
      // between collecting the queue and starting this particular request.
      if (automatic && (!set.bankSync?.pending || set.bankSync.preparing)) {
        review.recentSets = await listStudySets()
        return
      }
      if (blocked(set)) throw new Error('题库还在整理，请稍后重试。')
      if (!set.bankSync || override === '') {
        set = await updateLink(set, '', signal)
        acknowledge(set)
      }
      const base = override ?? set.bankSync?.revision ?? ''
      review.bankSyncNotes[id] = '正在同步题库…'
      const { item, saved } = await publishBank(set, base, signal)
      checkAccount(scope)
      generation++
      items.value = [item, ...items.value.filter(row => row.id !== id)]
      acknowledge(saved)
      review.bankSyncNotes[id] = '已同步，手机登录同一账号即可在「我的题库」练习。'
      void syncEvents()
    } catch (error) {
      if (signal.aborted) return
      errors[id] = reason(error)
      review.bankSyncNotes[id] = '已保存在本机。同步未完成，请到「我的题库」查看。'
      void refresh()
    } finally {
      delete busy[id]
    }
  }

  async function pull(item: BankEntry, replace = false) {
    const id = item.id
    if (busy[id] || signal.aborted) return
    busy[id] = '正在下载'
    delete errors[id]
    try {
      checkAccount(scope)
      const local = await getStoredStudySet(id)
      if (local && review.currentSet?.id === id && review.currentSet.updatedAt !== local.updatedAt) {
        throw new Error('本机有尚未保存的修改，请先回到题目页保存。')
      }
      if (local && (blocked(local) || (!replace && (!local.bankSync || local.bankSync.pending)))) {
        throw new Error('本机题库也有改动，请先选择要保留的版本。')
      }
      const saved = local?.bankSync?.revision === item.revision && !local.bankSync.pending
        ? local : await downloadBank(item, local, signal)
      checkAccount(scope)
      review.recentSets = await listStudySets()
      if (review.currentSet?.id === id) await review.loadStudySet(saved, 'refresh-bank')
      review.bankSyncNotes[id] = '已同步到本机'
      await syncEvents(local ? undefined : id, id)
      void review.loadSetSummaries()
      return saved
    } catch (error) {
      if (signal.aborted) return
      errors[id] = reason(error)
      void refresh()
    } finally {
      delete busy[id]
    }
  }

  async function remove(item: BankEntry) {
    const id = item.id
    if (busy[id] || signal.aborted) return
    busy[id] = '正在移除'
    delete errors[id]
    try {
      checkAccount(scope)
      const original = await getStoredStudySet(id)
      await removeAccountBank(item, signal)
      checkAccount(scope)
      generation++
      items.value = items.value.filter(row => row.id !== id)
      if (original) acknowledge(await updateLink(original, null, signal))
      review.bankSyncNotes[id] = '已移除账号副本'
    } catch (error) {
      if (signal.aborted) return
      errors[id] = reason(error)
      void refresh()
    } finally {
      delete busy[id]
    }
  }

  function pending() {
    return review.recentSets.filter(set => set.bankSync?.pending && !set.bankSync.preparing &&
      !blocked(set) && !busy[set.id] && !errors[set.id])
      .map(set => set.id)
  }

  // Newly imported banks and later saved edits are durable in IndexedDB before
  // entering the queue. Never enqueue older unlinked banks or a restored backup.
  async function drain() {
    if (uploading || signal.aborted) return
    uploading = true
    try {
      for (const id of pending()) {
        if (signal.aborted) break
        await upload(id, undefined, true)
      }
    } finally {
      uploading = false
    }
  }

  function start() {
    let timer: ReturnType<typeof setTimeout>
    const stop = watch(pending, () => {
      clearTimeout(timer)
      timer = setTimeout(() => void drain(), 350)
    }, { immediate: true, flush: 'post' })
    const unsubscribe = review.$onAction(({ name, args }) => {
      if (name === 'openStation' && args[0] === 'library') void refresh()
    })
    const resume = () => { if (!document.hidden) void refresh() }
    window.addEventListener('focus', resume, { signal })
    document.addEventListener('visibilitychange', resume, { signal })
    window.addEventListener('online', () => {
      for (const set of review.recentSets) if (set.bankSync?.pending) delete errors[set.id]
      void refresh()
    }, { signal })
    return () => {
      controller.abort()
      stop()
      unsubscribe()
      clearTimeout(timer)
      void import('../services/db/learningEvents').then((mod) => mod.setLearningEventSyncListener(null)).catch(() => {})
    }
  }

  return { items, loaded, loading, busy, message, errors, blocked, refresh, upload, pull, remove, start }
})
