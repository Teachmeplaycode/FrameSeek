import React from 'react'

// Working indicator: a turning ring; with the raster layer on, eight dots of a 3 × 3 matrix light up in turn.
const RING = [0, 1, 2, 7, null, 3, 6, 5, 4]

export default function DotSpinner({ className = '' }) {
  return (
    <span className={`dot-spinner ${className}`.trim()} aria-hidden="true">
      {RING.map((step, i) => <i key={i} style={step == null ? { visibility: 'hidden' } : { '--step': step }} />)}
    </span>
  )
}
