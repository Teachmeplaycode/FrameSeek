import React, { Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import './lib/layers'
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/workspace.css'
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

// #/notes/<jobId> opens the note editor in its own tab, #/recipe/<jobId> the 抄作业 node canvas;
// everything else is the workbench. With 抄作业 off (no VITE_RECIPE=1) the canvas link opens the workbench.
const note = /^#\/notes\/([\w-]+)/.exec(window.location.hash)
const graph = RECIPE_ON && /^#\/recipe\/([\w-]+)/.exec(window.location.hash)
createRoot(document.getElementById('root')).render(
  note ? (
    <Suspense fallback={null}><NoteEditor jobId={note[1]} /></Suspense>
  ) : graph ? (
    <Suspense fallback={null}><RecipeCanvas jobId={graph[1]} /></Suspense>
  ) : (
    <App />
  ),
)
