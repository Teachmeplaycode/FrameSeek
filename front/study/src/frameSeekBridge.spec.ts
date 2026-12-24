import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { h, reactive } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { requestStudyLogin, useFrameSeekBridge, type QuizSettings } from './frameSeekBridge'
import * as db from './services/db/indexedDb'
import * as ai from './services/importers/aiImporter'
import { serializeStudyBankArchive } from './services/db/bankArchive'
import { gradeQuiz } from './services/grading/grader'
import * as judge from './services/judge/codeReview'
import { requestLanguageReview } from './services/judge/languageReview'
import * as identity from './services/studyIdentity'
import { useReviewStore } from './stores/review'
import { xhrOver } from './testing/xhrOver'
import type { ImportedText, ParsedQuestion, QuestionVisual, StudySet } from './types'

const channel = 'frameseek-study'
let wrapper: VueWrapper | undefined
let parentFrame: HTMLIFrameElement | undefined

async function setupBridge(localOnly = false) {
  parentFrame = document.createElement('iframe')
  document.body.append(parentFrame)
  const parent = parentFrame.contentWindow!
  vi.stubGlobal('parent', parent)
  const sent = vi.spyOn(parent, 'postMessage').mockImplementation((message) => { structuredClone(message) })
  const store = useReviewStore(createPinia())
  store.aiImportEnabled = !localOnly
  vi.spyOn(store, 'init').mockResolvedValue(undefined)
  vi.spyOn(store, 'loadSetSummaries').mockResolvedValue(undefined)
  vi.spyOn(store, 'loadStudySet').mockResolvedValue(undefined)
  const persist = vi.spyOn(store, 'persistImportedFile')
  let bridge: ReturnType<typeof useFrameSeekBridge>
  wrapper = mount({ setup() { bridge = useFrameSeekBridge(store); return () => h('div') } })
  await flushPromises()

  const send = (data: Record<string, unknown>, origin = window.location.origin, source = parent) => {
    window.dispatchEvent(new MessageEvent('message', { origin, source, data: { channel, ...data } }))
  }
  const answers = (requestId: string) => sent.mock.calls.map(([message]) => message)
    .filter(message => message.requestId === requestId && message.type !== 'public-import-progress')
  const result = async (requestId: string) => {
    await vi.waitFor(() => expect(answers(requestId)).not.toHaveLength(0))
    return answers(requestId)[0]
  }
  const read = (file: File) => send({ type: 'read-material', requestId: 'read', file })
  return { persist, read, result, send, sent, store, bridge: bridge! }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  parentFrame?.remove()
  parentFrame = undefined
  delete document.documentElement.dataset.frameseekTheme
  delete document.documentElement.dataset.frameseekQuizSettings
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps an explicit library visit while a practice deep link is still initializing', async () => {
  const initialUrl = location.href
  const store = useReviewStore(createPinia())
  let finish!: () => void
  vi.spyOn(store, 'init').mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  try {
    history.replaceState(null, '', '?practice=1&keep=1')
    wrapper = mount({ setup() { useFrameSeekBridge(store); return () => h('div') } })
    store.openLibrary()
    await flushPromises()
    finish()
    await flushPromises()
    expect(store.station).toBe('library')
    expect(location.search).toBe('?keep=1')
    store.openPractice()
    await flushPromises()
    expect(store.slideIndex).toBe(2)
    expect(location.search).toBe('?keep=1')
  } finally {
    history.replaceState(null, '', initialUrl)
  }
})

it('only exchanges public study data with a host using the same account scope', async () => {
  const scope = vi.spyOn(identity, 'getStudyScope').mockReturnValue('synthetic-A')
  const { sent, send, persist } = await setupBridge()
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ channel, type: 'ready', study_scope: 'synthetic-A' }), window.location.origin)
  requestStudyLogin()
  expect(sent).toHaveBeenCalledWith({ channel, type: 'request-login', study_scope: 'synthetic-A' }, window.location.origin)
  const message = { type: 'import-quiz', requestId: 'wrong', payload: { title: '测试', sourceFile: 'test', questions: [{}] } }
  send(message)
  send({ ...message, study_scope: 'synthetic-B' })
  await flushPromises()
  expect(persist).not.toHaveBeenCalled()
  send({ type: 'theme', theme: 'dark', study_scope: 'synthetic-A' })
  expect(document.documentElement.dataset.frameseekTheme).toBe('dark')
  scope.mockReturnValue(undefined)
  sent.mockClear()
  requestStudyLogin()
  send({ type: 'theme', theme: 'light', study_scope: 'synthetic-A' })
  expect(document.documentElement.dataset.frameseekTheme).toBe('dark')
  expect(sent).not.toHaveBeenCalled()
})

it('returns numbered lecture notes as context without silently storing questions', async () => {
  const { persist, read, result } = await setupBridge()
  const text = '# 课程笔记\n\n1. 修改器\n镜像修改器可以复用模型的一半。\n2. 材质\n粗糙度调节高光范围。'
  read(new File([text], 'Blender 课程.md'))
  const message = await result('read')
  expect(message).toEqual({ channel, type: 'material-result', requestId: 'read', ok: true, material: { title: 'Blender 课程', text }, inspectionText: text })
  expect(persist).not.toHaveBeenCalled()
})

const savedNote: NonNullable<ParsedQuestion['noteSource']> = {
  rootId: 'local-root', documentId: 'original-note', revision: 'old-revision', ranges: [[2, 20], [40, 54]],
}
const original: ParsedQuestion = {
  id: 'a', type: 'short', stem: '如何选择换出页？', options: [], answer: '最近最久未使用',
  raw: '', confidence: 1, warnings: [], enabled: true, figureAssetIds: ['image-1'],
}
const previous: StudySet = {
  id: 'previous', title: '操作系统', sourceFile: '练习.txt', createdAt: 1, updatedAt: 1,
  questions: [{ ...original, noteSource: savedNote, sourceVideoId: 'local-video' }, { ...original, id: 'b', stem: '另一题' }],
}

it('keeps local note references out of revision requests and restores only the reused questions after reordering', async () => {
  const { persist, result, send } = await setupBridge()
  const read = vi.spyOn(db, 'getStoredStudySet').mockResolvedValue(previous)
  persist.mockResolvedValue({ ...previous, id: 'next' })
  send({ type: 'revision-source', requestId: 'source', setId: previous.id })
  const reply = await result('source')
  expect(reply.bank.questions).toEqual([original, previous.questions[1]])
  expect(JSON.stringify(reply)).not.toContain('local-root')
  expect(JSON.stringify(reply)).not.toContain('local-video')
  expect(previous.questions[0]?.noteSource).toEqual(savedNote)
  const updatedNote = { ...savedNote, revision: 'new-revision' }
  const revised = { ...original, id: 'rewritten', stem: '解释 LRU', noteSource: updatedNote }
  const added = { ...original, id: 'new' }
  const unchanged = { answer: original.answer, ...reply.bank.questions[0] }
  const payload = { ...reply.bank, sourceFile: '新练习.txt', questions: [revised, added, reply.bank.questions[1], unchanged] }
  send({ type: 'import-quiz', requestId: 'save', previousSetId: previous.id, payload })
  expect(await result('save')).toMatchObject({ ok: true, setId: 'next' })
  expect(read).toHaveBeenCalledWith(previous.id)
  expect(persist.mock.calls[0]?.[0].questions).toEqual([revised, added, previous.questions[1], previous.questions[0]])
})

