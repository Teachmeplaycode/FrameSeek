import React, { useEffect, useRef } from 'react'
import { prefersReducedMotion } from '../lib/motion'

const TYPE = 58   // ms for a letter
const ERASE = 14
const HOLD = 2400 // a whole request stands
const FIRST = 3200

/** Requests typed into an empty terminal line one after the other: what it can do (lit) and how one would
    ask for it. A picture of typing only: the field keeps its own label and placeholder, which this covers
    (styles/terminal.css). It stands still while the field has the focus and while nobody can see it.
    lines: [{ tag?, text }], the first one is shown at once. offered.current: the request on show. */
export default function PromptReel({ lines, field, offered }) {
  const root = useRef(null)
  const tag = useRef(null)
  const words = useRef(null)

  useEffect(() => {
    let line = 0
    let shown = lines[0].text.length
    let erasing = false
    let onScreen = true
    let timer = 0
    const still = prefersReducedMotion()
    const draw = () => {
      if (!words.current) return // taken off the page, and the clean-up below is still to come
      const { tag: name = '', text } = lines[line]
      tag.current.textContent = shown || !erasing ? name : ''
      words.current.textContent = text.slice(0, shown)
      if (offered) offered.current = text
    }
    const wait = (ms) => { timer = window.setTimeout(step, ms) }
    const step = () => {
      const { text } = lines[line]
      if (still) {
        line = (line + 1) % lines.length
        shown = lines[line].text.length
        draw()
        wait(HOLD * 1.6)
      } else if (erasing) {
        shown = Math.max(0, shown - 1)
        if (!shown) {
          erasing = false
          line = (line + 1) % lines.length
        }
        draw()
        wait(shown ? ERASE : 220)
      } else if (shown < text.length) {
        shown += 1
        draw()
        wait(shown === text.length ? HOLD : TYPE)
      } else {
        erasing = true
        step()
      }
    }
    // Being written in, or out of sight: the whole request, without moving.
    const rest = () => {
      window.clearTimeout(timer)
      if (document.hidden || !onScreen || document.activeElement === field.current) {
        erasing = false
        shown = lines[line].text.length
        draw()
      } else wait(line ? HOLD : FIRST)
    }
    const input = field.current
    const sight = new IntersectionObserver((entries) => {
      const now = entries.at(-1).isIntersecting
      if (now === onScreen) return
      onScreen = now
      rest()
    })
    draw()
    rest()
    sight.observe(root.current)
    input?.addEventListener('focus', rest)
    input?.addEventListener('blur', rest)
    document.addEventListener('visibilitychange', rest)
    return () => {
      window.clearTimeout(timer)
      sight.disconnect()
      input?.removeEventListener('focus', rest)
      input?.removeEventListener('blur', rest)
      document.removeEventListener('visibilitychange', rest)
      if (offered) offered.current = ''
    }
  }, [lines, field, offered])

  return <span ref={root} className="term__reel" aria-hidden="true"><b ref={tag} /><span ref={words} /><i /></span>
}
