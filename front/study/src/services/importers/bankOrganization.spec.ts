import { describe, expect, it } from 'vitest'
import type { ParsedQuestion, StudySet } from '../../types'
import { mergeResult } from './bankOrganization'
import { applyOrganizationSnapshot } from '../db/organizationSnapshot'

describe('resuming a partially usable bank', () => {
  it('does not replace edits or drop new rows with repeated labels across chapters', () => {
    const q = { id: 'first', type: 'choice', options: [{ label: 'A', text: '一' }, { label: 'B', text: '二' }],
      raw: '1. 原题', stem: '编辑过的第一题', answer: 'B', sourceSection: '第一章', sourceLabel: '选择题 1',
      enabled: true, warnings: [], confidence: 1 } as ParsedQuestion
    const set = { id: 'bank', questions: [q], aiOrganization: { status: 'processing' } } as StudySet
    const current = structuredClone(set)
    const recoveredIds: string[] = []
    const upload = { title: '题库', text: '', sourceFile: 'abc.txt', questions: [
      { ...q, id: 'new-id', stem: '第一题' },
      { ...q, id: 'omitted', stem: '第二章原题', sourceSection: '第二章' },
    ] }
    mergeResult(set, upload, new Map(), recoveredIds)
    mergeResult(set, upload, new Map(), recoveredIds)
    set.aiOrganization = { status: 'complete', requestId: 'test', recoveredIds }
    applyOrganizationSnapshot(current, set)
    expect(recoveredIds).toEqual(['omitted'])
    expect(current.questions.map(q => q.stem)).toEqual(['编辑过的第一题', '第二章原题'])
  })
})
