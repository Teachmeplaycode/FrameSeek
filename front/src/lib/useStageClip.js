import { useLayoutEffect } from 'react'

/** Box of an element in the coordinates of one of its positioned ancestors. Unlike a bounding
 *  rectangle it does not move while the element or the layer around it is being animated. */
export function boxIn(el, ancestor) {
  let left = 0
  let top = 0
  for (let node = el; node && node !== ancestor; node = node.offsetParent) {
    left += node.offsetLeft
    top += node.offsetTop
  }
  return { left, top, width: el.offsetWidth, height: el.offsetHeight }
}

/** Keeps the layer in `ref` clipped to the rounded box of .home-stage, through the CSS variable
 *  --stage-clip (styles/home.css). */
export function useStageClip(ref, active) {
  useLayoutEffect(() => {
    const layer = ref.current
    const stage = document.querySelector('.home-stage')
    if (!active || !layer || !stage) return undefined
    const measure = () => {
      const { left, top, width, height } = boxIn(stage, layer.offsetParent)
      const right = layer.offsetWidth - left - width
      const bottom = layer.offsetHeight - top - height
      layer.style.setProperty('--stage-clip', `inset(${top}px ${right}px ${bottom}px ${left}px round var(--radius-stage))`)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    observer.observe(layer)
    measure()
    return () => observer.disconnect()
  }, [ref, active])
}
