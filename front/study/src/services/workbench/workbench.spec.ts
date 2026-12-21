import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseStudyBankArchive, serializeStudyBankArchive } from '../db/bankArchive'
import { mistakeBank } from '../db/mistakeBank'
import { applyLanguageReview, gradeQuestion, isScoreIncluded } from '../grading/grader'
import { needsLanguageReview } from '../judge/languageReview'
import { buildQuizSession } from '../quiz/session'
import { composeWorkbench } from './api'
import { examples } from './examples'
import { practiceBank, readPractice, savePractice } from './history'
import { simulate } from './shell'
import { answerText, changeBlock, treePositions, validFeedback, validWork, validWorkbench, type Workbench } from './spec'

const sheet = (id: string) => examples.find(item => item.id === id)!.sheet
const mix: Workbench = {
  title: '组合题', task: '排序后解释理由', layout: 'top',
  blocks: [
    { kind: 'order', label: '排序', items: ['结束', '开始', '执行'] },
    { kind: 'select', label: '选择', items: ['A', 'B'] },
    { kind: 'text', label: '依据', placeholder: '输入说明' },
  ],
}
const review = { score: 90, summary: '顺序正确', model: 'AI 静态评阅', referenceAnswer: '开始后执行', issues: [] }

describe('adaptive practice schema and serialization', () => {
  it('uses the same data format for built-in and generated exercises', () => {
    for (const spec of [...examples.map(e => e.sheet), mix]) {
      expect(validWorkbench(spec)).toBe(true)
      expect(answerText(spec, [])).toBe('')
      expect(validWork([], spec)).toBe(true)
    }
  })

  it('rejects unapproved controls, mismatched shapes, duplicate options and partial answers in templates', () => {
    const bad = [
      { ...mix, work: [['private']] }, { ...mix, layout: 'floating' },
      { ...mix, blocks: [sheet('pom').blocks[0]] },
      { ...mix, blocks: [{ kind: 'html', label: '无效', content: '<button>' }] },
      { ...mix, blocks: [{ ...mix.blocks[0], items: ['a', 'a'] }] },
      { ...mix, blocks: [{ ...sheet('tree').blocks[0], run: 'fn()' }] },
      { ...mix, blocks: [{ kind: 'table', label: '不等宽', columns: ['x'], rows: [['1', null]] }] },
      { ...mix, blocks: [{ kind: 'files', label: '代码', files: [{ name: '../A.java', editable: true, content: '' }] }] },
      { ...mix, blocks: [{ kind: 'terminal', label: '日志', files: [{ name: 'a.log', editable: true, content: '' }] }] },
    ]
    expect(bad.filter(validWorkbench)).toEqual([])
    expect(validFeedback(review)).toBe(true)
    expect(validFeedback({ ...review, score: 101 })).toBe(false)
    expect(validFeedback({ ...review, issues: [null] })).toBe(false)
  })

  it('submits only changed source files, keeping material out of the student answer', () => {
    const exercise = sheet('students')
    const files = exercise.blocks[1]
    if (files.kind !== 'files') throw Error('missing exercise files')
    const sources = files.files.map(f => f.content)
    expect(answerText(exercise, [[], sources])).toBe('')
    sources[1] = 'changed'
    expect(answerText(exercise, [[], sources])).toBe('【实现查询接口】\nStudentService.java\nchanged')
    expect(validWork([[], sources], exercise)).toBe(false)
    sources[2] = ''
    expect(validWork([[], sources], exercise)).toBe(true)
    expect(answerText(exercise, [[], ['', '', 'private']])).toBe('')
  })

  it('preserves partially filled grids and the mapping between row labels and answers', () => {
    const fcfs = sheet('fcfs')
    const work = changeBlock(fcfs, [], 0, ['', '', '', '0'])
    expect(validWork(work, fcfs)).toBe(true)
    expect(validWork([['replace-given-value']], fcfs)).toBe(false)
    const answer = answerText(fcfs, changeBlock(fcfs, work, 1, ['平均等待时间']))
    expect(answer).toContain('P1 | 0 | 4 | 0 | 未填 | 未填')
    expect(answer).toContain('平均等待时间')
    expect(answerText(fcfs, [['', '', '', ' ']])).toBe('')
  })

  it('records tree operations, ordered choices, selections and a written explanation independently', () => {
    const positions = treePositions([8, 3, 10, 1, 6, 14, 4])
    expect(positions).toEqual(['r', 'rL', 'rR', 'rLL', 'rLR', 'rRR', 'rLRL'])
    expect(validWork([positions], sheet('tree'))).toBe(true)
    expect(answerText(sheet('tree'), [positions])).toContain('6 的左子节点为 4')
    expect(validWork([['r', 'rRL']], sheet('tree'))).toBe(false)
    expect(validWork([['r', 'rR', 'rR']], sheet('tree'))).toBe(false)
    const work = [['1', '2', '0'], ['0'], ['按时间排序']]
    expect(validWork(work, mix)).toBe(true)
    expect(answerText(mix, work)).toBe('【排序】\n开始 → 执行 → 结束\n\n【选择】\nA\n\n【依据】\n按时间排序')
    expect(validWork([['0', '0']], mix)).toBe(false)
    expect(validWork([[], ['4']], mix)).toBe(false)
  })

  it('keeps commands local, replays pipes and redirects and rejects changes to input files', () => {
    const block = sheet('linux').blocks[0]
    if (block.kind !== 'terminal') throw Error('missing terminal')
    const { disk, log } = simulate(block.files, [
      'cat app.log | grep ERROR | sort | uniq > errors.txt', 'wc -l errors.txt',
      'tail -n 2 errors.txt | head -n 1', 'cat errors.txt > app.log', 'cat ../file', 'unknown',
    ])
    expect(log[1].output).toBe('3 errors.txt')
    expect(log[2].output).toBe('ERROR disk full')
    expect(disk.get('app.log')).toBe(block.files[0].content)
    expect(log.slice(3).every(entry => entry.error)).toBe(true)
    expect(simulate(block.files, []).disk.has('errors.txt')).toBe(false)
  })
})

