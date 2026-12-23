// There is no linter in this project, and a build does not notice a name that nobody imported: the page
// then crashes when the component first renders. This walks every source file for such names.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import babel from '@babel/core'

const root = fileURLToPath(new URL('../src', import.meta.url))
const files = readdirSync(root, { recursive: true }).filter((name) => /\.jsx?$/.test(name)).map((name) => join(root, name))

// What the browser and the build provide.
const KNOWN = new Set(`
  undefined NaN Infinity globalThis window document navigator location history screen self console performance crypto
  localStorage sessionStorage indexedDB caches fetch URL URLSearchParams Headers Request Response FormData Blob File FileReader
  AbortController AbortSignal DOMException Event CustomEvent KeyboardEvent MouseEvent PointerEvent MessageChannel BroadcastChannel
  EventSource WebSocket XMLHttpRequest Worker Notification Image Audio AudioContext OffscreenCanvas ImageData ImageBitmap Path2D createImageBitmap
  HTMLElement HTMLButtonElement HTMLInputElement HTMLVideoElement HTMLImageElement HTMLCanvasElement HTMLIFrameElement Element Node NodeFilter Text Range DOMParser DOMRect
  MutationObserver ResizeObserver IntersectionObserver PerformanceObserver FontFace CSS getComputedStyle matchMedia
  requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback setTimeout clearTimeout setInterval clearInterval queueMicrotask structuredClone
  Object Array String Number Boolean Symbol BigInt Math Date JSON RegExp Error TypeError RangeError SyntaxError AggregateError Promise Proxy Reflect Intl
  Map Set WeakMap WeakSet WeakRef Iterator TextEncoder TextDecoder ReadableStream TransformStream CompressionStream DecompressionStream
  ArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array
  parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent encodeURI decodeURI escape unescape atob btoa alert confirm prompt
  MediaRecorder MediaSource MediaMetadata SpeechSynthesisUtterance speechSynthesis visualViewport devicePixelRatio innerWidth innerHeight scrollTo getSelection
  TextDecoderStream WebAssembly XMLSerializer arguments process
`.split(/\s+/).filter(Boolean))

test('every name in the source is imported, declared or known to the browser', () => {
  const missing = []
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    const ast = babel.parseSync(source, { filename: file, configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: ['jsx'] } })
    babel.traverse(ast, {
      Program(path) {
        for (const [name, node] of Object.entries(path.scope.globals)) {
          if (!KNOWN.has(name)) missing.push(`${relative(root, file)}:${node.loc?.start.line} ${name}`)
        }
        path.stop()
      },
    })
  }
  assert.ok(files.length > 100, `only ${files.length} files found`)
  assert.deepEqual(missing, [])
})
