import { expect, it } from 'vitest'
import { makeLruVariant } from './variant'

it('种子 0..23 的 LRU 正确答案', () => {
  for (let seed = 0; seed < 24; seed++) {
    const v = makeLruVariant(seed)
    expect([v.capacity, v.answer]).toEqual([3, v.accesses[1]])
  }
})

it('FIFO 干扰项与选项唯一', () => {
  for (let seed = 0; seed < 24; seed++) {
    const v = makeLruVariant(seed)
    expect(v.accesses[0]).not.toBe(v.answer)
    expect(v.options).toEqual(expect.arrayContaining([v.accesses[0], v.answer]))
    expect(new Set(v.options).size).toBe(v.options.length)
  }
})

it('changes the sequence and answer position and evicts the least recently accessed resident', () => {
  const variants = Array.from({ length: 24 }, (_, seed) => makeLruVariant(seed))
  expect(new Set(variants.map(item => item.accesses.join()))).toHaveLength(24)
  expect(new Set(variants.map(item => item.options.indexOf(item.answer)))).toHaveLength(3)
  for (const { accesses, options, answer } of variants) {
    const prefix = accesses.slice(0, -1)
    expect(new Set(prefix).size).toBe(3)
    expect(new Set(options)).toEqual(new Set(prefix))
    expect(prefix).not.toContain(accesses.at(-1))
    expect(answer).toBe([...options].sort((a, b) => prefix.lastIndexOf(a) - prefix.lastIndexOf(b))[0])
  }
})