it('does not transfer a citation by position, stem, reused ID with changed content, or ambiguous ID', async () => {
  const { persist, result, send } = await setupBridge()
  const duplicate = { ...original, id: 'duplicate', noteSource: savedNote }
  const repeated = { ...original, id: 'repeated' }
  const before = { ...previous, questions: [...previous.questions, duplicate, duplicate, { ...repeated, noteSource: savedNote }] }
  vi.spyOn(db, 'getStoredStudySet').mockResolvedValue(before)
  persist.mockResolvedValue({ ...before, id: 'next' })
  const rows = [
    { ...original, id: 'new' }, { ...original, answer: '不同的答案' }, previous.questions[1]!,
    { ...original, id: 'duplicate' }, repeated, repeated,
  ]
  const questions = rows.map(row => row.id === 'new' ? row : { ...row, noteSource: savedNote })
  send({ type: 'import-quiz', requestId: 'save', previousSetId: before.id, payload: { ...before, questions } })
  expect(await result('save')).toMatchObject({ ok: true })
  expect(persist.mock.calls[0]?.[0].questions).toEqual(rows)
})

it('abandons the local revision import if identity expires during the original bank lookup', async () => {
  const scope = vi.spyOn(identity, 'getStudyScope').mockReturnValue('')
  const { persist, send } = await setupBridge()
  const read = vi.spyOn(db, 'getStoredStudySet').mockImplementation(async () => {
    scope.mockReturnValue(undefined)
    return previous
  })
  send({ type: 'import-quiz', requestId: 'save', previousSetId: previous.id, payload: { ...previous, questions: [original] } })
  await flushPromises()
  expect(read).toHaveBeenCalledWith(previous.id)
  expect(persist).not.toHaveBeenCalled()
})

it.each([
  { text: '1. 哪种修改器可制作对称模型？\nA. 镜像\nB. 倒角\n答案：A', answer: 'A', type: 'choice', count: 2 },
  { text: '1. 简述镜像修改器的作用。\n参考答案：沿指定轴复制并对称几何体。', answer: '沿指定轴复制并对称几何体。', type: 'short', count: 0 },
])('recognizes existing $type exercises and writes them only after confirmation', async ({ text, answer, type, count }) => {
  const { persist, read, result, send, store } = await setupBridge(true)
  const set: StudySet = { id: 'saved-bank', title: '题库', sourceFile: '题库.txt', questions: [], createdAt: 1, updatedAt: 1 }
  persist.mockResolvedValue(set)
  store.recentSets = [set]
  const file = new File([text], '题库.txt')
  read(file)
  const parsed = await result('read')
  expect(parsed.ok).toBe(true)
  expect(parsed.quiz.questions[0]).toMatchObject({ type, answer })
  expect(parsed.quiz.questions[0].options).toHaveLength(count)
  expect(persist).not.toHaveBeenCalled()
  const persistId = '9b806e38-90c5-433d-b691-b5f1830376cf'
  send({ type: 'import-quiz', requestId: 'save', persistId, payload: parsed.quiz, source: file })
  expect(await result('save')).toMatchObject({ type: 'import-result', ok: true, setId: 'saved-bank' })
  expect(persist).toHaveBeenCalledWith(parsed.quiz, `video_${persistId}`, { file, organize: false, aiReviewDisabled: true }, undefined)
  send({ type: 'open-set', requestId: 'open', setId: 'saved-bank' })
  expect(await result('open')).toMatchObject({ type: 'open-result', ok: true })
})

it('recognizes numbered material under explicit question headings even without a generic prompt or answer marker', async () => {
  const { read, result } = await setupBridge(true)
  read(new File(['二．应用题\n6、请求分页系统中，按给定数据算出页内偏移。'], '分组题库.txt'))
  expect(await result('read')).toMatchObject({
    type: 'material-result', ok: true,
    quiz: { questions: [{ sourceSection: '应用题', sourceLabel: '应用题 6', answer: '' }] },
  })
})

it('finishes a PDF scan and retains the native OCR question, crop, pages and asset', async () => {
  const { persist, read, result } = await setupBridge(true)
  const text = '1. 哪种修改器可制作对称模型？\nA. 镜像\nB. 倒角\n答案：A'
  const visual: QuestionVisual = {
    source: 'ocr', assetId: 'p1', pageNumber: 1, pageWidth: 100, pageHeight: 100,
    box: { x: 0, y: 0, width: 1, height: 1 }, lineIds: ['l1'], confidence: 0.9, engine: 'pdf_text',
  }
  const initial: ImportedText = {
    title: '带图测验', sourceFile: '带图测验.pdf', text: '',
    ocr: { mode: 'auto', sourceKind: 'pdf', jobId: 'scan', status: 'processing', processedPages: 0, totalPages: 1, pages: [], assets: [] },
  }
  const complete: ImportedText = {
    ...initial, text,
    figureAssets: [{ id: 'solution', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 }],
    ocr: {
      ...initial.ocr!, status: 'complete', processedPages: 1,
      pages: [{ pageNumber: 1, assetId: 'p1', width: 100, height: 100, lines: [], candidates: [{
        id: 'q1', pageNumber: 1, type: 'choice', stem: '哪种修改器可制作对称模型？', options: [{ label: 'A', text: '镜像' }, { label: 'B', text: '倒角' }],
        answer: 'A', explanation: '原页解析', explanationFigureAssetIds: ['solution'], raw: text, confidence: 0.9, warnings: [], ignored: false, reviewState: 'confirmed', engine: 'pdf_text', visual,
      }] }],
      assets: [{ id: 'p1', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 }],
    },
  }
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(initial)).mockResolvedValueOnce(Response.json(complete))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('XMLHttpRequest', xhrOver(fetchMock))
  read(new File(['pdf'], '带图测验.pdf'))
  const message = await result('read')
  expect(message.quiz.ocr).toEqual(complete.ocr)
  expect(message.quiz.figureAssets).toEqual(complete.figureAssets)
  expect(message.quiz.questions[0]).toMatchObject({ visual: { ...visual, structured: true }, answer: 'A', type: 'choice',
    explanation: '原页解析', explanationFigureAssetIds: ['solution'], ocrReviewState: 'confirmed' })
  expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/ocr/jobs/scan?afterPage=0'), expect.any(Object))
  expect(persist).not.toHaveBeenCalled()
})

