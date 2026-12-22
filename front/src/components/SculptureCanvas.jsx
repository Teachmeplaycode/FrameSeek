import React, { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import gsap from 'gsap'
import { SHEET, SCULPTURE_VIEW, sampleSheets, composeSheetMatrix, setSculptureRock } from '../lib/sculptureMath'
import { token } from '../lib/tokens'
import { DUR, EASE, isLowEndDevice, prefersReducedMotion } from '../lib/motion'
import SculptureFallback from './SculptureFallback'
import { SCULPTURE_SETTINGS } from '../config/workspace'
import { morphStateAt, SHAPE_LABELS } from '../lib/sculptureShapes'
import { useModelGlitch } from '../lib/useModelGlitch'
import { createRasterPass } from '../lib/rasterPass'
import { heroStage, tapeClock } from '../lib/heroStage'
import { boxIn } from '../lib/useStageClip'
import { buildWordLayouts, fitWordDistance } from '../lib/sculptureWords'

const INSTANCE_COUNT = SCULPTURE_SETTINGS.count
const INSTANCE_COUNT_LOW = SCULPTURE_SETTINGS.lowCount
const PARALLAX = { max: 0.02, lerp: 0.08 }
const CAMERA_FOV = 22 // long-lens look
// Half extents that keep a centred model inside the frame, and the full size of the two loops
// (rocking included), used to fit them into the space the homepage leaves for them.
const FRAME_HALF = SCULPTURE_SETTINGS.frame
const LOOPS = SCULPTURE_SETTINGS.loops
const RASTER = SCULPTURE_SETTINGS.raster
const LENS = RASTER.lens
const easeInOut = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)

const ANALYSIS_WORD_TIPS = {
  'Loading...': { kicker: 'LOADING / 加载中', title: '正在加载', detail: '系统正在逐帧提取画面。' },
  'Hello!': { kicker: 'HELLO / 你好', title: 'Hello! · 你好', detail: '系统正在逐帧提取画面。' },
  'Waiting...': { kicker: 'WAITING / 请稍候', title: 'Waiting... · 请稍候', detail: '系统正在逐帧提取画面。' },
  率厚: { kicker: 'PINGTAN DIALECT / 平潭话', title: '率厚 · 你好', detail: '「率厚」在平潭话中是「你好」的意思。' },
  '定xiu哇': { kicker: 'PINGTAN DIALECT / 平潭话', title: '定xiu哇 · 等一下', detail: '「定xiu哇」在平潭话中是「等一下」的意思。' },
  '加载中...': { kicker: 'LOADING / 加载中', title: '加载中…', detail: '系统正在逐帧提取画面。' },
}

/**
 * Parametric thin-sheet sculpture (design_2.md §7).
 * mode: 'idle' (infinity loop) | 'analyzing' (light, looping scatter/reassembly)
 * align: 'side' fits the sculpture into the homepage's `.home-stage__art` and turns on the viewfinder.
 * The picture is printed as a raster (lib/rasterPass.js); the viewfinder shows the sharp original.
 * It follows the pointer over the picture and looks around along the ribbon on its own otherwise.
 */
