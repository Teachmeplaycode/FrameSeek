// Run from front with "npm run test:e2e -- --config=../docs/testing/agent-tools/p1.config.mjs".
// The mobile viewport is a simulation. Hardware, IME and assistive technology checks remain separate.
import { fileURLToPath } from 'node:url'
import base from '../../../front/playwright.config.js'

const front = fileURLToPath(new URL('../../../front/', import.meta.url))
export default {
  ...base,
  testDir: front + 'e2e',
  testMatch: 'agent-p1.spec.js',
  outputDir: front + 'test-results/agent-356-p1',
  retries: 0,
  workers: 2,
  reporter: 'list',
  use: { baseURL: base.use.baseURL, reducedMotion: 'reduce', serviceWorkers: 'block', trace: 'off', screenshot: 'only-on-failure' },
  projects: [
    { name: 'desktop', use: { ...base.use, browserName: 'chromium', trace: 'off' } },
    { name: 'touch', use: { browserName: 'webkit', isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 } } },
  ],
  webServer: { ...base.webServer, cwd: front, reuseExistingServer: false },
}