it.each([true, false])('offers an image-only PDF for explicit review in chat, local mode %s', async localOnly => {
  const { read, result, persist } = await setupBridge(localOnly)
  const output: ImportedText = {
    title: '扫描测验', sourceFile: '扫描测验.pdf', text: '',
    ocr: { mode: 'auto', sourceKind: 'pdf', status: 'complete',
      pages: [{ pageNumber: 1, assetId: 'p1', engine: 'failed', width: 100, height: 100, lines: [] }],
      assets: [{ id: 'p1', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 }] },
  }
  vi.stubGlobal('XMLHttpRequest', xhrOver(vi.fn().mockResolvedValueOnce(Response.json(output))))
  read(new File(['pdf'], output.sourceFile))
  const message = await result('read')
  expect(message).toMatchObject({ type: 'material-result', ok: true, material: { text: '' },
    quiz: { questions: [{ visual: { assetId: 'p1' }, ocrReviewState: 'needs_review' }] } })
  expect(message).not.toHaveProperty('inspectionText')
  expect(persist).not.toHaveBeenCalled()
})

it('does not convert an unreadable image page into a quiz', async () => {
  const { read, result } = await setupBridge()
  const output: ImportedText = {
    title: '普通讲义截图', sourceFile: '普通讲义截图.png', text: '',
    ocr: {
      mode: 'auto', sourceKind: 'image', status: 'complete',
      pages: [{ pageNumber: 1, assetId: 'p1', width: 100, height: 100, lines: [], candidateCount: 1 }], assets: [],
    },
  }
  vi.stubGlobal('XMLHttpRequest', xhrOver(vi.fn().mockResolvedValueOnce(Response.json(output))))
  read(new File(['image'], '普通讲义截图.png'))
  expect(await result('read')).toMatchObject({ type: 'material-result', ok: false, error: expect.stringContaining('没有读取到文字') })
})

it('returns source text for AI inspection without publishing local candidate questions', async () => {
  const { persist, read, result } = await setupBridge()
  const text = '一．选择题\n1.\n哪项是质数？\nA. 4\nB. 5\n答案：B'
  read(new File([text], '题库.txt'))
  const message = await result('read')
  expect(message.inspectionText).toBe(text)
  expect(message.quiz).toBeUndefined()
  expect(persist).not.toHaveBeenCalled()
})

it('honors the parent-window, origin and channel boundaries for materials and theme', async () => {
  const { send, sent } = await setupBridge()
  const file = new File(['材料'], '课程.txt')
  send({ type: 'read-material', requestId: 'wrong-origin', file }, 'https://example.com')
  send({ type: 'read-material', requestId: 'wrong-window', file }, window.location.origin, window)
  send({ type: 'read-material', requestId: 'wrong-channel', file, channel: 'another-channel' })
  send({ type: 'theme', theme: 'dark' }, 'https://example.com')
  await flushPromises()
  expect(sent.mock.calls.map(([message]) => message.type)).toEqual(['ready', 'material'])
  expect(document.documentElement.dataset.frameseekTheme).toBeUndefined()
  send({ type: 'theme', theme: 'dark' })
  expect(document.documentElement.dataset.frameseekTheme).toBe('dark')
})

const quizSettings: QuizSettings = {
  preferences: { sources: ['video-one'], types: ['single_choice'], model: 'frameseek', count: '8' },
  sourceOptions: [{ id: 'video-one', title: '课程一' }],
  models: [{ id: 'recall-api', label: '云端 API', model: '', configured: false }],
}

it('opens the existing Recall settings at the quiz tab, then returns applied preferences', async () => {
  const { send, sent, store, bridge } = await setupBridge()
  send({ type: 'open-quiz-settings', ...quizSettings }, 'https://example.com')
  expect(store.settingsOpen).toBe(false)

  send({ type: 'open-quiz-settings', ...quizSettings })
  expect(store.settingsOpen).toBe(true)
  expect(store.settingsTab).toBe('study')
  expect(document.documentElement.dataset.frameseekQuizSettings).toBe('')
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'quiz-settings-opened' }, window.location.origin)

  store.settingsTab = 'api'
  bridge.notifyQuizModelSettingsSaved()
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'quiz-model-settings-saved' }, window.location.origin)
  const models = [{ id: 'recall-api', label: '云端 API', model: 'gpt-5-mini', configured: true }]
  send({ type: 'update-quiz-settings', sourceOptions: quizSettings.sourceOptions, models })
  expect(bridge.quizSettings.value?.preferences).toBe(quizSettings.preferences)
  expect(bridge.quizSettings.value?.models).toEqual(models)
  expect(store.settingsTab).toBe('api')

  const preferences = reactive({ ...quizSettings.preferences, model: 'recall-api', count: '12' })
  bridge.applyQuizSettings(preferences)
  expect(store.settingsOpen).toBe(false)
  expect(bridge.quizSettings.value).toBeNull()
  expect(document.documentElement.dataset.frameseekQuizSettings).toBeUndefined()
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'quiz-settings-result', preferences }, window.location.origin)
})

it('returns no modified preferences when either window closes the quiz settings', async () => {
  const { send, sent, store } = await setupBridge()
  send({ type: 'open-quiz-settings', ...quizSettings })
  store.settingsOpen = false
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'quiz-settings-result' }, window.location.origin)

  send({ type: 'open-quiz-settings', ...quizSettings })
  send({ type: 'close-quiz-settings' })
  expect(store.settingsOpen).toBe(false)
  expect(sent.mock.calls.filter(([message]) => message.type === 'quiz-settings-result').map(([message]) => message)).toEqual([
    { channel, type: 'quiz-settings-result' },
    { channel, type: 'quiz-settings-result' },
  ])
})

it('preserves active practice slide and station across external knowledge/mistakes navigation', async () => {
  const { send, store } = await setupBridge()
  const activeSet: StudySet = {
    id: 'set-active',
    title: '操作系统题库',
    sourceFile: 'os.docx',
    questions: [{ id: 'q1', type: 'short', stem: '什么是分页？', answer: '分页', explanation: '', options: [], knowledgeIds: [], raw: '', confidence: 0.9, warnings: [], enabled: true }],
    knowledge: [{ id: 'k1', title: '分页', chapter: '内存', summary: '', keyPoints: [], terms: [], importance: 1, prerequisites: [], related: [] }],
    createdAt: 1,
    updatedAt: 1,
  }
  store.recentSets = [activeSet]
  store.currentSet = activeSet
  store.unlockTo(2)
  expect(store.station).toBeNull()
  expect(store.slideIndex).toBe(2)

  // Leave practice to knowledge -> mistakes -> back to practice
  send({ type: 'navigate', view: 'knowledge' })
  await vi.waitFor(() => expect(store.station).toBe('graph'))
  send({ type: 'navigate', view: 'mistakes' })
  await vi.waitFor(() => expect(store.station).toBe('mistakes'))
  send({ type: 'navigate', view: 'practice' })
  await vi.waitFor(() => {
    expect(store.station).toBeNull()
    expect(store.slideIndex).toBe(2)
  })

  // Stay on import station when returning from a non-study tab (not inExternalView)
  store.openStation('import')
  expect(store.station).toBe('import')
  send({ type: 'navigate', view: 'practice' })
  await flushPromises()
  expect(store.station).toBe('import')

  // Preserve import station across knowledge -> practice
  send({ type: 'navigate', view: 'knowledge' })
  await vi.waitFor(() => expect(store.station).toBe('graph'))
  send({ type: 'navigate', view: 'practice' })
  await vi.waitFor(() => expect(store.station).toBe('import'))
})

