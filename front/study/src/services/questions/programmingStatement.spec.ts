import { expect, it } from 'vitest'
import { programmingStatement } from './programmingStatement'

const tests = [
  { input: '4\n2 7 11 15\n9', expected: '0 1', public: true },
  { input: '3\n3 2 4\n6', expected: '1 2', public: true },
]
const samples = '\n\n样例 1：\n输入：\n4\n2 7 11 15\n9\n输出：\n0 1\n\n样例 2：\n输入：\n3\n3 2 4\n6\n输出：\n1 2'
const task = '找出数组中和为目标值的两个整数。\n\n输入格式：\n第一行，一个整数 $n$。\n第二行，$n$ 个整数。\n\n输出格式：一行，两个下标。'

it('splits a task into its sections and drops samples that are shown below it', () => {
  expect(programmingStatement({ stem: task + samples, programming: { tests } as never })).toEqual({
    title: '题目描述',
    parts: [
      { text: '找出数组中和为目标值的两个整数。' },
      { label: '输入格式', text: '第一行，一个整数 $n$。\n第二行，$n$ 个整数。' },
      { label: '输出格式', text: '一行，两个下标。' },
    ],
  })
})

it('keeps samples that differ from the shown ones, or say more than they do', () => {
  const kept = (stem: string, rows = tests) => programmingStatement({ stem, programming: { tests: rows } as never }).parts.map(part => part.text).join('\n')
  expect(kept(task + samples, [])).toContain('2 7 11 15')
  expect(kept(task + samples, tests.slice(0, 1))).toContain('3 2 4')
  expect(kept(`${task}${samples}\n\n下标从 0 开始。`)).toContain('2 7 11 15')
  expect(kept(task + samples, [{ ...tests[0], public: false }, tests[1]])).toContain('2 7 11 15')
})

it('lifts an isolated title and leaves code as it was written', () => {
  const stem = '两数之和\n\n补全函数：\n```python\ndef solve():\n    # 说明：返回下标\n    pass\n```'
  expect(programmingStatement({ stem })).toEqual({ title: '两数之和', parts: [{ text: '补全函数：\n```python\ndef solve():\n    # 说明：返回下标\n    pass\n```' }] })
  expect(programmingStatement({ stem: '第一行。\n    缩进的一行' }).parts).toEqual([{ text: '第一行。\n    缩进的一行' }])
})