export default function SculptureCanvas({ mode = 'idle', align = 'center', complete = false, className = '' }) {
  const hostRef = useRef(null)
  const canvasRef = useRef(null)
  const lensRef = useRef(null)
  const lensTimeRef = useRef(null)
  const stateRef = useRef(null)
  const [failed, setFailed] = useState(false)
  const [morph, setMorph] = useState({ shape: 'infinity', phase: 'hold' })
  const glitch = useModelGlitch(mode === 'idle' && align === 'side' && !failed)
  const glitchRef = useRef(null)
  glitchRef.current = glitch

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    let renderer
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' })
    } catch {
      setFailed(true)
      return undefined
    }
    const low = isLowEndDevice()
    const reduced = prefersReducedMotion()
    const count = low ? INSTANCE_COUNT_LOW : INSTANCE_COUNT

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setClearColor(0x000000, 0)
    renderer.shadowMap.enabled = !low
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    renderer.outputColorSpace = THREE.SRGBColorSpace

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 1, 400)
    const pivot = new THREE.Group() // horizontal placement
    const group = new THREE.Group() // bounded multi-axis rocking
    pivot.add(group)
    group.rotation.set(SCULPTURE_VIEW.x, SCULPTURE_VIEW.y, SCULPTURE_VIEW.z)
    scene.add(pivot)

    // Large soft light field: hemisphere fill + broad key + low rim for edge separation.
    // Contrast is higher than a photo would want: the raster turns it into tone.
    const hemi = new THREE.HemisphereLight(0xffffff, 0x555555, 0.9)
    scene.add(hemi)
    const key = new THREE.DirectionalLight(0xffffff, 2.4)
    key.position.set(-14, 22, 18)
    key.castShadow = !low
    key.shadow.mapSize.set(1024, 1024)
    key.shadow.radius = 6
    key.shadow.bias = -0.0008
    key.shadow.normalBias = 0.04
    Object.assign(key.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, near: 1, far: 100 })
    scene.add(key)
    const rim = new THREE.DirectionalLight(0xffffff, 0.55)
    rim.position.set(16, -6, -12)
    scene.add(rim)
    const geometry = new THREE.BoxGeometry(SHEET.width, SHEET.height, SHEET.thickness, 1, 1, 1)
    const lightColor = new THREE.Color(token('--sculpture-light'))
    const wordColor = new THREE.Color(token('--panel-text'))
    const material = new THREE.MeshStandardMaterial({
      color: lightColor.clone(),
      roughness: 0.85,
      metalness: 0,
      side: THREE.DoubleSide,
      flatShading: false,
    })
    const mesh = new THREE.InstancedMesh(geometry, material, count)
    mesh.frustumCulled = false
    mesh.castShadow = !low
    mesh.receiveShadow = !low
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    group.add(mesh)

    // The stage is ink in both themes.
    const raster = createRasterPass(renderer, {
      font: token('--font-mono'),
      samples: low ? 0 : 4,
      colors: { ink: token('--panel-text'), frame: token('--panel-bg-alt'), hot0: token('--signal-1'), hot1: token('--signal-3') },
    })
    let cell = parseFloat(token('--cell')) || 6

    const wordLayouts = buildWordLayouts(count, SHEET, SCULPTURE_VIEW)
    const sheets = sampleSheets(count, wordLayouts.map((layout) => layout.poses))
    const matrix = new THREE.Matrix4()

    // Animated parameters, tweened by GSAP on mode changes.
    const params = {
      speed: 1,
      analyzing: false,
      cycleTime: 0,
      side: align === 'side' ? 1 : 0,
      reveal: reduced ? 1 : 0,
    }
    gsap.to(params, { reveal: 1, duration: DUR.scene, ease: 'none', delay: 0.15 })
    let lastMorphKey = ''
    const parallax = { x: 0, y: 0, tx: 0, ty: 0 }
    let elapsed = 0
    let cameraDistance = 60
    let wordDistances = []
    let wordOffsets = []
    let viewportHeight = 1
    let wordCenterOffset = 0
    let hasSize = false
    // Where the loops sit when they stand beside the import panel: distance and offset in world units.
    const stage = { distance: 60, x: 0, y: 0, left: 0, right: 0, top: 0, bottom: 0 }

    const resize = () => {
      const rect = host.getBoundingClientRect()
      const { width, height } = rect
      hasSize = width > 0 && height > 0
      if (!hasSize) return
      renderer.setSize(width, height, false)
      camera.aspect = width / height
      cell = parseFloat(token('--cell')) || 6
      if (low) cell += 2
      const vFov = THREE.MathUtils.degToRad(CAMERA_FOV)
      const fitV = FRAME_HALF.h / Math.tan(vFov / 2)
      const fitH = FRAME_HALF.w / (Math.tan(vFov / 2) * camera.aspect)
      cameraDistance = Math.max(fitV, fitH)
      viewportHeight = height
      Object.assign(stage, { distance: cameraDistance, x: 0, y: 0, left: 0, right: width, top: 0, bottom: height })
      const page = host.closest('.wireframe')
      const art = page?.querySelector('.home-stage__art')
      if (art?.offsetWidth && art.offsetHeight) {
        const box = boxIn(art, page)
        const frame = boxIn(page.querySelector('.home-stage'), page)
        const perUnit = Math.min(box.width / LOOPS.w, box.height / LOOPS.h)
        stage.distance = height / 2 / (perUnit * Math.tan(vFov / 2))
        stage.x = (box.left + box.width / 2 - width / 2) / perUnit
        stage.y = -(box.top + box.height / 2 - height / 2) / perUnit
        Object.assign(stage, { left: frame.left, right: frame.left + frame.width, top: frame.top, bottom: frame.top + frame.height })
      }
      const padding = width <= 860 ? SCULPTURE_SETTINGS.scatterText.mobilePadding : SCULPTURE_SETTINGS.scatterText.padding
      const footerSpace = Math.min(Math.max(padding, SCULPTURE_SETTINGS.scatterText.footerSpace), height * 0.4)
      wordDistances = wordLayouts.map((layout) => fitWordDistance(layout, width, height, CAMERA_FOV, padding, footerSpace))
      const pageRect = page?.getBoundingClientRect()
      wordCenterOffset = pageRect ? rect.top + height / 2 - (pageRect.top + pageRect.height / 2) : 0
      wordOffsets = wordLayouts.map((layout, i) => {
        const projectedHeight = layout.height * height / (2 * wordDistances[i] * Math.tan(vFov / 2))
        const desiredCenter = height / 2 - wordCenterOffset - (footerSpace - padding) / 2
        const center = THREE.MathUtils.clamp(desiredCenter, padding + projectedHeight / 2, height - footerSpace - projectedHeight / 2)
        return height / 2 - center
      })
      camera.updateProjectionMatrix()
    }

    // The viewfinder: on the pointer while it is over the picture, else on a tour of its own that
    // travels along the ribbon, stops, looks, and goes on.
    const lens = { x: 0, y: 0, u: 0.06, ready: false, held: false }
    const tour = { from: 0.06, to: 0.06, start: 0, move: 0, until: 0 }
    const pointer = { x: 0, y: 0, over: false }
    const slats = Array.from({ length: count }, () => ({ x: 0, y: 0, z: 0 }))
    const projected = new THREE.Vector3()

    const onPointer = (e) => {
      const rect = host.getBoundingClientRect()
      // Settings hides the workspace, but the global pointer listener stays mounted.
      if (!rect.width || !rect.height) return
      parallax.tx = ((e.clientX - rect.left) / rect.width - 0.5) * 2
      parallax.ty = ((e.clientY - rect.top) / rect.height - 0.5) * 2
      pointer.x = e.clientX - rect.left
      pointer.y = e.clientY - rect.top
      pointer.over = e.pointerType === 'mouse' && pointer.x > stage.left && pointer.x < stage.right
        && pointer.y > stage.top && pointer.y < stage.bottom && !e.target?.closest?.('.import-entry')
    }
    const onPointerOut = () => { pointer.over = false }
    window.addEventListener('pointermove', onPointer)
    document.documentElement.addEventListener('pointerleave', onPointerOut)

    const nearestSlat = (x, y) => {
      let best = -1
      let bestScore = Infinity
      for (let i = 0; i < count; i += 1) {
        const s = slats[i]
        const score = Math.hypot(s.x - x, s.y - y) - s.z * 4 // of two crossing strands, the front one
        if (score < bestScore) { bestScore = score; best = i }
      }
      return best
    }
    const toHost = (x, y) => {
      const rect = host.getBoundingClientRect()
      return [x - rect.left, y - rect.top, rect]
    }
    // Raster rows count from the bottom of the canvas; frames sit on them so no dot is cut in half.
    const snapFrame = (left, top, width, height, rect) => {
      const x = Math.round(left / cell) * cell
      const y = rect.height - Math.round((rect.height - top - height) / cell) * cell - height
      return { left: x, top: y }
    }
    if (align === 'side') {
      heroStage.snap = (frame) => {
        const rect = host.getBoundingClientRect()
        const at = snapFrame(frame.left - rect.left, frame.top - rect.top, frame.width, frame.height, rect)
        return { ...frame, left: at.left + rect.left, top: at.top + rect.top }
      }
      heroStage.pick = (x, y, near, far) => {
        const [hx, hy, rect] = toHost(x, y)
        for (let n = 0; n < 24; n += 1) {
          const i = Math.floor(Math.random() * count)
          const d = Math.hypot(slats[i].x - hx, slats[i].y - hy)
          if (d > near && d < far) return { x: slats[i].x + rect.left, y: slats[i].y + rect.top, u: sheets[i].u }
        }
        return null
      }
    }

    const placeLens = (dt, now) => {
      const el = lensRef.current
      if (!el || params.side < 0.98 || !hasSize) {
        if (el) el.hidden = true
        heroStage.lens = null
        lens.ready = false
        return null
      }
      let tx = pointer.x
      let ty = pointer.y
      let locked = false
      if (pointer.over && !reduced) {
        const i = nearestSlat(tx, ty)
        locked = i >= 0 && Math.hypot(slats[i].x - tx, slats[i].y - ty) < cell * 14
        if (i >= 0) lens.u = sheets[i].u
        tour.from = lens.u
        tour.to = lens.u
        tour.until = now + LENS.dwell
      } else {
        if (now > tour.until && !reduced) {
          tour.from = lens.u
          tour.to = lens.u + LENS.stride[0] + Math.random() * (LENS.stride[1] - LENS.stride[0])
          tour.move = LENS.travel * (0.75 + 2 * (tour.to - tour.from))
          tour.start = now
          tour.until = now + tour.move + LENS.dwell
        }
        const t = tour.move ? Math.min(1, (now - tour.start) / tour.move) : 1
        lens.u = (tour.from + (tour.to - tour.from) * easeInOut(t)) % 1
        locked = t >= 1
        const at = lens.u * count
        const a = slats[Math.floor(at) % count]
        const b = slats[(Math.floor(at) + 1) % count]
        tx = a.x + (b.x - a.x) * (at % 1)
        ty = a.y + (b.y - a.y) * (at % 1)
      }
      const follow = lens.ready ? 1 - Math.exp(-dt * (pointer.over ? 11 : 7)) : 1
      lens.x += (tx - lens.x) * follow
      lens.y += (ty - lens.y) * follow
      lens.ready = true
      const w = LENS.cells[0] * cell
      const h = LENS.cells[1] * cell
      const rect = host.getBoundingClientRect()
      const { left, top } = snapFrame(
        Math.max(stage.left + 24, Math.min(stage.right - w - 24, lens.x - w / 2)),
        Math.max(stage.top + 24, Math.min(stage.bottom - h - 64, lens.y - h / 2)), w, h, rect,
      )
      el.hidden = params.reveal < 1
      el.style.width = `${w}px`
      el.style.height = `${h}px`
      el.style.transform = `translate(${left}px, ${top}px)`
      if (lens.held !== locked) {
        lens.held = locked
        el.dataset.state = locked ? 'found' : 'seeking'
      }
      const clock = tapeClock(lens.u)
      if (lensTimeRef.current.textContent !== clock) lensTimeRef.current.textContent = clock
      heroStage.lens = { left: left + rect.left, top: top + rect.top, width: w, height: h }
      return params.reveal < 1 ? null : { left, top, width: w, height: h, halo: cell * LENS.halo, margin: cell * 2 }
    }

    let raf = 0
    let last = performance.now()
    const tick = (now) => {
      raf = requestAnimationFrame(tick)
      // A first RAF timestamp can precede setup within the same browser frame.
      const dt = Math.max(0, Math.min((now - last) / 1000, 0.1))
      last = now
      // Bounded rocking preserves the infinity silhouette throughout the animation.
      // Reduced motion freezes the pose, twist and breathing.
      if (!reduced) elapsed += dt * params.speed
      if (params.analyzing && !reduced) params.cycleTime += dt
      const morphState = params.analyzing && !reduced
        ? morphStateAt(params.cycleTime)
        : { shape: 'infinity', spread: 0, phase: 'hold' }
      const morphKey = `${morphState.shape}:${morphState.phase}:${morphState.wordIndex}`
      if (morphKey !== lastMorphKey) {
        lastMorphKey = morphKey
        setMorph({ shape: morphState.shape, phase: morphState.phase, word: morphState.word })
      }
      for (let i = 0; i < count; i += 1) {
        composeSheetMatrix(sheets[i], elapsed, !reduced, matrix, morphState.spread * SCULPTURE_SETTINGS.scatter.amount, morphState.shape, morphState.wordIndex)
        mesh.setMatrixAt(i, matrix)
      }
      mesh.instanceMatrix.needsUpdate = true
      material.color.lerpColors(lightColor, wordColor, morphState.spread * SCULPTURE_SETTINGS.scatterText.inkMix)

      const rock = 1 - morphState.spread
      setSculptureRock(group.rotation, elapsed, rock)
      // Very slight parallax: offset is PARALLAX.max of the camera distance (spec value is
      // normalised to distance so the effect stays equally subtle at any container size).
      parallax.x += (parallax.tx - parallax.x) * PARALLAX.lerp
      parallax.y += (parallax.ty - parallax.y) * PARALLAX.lerp
      const wordDistance = wordDistances[morphState.wordIndex] || cameraDistance
      const centred = THREE.MathUtils.lerp(cameraDistance, wordDistance, morphState.spread ** 2)
      const distance = THREE.MathUtils.lerp(centred, stage.distance, params.side)
      pivot.position.set(stage.x * params.side, stage.y * params.side, 0)
      const off = reduced ? 0 : PARALLAX.max * distance * rock
      const wordOffset = wordOffsets[morphState.wordIndex] || 0
      const wordY = -wordOffset * (2 * distance * Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV) / 2) / viewportHeight) * morphState.spread
      camera.position.set(parallax.x * off, 6 * rock * (1 - params.side) - parallax.y * off + wordY, distance)
      camera.lookAt(0, wordY, 0)

      const frames = []
      if (params.side > 0) {
        pivot.updateMatrixWorld(true)
        camera.updateMatrixWorld(true)
        const width = host.clientWidth
        const height = host.clientHeight
        for (let i = 0; i < count; i += 1) {
          mesh.getMatrixAt(i, matrix)
          projected.setFromMatrixPosition(matrix).applyMatrix4(group.matrixWorld)
          const depth = projected.z
          projected.project(camera)
          slats[i].x = (projected.x * 0.5 + 0.5) * width
          slats[i].y = (0.5 - projected.y * 0.5) * height
          slats[i].z = depth
        }
      }
      const view = placeLens(dt, now)
      if (view) {
        frames.push(view)
        const rect = host.getBoundingClientRect()
        for (const box of heroStage.boxes.values()) {
          if (frames.length === raster.maxFrames) break
          frames.push({ left: box.left - rect.left, top: box.top - rect.top, width: box.width, height: box.height, halo: cell * LENS.haloSmall, margin: cell })
        }
      }
      // The scan head crosses the picture every few seconds, printing it on the first pass.
      const span = stage.right + cell * 60 - stage.left
      const sweep = (now / 1000) % RASTER.scanEvery
      const scan = reduced ? null
        : params.reveal < 1 ? params.reveal * 1.1 * host.clientWidth
          : params.side > 0.98 && sweep < RASTER.scanFor ? stage.left + span * (sweep / RASTER.scanFor) : null
      const glitchNow = glitchRef.current
      raster.render(scene, camera, {
        cell,
        frames,
        scan,
        reveal: params.reveal,
        seed: glitchNow?.seed,
        tear: glitchNow ? glitchNow.tear * 160 : 0,
        fade: [0, 1],
      })
    }

    const start = () => {
      if (raf) return
      last = performance.now()
      raf = requestAnimationFrame(tick)
    }
    const stop = () => {
      cancelAnimationFrame(raf)
      raf = 0
    }
    const onVisibility = () => (document.hidden || !hasSize ? stop() : start())
    const onResize = () => {
      resize()
      onVisibility()
    }
    const ro = new ResizeObserver(onResize)
    ro.observe(host)
    const stageEl = document.querySelector('.home-stage__art')
    if (stageEl) ro.observe(stageEl)
    document.addEventListener('visibilitychange', onVisibility)
    onResize()

    stateRef.current = { params }

    return () => {
      stop()
      ro.disconnect()
      window.removeEventListener('pointermove', onPointer)
      document.documentElement.removeEventListener('pointerleave', onPointerOut)
      heroStage.lens = null
      heroStage.pick = null
      heroStage.snap = null
      document.removeEventListener('visibilitychange', onVisibility)
      gsap.killTweensOf(params)
      geometry.dispose()
      material.dispose()
      raster.dispose()
      renderer.dispose()
      stateRef.current = null
    }
  }, [])

  // Start the repeating gallery only when entering the analysis scene.
  useEffect(() => {
    const params = stateRef.current?.params
    if (!params) return
    const analyzing = mode === 'analyzing'
    params.analyzing = analyzing
    params.cycleTime = 0
    gsap.to(params, { speed: analyzing ? 1.3 : 1, duration: DUR.long, ease: EASE.move })
  }, [mode])

  useEffect(() => {
    const params = stateRef.current?.params
    if (!params) return
    gsap.to(params, { side: align === 'side' ? 1 : 0, duration: DUR.scene, ease: EASE.move })
  }, [align])

  if (failed) return <SculptureFallback className={className} align={align} animated={mode === 'idle'} />
  const wordTip = ANALYSIS_WORD_TIPS[morph.word] || ANALYSIS_WORD_TIPS['加载中...']
  return (
    <div
      ref={hostRef}
      className={`sculpture ${className}`}
      data-shape={morph.shape}
      data-phase={morph.phase}
      data-word={morph.phase === 'word' ? morph.word : undefined}
      data-glitch={glitch ? glitch.look : 'off'}
      role="img"
      aria-label={morph.phase === 'word' ? `薄片排列的文字：${morph.word}` : `动态薄片模型：${SHAPE_LABELS[morph.shape].name}`}
    >
      <canvas ref={canvasRef} aria-hidden="true" />
      <div ref={lensRef} className="lens" data-state="seeking" aria-hidden="true" hidden>
        <span className="lens__tag"><i />原帧 <time ref={lensTimeRef} /></span>
      </div>
      {mode === 'analyzing' ? (
        <div className="sculpture__caption" aria-hidden="true">
          <span className="mono-sm">{wordTip.kicker}</span>
          <strong>{wordTip.title}</strong>
          <span>{wordTip.detail}</span>
          <span className="sculpture__caption-status">
            <i />{complete ? '切分已完成，可以进入对话分析。' : '当前正在切分视频帧，请耐心等待。'}
          </span>
        </div>
      ) : null}
    </div>
  )
}
