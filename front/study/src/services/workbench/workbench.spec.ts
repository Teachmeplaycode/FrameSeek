import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseStudyBankArchive, serializeStudyBankArchive } from '../db/bankArchive'
import { mistakeBank } from '../db/mistakeBank'
import { applyLanguageReview, gradeQuestion, isScoreIncluded, summarizeScore } from '../grading/grader'
import { needsLanguageReview } from '../judge/languageReview'
import { buildQuizSession } from '../quiz/session'
import { composeWorkbench, reviewWorkbench } from './api'
import { recallPrompt } from './recallPractice'
import { examples } from './examples'
import { persistPractice, practiceBank, readPractice, restorePractice, savePractice } from './history'
import { simulate } from './shell'
import { answerText, blockProgress, changeBlock, practiceAnswer, practiceParts, treePositions, validFeedback, validWork, validWorkbench, type Workbench } from './spec'
import { answerTooLong } from '../quiz/answerLimits'
import { hasQuestionAnswer } from '../../stores/reviewHelpers'
import { askQuestionTutor, formatUserAnswerForTutor } from '../assist/questionTutor'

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

  it.each([
    ['fcfs', 'P1 | 0 | 4 | ___ | ___ | ___'],
    ['linux', 'ERROR connection lost'],
    ['students', 'public class StudentService'],
  ])('sends the original %s materials to the tutor separately from answers', async (id, data) => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ answer: '先核对原始条件' }))
    vi.stubGlobal('fetch', fetch)
    const question = practiceBank(sheet(id)).questions[0]!
    question.answer = '不应发送的参考答案'
    await askQuestionTutor({ question, userAnswer: id === 'fcfs' ? undefined : '自己的修改',
      prompt: '该从哪里开始？', revealAnswer: false, history: [] })
    const body = JSON.parse(fetch.mock.calls[0][1].body)
    expect(body.materials).toContain(data)
    expect(body.materials).not.toContain('自己的修改')
    expect(body.userAnswer).toBe(id === 'fcfs' ? '' : '自己的修改')
    expect(body.reference).toBe('')
  })

  it('maps a handwritten answer to the right sub-question across submission and grading', async () => {
    const image = 'data:image/jpeg;base64,' + 'A'.repeat(16_000)
    const work = [[], [], ['', image]]
    const response = practiceAnswer(mix, work)
    const text = '【依据】\n（附作答图）'
    expect(validWork(work, mix)).toBe(true)
    expect(validWork([[], [], ['', 'not a photo']], mix)).toBe(false)
    expect(blockProgress(mix.blocks[2]!, ['', image])).toEqual([1, 1])
    expect(practiceParts(mix, response)).toEqual({ text, images: [{ block: 2, image }] })
    expect(practiceAnswer(mix, [[], [], ['说明']])).toBe('【依据】\n说明')
    const [q] = buildQuizSession(practiceBank(mix).questions,
      { count: 1, types: ['short'], enableCloze: false, clozeRatio: .3, reviewMode: 'random' })
    expect(hasQuestionAnswer(q, response)).toBe(true)
    expect(answerTooLong(q, response)).toBe(false)
    expect(formatUserAnswerForTutor(q, response)).toBe(text)
    const result = gradeQuestion(q, response)
    expect(needsLanguageReview(result)).toBe(true)
    applyLanguageReview(result, review)
    expect(result.detail).toContain('AI 视觉评阅')
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(review))
    vi.stubGlobal('fetch', fetch)
    await expect(reviewWorkbench(mix, ['', text, image])).rejects.toThrow('不匹配')
    expect(fetch).not.toHaveBeenCalled()
    await reviewWorkbench(mix, response)
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ sheet: mix, answer: text, images: [{ block: 2, image }] })
  })

  it('keeps recitation generations in history without displacing the current exercise', async () => {
    const { items } = readPractice()
    const manual = { id: 'ai_custom', sheet: mix, work: [['1']], prompt: '题目', keepTask: true }
    await persistPractice(manual, [manual, ...items])
    const item = { ...manual, id: 'ai_recall', work: [['2']] }
    const write = persistPractice(item)
    item.work[0]![0] = '0'
    expect(await write).toBe(true)
    const restored = await restorePractice()
    expect(restored.active).toBe(manual.id)
    expect(restored.items[0]?.work).toEqual([['2']])
    await persistPractice(item)
    expect(readPractice().items.filter(e => e.id === item.id)).toEqual([item])
  })

  it('bounds the source material and only includes the current point and previous task in the prompt', () => {
    const prompt = recallPrompt({
      title: 'FCFS', chapter: '操作系统', summary: '先到先服务', id: 'k1', terms: [],
      keyPoints: ['等待时间', '🍎'.repeat(5000)], related: ['private-sibling'], prerequisites: [], importance: 2,
    }, 'application', '前一题')
    expect(Array.from(prompt)).toHaveLength(4000)
    expect(prompt).toMatch(/应用题[\s\S]+前一题[\s\S]+FCFS[\s\S]+等待时间/)
    expect(prompt).not.toContain('private-sibling')
  })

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

  it('keeps only valid exercise templates across bank versions and the compact account copy', async () => {
    const bank = practiceBank(mix)
    const original = bank.questions[0]!
    const withDraft = { ...mix, work: [['private-draft']] }
    const questions = [
      original,
      { ...original, id: 'bad', workbench: withDraft },
      { ...original, id: 'mismatch', type: 'blank' as const },
    ]
    bank.questions = questions
    bank.bankVersion = 2
    bank.archivedQuestions = questions
    bank.revisionHistory = [{ version: 1, updatedAt: 1, title: '第一版', questions }]

    const archive = await serializeStudyBankArchive(bank)
    expect(archive).not.toContain('private-draft')
    const restored = parseStudyBankArchive(archive).studySet
    for (const list of [restored.questions, restored.archivedQuestions, restored.revisionHistory?.[0]?.questions]) {
      expect(list?.map(q => q.workbench)).toEqual([mix, undefined, undefined])
    }
    const compact = JSON.parse(await serializeStudyBankArchive(bank, [], true)).studySet
    expect(compact.questions[0].workbench).toEqual(mix)
    expect(compact.questions[1].workbench).toBeUndefined()
    expect(compact.questions[2].workbench).toBeUndefined()
    expect(compact.archivedQuestions).toBeUndefined()
    expect(compact.revisionHistory).toBeUndefined()
    expect(questions[1]?.workbench).toEqual(withDraft)
  })

  it('excludes an ungraded exercise with a reference but keeps a protected or corrected score', () => {
    const [question] = buildQuizSession(practiceBank(mix).questions,
      { count: 1, types: ['short'], enableCloze: false, clozeRatio: .3, reviewMode: 'random' })
    const pending = gradeQuestion({ ...question, answer: '参考答案' }, '排序说明')
    const graded = { ...pending }
    applyLanguageReview(graded, review)
    expect(summarizeScore([graded, pending])).toBe(90)
    const correction = {
      previousAnswer: '参考答案', correctedAnswer: '修订答案', previousStatus: pending.status,
      previousScore: 0, correctedAt: 1,
    }
    expect(summarizeScore([graded, { ...pending, correction: { ...correction, scoreProtected: true } }])).toBe(45)
    expect(summarizeScore([graded, { ...pending, correction, score: .6 }])).toBe(75)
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