describe('practice data boundaries', () => {
  beforeEach(() => {
    const data = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      setItem: (k: string, v: string) => data.set(k, v),
      getItem: (k: string) => data.get(k) ?? null,
      removeItem: (k: string) => data.delete(k),
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('recovers the exact active item and draft without regenerating or trusting corrupt feedback', () => {
    const { items } = readPractice()
    const item = { id: 'ai_custom', sheet: mix, work: [['1']], prompt: '题目', keepTask: true, review }
    expect(savePractice(item, [item, ...items])).toBe(true)
    expect(readPractice().active).toBe(item.id)
    expect(readPractice().items[0]).toEqual(item)
    const key = 'study.workbench.v1.ai_custom'
    localStorage.setItem(key, JSON.stringify({ ...item, review: { issues: [null] } }))
    expect(readPractice().items[0].review).toBeUndefined()
    localStorage.setItem(key, '{')
    expect(readPractice().items.map(i => i.id)).toEqual(examples.map(e => e.id))
  })

  it('preserves the original exercise in exports, imports, quiz rounds and mistake copies without autosaved work', async () => {
    const bank = practiceBank(mix)
    const item = { ...readPractice().items[0], sheet: mix, work: [['1'], [], ['private-draft']] }
    savePractice(item, [item])
    const archive = await serializeStudyBankArchive(bank)
    expect(archive).not.toContain('private-draft')
    const restored = parseStudyBankArchive(archive).studySet
    const q = restored.questions[0]
    expect(q.workbench).toEqual(mix)
    expect((await mistakeBank(restored, [q.id], [])).bank.questions[0].workbench).toEqual(mix)
    const [question] = buildQuizSession([{ ...q, answer: '一个足够长的参考答案不应该把原始实操题变成填空题' }],
      { count: 1, types: ['short'], enableCloze: true, clozeRatio: .3, reviewMode: 'random' })
    expect(question.type).toBe('short')
    const result = gradeQuestion(question, '【排序】\n开始 → 执行 → 结束')
    expect(result.status).toBe('review')
    expect(isScoreIncluded(result)).toBe(false)
    expect(needsLanguageReview(result)).toBe(true)
    applyLanguageReview(result, review)
    expect(result.score).toBe(.9)
    expect(isScoreIncluded(result)).toBe(true)
    expect(result.detail).toContain('AI 静态评阅')
    const data = JSON.parse(archive)
    data.studySet.questions[0].workbench.work = ['private']
    expect(parseStudyBankArchive(JSON.stringify(data)).studySet.questions[0].workbench).toBeUndefined()
  })

  it('rejects invalid responses without replacing the current exercise and sends just the new prompt', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...mix, unsafe: true })).mockResolvedValueOnce(Response.json(mix))
    vi.stubGlobal('fetch', fetch)
    try {
      const signal = new AbortController().signal
      await expect(composeWorkbench('原题', true, signal)).rejects.toThrow('无法安全展示')
      const result = await composeWorkbench('保留原题', true, signal)
      expect(result.task).toBe('保留原题')
      expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ prompt: '保留原题', keepTask: true })
    } finally { vi.unstubAllGlobals() }
  })
})
