import { describe, expect, it } from 'vitest'
import { isLongPrompt } from './longPrompt'

describe('isLongPrompt', () => {
  it('returns false for blanks, short prompts, and one-line short formulas', () => {
    expect(isLongPrompt('')).toBe(false)
    expect(isLongPrompt('  \n\t ')).toBe(false)
    expect(isLongPrompt('求 $x^2+1$ 的值。')).toBe(false)
    expect(isLongPrompt('What is 2 + 2?')).toBe(false)
  })

  it('detects long Chinese and English visual length', () => {
    expect(isLongPrompt('中'.repeat(200))).toBe(true)
    expect(isLongPrompt('中'.repeat(199))).toBe(false)
    expect(isLongPrompt('word '.repeat(100))).toBe(true)
  })

  it('detects a medium prompt with two sub-questions', () => {
    const stem = `${'请阅读材料并回答。'.repeat(16)}（1）说明原因。（2）提出建议。`
    expect(isLongPrompt(stem)).toBe(true)
    expect(isLongPrompt('（1）甲（2）乙')).toBe(false)
  })

  it('detects seven non-empty lines', () => {
    expect(isLongPrompt('a\nb\nc\nd\ne\nf\ng')).toBe(true)
    expect(isLongPrompt('a\n\nb\n\nc\n\nd\n\ne\n\nf\n\ng')).toBe(true)
  })

  it('detects a medium prompt with multiline math', () => {
    const stem = `${'请分析下面的函数并说明理由。'.repeat(7)}\n$$\nx=1\n$$`
    expect(isLongPrompt(stem)).toBe(true)
    expect(isLongPrompt('$$\nx=1\n$$')).toBe(false)
  })

  it('detects a medium prompt with a table', () => {
    const stem = `${'请根据下表回答问题并说明理由。'.repeat(6)}\n| 项目 | 数值 |\n| --- | --- |\n| A | 1 |`
    expect(isLongPrompt(stem)).toBe(true)
    expect(isLongPrompt('| A | B |\n| --- | --- |\n| 1 | 2 |')).toBe(false)
  })

  it('counts the optional material as part of the prompt', () => {
    expect(isLongPrompt('阅读材料。', '材'.repeat(201))).toBe(true)
  })
})
