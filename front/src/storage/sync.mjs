const SIZE = 32 * 1024 ** 2
const allowed = /(?:\.frameseek\.json|\.md|\.pdf|\.zip|\.png|\.webp|\.jpe?g)$/i

export function checkFile(name, size) {
  if (!name || !allowed.test(name) || name.length > 180 || /[\\/:*?"<>|\x00-\x1f]/.test(name)) {
    throw new Error('请选择题库包、Markdown、图文笔记 ZIP、PDF 或图片。')
  }
  if (!size || size > SIZE) throw new Error('文件不能为空或超过 32 MiB。')
}

export async function sha256(blob) {
  if (!globalThis.crypto?.subtle) throw new Error('当前连接无法校验文件，请使用 HTTPS 或本机服务。')
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('')
}

export function storageClient(url, scope, signal) {
  async function post(method, payload = {}) {
    const result = await fetch(url('/api/storage/' + method), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json', ...(scope && { 'X-Study-Scope': scope }) },
      body: JSON.stringify(payload),
    })
    if (!result.ok) {
      const data = await result.json().catch(() => null)
      throw new Error(typeof data?.detail === 'string' ? data.detail : '备份服务不可用，请重新登录或稍后重试。')
    }
    return method === 'download' ? result : result.json()
  }
  return {
    status: () => post('status'),
    list: () => post('list'),
    remove: id => post('remove', { id }),
    share: (id, expires) => post('share', { id, mode: 'obs', expires }),
    async upload(file, mode) {
      checkFile(file.name, file.size)
      const digest = await sha256(file)
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result.split(',')[1])
        reader.onerror = () => reject(new Error('无法读取文件。'))
        reader.readAsDataURL(file)
      })
      const result = await post('upload', { name: file.name, base64, mode })
      if (result.item?.sha256 !== digest) throw new Error('未能核对备份校验值，请保留原文件。')
      return result
    },
    async download({ id, mode, token, sha256: expected, name, size }) {
      const response = await post('download', token ? { token } : { id, mode })
      const blob = await response.blob()
      const filename = decodeURIComponent(response.headers.get('X-File-Name') || '') || name
      checkFile(filename, blob.size)
      const checksum = response.headers.get('X-Content-Sha256')
      if ((name && filename !== name) || (size && size !== blob.size) || (expected && expected !== checksum) ||
          checksum !== await sha256(blob)) throw new Error('文件与备份不一致，已停止导入。')
      return { file: new File([blob], filename, { type: 'application/octet-stream' }),
        mode: response.headers.get('X-Storage-Mode') }
    },
  }
}
