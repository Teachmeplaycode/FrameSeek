// An empty base means /study/ at the origin root. The separate Vite app has no FrameSeek base.
export function frameSeekBase(): string | undefined {
  if (typeof window === 'undefined') return
  return window.location.pathname.match(/^(.*)\/study(?:\/.*)?$/)?.[1]
}

export function recallApiUrl(path: string): string {
  const base = frameSeekBase()
  return base === undefined ? path : `${base}/api/study/recall${path}`
}
