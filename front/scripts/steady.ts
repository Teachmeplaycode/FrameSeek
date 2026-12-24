// Two things for a poor line, shared by the page and the study app: the page's own script is asked for again when it
// is lost (steady/boot.js), and so is every part that comes later (steady/preload.js).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const beside = (name: string) => fileURLToPath(new URL(`./steady/${name}`, import.meta.url))

export function steady() {
  return [{
    name: 'steady-boot',
    transformIndexHtml: () => [{ tag: 'script', injectTo: 'head-prepend' as const, children: `\n${readFileSync(beside('boot.js'), 'utf8')}` }],
  }, {
    name: 'steady-parts',
    enforce: 'pre' as const,
    apply: 'build' as const,
    load: (id: string) => (id === '\0vite/preload-helper.js' ? `export { __vitePreload } from ${JSON.stringify(beside('preload.js'))}` : undefined),
  }]
}