it('forwards embedded general settings requests to the unified host settings dialog', async () => {
  const { sent, store } = await setupBridge()
  store.openSettings('api')
  expect(store.settingsOpen).toBe(false)
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'open-host-settings', tab: 'model' }, window.location.origin)

  store.openSettings('ollama')
  expect(store.settingsOpen).toBe(false)
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'open-host-settings', tab: 'env' }, window.location.origin)

  store.openSettings('usage')
  expect(store.settingsOpen).toBe(false)
  expect(sent).toHaveBeenLastCalledWith({ channel, type: 'open-host-settings', tab: 'routing' }, window.location.origin)
})

it('loads the requested studySetId before opening mistakes from a global search hit', async () => {
  const { send, store } = await setupBridge()
  const firstSet = {
    id: 'set-first', title: '第一套题库', sourceFile: 'a.txt', createdAt: 1, updatedAt: 1,
    questions: [{ id: 'q1', type: 'choice' as const, stem: '题1', options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
  }
  const secondSet = {
    id: 'set-second', title: '第二套题库', sourceFile: 'b.txt', createdAt: 2, updatedAt: 2,
    questions: [{ id: 'q2', type: 'choice' as const, stem: '题2', options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }], answer: 'B', raw: '', confidence: 1, warnings: [], enabled: true }],
  }
  store.recentSets = [firstSet, secondSet]
  store.currentSet = firstSet
  store.quizQuestions = [{ ...firstSet.questions[0], sourceType: 'choice' }]
  store.answers = { q1: 'A' }
  store.unlockedIndex = 3
  store.slideIndex = 3
  const loadSpy = vi.spyOn(store, 'loadStudySet').mockImplementation(async (set) => {
    store.currentSet = set
    store.quizQuestions = []
    store.answers = {}
    store.unlockedIndex = 1
    store.slideIndex = 1
  })

  send({ type: 'navigate', view: 'mistakes', studySetId: 'set-second', questionId: 'q2' })
  await vi.waitFor(() => {
    expect(loadSpy).toHaveBeenCalledWith(secondSet, 'preserve-draft')
    expect(store.currentSet?.id).toBe('set-second')
    expect(store.focusMistakeQuestionId).toBe('q2')
    expect(store.station).toBe('mistakes')
  })

  // Returning to practice restores the original set AND the unfinished quiz answers/slide
  send({ type: 'navigate', view: 'practice' })
  await vi.waitFor(() => {
    expect(loadSpy).toHaveBeenLastCalledWith(firstSet, 'preserve-draft')
    expect(store.currentSet?.id).toBe('set-first')
    expect(store.station).toBeNull()
    expect(store.slideIndex).toBe(3)
    expect(store.unlockedIndex).toBe(3)
    expect(store.answers).toEqual({ q1: 'A' })
    expect(store.quizQuestions).toHaveLength(1)
  })
})

it('returns fenced sample exercises as original material without publishing a quiz', async () => {
  const { read, result, persist } = await setupBridge(true)
  const text = '1. 什么是模板？\n~~~md\n## 选择题\n1. 实例？\nA. 甲\nB. 乙\n答案：A\n~~~'
  read(new File([text], '围栏样例.md'))
  const message = await result('read')
  expect(message.material.text).toBe(text)
  expect(message.quiz).toBeUndefined()
  expect(persist).not.toHaveBeenCalled()
})

it('routes scoped practice uploads through the public importer without publishing bank contents', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('scope')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { sent, send, store, result, persist } = await setupBridge()
  const file = new File(['private document'], 'bank.doc')
  const set: StudySet = { id: 'bank', title: '练习', sourceFile: file.name, questions: [], createdAt: 1, updatedAt: 1 }
  const imports = vi.spyOn(store, 'importFiles').mockImplementation(async () => {
    store.currentSet = set
    store.importBatch = [{ id: 'one', status: 'complete', studySetId: set.id, name: file.name }]
  })
  const message = { type: 'public-import', file, requestId: 'upload', mode: 'questions', useAi: true }
  send({ ...message, study_scope: 'wrong' })
  send({ type: 'read-material', requestId: 'read', study_scope: 'scope', file })
  send({ type: 'import-quiz', requestId: 'inject', study_scope: 'scope',
    payload: { title: '测试', sourceFile: 'test', questions: [{}] } })
  await flushPromises()
  expect(imports).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
  send({ ...message, study_scope: 'scope' })
  expect(await result('upload')).toEqual({
    channel, type: 'public-import-result', requestId: 'upload', study_scope: 'scope',
    ok: true, setId: 'bank', title: '练习', count: 0, warnings: [],
  })
  expect(imports).toHaveBeenCalledWith([file], { mode: 'questions', useAi: true, fromChat: true })
  expect(sent.mock.calls.some(([data]) => data.type === 'material' || data.type === 'material-result')).toBe(false)
  store.publicRepairNotes.other = ' unrelated '
  store.publicRepairNotes.bank = 'AI 已补充 1 题的解析'
  await flushPromises()
  expect(sent.mock.calls.map(([data]) => data).filter(data => data.type === 'public-repair-note')).toEqual([
    { channel, type: 'public-repair-note', study_scope: 'scope', setId: 'bank', note: 'AI 已补充 1 题的解析' },
  ])
})

it('keeps AI off for public guests, honours scoped cancellation and drops stale responses', async () => {
  const scope = vi.spyOn(identity, 'getStudyScope').mockReturnValue('guest')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(false)
  const { sent, send, store } = await setupBridge(true)
  let finish!: () => void
  const imports = vi.spyOn(store, 'importFiles').mockReturnValue(new Promise(resolve => { finish = resolve }))
  const cancel = vi.spyOn(store, 'cancelFileImports').mockImplementation(() => {})
  const file = new File(['private document'], 'bank.docx')
  send({ type: 'public-import', requestId: 'a', mode: 'questions', file, useAi: true, study_scope: 'guest' })
  await flushPromises()
  expect(imports).toHaveBeenCalledWith([file], { mode: 'questions', useAi: false, fromChat: true })
  send({ type: 'cancel-public-import', requestId: 'a', study_scope: 'wrong' })
  send({ type: 'cancel-public-import', requestId: 'b', study_scope: 'guest' })
  expect(cancel).not.toHaveBeenCalled()
  send({ type: 'cancel-public-import', requestId: 'a', study_scope: 'guest' })
  expect(cancel).toHaveBeenCalledTimes(1)
  scope.mockReturnValue('next-user')
  finish()
  await flushPromises()
  expect(sent.mock.calls.some(([data]) => data.requestId === 'a')).toBe(false)
})

