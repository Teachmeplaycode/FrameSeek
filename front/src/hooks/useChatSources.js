import { useLayoutEffect, useRef, useState } from 'react'

// The import belongs to the conversation. Only the optional jump belongs to this view.
export default function useChatSources({ active, running, jobId, onOpenSession, onImportLinks }) {
  const jump = useRef(null)
  const [automatic, setAutomatic] = useState(false)
  const [offer, setOffer] = useState(null)
  const [opening, setOpening] = useState(null)
  const [error, setError] = useState('')

  useLayoutEffect(() => () => {
    jump.current?.abort()
    jump.current = null
  }, [active, jobId])

  const open = async (id, at = null, autoSignal = null) => {
    if (!onOpenSession) return
    const request = { id }
    setError('')
    if (!autoSignal) {
      jump.current?.abort()
      setOffer(null)
      setOpening(request)
    }
    try {
      const opened = await onOpenSession(id, at, autoSignal)
      if (opened === false && !autoSignal?.aborted) setError('暂时无法打开，请重新选择视频')
      return opened
    } finally {
      if (!autoSignal) setOpening((current) => current === request ? null : current)
    }
  }

  const append = (links, task, options, linkedTask = null, onOpened = null) => {
    const result = onImportLinks?.(links, task, options, linkedTask)
    if (!result) return false
    jump.current?.abort()
    setOffer(null)
    setError('')
    if (links.length !== 1 || !active || !onOpenSession) return true

    const controller = new AbortController()
    const { signal } = controller
    jump.current = controller
    const stay = () => controller.abort()
    signal.addEventListener('abort', () => setAutomatic(false), { once: true })
    setAutomatic(true)
    for (const event of ['pointerdown', 'keydown', 'beforeinput', 'paste', 'play', 'wheel']) {
      document.addEventListener(event, stay, { capture: true, passive: true, signal })
    }
    // Let React read the new value of the controlled textarea before a cancellation renders.
    document.addEventListener('input', stay, { passive: true, signal })
    if (options?.keepSelection || running || Array.from(document.querySelectorAll('video')).some((video) => !video.paused)) stay()
    result.then(async ([id]) => {
      if (!id || jump.current !== controller) return
      if (!signal.aborted && (id === jobId || await open(id, null, signal))) onOpened?.(id)
      if (!linkedTask && jump.current === controller && signal.aborted) setOffer(id)
    }).finally(stay)
    return true
  }
  return { open, append, opening: opening?.id, automatic, stay: () => jump.current?.abort(), offer, error }
}
