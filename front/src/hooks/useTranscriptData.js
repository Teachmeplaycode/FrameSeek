import { useCallback, useEffect, useMemo, useState } from 'react'
import { getLinkTranscript } from '../api/client'
import { patchTranscript } from '../lib/transcriptStream'

// Both the monitor and transcript panel use the same job-scoped reducer. A fresh panel or
// a replay gap gets a snapshot. Contiguous updates never fetch the entire transcript.
export function useTranscriptData(jobId, transcript, { visible = true, retrying = false } = {}) {
  const status = transcript?.status
  const coverage = transcript?.coverage
  const runId = coverage?.run_id || transcript?.diagnostics?.run_id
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
      return current === data ? previous : { jobId, runId, data }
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
  }, [jobId, runId, status, canRead, needsRead, visible, attempt, retrying, setSnapshot])

  return { data, setSnapshot, canRead, live, error, reload }
}
