import { useCallback, useEffect, useMemo, useState } from 'react'
import { getLinkTranscript } from '../api/client'
import { editTranscript, patchTranscript, TRANSCRIPT_EDIT } from '../lib/transcriptStream'

// Both the monitor and transcript panel use the same job-scoped reducer. A fresh panel or
// a replay gap gets a snapshot. Contiguous updates never fetch the entire transcript.
export function useTranscriptData(jobId, transcript, { visible = true, retrying = false } = {}) {
  const status = transcript?.status
  const coverage = transcript?.coverage
  const runId = coverage?.run_id || transcript?.diagnostics?.run_id
  const reviewRevision = transcript?.entity_revision
  const live = Boolean(jobId && status === 'running' && coverage?.job_id === jobId && !transcript?.diagnostics?.retained)
  const canRead = live || ['done', 'failed', 'unavailable', 'empty'].includes(status)
  const [saved, setSaved] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const reload = useCallback(() => setAttempt(n => n + 1), [])
  const snapshot = canRead && saved?.jobId === jobId && saved?.runId === runId ? saved?.data : null
  const setSnapshot = useCallback((value) => {
    setSaved(previous => {
      const current = previous?.jobId === jobId && previous?.runId === runId ? previous?.data : null
      const data = typeof value === 'function' ? value(current) : value
      if (current === data || (data && (current?.entity_review?.revision ?? 0) > (data.entity_review?.revision ?? 0))) {
        return previous
      }
      return { jobId, runId, data }
    })
  }, [jobId, runId])
  const data = useMemo(() => live && visible ? patchTranscript(snapshot, transcript) : snapshot,
    [live, visible, snapshot, transcript])
  useEffect(() => {
    if (live && data && data !== snapshot) setSnapshot(data)
  }, [live, data, snapshot, setSnapshot])

  const needsRead = canRead && (!live || !data)
  useEffect(() => {
    setError('')
    if (!canRead) setSaved(null)
    if (!jobId || !needsRead || !visible) return undefined
    const controller = new AbortController()
    getLinkTranscript(jobId, { signal: controller.signal })
      .then(loaded => {
        if (controller.signal.aborted || (runId && (loaded.coverage?.run_id || loaded.diagnostics?.run_id) !== runId)
          || (loaded.coverage && loaded.coverage.job_id !== jobId)) return
        setSnapshot(loaded)
      })
      .catch(() => { if (!controller.signal.aborted) setError('读取转写失败，稍后再试') })
    return () => controller.abort()
  }, [jobId, runId, status, canRead, needsRead, visible, attempt, retrying, reviewRevision, setSnapshot])

  useEffect(() => {
    if (!jobId || !canRead || live) return undefined
    const edit = ({ detail }) => {
      if (detail?.jobId !== jobId || (detail.runId && detail.runId !== runId)
        || (detail.entity_review?.job_id && detail.entity_review.job_id !== jobId)) return
      setSnapshot(before => editTranscript(before, detail))
    }
    window.addEventListener(TRANSCRIPT_EDIT, edit)
    return () => window.removeEventListener(TRANSCRIPT_EDIT, edit)
  }, [jobId, runId, canRead, live, setSnapshot])

  return { data, setSnapshot, canRead, live, error, reload }
}
