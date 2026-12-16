import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { prepareBankParser } from '../scripts/prepare-bank-parser.mjs'

test('desktop pack and installer builds include the Node worker under Resources/bin', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const task of ['pack', 'dist:mac', 'dist:win']) {
    assert.match(pkg.scripts[task], /npm run prepare:resources && electron-builder/)
  }
  assert.match(pkg.scripts['prepare:resources'], /npm run prepare:web && npm run prepare:bank-parser/)
  assert.ok(pkg.build.extraResources.some(({ from, to, filter }) =>
    from === 'build/bin' && to === 'bin' && filter.includes('bank-parser.mjs')))
})

test('standalone parser matches the study source with KaTeX and table extraction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), '帧寻 parse '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'alcedo'), 'keep')
  const worker = await prepareBankParser(dir)
  assert.deepEqual(readdirSync(dir).sort(), ['alcedo', 'bank-parser.mjs'])
  assert.equal(readFileSync(join(dir, 'alcedo'), 'utf8'), 'keep')
  assert.match(readFileSync(worker, 'utf8'), /Permission is hereby granted/)

  const source = fileURLToPath(new URL('../../front/study/scripts/bank-source.mjs', import.meta.url))
  const input = String.raw`1. 选择 $x^2$ 的正确结果。
A. 平方
B. 加法
答案：A

2. 请检查 $\notACommand{1}$。
答案：无效公式

3. 请读取下表。
| 输入 | 结果 |
| --- | --- |
| 2 | 4 |
答案：4

编程题
4. 请输出下列字符串。
答案：print('$\notACommand{1}$')

阅读理解
Passage 1
The river is blue.
5. Which color?
A. Blue
答案：A`
  function parse(args) {
    const rows = JSON.parse(execFileSync(process.execPath, args, { input, cwd: dir, encoding: 'utf8' }))
    // Source IDs contain Date.now(), so only compare the stable fields across processes.
    for (const row of rows) {
      assert.match(row.question.id, /^q_[a-z0-9]+_[a-z0-9]+$/)
      delete row.question.id
    }
    return rows
  }
  const actual = parse([worker])
  assert.deepEqual(actual, parse(['--experimental-strip-types', source]))
  assert.equal(actual.length, 5)
  assert.deepEqual(actual[0].formulas, ['$x^2$'])
  assert.equal(actual[0].invalid, false)
  assert.equal(actual[1].invalid, true)
  assert.deepEqual(actual[2].tables, [[['输入', '结果'], ['2', '4']]])
  assert.deepEqual(actual[3].formulas, [])
  assert.equal(actual[4].incompleteOptions, true)
})
