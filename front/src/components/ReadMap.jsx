import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { fmtClock } from '../lib/format'
import { lookedAt } from '../lib/steps'

const PITCH = 5
const ROWS = 2

// The columns [first, last] a stretch of the video covers, at least one wide.
const toColumns = ([start, end], duration, columns) => {
  const at = (t) => Math.min(columns - 1, Math.max(0, Math.floor((t / duration) * columns)))
  return [at(start), at(end)]
}

/**
 * Where in the video the agent has looked, drawn from the times its steps report: a line for the whole
 * film, inked where it has been read. The raster layer prints the same three stretches as dots, one
 * column per moment (styles/layers/raster.css).
 */
export default function ReadMap({ calls, duration }) {
  const ref = useRef(null)
  const id = useId().replaceAll(':', '')
  const [columns, setColumns] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    const measure = () => setColumns(Math.floor(el.getBoundingClientRect().width / PITCH))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const seen = new Map() // "first-last" → [first, last], so a stretch read twice is drawn once
  const now = []
  if (columns) {
    for (const call of calls) {
      for (const span of lookedAt(call)) {
        const range = toColumns(span, duration, columns)
        if (call.status === 'running') now.push(range)
        else seen.set(range.join('-'), range)
      }
    }
  }
  const bar = ([first, last], kind) => (
    <rect key={`${kind}${first}-${last}`} className={`read-map__${kind}`} x={first * PITCH} width={(last - first + 1) * PITCH}
      height={ROWS * PITCH} fill={`url(#${id}-${kind})`} />
  )
  return (
    <div className="read-map" role="img" aria-label={`全片 ${fmtClock(duration)}，已看过 ${seen.size} 处`}>
      <svg ref={ref} className="read-map__band" height={ROWS * PITCH} aria-hidden="true">
        <defs>
          {[['rest', 0.85], ['seen', 1.65], ['now', 1.9]].map(([kind, r]) => (
            <pattern key={kind} id={`${id}-${kind}`} width={PITCH} height={PITCH} patternUnits="userSpaceOnUse">
              <circle className={`read-map__dot--${kind}`} cx={PITCH / 2} cy={PITCH / 2} r={r} />
            </pattern>
          ))}
        </defs>
        <rect className="read-map__rest" width={columns * PITCH} height={ROWS * PITCH} fill={`url(#${id}-rest)`} />
        {[...seen.values()].map((range) => bar(range, 'seen'))}
        {now.map((range) => bar(range, 'now'))}
      </svg>
      <span className="read-map__ends" aria-hidden="true"><span>{fmtClock(0)}</span><span>{fmtClock(duration)}</span></span>
    </div>
  )
}
