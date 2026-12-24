import { renderBuiltUrl } from './scripts/asset-urls.ts'
import { steady } from './scripts/steady.ts'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Ports come from the environment so ./dev.sh (or a second copy for testing) can move them:
// WEB_PORT for this dev server, API_PORT for the backend that /api is proxied to.
const apiPort = process.env.API_PORT || 8000
const webPort = Number(process.env.WEB_PORT || 5173)

export default defineConfig({
  experimental: { renderBuiltUrl },
  // VITE_BASE puts the built app under a path, e.g. /GongJing/ on linyi.work; set VITE_API_BASE to the same path.
  base: process.env.VITE_BASE || '/',
  plugins: [steady(), react()],
  // The OCR worker loads outside the page graph. Scan it at startup so its first
  // use cannot discover new dependencies and reload another open import form.
  optimizeDeps: { entries: ['index.html', 'src/lib/ocr.worker.js'] },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('/katex/')) return 'vendor-katex'
          if (id.includes('/gsap/')) return 'vendor-gsap'
          if (id.includes('/react-dom/') || id.includes('/react/') || id.includes('/scheduler/')) return 'vendor-react'
          return undefined
        },
      },
    },
  },
  server: {
    port: webPort,
    strictPort: true, // fail loudly instead of drifting to another port the scripts don't know about
    proxy: { '/api': `http://127.0.0.1:${apiPort}` },
  },
})
