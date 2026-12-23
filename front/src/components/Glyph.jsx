import React from 'react'

// One of the FrameSeek motif shapes (styles/glyphs.css): flower, pinwheel, clover, twirl, lily, spark,
// compass, whirl, star, asterisk, burst, swirl. Decoration only, so it is hidden from assistive tech.
export default function Glyph({ name, className = '', spin = false, ...rest }) {
  return <span className={`glyph ${className}`.trim()} data-glyph={name} data-spin={spin || undefined} aria-hidden="true" {...rest} />
}