it('opens a clearly keyed Word bank without a model classifier on desktop', async () => {
  const { read, result, sent, store } = await setupBridge()
  const file = new File(['<p>一、单选题</p><p>1、哪个数是偶数？</p><p>A、3</p><p>B、4</p><p>正确答案：B</p>'], 'demo.doc')
  read(file)
  const message = await result('read')
  expect(message.annotatedBank).toBe(true)
  expect(message.inspectionText).toBeUndefined()
  store.recentSets = [{ id: 'set_video_demo', title: 'test', sourceFile: file.name, questions: [
    { id: 'q', stem: '哪个数是偶数？', type: 'choice', options: [], answer: 'B', raw: '', warnings: [], confidence: 1, enabled: true },
  ], createdAt: 1, updatedAt: 1 }]
  await flushPromises()
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({
    type: 'bank-status', banks: [{ setId: 'set_video_demo', status: 'complete', count: 1 }],
  }), window.location.origin)
})

it('keeps scoped note references through grading without copying the selected file or sending IDs to AI', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  vi.spyOn(identity, 'publicStudyMode').mockReturnValue(true)
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { send, store, result } = await setupBridge()
  const noteSource = { rootId: 'private-root', documentId: 'private-note', revision: 'private-revision', ranges: [[12, 16], [40, 44]] }
  const rows = [
    { ...original, id: 'new-1', noteSource: savedNote, sourceVideoId: 'fake' },
    { ...original, id: 'new-2', stem: '另一个问题', figureAssetIds: [] },
  ]
  const request = vi.spyOn(ai, 'aiRequest').mockResolvedValue({ questions: rows })
  const saved = vi.spyOn(db, 'saveImportedStudySet').mockResolvedValue()
  vi.mocked(store.loadStudySet).mockImplementation(async set => { store.currentSet = set })
  const text = '缓存命中\n\n页面置换'
  const file = new File([text], '复习.md', { type: 'text/plain' })
  send({ type: 'public-import', requestId: 'from-note', study_scope: 'account-A', mode: 'material',
    useAi: true, instruction: '两道题', file, noteSource: { ...noteSource, path: '/secret/private.md', text } })
  const receipt = await result('from-note')
  expect(receipt).toMatchObject({ ok: true, count: 2 })
  expect(JSON.stringify(receipt)).not.toMatch(/private-|缓存命中|noteSource/)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0][0]).toBe('/organize')
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ mode: 'material', text, instruction: '两道题' })
  const bank = saved.mock.calls[0][0]
  expect(bank.questions).toHaveLength(2)
  for (const question of bank.questions) {
    expect(question.noteSource).toEqual({ ...noteSource, studyScope: 'account-A' })
    expect(question.sourceVideoId).toBeUndefined()
  }
  vi.spyOn(store, 'persistQuizDraft').mockResolvedValue(undefined)
  store.startQuiz()
  const quiz = store.quizQuestions
  expect(quiz.map(row => row.id)).toEqual(['new-2']) // The other row references a missing figure.
  const [wrong] = gradeQuiz(quiz, [{ questionId: 'new-2', value: '先进先出' }])
  expect(wrong.status).toBe('wrong')
  expect(wrong.question.noteSource).toEqual({ ...noteSource, studyScope: 'account-A' })
  const review = vi.spyOn(judge, 'judgeRequest').mockResolvedValue({
    score: 0, summary: '换页策略有误', referenceAnswer: original.answer, issues: [], model: 'mock',
  })
  await requestLanguageReview(wrong, undefined, undefined, { force: true })
  expect(review.mock.calls[0][0]).toBe('/api/language/review')
  expect(review.mock.calls[0][1]?.body).not.toMatch(/noteSource|private-|缓存命中|account-A/)
  expect(saved.mock.calls[0][1]).toEqual([])
  expect(bank.sourceAssetId).toBeUndefined()
  expect(await serializeStudyBankArchive(bank)).not.toMatch(/noteSource|account-A|private-|secret\/private/)
})

it('rejects invalid hosted bindings and never accepts one as a regular file or a guest request', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  const signedIn = vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { send, result, store } = await setupBridge()
  const imports = vi.spyOn(store, 'importFiles')
  const file = new File(['notes'], '复习.md')
  const msg = { type: 'public-import', study_scope: 'account-A', mode: 'material', file, noteSource: savedNote }
  const invalid = [
    { noteSource: { ...savedNote, ranges: [] } }, { noteSource: { ...savedNote, ranges: [[4, 2]] } },
    { noteSource: { ...savedNote, rootId: '../foo' } }, { noteSource: { ...savedNote, studyScope: 'account-B' } },
    { file: new File(['{}'], 'other.json') }, { mode: 'questions' },
  ]
  for (const [i, change] of invalid.entries()) {
    send({ ...msg, ...change, requestId: String(i) })
    expect(await result(String(i))).toMatchObject({ ok: false })
  }
  signedIn.mockReturnValue(false)
  send({ ...msg, requestId: 'guest' })
  expect(await result('guest')).toMatchObject({ ok: false })
  expect(imports).not.toHaveBeenCalled()
})

it('does not persist a generation result or respond after the hosted account changes', async () => {
  const scope = vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  vi.spyOn(identity, 'publicStudyMode').mockReturnValue(true)
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { store, send, sent, persist } = await setupBridge()
  const request = vi.spyOn(ai, 'aiRequest').mockImplementation(async () => {
    scope.mockReturnValue('account-B')
    return { questions: [original] }
  })
  send({ type: 'public-import', study_scope: 'account-A', requestId: 'expired', mode: 'material',
    noteSource: savedNote, file: new File(['lecture notes'], '选段.md') })
  await vi.waitFor(() => expect(request).toHaveBeenCalled())
  await vi.waitFor(() => expect(store.importBatch[0].status).toBe('failed'))
  expect(persist).not.toHaveBeenCalled()
  expect(sent.mock.calls.filter(([data]) => data.requestId === 'expired').map(([data]) => data.text)).toEqual(['AI 正在出题'])
  await store.retryFailedImports()
  expect(request).toHaveBeenCalledTimes(1)
})

