import React, { Component, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import './lib/layers'
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/home.css'
import App from './App'
import { RECIPE_ON } from './components/SkillReports'
import './styles/control-feedback.css'
import './styles/dialog-motion.css'
import './styles/layers/picture.css'
import './styles/layers/raster.css'
import './styles/layers/mark.css'
import './styles/layers/motion.css'

const NoteEditor = lazy(() => import('./notes/NoteEditor'))
const RecipeCanvas = lazy(() => import('./recipe/RecipeCanvas'))

const PRELOAD_RELOAD_KEY = 'frameseek.preloadReloadAt'
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY) || 0)
    if (Date.now() - last > 15_000) {
      sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(Date.now()))
      event.preventDefault()
      window.location.reload()
    }
  } catch { /* ignore storage errors */ }
})

class AppErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    const msg = this.state.error instanceof Error ? this.state.error.message : String(this.state.error)
    const isChunk = /importing a module script failed|failed to fetch dynamically imported module|chunkloaderror/i.test(msg)
    return (
      <main style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 24, background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}>
        <section style={{ maxWidth: 420, padding: 24, borderRadius: 14, border: '1px solid var(--border-default)', background: 'var(--bg-float)', display: 'grid', gap: 12 }}>
          <h1 style={{ margin: 0, fontSize: 18 }}>{isChunk ? '页面资源已更新' : '页面渲染遇到异常'}</h1>
          <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
            {isChunk ? '前端资源刚刚更新，刷新页面即可恢复最新界面。' : (msg || '发生未预期的界面错误，请刷新重试。')}
          </p>
          <div>
            <button type="button" className="btn btn--dark" onClick={() => window.location.reload()}>刷新页面</button>
          </div>
        </section>
      </main>
    )
  }
}

// #/notes/<jobId> opens the note editor in its own tab, #/recipe/<jobId> the 抄作业 node canvas;
// everything else is the workbench. With 抄作业 off (no VITE_RECIPE=1) the canvas link opens the workbench.
const note = /^#\/notes\/([\w-]+)/.exec(window.location.hash)
const graph = RECIPE_ON && /^#\/recipe\/([\w-]+)/.exec(window.location.hash)
createRoot(document.getElementById('root')).render(
  <AppErrorBoundary>
    {note ? (
      <Suspense fallback={null}><NoteEditor jobId={note[1]} /></Suspense>
    ) : graph ? (
      <Suspense fallback={null}><RecipeCanvas jobId={graph[1]} /></Suspense>
    ) : (
      <App />
    )}
  </AppErrorBoundary>,
)
