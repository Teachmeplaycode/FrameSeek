import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { h } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { xhrOver } from '../../testing/xhrOver'
import * as db from '../db/indexedDb'
import { useReviewStore } from '../../stores/review'
import type { ImportedText, StudyAsset, StudySet } from '../../types'
import { useBankOrganization } from './bankOrganization'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const asset = (id: string) => ({ id, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', width: 100, height: 100 })
const source: ImportedText = {
  title: '扫描件', sourceFile: '扫描件.pdf', text: '',
  importWarnings: ['请核对扫描页'], figureAssets: [asset('solution')], unassignedFigureAssetIds: ['solution'],
  ocr: { mode: 'auto', sourceKind: 'pdf', status: 'complete',
    pages: [{ pageNumber: 1, assetId: 'p1', engine: 'failed', width: 100, height: 100, lines: [] }],
    assets: [asset('p1')] },
}

async function runJob(result: Record<string, unknown>, name = '扫描件.pdf', imported = source) {
  const store = useReviewStore(createPinia())
  const bank: StudySet = { id: 'bank', sourceAssetId: 'source', sourceFile: name, title: '扫描件',
    questions: [], createdAt: 1, updatedAt: 1, origin: 'questions', inspectedDocument: true,
    aiOrganization: { status: 'processing', requestId: 'request', jobId: 'scan' } }
  store.recentSets = [structuredClone(bank)]
  store.currentSet = structuredClone(bank)
  const assets: StudyAsset[] = [{ ...asset('source'), studySetId: 'bank', mimeType: 'application/pdf',
    blob: new Blob(['scan']), createdAt: 1 }]
  vi.spyOn(db, 'getStoredStudySet').mockImplementation(async () => structuredClone(bank))
  vi.spyOn(db, 'listStudyAssets').mockResolvedValue(assets)
  vi.spyOn(db, 'updateOrganizingStudySet').mockImplementation(async (id, request, update, extra) => {
    if (bank.id !== id || bank.aiOrganization?.requestId !== request) return
    update(bank)
    assets.push(...(extra ?? []))
    return structuredClone(bank)
  })
  vi.spyOn(store, 'loadAssetUrls').mockResolvedValue(undefined)
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    id: 'scan', status: 'failed', errorKind: 'model_output', canResume: true, error: '这个 PDF 没有可读取的文字层', ...result,
  })).mockResolvedValueOnce(Response.json(imported))
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('XMLHttpRequest', xhrOver(fetch))
  const wrapper = mount({ setup() { useBankOrganization(store); return () => h('div') } })
  try {
    await vi.waitFor(() => expect(['complete', 'failed']).toContain(store.currentSet?.aiOrganization?.status))
    return { fetch, assets, bank, current: store.currentSet! }
  } finally {
    wrapper.unmount()
  }
}

it.each(['这个 PDF 没有可读取的文字层', '本地模型只能读取文字资料，扫描件请改用云端 API', '没有识别到题目'])(
  'keeps the original bank and its reviewable images after %s', async error => {
    const { fetch, assets, bank, current } = await runJob({ error })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][0]).toContain('/api/ocr/import')
    expect(assets.map(a => a.id)).toEqual(['source', 'p1', 'solution'])
    for (const saved of [bank, current]) {
      expect(saved).toMatchObject({ id: 'bank', sourceAssetId: 'source',
        aiOrganization: { status: 'complete', warning: expect.stringContaining('OCR') },
        importWarnings: expect.arrayContaining(['请核对扫描页']),
        questions: [{ ocrReviewState: 'needs_review', visual: { assetId: 'p1' } }],
        ocr: { enabled: true, pages: [{ assetId: 'p1' }] } })
      expect(saved.ocr).not.toHaveProperty('assets')
    }
    expect(bank.unassignedFigureAssetIds).toEqual(['solution'])
  })

it.each([
  [{ status: 'cancelled' }, 'x.pdf'], [{ errorKind: 'cancelled' }, 'x.pdf'], [{ errorKind: 'quota' }, 'x.pdf'],
  [{ error: '没有识别到题目，额度耗尽' }, 'x.pdf'], [{ error: '没有识别到题目，HTTP 429' }, 'x.pdf'],
  [{ errorKind: 'timeout' }, 'x.pdf'], [{ incompleteBatches: [1] }, 'x.pdf'], [{ error: '服务暂时不可用' }, 'x.pdf'],
  [{}, 'x.docx'],
] as const)('preserves cancellation, quota, partial progress and non-PDF errors (%j, %s)', async (result, name) => {
  const { fetch, assets, bank } = await runJob(result, name)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(assets.map(a => a.id)).toEqual(['source'])
  expect(bank.aiOrganization?.status).toBe('failed')
})

it('reports a missing OCR page without completing the bank', async () => {
  const { assets, bank } = await runJob({}, 'x.pdf', { ...source, ocr: { ...source.ocr!, assets: [] } })
  expect(bank.aiOrganization?.status).toBe('failed')
  expect(bank.aiOrganization?.error).toMatch(/原页图像|OCR/)
  expect(assets.map(a => a.id)).toEqual(['source'])
})
