import { describe, expect, it } from 'vitest'
import type { StudyAsset, StudySet } from '../../types'
import { BANK_ARCHIVE_FORMAT, isBankArchiveFileName, parseStudyBankArchive, sanitizeExportFileName, serializeStudyBankArchive } from './bankArchive'

function localBank(): StudySet {
  return {
    id: 'local-bank', title: '协议练习', sourceFile: '练习.md', createdAt: 1, updatedAt: 1,
    questions: ['q1', 'q2'].map((id) => ({
      id, type: 'short', options: [], confidence: 1, warnings: [], enabled: true,
      stem: '请说明 noteSource 和 sourceVideoId 的区别。',
      raw: '示例链接 frameseek://video/example?ms=50000',
      answer: '分别指向笔记和视频。',
      reference: { title: '协议说明', url: 'https://example.com/docs' },
      noteSource: { rootId: 'private-root', documentId: 'private-note', revision: 'private-rev', ranges: [[3, 6]] },
      sourceVideoId: 'private-video',
    })),
  }
}

describe('study bank JSON archive export & import', () => {
  it('uses stable account payloads and keeps the sync link and private source data out of exports', async () => {
    const set = localBank()
    set.bankSync = { revision: 'private-hash', pending: true }
    set.sourceAssetId = 'private-file'
    set.unassignedFigureAssetIds = ['private-unassigned']
    set.importWarnings = ['private-source-message']
    set.questions[0].raw = 'private-source-text'
    set.questions[0].explanation = '已整理的解析'
    set.questions[0].explanationTask = { version: 'private-task', attempts: 1, status: 'complete' }
    const archive = await serializeStudyBankArchive(set, [{
      id: 'private-unassigned', studySetId: set.id, blob: new Blob(['unassigned'], { type: 'image/png' }),
      mimeType: 'image/png', width: 1, height: 1, createdAt: 1,
    }], true)
    expect(archive).not.toContain('private-')
    expect(archive).toContain('已整理的解析')
    expect(JSON.parse(archive).assets).toEqual([])
    set.bankSync = { revision: 'later', pending: false }
    expect(await serializeStudyBankArchive(set, [], true)).toBe(archive)
    expect(JSON.parse(await serializeStudyBankArchive(set)).studySet).not.toHaveProperty('bankSync')
    expect(set.questions[0].raw).toBe('private-source-text')
    expect(set.questions[0].noteSource?.documentId).toBe('private-note')
  })

  it('reuses matching local images on refresh but never trusts a remote attachment id', async () => {
    const set = localBank()
    const url = 'data:image/png;base64,iVBORw0KGgo='
    set.questions[0].figureAssetIds = ['foreign']
    set.questions[1].explanationFigureAssetIds = ['foreign']
    const json = JSON.stringify({
      format: BANK_ARCHIVE_FORMAT, version: 1, exportedAt: 1, studySet: set,
      assets: [{ id: 'foreign', dataUrl: url, mimeType: 'image/png' }],
    })
    const update = parseStudyBankArchive(json, '题库', { id: 'set_1', localImages: new Map([[url, 'local']]) })
    expect(update.studySet.id).toBe('set_1')
    expect(update.assets).toHaveLength(0)
    expect(update.studySet.questions[0].figureAssetIds).toEqual(['local'])
    expect(update.studySet.questions[1].explanationFigureAssetIds).toEqual(['local'])
    const first = parseStudyBankArchive(json, '题库', { id: 'set_1', localImages: new Map() })
    expect(first.assets[0].studySetId).toBe('set_1')
    expect(first.assets[0].id).not.toBe('foreign')
    expect(first.studySet.questions[0].figureAssetIds).toEqual([first.assets[0].id])
  })

  it('omits local links on every exported question without modifying the original bank or user text', async () => {
    const original = localBank()
    const json = await serializeStudyBankArchive(original)
    expect(original).toEqual(localBank())
    expect(json).not.toMatch(/private-(root|note|rev|video)/)
    const { studySet } = JSON.parse(json)
    expect(studySet.questions).toEqual(original.questions.map(({ noteSource: _note, sourceVideoId: _video, ...question }) => question))
  })

  it('ignores local links in older archives while preserving public references and authored text', () => {
    const original = localBank()
    const { studySet } = parseStudyBankArchive(JSON.stringify({
      format: BANK_ARCHIVE_FORMAT, version: 1, exportedAt: 1, studySet: original, assets: [],
    }))
    expect(studySet.questions).toHaveLength(2)
    for (const question of studySet.questions) {
      expect(question).not.toHaveProperty('noteSource')
      expect(question).not.toHaveProperty('sourceVideoId')
      const { raw, stem, answer, reference } = original.questions[0]
      expect(question).toMatchObject({ raw, stem, answer, reference })
    }
  })

  it('round-trips questions, GFM tables, knowledge points, and figure assets with fresh IDs', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const originalAsset: StudyAsset = {
      id: 'fig_orig_1',
      studySetId: 'set_orig',
      mimeType: 'image/png',
      width: 320,
      height: 180,
      blob: new Blob([pngBytes], { type: 'image/png' }),
      createdAt: 100,
    }
    const sourceDocAsset: StudyAsset = {
      id: 'src_docx_1',
      studySetId: 'set_orig',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      width: 0,
      height: 0,
      blob: new Blob(['docx-bytes']),
      createdAt: 100,
    }
    const originalSet: StudySet = {
      id: 'set_orig',
      title: '计算机操作系统题库',
      sourceFile: '计算机操作系统.docx',
      sourceAssetId: 'src_docx_1',
      origin: 'questions',
      createdAt: 100,
      updatedAt: 200,
      knowledge: [{
        id: 'k_deadlock',
        title: '死锁预防与银行家算法',
        chapter: '第三章',
        summary: '四个必要条件与安全性检查',
        keyPoints: ['互斥', '请求与保持'],
        terms: ['银行家算法'],
        importance: 3,
        prerequisites: [],
        related: [],
      }],
      questions: [{
        id: 'q1',
        type: 'short',
        stem: '假定在单CPU条件下有下列要执行的作业：\n| 作业 | 运行时间 | 优先级 |\n| --- | --- | --- |\n| 1 | 10 | 2 |',
        options: [],
        answer: '平均周转时间 12.3',
        explanation: '非抢占式优先级调度',
        figureAssetIds: ['fig_orig_1'],
        knowledgeIds: ['k_deadlock'],
        raw: 'raw',
        confidence: 1,
        warnings: [],
        enabled: true,
      }],
    }

    const jsonText = await serializeStudyBankArchive(originalSet, [originalAsset, sourceDocAsset])
    const rawParsed = JSON.parse(jsonText)
    expect(rawParsed.format).toBe(BANK_ARCHIVE_FORMAT)
    expect(rawParsed.assets).toHaveLength(1)
    expect(rawParsed.studySet.sourceAssetId).toBeUndefined()

    const firstImport = parseStudyBankArchive(jsonText, '计算机操作系统题库.frameseek.json')
    const secondImport = parseStudyBankArchive(jsonText, '计算机操作系统题库.frameseek.json')

    expect(firstImport.studySet.id).not.toBe(originalSet.id)
    expect(firstImport.studySet.id).not.toBe(secondImport.studySet.id)
    expect(firstImport.studySet.title).toBe('计算机操作系统题库')
    expect(firstImport.studySet.knowledge).toHaveLength(1)
    expect(firstImport.studySet.questions).toHaveLength(1)
    expect(firstImport.studySet.questions[0].stem).toContain('| 作业 | 运行时间 | 优先级 |')

    expect(firstImport.assets).toHaveLength(1)
    const newAssetId = firstImport.assets[0].id
    expect(newAssetId).not.toBe('fig_orig_1')
    expect(newAssetId).not.toBe(secondImport.assets[0].id)
    expect(firstImport.assets[0].studySetId).toBe(firstImport.studySet.id)
    expect(firstImport.studySet.questions[0].figureAssetIds).toEqual([newAssetId])
    expect(new Uint8Array(await firstImport.assets[0].blob.arrayBuffer())).toEqual(pngBytes)
  })

  it('rejects non-archive JSON, in-progress organization export, and non-image asset payloads', async () => {
    expect(isBankArchiveFileName('os.frameseek.json')).toBe(true)
    expect(sanitizeExportFileName('OS/期末:题库?')).toBe('OS_期末_题库_.frameseek.json')

    expect(() => parseStudyBankArchive('{"hello":"world"}')).toThrow(/不是有效的帧寻题库包/)

    await expect(serializeStudyBankArchive({
      id: 's1',
      title: '整理中',
      sourceFile: 'a.pdf',
      inspectedDocument: true,
      aiOrganization: { status: 'processing', requestId: 'r1' },
      questions: [],
      createdAt: 1,
      updatedAt: 1,
    })).rejects.toThrow(/仍在整理中/)

    const malicious = JSON.stringify({
      format: BANK_ARCHIVE_FORMAT,
      version: 1,
      exportedAt: 1,
      studySet: { title: 't', sourceFile: 't.json', questions: [{ id: 'q1', type: 'short', stem: '题', options: [], answer: '答' }] },
      assets: [{ id: 'a1', mimeType: 'image/png', width: 1, height: 1, dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' }],
    })
    expect(() => parseStudyBankArchive(malicious)).toThrow(/不支持的题库附件类型/)
  })

  it('preserves KnowledgePoint.web checks and sanitizes malformed nested question fields', async () => {
    const { repairQuestionStructure } = await import('../questions/questionTypes')
    const malformedArchive = JSON.stringify({
      format: BANK_ARCHIVE_FORMAT,
      version: 1,
      exportedAt: 1234,
      studySet: {
        title: '边界校验题库',
        sourceFile: 'edge.json',
        knowledge: [{
          id: 'kp_1',
          title: '信号量与PV原语',
          chapter: '第二章',
          summary: '同步与互斥',
          keyPoints: ['原子操作'],
          terms: ['Semaphore'],
          importance: 3,
          prerequisites: [],
          related: [],
          web: {
            verdict: 'consistent',
            note: '与教材定义一致',
            corrections: [],
            citations: [1],
            sources: [{ index: 1, title: 'OS Book', url: 'https://example.com/os', site: 'example.com', date: '2026-01-01' }],
            query: 'PV原语 信号量',
            checkedAt: 9999,
          },
        }],
        questions: [{
          id: 'q_blank',
          type: 'blank',
          stem: '进程的基本特征有 ______ 和 ______。',
          options: 'invalid-options',
          answer: '①动态性 ②并发性',
          blankAnswers: { bad: true },
          knowledgeIds: { bad: true },
          programming: 'not-an-object',
          verification: { status: 'invalid' },
        }],
      },
      assets: [],
    })

    const { studySet } = parseStudyBankArchive(malformedArchive, 'edge.frameseek.json')
    expect(studySet.knowledge?.[0].web).toEqual({
      verdict: 'consistent',
      note: '与教材定义一致',
      corrections: [],
      citations: [1],
      sources: [{ index: 1, title: 'OS Book', url: 'https://example.com/os', site: 'example.com', date: '2026-01-01' }],
      query: 'PV原语 信号量',
      checkedAt: 9999,
    })
    const q = studySet.questions[0]
    expect(Array.isArray(q.blankAnswers)).toBe(true)
    expect(q.knowledgeIds).toBeUndefined()
    expect(q.programming).toBeUndefined()
    expect(q.verification).toBeUndefined()
    expect(() => repairQuestionStructure(q)).not.toThrow()
  })

  it('round-trips bankVersion, revisionHistory, archivedQuestions, and remaps historical figure assets', async () => {
    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
    const versionedSet = {
      id: 'set_v2',
      bankVersion: 2,
      lastRevisionSummary: '已修订第 1 题',
      title: '版本化题库',
      sourceFile: 'v2.docx',
      questions: [
        { id: 'q_new', type: 'short' as const, stem: '新题', options: [], answer: '新答案', derivedFrom: 'q_old', contentVersion: 1, raw: '新题', confidence: 1, warnings: [], enabled: true },
      ],
      archivedQuestions: [
        { id: 'q_old', type: 'short' as const, stem: '旧题', options: [], answer: '旧答案', archived: true, enabled: false, figureAssetIds: ['fig_old'], sourceVideoId: 'private-video-1', noteSource: { rootId: 'private-root', documentId: 'doc-1', revision: 'r1', ranges: [[0, 4]] as [number, number][] }, raw: '旧题', confidence: 1, warnings: [] },
      ],
      revisionHistory: [
        {
          version: 1,
          updatedAt: 100,
          title: '版本化题库 v1',
          questions: [
            { id: 'q_old', type: 'short' as const, stem: '旧题', options: [], answer: '旧答案', figureAssetIds: ['fig_old'], sourceVideoId: 'private-video-1', noteSource: { rootId: 'private-root', documentId: 'doc-1', revision: 'r1', ranges: [[0, 4]] as [number, number][] }, raw: '旧题', confidence: 1, warnings: [], enabled: true },
          ],
        },
      ],
      createdAt: 100,
      updatedAt: 200,
    }
    const json = await serializeStudyBankArchive(versionedSet, [
      { id: 'fig_old', studySetId: 'set_v2', mimeType: 'image/png', width: 80, height: 60, blob: pngBlob, createdAt: 100 },
    ])
    expect(json).not.toContain('private-root')
    expect(json).not.toContain('private-video-1')
    const { studySet, assets } = parseStudyBankArchive(json, 'v2.frameseek.json')
    expect(studySet.bankVersion).toBe(2)
    expect(studySet.lastRevisionSummary).toBe('已修订第 1 题')
    expect(studySet.questions[0].derivedFrom).toBe('q_old')
    expect(studySet.archivedQuestions).toHaveLength(1)
    expect(studySet.archivedQuestions?.[0].archived).toBe(true)
    expect(studySet.archivedQuestions?.[0].enabled).toBe(false)
    expect(studySet.revisionHistory).toHaveLength(1)
    expect(studySet.revisionHistory?.[0].version).toBe(1)
    expect(assets).toHaveLength(1)
    expect(studySet.revisionHistory?.[0].questions[0].figureAssetIds).toEqual([assets[0].id])
    expect(studySet.archivedQuestions?.[0].figureAssetIds).toEqual([assets[0].id])
  })
})