it('attributes each generated note question by evidence, retains exact text and quarantines missing conditions', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  vi.spyOn(identity, 'publicStudyMode').mockReturnValue(true)
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { send, sent, store, result } = await setupBridge()
  const sections = [' 变量 📚\n\n$x=y$ ', '```py\n    print(1)\n```']
  const text = sections.join('\n\n')
  const sources = sections.map((part, index) => ({
    rootId: 'private-root', documentId: 'private-' + index, revision: 'old-revision', ranges: [[110, 110 + part.length]],
  }))
  const dataUrl = 'data:image/png;base64,YQ=='
  const images = [{ section: 1, dataUrl, path: 'private-file.png' }]
  const request = vi.spyOn(ai, 'aiRequest').mockResolvedValue({
    questions: [
      { ...original, id: 'q-1', stem: '根据下图写出结果。', noteSource: savedNote, materialSection: 1 },
      { ...original, id: 'q-2', stem: '观察图 1，判断取值。', figureAssetIds: [], materialSection: 0 },
      { ...original, id: 'q-3', type: 'choice', options: [{ label: 'A', text: '0' }, { label: 'C', text: '1' }],
        answer: 'C', figureAssetIds: [], materialSection: 1 },
    ],
    knowledge: [{ id: 'k-1', title: '变量', summary: '变量', keyPoints: [], terms: [] }],
    figureAssets: [{ id: 'image-1', dataUrl, mimeType: 'image/png', width: 5, height: 5 }],
  })
  const saved = vi.spyOn(db, 'saveImportedStudySet').mockResolvedValue()
  vi.mocked(store.loadStudySet).mockImplementation(async set => { store.currentSet = set })
  const file = new File([text], 'private-file.md', { type: 'text/plain' })
  const message = { type: 'public-import', study_scope: 'account-A', mode: 'material', file, noteSelection: { sources, images } }
  send({ ...message, requestId: 'multi' })
  expect(await result('multi')).toMatchObject({ ok: true, count: 3 })
  // Meanwhile the chat hears how far it is, which also keeps it from giving up.
  expect(sent.mock.calls.filter(([m]) => m.type === 'public-import-progress').map(([m]) => [m.requestId, m.text])).toContainEqual(['multi', '正在存入题库'])
  expect(request.mock.calls[0][0]).toBe('/organize-notes')
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    text, section_lengths: sections.map(t => Array.from(t).length), images: [{ section: 1, dataUrl }],
  })
  const [bank, assets] = saved.mock.calls[0]
  expect(bank.questions.map(row => row.noteSource)).toEqual([1, 0, 1].map(index => ({ ...sources[index], studyScope: 'account-A' })))
  expect(assets.map(asset => asset.id)).toEqual(['image-1'])
  expect(bank.sourceAssetId).toBeUndefined()
  expect(bank.questions[1].answerNeedsReview).toBe(true)
  expect(bank.questions[2].optionNeedsReview).toBe(true)
  expect(store.enabledQuestions.map(q => q.id)).toEqual(['q-1'])
  expect(store.importBatchSettings).toBeNull()
  send({ ...message, requestId: 'stale', file: new File(['bad'], 'bad.md') })
  expect(await result('stale')).toMatchObject({ ok: false })
  expect(request).toHaveBeenCalledTimes(1)
  expect(saved).toHaveBeenCalledTimes(1)
})

it('opens a specific saved question, mistake or retry and rejects stale targets', async () => {
  const { send, store, result } = await setupBridge()
  store.recentSets = [previous]
  store.currentSet = previous
  const retry = vi.spyOn(store, 'practiceMistakes').mockImplementation(() => {})
  const open = (action: string, questionId = 'b') =>
    send({ type: 'open-set', setId: previous.id, requestId: action, action, questionId })
  open('question')
  expect(await result('question')).toMatchObject({ ok: true })
  expect(store.focusPreviewQuestionId).toBe('b')
  open('missing', 'removed')
  expect(await result('missing')).toMatchObject({ ok: false })
  open('mistake')
  expect(await result('mistake')).toMatchObject({ ok: false })
  open('retry')
  expect(await result('retry')).toMatchObject({ ok: true })
  expect(retry).toHaveBeenCalledWith(['b'])
})

async function activeQuizBridge() {
  const bridge = await setupBridge()
  const { store } = bridge
  const active = { ...previous, id: 'in-progress', title: '另一套练习' }
  store.currentSet = active
  store.recentSets = [active, previous]
  store.quizQuestions = active.questions.map(q => ({ ...q, sourceType: q.type }))
  store.answers = { a: '保留手写过程', b: '未交卷的答案' }
  store.answerWorkspaces = { a: { sketch: 'drawing', scratchTool: 'drawing' } }
  store.activeQuestionIndex = 1
  store.slideIndex = store.unlockedIndex = 3
  const load = vi.mocked(store.loadStudySet).mockImplementation(async set => {
    store.currentSet = set
    store.quizQuestions = []
    store.answers = {}
    store.answerWorkspaces = {}
    store.activeQuestionIndex = 0
    store.slideIndex = store.unlockedIndex = 1
  })
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const saved = vi.spyOn(db, 'saveStudySet').mockResolvedValue()
  return { ...bridge, active, load, confirm, saved }
}

it.each(['question', 'mistake', 'retry'])('keeps the active quiz intact on cancelling a cross-bank %s', async action => {
  const { send, result, store, active, load, confirm, saved } = await activeQuizBridge()
  send({ type: 'open-set', setId: previous.id, action, questionId: 'b', requestId: 'switch' })
  expect(await result('switch')).toMatchObject({ ok: true, cancelled: true })
  expect(confirm).toHaveBeenCalledOnce()
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('未交卷'))
  expect(load).not.toHaveBeenCalled()
  expect(saved).not.toHaveBeenCalled()
  expect(store.currentSet?.id).toBe(active.id)
  expect(store.slideIndex).toBe(3)
  expect(store.activeQuestionIndex).toBe(1)
  expect(store.quizQuestions).toHaveLength(2)
  expect(store.answers.b).toBe('未交卷的答案')
  expect(store.answerWorkspaces.a.sketch).toBe('drawing')
})

it('can return to a suspended quiz after cancelling a jump from an external view', async () => {
  const { send, result, store, active, load, confirm, saved } = await activeQuizBridge()
  send({ type: 'navigate', view: 'mistakes', studySetId: previous.id, questionId: 'b' })
  await vi.waitFor(() => expect(store.currentSet?.id).toBe(previous.id))
  expect(store.quizQuestions).toHaveLength(0)
  send({ type: 'open-set', setId: previous.id, action: 'question', questionId: 'b', requestId: 'switch' })
  expect(await result('switch')).toMatchObject({ ok: true, cancelled: true })
  expect(confirm).toHaveBeenCalledOnce()
  expect(load).toHaveBeenCalledTimes(1)
  expect(saved).not.toHaveBeenCalled()
  send({ type: 'navigate', view: 'practice' })
  await vi.waitFor(() => expect(store.currentSet?.id).toBe(active.id))
  expect(store.activeQuestionIndex).toBe(1)
  expect(store.answers.b).toBe('未交卷的答案')
  expect(store.answerWorkspaces.a.sketch).toBe('drawing')
})

