import React, { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { SCULPTURE_SETTINGS } from '../config/workspace'
import { SHEET, sampleSheets, composeSheetMatrix, setSculptureRock } from '../lib/sculptureMath'

const SHEET_COUNT = 220
const FRAME_INTERVAL = 1000 / 30
const CORNERS = [
  [-SHEET.width / 2, -SHEET.height / 2],
  [SHEET.width / 2, -SHEET.height / 2],
  [SHEET.width / 2, SHEET.height / 2],
  [-SHEET.width / 2, SHEET.height / 2],
]

function createProjection() {
  const matrix = new THREE.Matrix4()
  const rotation = new THREE.Matrix4()
  const euler = new THREE.Euler()
  const corner = new THREE.Vector3()
  const sheets = sampleSheets(SHEET_COUNT)
  const faces = sheets.map(() => ({ points: '', z: 0 }))
  const ordered = [...faces]
  return (time) => {
    setSculptureRock(euler, time)
    rotation.makeRotationFromEuler(euler)
    sheets.forEach((sheet, i) => {
      composeSheetMatrix(sheet, time, true, matrix)
      matrix.premultiply(rotation)
      const points = CORNERS.map(([x, y]) => {
        corner.set(x, y, 0).applyMatrix4(matrix)
        return `${corner.x.toFixed(3)},${(-corner.y).toFixed(3)}`
      }).join(' ')
      faces[i].points = points
      faces[i].z = matrix.elements[14]
    })
    ordered.sort((left, right) => left.z - right.z)
    return ordered
  }
}

const faceOpacity = (z) => THREE.MathUtils.clamp(0.65 + z / 40, 0.35, 1)

// Project the original thin sheets into SVG when a WebGL context cannot be created.
export default function SculptureFallback({ className = '', align = 'center', animated = false }) {
  const groupRef = useRef(null)
  const project = useMemo(createProjection, [])
  const initialFaces = useMemo(() => project(0).map((face) => ({ ...face })), [project])

  useEffect(() => {
    if (!animated) return undefined
    const polygons = groupRef.current.children
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let last = 0
    let elapsed = 0

    const draw = (time) => {
      project(time).forEach((face, i) => {
        const polygon = polygons[i]
        polygon.setAttribute('points', face.points)
        polygon.style.fillOpacity = faceOpacity(face.z)
      })
    }
    const tick = (now) => {
      frame = requestAnimationFrame(tick)
      const dt = now - last
      if (dt < FRAME_INTERVAL) return
      elapsed += Math.min(dt, 100) / 1000
      last = now
      draw(elapsed)
    }
    const sync = () => {
      cancelAnimationFrame(frame)
      if (reduced.matches) {
        elapsed = 0
        draw(0)
      } else if (!document.hidden) {
        last = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }
    reduced.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    sync()

    return () => {
      cancelAnimationFrame(frame)
      reduced.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
      draw(0)
    }
  }, [animated, project])

  return (
    <div className={`sculpture sculpture--fallback ${className}`}>
      <svg viewBox="-22 -13.5 44 27" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        <g ref={groupRef} transform={`translate(${align === 'side' ? SCULPTURE_SETTINGS.sideOffset : 0}, 0)`}>
          {initialFaces.map((face, i) => (
            <polygon key={i} points={face.points} strokeWidth={0.035} style={{ fillOpacity: faceOpacity(face.z) }} />
          ))}
        </g>
      </svg>
    </div>
  )
}
