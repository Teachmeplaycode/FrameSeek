import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { askAgain } from '../src/lib/askAgain.js'

const lost = () => { throw new TypeError('Failed to fetch') }

test('a lost answer is asked for again after longer and longer pauses, then given up', async () => {
  const pauses = []
  let asked = 0
  const pause = async (ms) => { pauses.push(ms) }
  assert.equal(await askAgain(async () => { asked += 1; return asked < 3 ? lost() : 'here' }, [800, 2000], pause), 'here')
  assert.deepEqual([asked, pauses], [3, [800, 2000]])
  await assert.rejects(askAgain(async () => { asked += 1; lost() }, [800, 2000], pause), /Failed to fetch/)
  assert.equal(asked, 6)
})

test('a browser too old for the page is told so, instead of loading for ever', () => {
  const boot = readFileSync(new URL('../scripts/steady/boot.js', import.meta.url), 'utf8')
  const open = (RegExp) => {
    const note = { setAttribute() {}, appendChild() {} }
    vm.runInNewContext(boot, { RegExp, window: {}, location: { pathname: '/' }, sessionStorage: { getItem() {}, removeItem() {} },
      document: { querySelector: () => note }, addEventListener: (name, run) => { if (name === 'DOMContentLoaded') run() } })
    return note.textContent
  }
  assert.match(open(class { constructor() { throw new SyntaxError('invalid group specifier name') } }), /浏览器版本太旧/)
  assert.equal(open(RegExp), undefined)
})

test('a part is imported only when all its files are here, and is brought anew after a failure', async (t) => {
  const network = { '/app/assets/Part-1.js': 2, '/app/assets/shared-1.js': 0, '/app/assets/shared-1.css': 2, '/app/assets/Part-1.css': 0 }
  const asked = []
  const styles = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname
    asked.push(path)
    if (network[path] > 0) { network[path] -= 1; lost() }
    if (network[path] === undefined) return new Response('', { status: 404 })
    return new Response('ok')
  })
  t.mock.method(globalThis, 'setTimeout', (run) => { queueMicrotask(run) })
  globalThis.document = {
    baseURI: 'https://site.test/app/',
    querySelectorAll: () => [{ href: 'https://site.test/app/assets/vendor-1.js' }],
    createElement: () => ({}),
    head: { append: (link) => { styles.push(link.href); queueMicrotask(link.onload) } },
  }
  t.after(() => { delete globalThis.document })
  const { __vitePreload } = await import('../scripts/steady/preload.js')
  const base = 'https://site.test/app/assets/index-1.js'
  let imported = 0
  const part = await __vitePreload(async () => { imported += 1; assert.equal(network['/app/assets/Part-1.js'], 0); return 'part' },
    ['./Part-1.js', './vendor-1.js', './shared-1.js', './shared-1.css', './Part-1.css'], base)
  assert.deepEqual([part, imported], ['part', 1])
  assert.deepEqual(styles, ['https://site.test/app/assets/shared-1.css', 'https://site.test/app/assets/Part-1.css'], 'the order of the list, not of arrival')
  assert.ok(!asked.includes('/app/assets/vendor-1.js'), 'what the page came with is not fetched again')

  // Once here, always here: the second opening asks for nothing.
  asked.length = 0
  await __vitePreload(async () => 'part', ['./Part-1.js', './shared-1.js', './Part-1.css'], base)
  assert.deepEqual([asked, styles.length], [[], 2])

  // A part that needs only itself is known by its import alone; gone for good means no waiting.
  const alone = Object.assign(async () => assert.fail('it is not here'), { toString: () => 'async()=>{const m=await import(`./Alone-1.js`);return m}' })
  await assert.rejects(__vitePreload(alone, [], base), /Failed to fetch dynamically imported module/)
  assert.deepEqual(asked, ['/app/assets/Alone-1.js'])
  network['/app/assets/Alone-1.js'] = 0
  const back = Object.assign(async () => 'alone', { toString: alone.toString })
  assert.equal(await __vitePreload(back, [], base), 'alone')
})