it('allows same-bank inspection and only switches banks after confirmation', async () => {
  const { send, result, store, active, load, confirm } = await activeQuizBridge()
  send({ type: 'open-set', setId: active.id, action: 'question', questionId: 'a', requestId: 'same' })
  expect(await result('same')).toMatchObject({ ok: true })
  expect(confirm).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
  expect(store.answers.b).toBe('未交卷的答案')
  confirm.mockReturnValue(true)
  send({ type: 'open-set', setId: previous.id, action: 'question', questionId: 'b', requestId: 'accepted' })
  expect(await result('accepted')).toMatchObject({ ok: true })
  expect(confirm).toHaveBeenCalledOnce()
  expect(load).toHaveBeenCalledWith(previous, 'preserve-draft')
  expect(store.currentSet?.id).toBe(previous.id)
  expect(store.focusPreviewQuestionId).toBe('b')
})

it('previews backups in the original account and saves one independent copy only after acceptance', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('account-A')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { send, result, store } = await setupBridge()
  const saved = vi.spyOn(db, 'saveImportedStudySet').mockResolvedValue()
  const bank = { ...previous, questions: [{ ...previous.questions[0], figureAssetIds: [],
    answerLayout: { components: ['timeline' as const], refs: ['stem' as const] } }] }
  store.recentSets = [bank]
  store.currentSet = bank
  store.answers = { a: '在写的答案' }
  const file = new File([await serializeStudyBankArchive(bank)], '测试.frameseek.json')
  const request = (type: string, requestId: string, previewId?: string) =>
    send({ type, file, requestId, previewId, study_scope: 'account-A' })
  request('preview-bank', 'preview')
  const preview = await result('preview')
  expect(preview).toMatchObject({ ok: true, count: 1, title: '操作系统（副本）' })
  expect(JSON.stringify(preview)).not.toMatch(/在写|local-root|最近最久/)
  expect(saved).not.toHaveBeenCalled()
  request('discard-bank', 'cancel', preview.previewId)
  expect(await result('cancel')).toMatchObject({ ok: true })
  request('restore-bank', 'expired', preview.previewId)
  expect(await result('expired')).toMatchObject({ ok: false })
  expect(saved).not.toHaveBeenCalled()
  request('preview-bank', 'again')
  const { previewId } = await result('again')
  request('restore-bank', 'accept', previewId)
  expect(await result('accept')).toMatchObject({ ok: true, setId: previewId, count: 1 })
  request('restore-bank', 'repeat', previewId)
  expect(await result('repeat')).toMatchObject({ ok: false })
  expect(saved).toHaveBeenCalledTimes(1)
  expect(saved.mock.calls[0][0].id).not.toBe(bank.id)
  const imported = saved.mock.calls[0][0].questions[0]
  expect(imported.noteSource).toBeUndefined()
  expect(imported.answerLayout).toEqual(bank.questions[0].answerLayout)
  expect(store.currentSet?.id).toBe(bank.id)
  expect(store.answers).toEqual({ a: '在写的答案' })
})

it('rejects unauthenticated or invalid backup previews without touching storage', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('scope')
  const signedIn = vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(false)
  const { send, result } = await setupBridge()
  const saved = vi.spyOn(db, 'saveImportedStudySet').mockResolvedValue()
  const preview = { type: 'preview-bank', study_scope: 'scope', file: new File(['{}'], 'empty.frameseek.json') }
  send({ ...preview, requestId: 'guest' })
  expect(await result('guest')).toMatchObject({ ok: false })
  signedIn.mockReturnValue(true)
  send({ ...preview, requestId: 'invalid' })
  expect(await result('invalid')).toMatchObject({ ok: false })
  expect(saved).not.toHaveBeenCalled()
})

