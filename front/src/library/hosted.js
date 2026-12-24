import { apiUrl } from '../api/client'

const LIBRARY_METHODS = ['listRoots', 'pickRoots', 'forgetRoot', 'list', 'read', 'readById', 'save',
  'history', 'create', 'move', 'copy', 'trash', 'search', 'importFile', 'readAsset']

// The browser never sends an owner ID. A tab keeps its original account scope
// so that an outstanding operation cannot be applied after a sign-in change.
export function hostedLibrary(member, onAccountChange) {
  if (!member?.libraryEnabled || !member.user || member.user.plan === 'guest' || !member.studyScope) return null
  let expired = false
  const post = async (method, args) => {
    if (expired) throw new Error('账号已切换，请刷新页面。')
    const response = await fetch(apiUrl('/api/library/' + method), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Study-Scope': member.studyScope },
      body: JSON.stringify({ args }),
    })
    const body = await response.json().catch(() => null)
    if (response.status === 401 || /^ACCOUNT_CHANGED\b/.test(body?.detail)) {
      expired = true
      onAccountChange()
    }
    if (expired || !response.ok || body == null) throw new Error(body?.detail || '笔记服务暂不可用，请稍后重试。')
    return body
  }
  return {
    hosted: true, scope: member.studyScope,
    ...Object.fromEntries(LIBRARY_METHODS.map(method => [method, (...args) => post(method, args)])),
  }
}

// Local localhost browser library adapter (mirrors Electron desktop library without exposing multi-tenant routes).
export function localBrowserLibrary() {
  const post = async (method, args) => {
    const response = await fetch(apiUrl('/api/local-library/' + method), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args }),
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || body == null) throw new Error(body?.detail || '本地笔记服务暂不可用，请稍后重试。')
    return body
  }
  return {
    hosted: true, local: true, scope: 'local',
    ...Object.fromEntries(LIBRARY_METHODS.map(method => [method, (...args) => post(method, args)])),
  }
}

function safeNoteFilename(title) {
  return String(title || '视频笔记')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || '视频笔记'
}

async function ensureDirectory(library, rootId, dirPath) {
  const parts = String(dirPath || '').split('/').filter(Boolean)
  let current = ''
  for (const part of parts) {
    current = current ? `${current}/${part}` : part
    try {
      await library.create(rootId, current, 'directory')
    } catch (err) {
      if (!/EXISTS|已存在/i.test(String(err?.message || ''))) throw err
    }
  }
}

export async function saveVideoNoteToLibrary(library, jobId, options = {}) {
  if (!library) throw new Error('本地笔记库暂不可用，请先启用本地笔记目录。')
  const response = await fetch(apiUrl(`/api/link-jobs/${encodeURIComponent(jobId)}/notes/bundle`), {
    cache: 'no-store', credentials: 'same-origin',
  })
  const bundle = await response.json().catch(() => null)
  if (!response.ok || !bundle?.markdown) {
    throw new Error(bundle?.detail || '无法读取当前笔记内容，请确认笔记已生成。')
  }
  let rootId = options.rootId || ''
  if (!rootId) {
    let roots = await library.listRoots()
    if (!roots?.length) {
      roots = library.hosted
        ? await library.pickRoots('我的笔记')
        : await library.pickRoots()
    }
    rootId = roots?.[0]?.id || ''
  }
  if (!rootId) throw new Error('请先选择或新建一个笔记目录。')

  const folder = String(options.folder || '')
    .split('/')
    .map(s => s.replace(/[\\:*?"<>|\x00-\x1f]+/g, ' ').trim())
    .filter(s => s && s !== '.' && s !== '..')
    .join('/')
  if (folder) await ensureDirectory(library, rootId, folder)

  const rawName = String(options.filename || bundle.title || '视频笔记').replace(/\.md$/i, '')
  const baseName = safeNoteFilename(rawName)
  const slug = `${baseName.slice(0, 32)}-${String(jobId).slice(0, 6)}`
  const relImageDir = `images/${slug}`
  const fullImageDir = folder ? `${folder}/${relImageDir}` : relImageDir

  let markdown = bundle.markdown
  if (Array.isArray(bundle.assets) && bundle.assets.length) {
    await ensureDirectory(library, rootId, fullImageDir)
    for (const asset of bundle.assets) {
      if (!asset?.name || !asset?.base64) continue
      const targetAsset = `${fullImageDir}/${asset.name}`
      try {
        await library.importFile(rootId, targetAsset, asset.base64)
      } catch (err) {
        if (!/EXISTS|已存在/i.test(String(err?.message || ''))) throw err
      }
      markdown = markdown.replaceAll(`(images/${asset.name})`, `(${relImageDir}/${asset.name})`)
    }
  }

  let targetPath = folder ? `${folder}/${baseName}.md` : `${baseName}.md`
  let created = false
  for (let n = 0; n < 20; n++) {
    const file = n === 0 ? `${baseName}.md` : `${baseName} (${n + 1}).md`
    const candidate = folder ? `${folder}/${file}` : file
    try {
      await library.create(rootId, candidate, 'file')
      targetPath = candidate
      created = true
      break
    } catch (err) {
      if (!/EXISTS|已存在/i.test(String(err?.message || ''))) throw err
    }
  }
  if (!created) throw new Error('未能创建新笔记文件，请稍后重试。')
  const initial = await library.read(rootId, targetPath)
  const saved = await library.save(rootId, targetPath, markdown, initial.revision)
  return {
    rootId,
    path: targetPath,
    title: bundle.title,
    documentId: saved?.documentId || initial.documentId,
    revision: saved?.revision || initial.revision,
  }
}

export function encodeFile(file) {
  if (file.size > 8 * 1024 * 1024) throw new Error('附件不能超过 8 MiB。')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(new Error('无法读取文件。'))
    reader.readAsDataURL(file)
  })
}

export async function exportFile(api, root, path) {
  const { base64 } = await api.readAsset(root, path)
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  link.download = path.split('/').pop()
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
