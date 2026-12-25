import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { requestScope } from '../src/lib/requestScope.js'

const cases = JSON.parse(readFileSync(new URL('../../backend/tests/agent/scope_examples.json', import.meta.url)))
for (const [question, web, papers, deviceOnly = false] of cases) {
  test(question, () => {
    assert.deepEqual(requestScope(question), { web, papers, deviceOnly })
    const saved = Object.freeze({ web: false, papers: true })
    assert.equal(requestScope(question, saved).web, false)
    assert.equal(requestScope(question, { papers: false }).papers, false)
  })
}
