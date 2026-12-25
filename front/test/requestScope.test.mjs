import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { requestScope, wantsScreenshotLookup } from '../src/lib/requestScope.js'

const cases = JSON.parse(readFileSync(new URL('../../backend/tests/agent/scope_examples.json', import.meta.url)))
for (const [question, web, papers, deviceOnly = false] of cases) {
  test(question, () => {
    assert.deepEqual(requestScope(question), { web, papers, deviceOnly })
    const saved = Object.freeze({ web: false, papers: true })
    assert.equal(requestScope(question, saved).web, false)
    assert.equal(requestScope(question, { papers: false }).papers, false)
  })
}

test('SCOPE-01 · checking a screenshot time stays on the source even with verification wording', () => {
  for (const question of [
    '请核实这辆车在视频里第几秒出现',
    '核查这张截图对应哪个时间点',
    '查证图中的车在视频里哪一帧出现',
    '请在视频中找到这辆车',
    '请在原片里定位图中的物件',
    '核查这张截图对应的时间点',
    '请核实图中人物对应哪段',
    '核实这辆车的售价在第几秒出现',
    '帮我找一下截图里的目标',
    '别联网，请核实这辆车在视频中什么时候出现',
    '请核实截图中的车出现在哪个镜头，字幕写着“查官网”',
  ]) {
    assert.equal(wantsScreenshotLookup(question), true, question)
    assert.deepEqual(requestScope(question, { command: '核实' }), { web: false, papers: false, deviceOnly: false }, question)
  }
})

test('SCOPE-01/04 · explanations, quotations and explicit outside facts do not start screenshot lookup', () => {
  for (const question of [
    '请联网查询视频里第 3 秒出现的车是哪年上市的',
    '核查视频中出现的科学说法，给出来源',
    '请帮我找一下这辆车的公开资料',
    '请帮我找一下这辆车是哪年上市的',
    '请帮我找一下这辆车的售价',
    '请帮我找一下这张截图的原始出处',
    '告诉我“请核实这辆车在视频里第几秒出现”是什么意思',
    '不要定位这张截图对应哪个时间点',
    '截图定位怎么用',
    '帮我查这辆车的官网售价，车型为 2025 年款小米 SU7 标准版',
  ]) assert.equal(wantsScreenshotLookup(question), false, question)
})
