import { afterEach, expect, it, vi } from 'vitest'
import { xhrOver } from '../../testing/xhrOver'

const upload = '/course/api/study/recall/api/ocr/import'
const guest = { public: true, study_scope: 'visitor', user: null }
const member = { public: true, study_scope: 'member-1', user: {} }

async function openStudy(health: object) {
  window.history.replaceState(null, '', '/course/study/')
  const requests = vi.fn().mockResolvedValueOnce(Response.json(health))
  vi.stubGlobal('fetch', requests)
  vi.stubGlobal('XMLHttpRequest', xhrOver(requests))
  const { verifyStudyIdentity } = await import('../studyIdentity')
  expect(await verifyStudyIdentity()).toBe(true)
  requests.mockClear()
  return { requests, verifyStudyIdentity, ...await import('./fileImporter') }
}

afterEach(() => {
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('keeps text in the browser and blocks guest PDF, image and polling requests', async () => {
  const { requests, importStudyFile, fetchOcrUpdate } = await openStudy(guest)
  await expect(importStudyFile(new File(['笔记正文'], '笔记.md'))).resolves.toMatchObject({ text: '笔记正文' })
  for (const fileName of ['quiz.pdf', 'scan.png']) {
    await expect(importStudyFile(new File(['sample'], fileName))).rejects.toThrow('登录')
  }
  await expect(fetchOcrUpdate('job', 0)).rejects.toThrow('登录')
  expect(requests).not.toHaveBeenCalled()
})

it('sends scoped multipart uploads and polling without overriding the browser boundary', async () => {
  const { requests, importStudyFile, fetchOcrUpdate } = await openStudy(member)
  const result = { title: 'quiz', sourceFile: 'quiz.pdf', text: '1. Test', ocr: { status: 'complete' } }
  requests.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result))
  const file = new File(['sample'], 'quiz.pdf')
  const { signal } = new AbortController()
  await expect(importStudyFile(file, undefined, signal)).resolves.toEqual(result)
  expect(requests).toHaveBeenCalledWith(upload, expect.objectContaining({ method: 'POST' }))
  expect(requests.mock.calls[0][1].body.get('file')).toBe(file)
  await fetchOcrUpdate('job', 1, signal)
  expect(requests).toHaveBeenCalledWith('/course/api/study/recall/api/ocr/jobs/job?afterPage=1',
    expect.objectContaining({ signal }))
  for (const [, init] of requests.mock.calls) {
    expect(init.headers.get('X-Study-Scope')).toBe(member.study_scope)
    expect(init.headers.has('Content-Type')).toBe(false)
  }
})

it('knows a file by its first bytes when a picker left out the end of its name', async () => {
  const { requests, importStudyFile } = await openStudy(member)
  requests.mockImplementation(async () => Response.json({ text: '' }))
  const bytes = { 'image:1024': [0xff, 0xd8, 0xff, 0xe0], 截图: [0x89, 0x50, 0x4e, 0x47], 期末卷: [0x25, 0x50, 0x44, 0x46] }
  for (const [name, start] of Object.entries(bytes)) await importStudyFile(new File([new Uint8Array(start)], name))
  expect(requests.mock.calls.map(([, init]) => init.body.get('file').name)).toEqual(['image:1024.jpg', '截图.png', '期末卷.pdf'])
  await expect(importStudyFile(new File(['笔记正文'], '笔记', { type: 'text/plain' }))).resolves.toMatchObject({ title: '笔记', text: '笔记正文' })
})

it('says what to do with a file that cannot be opened, before anything is sent', async () => {
  const { requests, importStudyFile } = await openStudy(member)
  const said = (name: string) => importStudyFile(new File(['?'], name)).then(() => '', (error: Error) => error.message)
  expect(await said('IMG_0412.HEIC')).toContain('另存为 JPG')
  expect(await said('期末卷.wps')).toBe('.wps 文件打不开。请另存为 Word、PDF、TXT 或图片再传。')
  expect(await said('未命名')).toBe('这个文件打不开。请另存为 Word、PDF、TXT 或图片再传。')
  expect(await said('第三讲.pptx')).toContain('导出为 PDF')
  expect(requests).not.toHaveBeenCalled()
})

it('prevents oversized public uploads and ignores results from an expired session', async () => {
  const { requests, importStudyFile, verifyStudyIdentity } = await openStudy(member)
  await expect(importStudyFile(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'scan.pdf'))).rejects.toThrow('一份最多 20 MB')
  expect(requests).not.toHaveBeenCalled()
  requests.mockImplementationOnce(async () => {
    expect(await verifyStudyIdentity()).toBe(false)
    return Response.json({ text: 'former account' })
  }).mockResolvedValueOnce(Response.json(guest))
  await expect(importStudyFile(new File(['image'], 'scan.png'))).rejects.toThrow('切换')
})

it('preserves the local upload path without requiring an account or a public file cap', async () => {
  const { requests, importStudyFile } = await openStudy({ public: false })
  requests.mockResolvedValueOnce(Response.json({ text: '' }))
  await importStudyFile(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.png'))
  expect(requests).toHaveBeenCalledWith(upload, expect.objectContaining({ method: 'POST' }))
  expect(requests.mock.calls[0][1].headers.has('X-Study-Scope')).toBe(false)
})

it('recognizes stale-deploy dynamic module load errors across Safari and Chromium', async () => {
  const { isDynamicModuleLoadError } = await import('./fileImporter')
  const { formatModuleLoadError, formatStudyModuleError, MODULE_LOAD_ERROR_MESSAGE, STUDY_RELOAD_MESSAGE } = await import('../moduleLoadError')
  expect(isDynamicModuleLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
  expect(isDynamicModuleLoadError(new TypeError('Failed to fetch dynamically imported module: https://linyi.work/ZhenXun/study/assets/docxText.js'))).toBe(true)
  expect(isDynamicModuleLoadError(new Error('Unable to preload CSS for ./assets/foo.css'))).toBe(true)
  expect(isDynamicModuleLoadError(new Error('Invalid zip archive'))).toBe(false)
  expect(formatModuleLoadError(new TypeError('Importing a module script failed.'), '导入失败')).toBe(MODULE_LOAD_ERROR_MESSAGE)
  expect(formatModuleLoadError(new Error('文件损坏'), '导入失败')).toBe('文件损坏')
  // Never the browser's own English: its network, its database, its storage.
  expect(formatModuleLoadError(new TypeError('Load failed'), '导入失败')).toBe('网络中断了，请检查网络后重试。')
  expect(formatModuleLoadError(new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError'), '导入失败')).toBe('导入失败')
  expect(formatModuleLoadError(new DOMException('The quota has been exceeded.', 'QuotaExceededError'), '导入失败')).toContain('存储空间满了')
  expect(formatStudyModuleError(new TypeError('Importing a module script failed.'), '判题服务暂时不可用')).toBe(STUDY_RELOAD_MESSAGE)
  expect(formatStudyModuleError(new Error('模型超时'), '判题服务暂时不可用')).toBe('模型超时')
})
