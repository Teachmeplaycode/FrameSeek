// Run from the repository root with node --test docs/testing/agent-tools/routes.test.mjs
// This checks only the deterministic dispatch layer. Playback, tool use and media are separate checks.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { COMMANDS } from '../../../front/src/lib/commands.js'
import { chatTask, resolveTask } from '../../../front/src/lib/taskIntent.js'

const options = { canImport: true, pictures: false, screenshots: false }
const rows = readFileSync(new URL('./cases.md', import.meta.url), 'utf8')
  .split('\n')
  .filter(line => /^\| ROUTE-(0[1-9]|1\d|2[0-2]) \|/.test(line))
  .map(line => {
    const [, id, , , , question, result] = line.split('|').map(field => field.trim())
    const [label] = result.split(' · ')
    return { id, question, expected: label === '普通问答' ? null : label }
  })

test('ROUTE-01…22 · 每项在用命令恰有一对明确与非执行请求', () => {
  assert.equal(rows.length, 22)
  assert.equal(new Set(rows.map(row => row.id)).size, 22)
  assert.equal(new Set(rows.map(row => row.question)).size, 22)
  assert.deepEqual(rows.filter(row => row.expected).map(row => row.expected).sort(),
    COMMANDS.map(command => command.key).sort())
  assert.ok(rows.every((row, i) => Boolean(row.expected) === (i % 2 === 0)))
})

for (const { id, question, expected } of rows) {
  test(id + ' · ' + question, () => {
    for (const task of [resolveTask(question), chatTask(question, null, options)]) {
      assert.equal(task.error, undefined)
      assert.equal(task.command, expected)
      assert.equal(task.question, question)
    }
  })
}

test('ROUTE-24 / 26 / 27 · 手选优先、引用否定、带时间命令', () => {
  const manual = chatTask('分析这个人的表情', '总结', options)
  assert.equal(manual.command, '总结')
  assert.equal(manual.inferred, false)
  assert.equal(chatTask('他为什么笑了', null, options).command, null)
  assert.equal(chatTask('她说过‘分析这个人的表情’吗', null, options).command, null)
  assert.equal(chatTask('不用分析表情，只总结内容', null, options).command, '总结')
  const explicit = chatTask('/表情分析 00:05', null, options)
  assert.equal(explicit.command, '表情分析')
  assert.equal(explicit.question, '00:05')
  assert.equal(explicit.inferred, false)
})

test('旧任务已下线，图集不启动整片跟播', () => {
  for (const old of ['/抄作业', '/反诈识别']) {
    const task = chatTask(old, null, options)
    assert.equal(task.command, null)
    assert.match(task.error, /已下线/)
    assert.equal(task.inferred, false)
    assert.equal(chatTask(old.slice(1), null, options).command, null)
  }
  for (const flag of ['screenshots', 'pictures']) {
    const task = chatTask('分析这个人的表情', null, { ...options, [flag]: true })
    assert.equal(task.command, null)
  }
})
