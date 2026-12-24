import React, { lazy, useState } from 'react'

/**
 * React's `lazy` for a poor line (scripts/steady/preload.js has asked several times by then). A part that does not
 * come says so in its own place: the rest of the page stays, with everything that was written or chosen on it.
 */
export function lazyPart(load) {
  function LostPart(props) {
    const [part, setPart] = useState(null)
    const [asking, setAsking] = useState(false)
    if (part) return <part.default {...props} />
    const again = () => {
      setAsking(true)
      load().then(setPart, () => setAsking(false))
    }
    return (
      <div className="clip-toast part-lost" role="alert">
        <span>这部分没有加载出来，请检查网络。</span>
        <button type="button" disabled={asking} onClick={again}>{asking ? '正在重试…' : '重试'}</button>
        <button type="button" disabled={asking} onClick={() => window.location.reload()}>刷新页面</button>
      </div>
    )
  }
  return lazy(() => load().catch(() => ({ default: LostPart })))
}

/** Decoration is not missed when it does not come. */
export const lazyDecoration = (load) => lazy(() => load().catch(() => ({ default: () => null })))
