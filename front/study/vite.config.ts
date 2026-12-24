/// <reference types="vitest" />
import { renderBuiltUrl } from '../scripts/asset-urls.ts'
import { steady } from '../scripts/steady.ts'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// https://vite.dev/config/
export default defineConfig({
  experimental: { renderBuiltUrl },
  plugins: [steady(), vue()],
  base: './',
  worker: { format: 'es' },
  build: { outDir: '../public/study', emptyOutDir: true, manifest: true },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
})
