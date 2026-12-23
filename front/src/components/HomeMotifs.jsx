import React, { useLayoutEffect, useRef } from 'react'
import gsap from 'gsap'
import { DUR, EASE } from '../lib/motion'

export default function HomeMotifs({ active }) {
  const layerRef = useRef(null)

  useLayoutEffect(() => {
    if (!active) return undefined
    const layer = layerRef.current
    const surface = layer.closest('main')
    const media = gsap.matchMedia(layer)

    media.add('(min-width: 1001px) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)', () => {
      const layers = Array.from(layer.children, (motif) => ({
        depth: Number(motif.dataset.depth),
        x: gsap.quickTo(motif, 'x', { duration: DUR.medium, ease: EASE.enter }),
        y: gsap.quickTo(motif, 'y', { duration: DUR.medium, ease: EASE.enter }),
      }))
      const move = (x, y) => layers.forEach(({ depth, x: shiftX, y: shiftY }) => {
        shiftX(x * depth)
        shiftY(y * depth * 0.72)
      })
      const followPointer = (event) => {
        if (event.pointerType === 'touch') return
        const bounds = surface.getBoundingClientRect()
        if (!bounds.width || !bounds.height) return
        const x = (event.clientX - bounds.left) / bounds.width - 0.5
        const y = (event.clientY - bounds.top) / bounds.height - 0.5
        move(x * 2, y * 2)
      }
      const reset = () => move(0, 0)

      surface.addEventListener('pointermove', followPointer, { passive: true })
      surface.addEventListener('pointerleave', reset)
      return () => {
        surface.removeEventListener('pointermove', followPointer)
        surface.removeEventListener('pointerleave', reset)
      }
    })
    return () => media.revert()
  }, [active])

  return (
    <div className="home-motif-layer" ref={layerRef} aria-hidden="true" data-exit>
      <span className="ornament-motif ornament-motif--pinwheel" data-depth="22" />
      <span className="ornament-motif ornament-motif--spark" data-depth="-14" />
      <span className="ornament-motif ornament-motif--burst" data-depth="8" />
    </div>
  )
}
