// Explicit opt-in acceptance targets. Kept outside the existing regression suite.
import { fileURLToPath } from 'node:url'
import config from '../../../front/playwright.config.js'

const front = fileURLToPath(new URL('../../../front/', import.meta.url))
const baseURL = config.use.baseURL
export default {
  ...config,
  testDir: '.',
  testMatch: 'scenarios.spec.mjs',
  outputDir: fileURLToPath(new URL('../../../front/test-results/agent-356/', import.meta.url)),
  retries: 0,
  workers: 2,
  reporter: 'list',
  use: { baseURL, reducedMotion: 'reduce', serviceWorkers: 'block', trace: 'off', screenshot: 'only-on-failure' },
  projects: [
    { name: 'desktop', use: { ...config.use, browserName: 'chromium', trace: 'off' } },
    { name: 'touch', use: { browserName: 'webkit', isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 } } },
  ],
  webServer: { ...config.webServer, cwd: front, reuseExistingServer: false },
}
