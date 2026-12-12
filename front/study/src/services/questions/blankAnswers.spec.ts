import { describe, expect, it } from 'vitest'
import { inspectBlankAnswer, normalizeBlankStem } from './blankAnswers'

const inspect = (stem: string, answer: string) => inspectBlankAnswer({ type: 'blank', stem, answer })!
describe('recovering numbered slots from the source', () => {
  it.each([
    ['功能有 ①______管理、②______管理、 ③ 管理、 ④ 管理。', '①甲  ②乙  ③ 丙  ④丁', 4],
    ['有______①______、______②______ 、______③______、______④______。', '①甲 ②乙 ③丙 ④丁', 4],
    ['包括 ① 、②______、其他。', '①甲 ②乙', 2],
    ['由______①、______②______ 、 ③ 三部分组成， ④ 是条件， ⑤ 还可共享。','①甲  ②乙  ③丙  ④丁  ⑤戊', 5],
    ['分别为：①  和  ②。', '①：甲；②：乙', 2],
    ['条件为 ① ，结果为______②______。', '①甲\n②乙', 2],
  ] as const)('uses exactly one slot per aligned ordinal for %s', (stem, answer, expected) => {
    const value = inspect(stem, answer)
    expect(value.slots).toBe(expected)
    expect(value.gradable).toBe(true)
    expect(value.groups[1]).toEqual(['乙'])
    expect(normalizeBlankStem(value.stem, answer)).toBe(value.stem)
    expect(value.stem.match(/[①-⑩]/gu)).toHaveLength(expected)
  })

  it('keeps later references to already numbered slots without manufacturing extra answers', () => {
    const source = '包含 ① 和 ② 两部分。 ① 用于记录， ② 用于查询。'
    const key = '①甲  ②乙'
    const value = inspect(source, key)
    expect(value.gradable).toBe(true)
    expect(value.inputCount).toBe(2)
    expect(value.stem).toContain('① 用于记录， ② 用于查询。')
    expect(normalizeBlankStem(value.stem, key)).toBe(value.stem)
    expect(inspect('①____ 和 ②____。另有 ①____。', key).gradable).toBe(false)
    expect(inspect('① 和 ① 两种，后文 ② 指代。', key).gradable).toBe(false)
    expect(inspect('① 和 ② ，后文 ③ 指代。', key).gradable).toBe(false)
    expect(inspect('①____②____。', key).inputCount).toBe(2)
  })

  it('keeps an ordered sequence as one answer to one explicit blank', () => {
    const value = inspect('执行顺序为______。', '1、4、3、2')
    expect(value.gradable).toBe(true)
    expect(value.groups).toEqual([['1、4、3、2']])
  })

  it('does not manufacture a blank from padding after sentence punctuation', () => {
    expect(inspect('______的出现标志着系统形成。  ', '分时系统').slots).toBe(1)
    expect(inspect('这种系统称为  ', '分时系统').slots).toBe(1)
  })

  it('requires evidence for each slot and leaves ambiguous keys for review', () => {
    expect(inspect('从______①______到______②______。', '①甲 ③乙').gradable).toBe(false)
    expect(inspect('选项①甲、②乙，选择______。','①甲 ②乙').gradable).toBe(false)
    expect(inspect('有①____与②____。', '①甲 ①乙').gradable).toBe(false)
    expect(inspect('有①____与②____。', '②乙 ①甲').gradable).toBe(false)
    expect(inspect('①  和②  ，另有______。','①甲  ②乙').gradable).toBe(false)
  })
})
