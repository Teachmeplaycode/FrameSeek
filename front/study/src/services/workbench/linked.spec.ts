import { describe, expect, it } from 'vitest'
import { parseStudyBankArchive, serializeStudyBankArchive } from '../db/bankArchive'
import { mistakeBank } from '../db/mistakeBank'
import { practiceBank } from './history'
import { examples } from './examples'
import { changeCell, intervalBindings, intervalState, scale } from './interval'
import { submittedQuestion, submittedSheet } from './submission'
import { answerText, blockProgress, changeBlock, materialText, practiceAnswer, practiceParts, supportsWorkbench,
  validWorkbench, validWork, type Workbench, type TableBlock } from './spec'

const exercise = examples.find(e => e.id === 'schedule')!.sheet
const disk: TableBlock = {
  kind: 'table', label: '文件分配', columns: ['起点', '长度', '文件'],
  rows: [[null, '4', 'B'], [null, '3', 'A']],
  interval: { key: '文件', start: '起点', length: '长度', limit: 10, unit: '块', initial: { A: 2, B: 1 } },
}

describe('the interval view writes only its bound, editable table cells', () => {
  it('resolves named fields independent of order and treats an untouched template as material', () => {
    const sheet = { ...exercise, blocks: [disk] }
    const original = JSON.stringify(sheet)
    const binding = intervalBindings(disk)
    expect(binding.fields.map(f => [f.id, f.index, f.size])).toEqual([['B', 0, 4], ['A', 3, 3]])
    expect(binding.starter).toEqual(['1', '', '', '2', '', ''])
    expect(intervalState(binding, []).rows.map(r => r.overlaps)).toEqual([[{ start: 2, size: 3 }], [{ start: 2, size: 3 }]])
    expect(answerText(sheet, [])).toBe('')
    expect(blockProgress(disk, [])).toEqual([0, 2])
    expect(materialText(sheet)).toContain('A = 2')
    const first = changeCell(disk, [], 3, '5')
    expect(validWork([first], sheet)).toBe(true)
    expect(intervalState(binding, first).notice).toBe('')
    expect(blockProgress(disk, first)).toEqual([2, 2])
    expect(answerText(sheet, [first])).toBe('【文件分配】\n起点 | 长度 | 文件\n1 | 4 | B\n5 | 3 | A')
    expect(changeCell(disk, first, 3, '2')).toEqual([])
    expect(JSON.stringify(sheet)).toBe(original)
    expect(validWork([['', 'overwritten']], sheet)).toBe(false)
  })

  it('retains incomplete edits, allows touching boundaries and reports all actual collisions', () => {
    const binding = intervalBindings({ ...disk, interval: { ...disk.interval!, initial: undefined } })
    expect(intervalState(binding, []).complete).toBe(false)
    const first = changeCell(disk, [], 3, '')
    expect(intervalState(binding, first).rows[1].start).toBeNull()
    for (const wrong of ['-1', '1.3', '8', '1e1', '0xa', '3 ms']) {
      const state = intervalState(binding, changeCell(disk, first, 3, wrong))
      expect(state.notice).toContain('0–7')
      expect(state.rows[1].raw).toBe(wrong)
      expect(state.rows[1].start).toBeNull()
    }
    const corrected = changeCell(disk, first, 3, '7')
    expect(intervalState(binding, corrected).complete).toBe(true)
    expect(intervalState(binding, corrected).notice).toBe('')
    const table = exercise.blocks[0] as TableBlock
    const state = intervalState(intervalBindings(table), changeCell(table, [], 11, '3'))
    expect(state.rows.map(r => r.overlaps.length)).toEqual([2, 2, 2, 0])
    for (const limit of [2, 3, 7, 11, 23, 101, 522, 1000000]) {
      const { ticks, grid } = scale(limit)
      expect(ticks.length).toBeLessThanOrEqual(5)
      expect(ticks[0]).toBe(0)
      expect(ticks.at(-1)).toBe(limit)
      expect(grid).toBeGreaterThan(0)
    }
  })

  it('rejects arbitrary effects, broken columns, impossible starter data and unsafe follow-ups', () => {
    const input = (patch: object) => ({ ...exercise, blocks: [{ ...disk, ...patch }] })
    const view = (patch: object) => input({ interval: { ...disk.interval, ...patch } })
    const bad = [
      view({ script: 'load' }), view({ start: 'no-column' }), view({ start: '文件' }), view({ key: '长度' }),
      view({ start: '长度', length: '起点' }), view({ limit: 6 }), view({ limit: 11.3 }), view({ limit: 1_000_001 }),
      view({ initial: [0, 1] }), view({ initial: { A: 0, B: 4 } }), view({ initial: { A: 3 } }),
      view({ initial: { A: 3, C: 3 } }), view({ initial: { A: -1, B: 0 } }), view({ initial: { A: 7, B: 7 } }),
      input({ columns: ['起点', '文件', '文件'] }), input({ rows: [[null, '4', 'A'], [null, '3', 'A']] }),
      input({ rows: [[null, '0', 'A'], [null, '3', 'B']] }), input({ rows: [['0', '3', 'A'], [null, '4', 'B']] }),
      input({ rows: [[null, null, 'A'], [null, '4', 'B']] }),
      { ...exercise, followUp: disk }, { ...exercise, followUp: { ...exercise.followUp, answer: '3' } },
      { ...exercise, followUp: { ...exercise.followUp, label: exercise.blocks[0].label } },
      { ...exercise, blocks: Array(7).fill(disk) }, { ...exercise, blocks: [] },
    ]
    expect(bad.filter(validWorkbench)).toEqual([])
    expect(validWorkbench(input({}))).toBe(true)
  })
})

