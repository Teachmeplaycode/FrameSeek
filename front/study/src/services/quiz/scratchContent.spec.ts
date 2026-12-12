import { describe, expect, it } from 'vitest'
import { hasScratchContent } from './scratchContent'

describe('hasScratchContent', () => {
  it('returns false without a workspace or any scratch content', () => {
    expect(hasScratchContent()).toBe(false)
    expect(hasScratchContent({})).toBe(false)
    expect(hasScratchContent({ notes: '   ', sketch: '\n\t', timeline: [], scratchTable: [] })).toBe(false)
    expect(hasScratchContent({ timeline: [['', ' ']], scratchTable: [['\t']] })).toBe(false)
  })

  it('detects non-blank notes and sketches', () => {
    expect(hasScratchContent({ notes: '思路' })).toBe(true)
    expect(hasScratchContent({ sketch: '  草图  ' })).toBe(true)
  })

  it('detects a non-blank cell, including the string zero', () => {
    expect(hasScratchContent({ timeline: [['', '第一步']] })).toBe(true)
    expect(hasScratchContent({ timeline: [['0']] })).toBe(true)
    expect(hasScratchContent({ scratchTable: [['0']] })).toBe(true)
  })

  it('ignores the formal table and unrelated fields', () => {
    const workspace = {
      notes: '',
      sketch: '',
      timeline: [],
      scratchTable: [],
      table: [['正式题干']],
      code: 'console.log(1)',
      scratchTool: 'pen',
    }
    expect(hasScratchContent(workspace)).toBe(false)
  })
})
