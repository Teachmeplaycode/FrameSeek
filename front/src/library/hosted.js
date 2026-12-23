import { apiUrl } from '../api/client'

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
  const methods = ['listRoots', 'pickRoots', 'forgetRoot', 'list', 'read', 'readById', 'save',
    'history', 'create', 'move', 'copy', 'trash', 'search', 'importFile', 'readAsset']
  return {
    hosted: true, scope: member.studyScope,
    ...Object.fromEntries(methods.map(method => [method, (...args) => post(method, args)])),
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
