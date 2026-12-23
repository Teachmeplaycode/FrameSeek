// The pattern behind the homepage (src/components/HomeBackdrop.jsx) needs WebGL, which the other tests go without:
// here it is drawn in software.
import { test, expect } from '@playwright/test'
import { MockApi } from './mock-api.js'

// Smaller 1x viewport keeps software SwiftShader fast enough on 2-core CI runners
// so compositor screenshot readback finishes well inside the polling window.
test.use({
  viewport: { width: 720, height: 480 },
  deviceScaleFactor: 1,
  launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] },
})

const corner = (page) => page.screenshot({ clip: { x: 480, y: 70, width: 200, height: 110 }, animations: 'allow' })

test('the homepage pattern moves by itself, and stands still when less motion is asked for', async ({ page }) => {
  await new MockApi(page).install()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/')
  await expect(page.locator('.backdrop canvas')).toBeVisible()
  await page.waitForTimeout(1500) // past the first sweep
  const before = await corner(page)
  await expect.poll(async () => before.equals(await corner(page)), { timeout: 25_000 }).toBe(false)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  await expect(page.locator('.backdrop canvas')).toBeVisible()
  await page.waitForTimeout(800)
  const still = await corner(page)
  await page.waitForTimeout(500)
  expect(still.equals(await corner(page))).toBe(true)
})