it('persists background import-quiz results without interrupting an active quiz', async () => {
  const { send, result, store } = await setupBridge()
  const activeSet = {
    id: 'set_active',
    title: '正在做的题库',
    sourceFile: 'active.txt',
    questions: [{ id: 'q_active', type: 'choice' as const, stem: '原题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  store.currentSet = activeSet
  store.quizQuestions = [{ ...activeSet.questions[0], sourceType: 'choice' }]
  store.answers = { q_active: 'A' }
  store.slideIndex = 3

  const persisted = {
    id: 'set_video_11111111-1111-4111-8111-111111111111',
    title: '后台新题库',
    sourceFile: 'bg.txt',
    questions: [{ id: 'q_bg', type: 'choice' as const, stem: '新题', options: [{ label: 'A', text: '新' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 2,
    updatedAt: 2,
  }
  const persistSpy = vi.spyOn(store, 'persistImportedFile').mockResolvedValue(persisted)
  const loadSpy = vi.spyOn(store, 'loadStudySet').mockResolvedValue(undefined)
  vi.spyOn(store, 'loadSetSummaries').mockResolvedValue(undefined)

  send({
    type: 'import-quiz',
    requestId: 'bg-import',
    persistId: '11111111-1111-4111-8111-111111111111',
    background: true,
    payload: { title: '后台新题库', sourceFile: 'bg.txt', questions: persisted.questions },
  })
  const reply = await result('bg-import')
  expect(reply).toMatchObject({ ok: true, setId: persisted.id, backgroundSaved: true })
  expect(persistSpy).toHaveBeenCalledTimes(1)
  expect(loadSpy).not.toHaveBeenCalled()
  expect(store.currentSet?.id).toBe('set_active')
  expect(store.slideIndex).toBe(3)
  expect(store.answers).toEqual({ q_active: 'A' })
})

it('allows navigating to mistakes while public-import is running and preserves current view on completion', async () => {
  vi.spyOn(identity, 'getStudyScope').mockReturnValue('scope')
  vi.spyOn(identity, 'publicStudySignedIn').mockReturnValue(true)
  const { send, result, store } = await setupBridge()
  const existingSet = {
    id: 'set_existing',
    title: '旧题库',
    sourceFile: 'old.txt',
    questions: [{ id: 'q_old', type: 'choice' as const, stem: '旧题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  const generatedSet = {
    id: 'set_generated',
    title: '新公开站题库',
    sourceFile: 'new.txt',
    questions: [{ id: 'q_new', type: 'choice' as const, stem: '新题', options: [{ label: 'A', text: '乙' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 2,
    updatedAt: 2,
  }
  store.recentSets = [existingSet]
  vi.spyOn(store, 'loadStudySet').mockImplementation(async (set) => {
    store.currentSet = set
  })
  let finishImport!: () => void
  vi.spyOn(store, 'importFiles').mockImplementation(async () => {
    store.importing = true
    await new Promise<void>((resolve) => { finishImport = resolve })
    store.recentSets = [generatedSet, ...store.recentSets]
    store.importBatch = [{ id: 'item-1', name: 'new.txt', status: 'complete', studySetId: generatedSet.id }]
    store.importing = false
  })

  const file = new File(['hello'], 'new.txt')
  send({ type: 'public-import', requestId: 'pub-bg', study_scope: 'scope', mode: 'material', file, useAi: true })
  await flushPromises()
  send({ type: 'navigate', view: 'mistakes', study_scope: 'scope' })
  await flushPromises()

  expect(store.station).toBe('mistakes')
  expect(store.currentSet?.id).toBe('set_existing')

  finishImport()
  const reply = await result('pub-bg')
  expect(reply).toMatchObject({ ok: true, setId: generatedSet.id, backgroundSaved: true })
  expect(store.station).toBe('mistakes')
  expect(store.currentSet?.id).toBe('set_existing')
})

it('preserves explicit foreground import-quiz opening when user is on mistakes without an unfinished quiz', async () => {
  const { send, result, store } = await setupBridge()
  store.station = 'mistakes'
  const persisted = {
    id: 'set_video_22222222-2222-4222-8222-222222222222',
    title: '前景打开题库',
    sourceFile: 'fg.txt',
    questions: [{ id: 'q_fg', type: 'choice' as const, stem: '前景题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 2,
    updatedAt: 2,
  }
  vi.spyOn(store, 'persistImportedFile').mockResolvedValue(persisted)
  const loadSpy = vi.spyOn(store, 'loadStudySet').mockResolvedValue(undefined)
  vi.spyOn(store, 'loadSetSummaries').mockResolvedValue(undefined)

  send({
    type: 'import-quiz',
    requestId: 'fg-import',
    persistId: '22222222-2222-4222-8222-222222222222',
    payload: { title: '前景打开题库', sourceFile: 'fg.txt', questions: persisted.questions },
  })
  const reply = await result('fg-import')
  expect(reply).toMatchObject({ ok: true, setId: persisted.id, backgroundSaved: false })
  expect(loadSpy).toHaveBeenCalledWith(persisted)
})

it('preserves live practice when desktop intake-bank completes in the background', async () => {
  const { send, result, store } = await setupBridge()
  const activeSet = {
    id: 'set_live',
    title: '正在做的练习',
    sourceFile: 'live.txt',
    questions: [{ id: 'q_live', type: 'choice' as const, stem: '正在答题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  store.currentSet = activeSet
  store.quizQuestions = [{ ...activeSet.questions[0], sourceType: 'choice' }]
  store.answers = { q_live: 'A' }
  store.slideIndex = 3

  const intaken = {
    id: 'set_video_33333333-3333-4333-8333-333333333333',
    title: '文档题库',
    sourceFile: 'bank.docx',
    questions: [{ id: 'q_doc', type: 'choice' as const, stem: '文档题', options: [{ label: 'A', text: '乙' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 2,
    updatedAt: 2,
  }
  vi.spyOn(store, 'intakeQuestionBank').mockResolvedValue(intaken)
  const loadSpy = vi.spyOn(store, 'loadStudySet').mockResolvedValue(undefined)
  vi.spyOn(store, 'loadSetSummaries').mockResolvedValue(undefined)

  send({
    type: 'intake-bank',
    requestId: 'bg-intake',
    persistId: '33333333-3333-4333-8333-333333333333',
    background: true,
    file: new File(['doc'], 'bank.docx'),
  })
  const reply = await result('bg-intake')
  expect(reply).toMatchObject({ ok: true, setId: intaken.id, count: 1, backgroundSaved: true })
  expect(loadSpy).not.toHaveBeenCalled()
  expect(store.currentSet?.id).toBe('set_live')
  expect(store.answers).toEqual({ q_live: 'A' })
})

it('preserves a parked unfinished quiz when import-quiz completes after returning to conversation', async () => {
  const { send, result, store } = await setupBridge()
  const quizSet = {
    id: 'set_parked',
    title: '暂存的测验',
    sourceFile: 'parked.txt',
    questions: [{ id: 'q_parked', type: 'choice' as const, stem: '暂存题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  const otherSet = {
    id: 'set_other',
    title: '另一套题库',
    sourceFile: 'other.txt',
    questions: [{ id: 'q_other', type: 'choice' as const, stem: '其他题', options: [{ label: 'A', text: '乙' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  store.recentSets = [quizSet, otherSet]
  store.currentSet = quizSet
  store.quizQuestions = [{ ...quizSet.questions[0], sourceType: 'choice' }]
  store.answers = { q_parked: 'A' }
  store.slideIndex = 3

  const loadSpy = vi.spyOn(store, 'loadStudySet').mockImplementation(async (set) => {
    store.currentSet = set
    store.quizQuestions = []
    store.answers = {}
  })
  send({ type: 'navigate', view: 'mistakes', studySetId: 'set_other' })
  await flushPromises()
  expect(store.currentSet?.id).toBe('set_other')
  expect(store.quizQuestions).toEqual([])

  const incoming = {
    id: 'set_video_44444444-4444-4444-8444-444444444444',
    title: '新生成题库',
    sourceFile: 'gen.txt',
    questions: [{ id: 'q_gen', type: 'choice' as const, stem: '新题', options: [{ label: 'A', text: '丙' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 2,
    updatedAt: 2,
  }
  vi.spyOn(store, 'persistImportedFile').mockResolvedValue(incoming)
  vi.spyOn(store, 'loadSetSummaries').mockResolvedValue(undefined)
  loadSpy.mockClear()

  send({
    type: 'import-quiz',
    requestId: 'parked-bg',
    persistId: '44444444-4444-4444-8444-444444444444',
    payload: { title: '新生成题库', sourceFile: 'gen.txt', questions: incoming.questions },
  })
  const reply = await result('parked-bg')
  expect(reply).toMatchObject({ ok: true, setId: incoming.id, backgroundSaved: true })
  expect(loadSpy).not.toHaveBeenCalled()
})

it('prompts for confirmation when opening a newer version of the currently practiced bank', async () => {
  const { send, result, store } = await setupBridge()
  const v1 = {
    id: 'set_ver',
    bankVersion: 1,
    title: '版本题库',
    sourceFile: 'ver.txt',
    questions: [{ id: 'q1', type: 'choice' as const, stem: '原题', options: [{ label: 'A', text: '甲' }], answer: 'A', raw: '', confidence: 1, warnings: [], enabled: true }],
    createdAt: 1,
    updatedAt: 1,
  }
  const v2 = {
    ...v1,
    bankVersion: 2,
    updatedAt: 2,
    questions: [{ id: 'q1', type: 'choice' as const, stem: '原题', options: [{ label: 'A', text: '甲' }], answer: 'A', contentVersion: 2, raw: '', confidence: 1, warnings: [], enabled: true }],
  }
  store.currentSet = v1
  store.recentSets = [v2]
  store.quizQuestions = [{ ...v1.questions[0], sourceType: 'choice' }]
  store.answers = { q1: 'A' }
  store.slideIndex = 3

  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const loadSpy = vi.spyOn(store, 'loadStudySet').mockResolvedValue(undefined)

  send({ type: 'open-set', requestId: 'open-v2', setId: 'set_ver', action: 'practice' })
  const reply = await result('open-v2')
  expect(confirmSpy).toHaveBeenCalledTimes(1)
  expect(reply).toMatchObject({ ok: true, cancelled: true })
  expect(loadSpy).not.toHaveBeenCalled()
  expect(store.answers).toEqual({ q1: 'A' })
})
