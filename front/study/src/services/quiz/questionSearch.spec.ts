import { describe, expect, it } from 'vitest'
import { matchesQuestionSearch } from './questionSearch'

describe('matchesQuestionSearch', () => {
  it('空查询匹配全部题目', () => {
    expect(matchesQuestionSearch('', 1, '任意题干', '单选题')).toBe(true)
    expect(matchesQuestionSearch('   ', 42, '', '')).toBe(true)
  })

  it('纯题号只精确匹配对应题号', () => {
    expect(matchesQuestionSearch('1', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('1', 10, '', '')).toBe(false)
    expect(matchesQuestionSearch('1', 11, '', '')).toBe(false)
    expect(matchesQuestionSearch('10', 10, '', '')).toBe(true)
    expect(matchesQuestionSearch('10', 1, '', '')).toBe(false)
  })

  it('支持常见纯题号写法', () => {
    expect(matchesQuestionSearch('01', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('#1', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('第 1 题', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('第1题', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('１', 1, '', '')).toBe(true)
    expect(matchesQuestionSearch('１０', 10, '', '')).toBe(true)
    expect(matchesQuestionSearch('第 1 题', 10, '', '')).toBe(false)
    expect(matchesQuestionSearch('0', 1, '', '')).toBe(false)
  })

  it('纯题号不会回退成题干或题型的文本匹配', () => {
    expect(matchesQuestionSearch('1', 10, '第1部分共10分', '单选题')).toBe(false)
  })

  it('按题干包含查询词匹配', () => {
    expect(matchesQuestionSearch('索引', 5, '数据库中索引的作用', '单选题')).toBe(true)
    expect(matchesQuestionSearch('视图', 5, '数据库中索引的作用', '单选题')).toBe(false)
  })

  it('按题型包含查询词匹配', () => {
    expect(matchesQuestionSearch('单选', 5, '索引的作用', '单选题')).toBe(true)
    expect(matchesQuestionSearch('多选', 5, '索引的作用', '单选题')).toBe(false)
  })

  it('搜索不区分大小写', () => {
    expect(matchesQuestionSearch('sql', 3, 'SQL 查询优化', '单选题')).toBe(true)
    expect(matchesQuestionSearch('SQL', 3, 'sql 查询优化', '单选题')).toBe(true)
  })

  it('统一做 NFKC 归一化并合并连续空白', () => {
    expect(matchesQuestionSearch('ＳＱＬ', 3, 'SQL 查询优化', '单选题')).toBe(true)
    expect(matchesQuestionSearch('索引    作用', 3, '索引 作用', '单选题')).toBe(true)
    expect(matchesQuestionSearch('  索引  ', 3, '数据库 索引', '单选题')).toBe(true)
  })

  it('数字混合文本按文本包含匹配', () => {
    expect(matchesQuestionSearch('1.5', 2, '版本 1.5 新增特性', '单选题')).toBe(true)
    expect(matchesQuestionSearch('2023年', 2, '2023年真题解析', '单选题')).toBe(true)
    expect(matchesQuestionSearch('第 1 章', 2, '第 1 章 绪论', '单选题')).toBe(true)
  })

  it('正则元字符按普通文本处理', () => {
    expect(matchesQuestionSearch('.', 2, '数据库', '单选题')).toBe(false)
    expect(matchesQuestionSearch('.*', 2, '数据库', '单选题')).toBe(false)
    expect(matchesQuestionSearch('(', 2, '函数 (x)', '单选题')).toBe(true)
  })
})