describe('optional questions share the original draft and submit only answered fields', () => {
  const source: Workbench = { ...exercise, blocks: [disk, { kind: 'text', label: '解释', placeholder: '依据' }] }
  const photo = 'data:image/jpeg;base64,' + 'B'.repeat(16_000)
  it('does not parse student prose as a new grading requirement', () => {
    const work = changeBlock(source, [], 1, ['【' + source.followUp!.label + '】\n模拟标题'])
    const empty = changeBlock(source, work, 2, ['~~~python\n\n~~~'])
    expect(submittedSheet(source, empty).blocks).toEqual(source.blocks)
    expect(submittedSheet(source, empty).followUp).toBeUndefined()
    const answered = changeBlock(source, empty, 2, ['2 ms'])
    expect(submittedSheet(source, answered).blocks).toEqual([...source.blocks, source.followUp])
    expect(answerText(source, answered)).toContain('2 ms')
    expect(submittedSheet(source, changeBlock(source, answered, 2, [])).blocks).toEqual(source.blocks)
    expect(source.blocks).toHaveLength(2)
    expect(validWork([...answered, ['extra']], source)).toBe(false)
  })

  it('retains original photo and inline code positions across delivery, answer changes and retry', () => {
    const primary = changeBlock(source, [], 1, ['~~~javascript\nconsole.log(3)\n~~~', photo])
    const extra = changeBlock(source, primary, 2, ['', photo])
    const work = changeBlock(source, extra, 0, changeCell(disk, [], 3, '5'))
    const [original] = practiceBank(source).questions
    const question = { ...original, sourceType: original.type }
    const snapshot = submittedQuestion(question, work).workbench!
    expect(snapshot.followUp).toBeUndefined()
    expect(validWork(work, source)).toBe(true)
    expect(validWorkbench(snapshot)).toBe(true)
    const delivered = practiceAnswer(source, work)
    expect(practiceAnswer(snapshot, work)).toEqual(delivered)
    const parts = practiceParts(snapshot, delivered)
    expect(parts.images).toEqual([{ block: 1, image: photo }, { block: 2, image: photo }])
    expect(parts.text).toContain('console.log(3)')
    expect(parts.text).not.toContain('base64')
    expect(primary[1]).toEqual(work[1])
    expect(question.workbench).toEqual(source)
  })

  it('keeps materials and hints in the library without embedding the user draft or overriding a judge', async () => {
    const bank = practiceBank(source)
    const draft = changeBlock(source, [], 2, ['a private answer'])
    const archive = await serializeStudyBankArchive(bank)
    expect(archive).not.toContain(draft[2][0])
    const imported = parseStudyBankArchive(archive).studySet
    const question = imported.questions[0]
    expect(question.workbench).toEqual(source)
    expect((await mistakeBank(imported, [question.id], [])).bank.questions[0].workbench).toEqual(source)
    expect(supportsWorkbench({ ...question, type: 'code' })).toBe(false)
    expect(supportsWorkbench({ ...question, figureAssetIds: ['x'] })).toBe(false)
  })
})
