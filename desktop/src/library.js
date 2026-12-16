'use strict'

// Only the main process holds real paths. The renderer receives opaque root IDs
// and portable, slash-separated paths relative to the selected directories.
const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')

const { createHistory } = require('./library-history')
const { assetSignature } = require('./library-assets')

const MAX_TEXT = 4 * 1024 * 1024
const MAX_ASSET = 16 * 1024 * 1024
const names = new Intl.Collator('zh-CN', { numeric: true })
const TEXT = /\.(?:md|mdx|markdown|txt|rst|org|csv|tsv|json|jsonc|yaml|yml|toml|xml|svg|canvas|tex|py|js|mjs|cjs|ts|jsx|tsx|vue|html?|css|scss|java|kt|go|rs|rb|c|h|cpp|hpp|cc|cs|swift|sql|sh|r)$/i

class LibraryError extends Error {}
function check(valid, message = 'INVALID_PATH 文件路径无效') {
  if (!valid) throw new LibraryError(message)
}

function validSegment(part) {
  return part && !part.startsWith('.') && !/[. ]$|[<>:"\\|?*\x00-\x1f]/.test(part)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
}

function entry(relative, directory) {
  return { name: path.posix.basename(relative), path: relative, kind: directory ? 'directory' : 'file',
    editable: !directory && TEXT.test(relative) }
}

function identity(stat) {
  // A rename (including an ancestor rename) keeps this key. Birth time
  // distinguishes a recycled inode from a previously registered document.
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

function sameOpenFile(stat, actual, platform = process.platform) {
  // Electron 35 uses libuv 1.49.2. Windows path stats may expose a 64-bit
  // serial (or zero with the old SDK fallback), while fstat uses a DWORD.
  // Never shorten stored identities or compare two paths using this rule.
  const compatible = platform === 'win32' && actual.dev === BigInt.asUintN(32, actual.dev)
    && (stat.dev === 0n || BigInt.asUintN(32, stat.dev) === actual.dev)
  return (stat.dev === actual.dev || compatible) && stat.ino === actual.ino
    && stat.birthtimeNs === actual.birthtimeNs && stat.mtimeNs === actual.mtimeNs
    && stat.size === actual.size && actual.nlink === 1n && actual.isFile()
}

async function locate(root, relative, { allowRoot = false, create = false } = {}) {
  check(typeof relative === 'string' && (relative || allowRoot))
  const parts = relative ? relative.split('/') : []
  check(parts.every(validSegment))
  let file = root.directory
  const offline = 'OFFLINE 目录已断开或被替换，请重新连接'
  let stat = await fs.lstat(file, { bigint: true }).catch(() => null)
  check(stat?.isDirectory() && identity(stat) === root.key && await fs.realpath(file) === file, offline)

  for (const [index, part] of parts.entries()) {
    check(stat.isDirectory())
    file = path.join(file, part)
    stat = await fs.lstat(file, { bigint: true, throwIfNoEntry: false }).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat) {
      check(create && index === parts.length - 1, 'MISSING 文件或目录不存在')
      return { file }
    }
    // Reject symlinks and junctions at every level, as well as hard-linked
    // files, devices and named pipes. Never interpret a link as a new grant.
    check(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n), 'UNSAFE 不能访问链接或特殊文件')
  }
  check(!create, 'EXISTS 同名文件或目录已存在')
  return { file, stat }
}

function revision(id, bytes) {
  return createHash('sha256').update(id).update(bytes).digest('hex')
}

async function snapshot(root, relative, asset = false) {
  const { file, stat } = await locate(root, relative)
  const signature = asset && assetSignature(relative)
  if (asset) {
    check(stat.isFile() && signature, 'FORMAT 不支持预览此附件')
    check(stat.size <= MAX_ASSET, 'TOO_LARGE 附件超过 16 MiB')
  } else {
    check(stat.isFile() && TEXT.test(relative), 'FORMAT 仅支持编辑文本文件')
    check(stat.size <= MAX_TEXT, 'TOO_LARGE 文本超过 4 MiB')
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  const handle = await fs.open(file, flags)
  const conflict = 'CONFLICT 文件已变更，请刷新'
  try {
    const actual = await handle.stat({ bigint: true })
    check(sameOpenFile(stat, actual), conflict)
    const bytes = Buffer.alloc(Number(stat.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      check(bytesRead > 0, conflict)
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    // A file or any ancestor could have been replaced during a long read.
    const current = await locate(root, relative)
    check(sameOpenFile(stat, after) && identity(stat) === identity(current.stat)
      && sameOpenFile(current.stat, after), conflict)
    if (stat.dev !== actual.dev) {
      // Compare full identities within each Windows API, including a
      // second handle while the first is open.
      const second = await fs.open(current.file, flags)
      try {
        const verified = await second.stat({ bigint: true })
        check(identity(actual) === identity(verified) && sameOpenFile(stat, verified), conflict)
      } finally {
        await second.close()
      }
    }
    if (asset) {
      const [mime, matches] = signature
      check(matches(bytes, bytes.toString('latin1', 0, 256)), 'FORMAT 附件格式有误或不支持安全预览')
      const key = identity(stat)
      const assetId = root.assetIds?.[root.documents[key]] || revision(root.id, key)
      return { mime, base64: bytes.toString('base64'), assetId, path: relative, revision: revision(assetId, bytes) }
    }
    check(!bytes.includes(0), 'FORMAT 文件不是可编辑文本')
    return { file, stat, bytes, key: identity(stat) }
  } finally {
    await handle.close()
  }
}

function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new LibraryError('FORMAT 文件不是 UTF-8 文本')
  }
}

function describe(root, relative, bytes, documentId) {
  return { rootId: root.id, path: relative, documentId, text: decodeText(bytes), revision: revision(documentId, bytes) }
}

function excerpt(text, offset, term) {
  if (offset < 0) return text.slice(0, 140).trim()
  let end = offset + term.length
  // Keep the heading and optional label together when searching for a backlink.
  if (term.startsWith('[[')) {
    const close = text.slice(offset, offset + 1024).indexOf(']]')
    if (close >= 0) end = Math.max(end, offset + close + 2)
  }
  return text.slice(Math.max(0, offset - 48), end + 88).trim()
}

// A local, on-demand scan. Do not register every file as an opened document
// or persist a copy of text in the desktop configuration. Bound the walk even
// when the user selected a repository or mounted a large filesystem.
async function searchRoots(roots, term) {
  const results = []
  const directories = roots.map(root => ({ root, relative: '' }))
  let entries = 0, documents = 0, bytesLeft = 64 * 1024 * 1024
  for (const { root, relative } of directories) {
    try {
      const { file, stat } = await locate(root, relative, { allowRoot: true })
      if (!stat.isDirectory()) continue
      const directory = await fs.opendir(file)
      for await (const item of directory) {
        if (++entries > 10000) return results
        if (!validSegment(item.name)) continue
        const name = path.posix.join(relative, item.name)
        if (item.isDirectory()) {
          directories.push({ root, relative: name })
          continue
        }
        if (!item.isFile() || !TEXT.test(item.name)) continue
        if (++documents > 2000 || bytesLeft <= 0) return results
        try {
          const { key, bytes } = await snapshot(root, name)
          bytesLeft -= bytes.length
          const text = decodeText(bytes)
          const offset = text.toLowerCase().indexOf(term)
          if (offset === -1 && !name.toLowerCase().includes(term)) continue
          const documentId = root.documents[key]
          results.push({ rootId: root.id, rootName: path.basename(root.directory) || '磁盘根目录',
            path: name, ...(documentId ? { documentId } : {}), excerpt: excerpt(text, offset, term) })
          if (results.length === 100) return results
        } catch (error) {
          // A malformed, oversized or concurrently moved document is not a hit.
          if (!(error instanceof LibraryError) && !error.code) throw error
        }
      }
    } catch (error) {
      // Keep other grants searchable even when a drive has been disconnected.
      if (!(error instanceof LibraryError) && !error.code) throw error
    }
  }
  return results
}

// Save to a sibling so a failed write leaves the original intact. Run the
// revision check after flushing, immediately before committing the replacement.
async function replace(file, bytes, mode, beforeRename) {
  const temp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp')
  const handle = await fs.open(temp, 'wx', mode)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await beforeRename()
    await fs.rename(temp, file)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

function createLibrary({ historyDir, readRoots, storeRoots, pickDirectories, confirmTrash, trashItem, revealItem }) {
  const history = createHistory(historyDir)

  async function current(id, documentId) {
    const root = rootFor(id)
    const missing = 'MISSING 笔记已移动或失效，请先在文件夹中重新打开'
    check(typeof documentId === 'string' && Object.hasOwn(root.paths || {}, documentId), missing)
    const relative = root.paths[documentId]
    const { key, bytes, stat } = await snapshot(root, relative)
    check(root.documents[key] === documentId, missing)
    return { root, relative, bytes, stat, version: revision(documentId, bytes) }
  }

  function roots() {
    return readRoots() || []
  }

  function rootFor(id) {
    const root = roots().find(r => r.id === id)
    check(root, 'UNKNOWN_ROOT 此目录未授权或已移除')
    return root
  }

  function listRoots() {
    return roots().map(({ id, directory }) => ({ id, name: path.basename(directory) || '磁盘根目录' }))
  }

  function store(root) {
    storeRoots(roots().map(r => r.id === root.id ? root : r))
  }

  const api = {
    listRoots,

    async pickRoots() {
      const next = roots()
      for (const selected of await pickDirectories()) {
        const directory = await fs.realpath(selected)
        const stat = await fs.stat(directory, { bigint: true })
        check(stat.isDirectory())
        const key = identity(stat)
        const existing = next.find(r => r.key === key)
        if (existing) {
          // Picking an externally renamed folder reconnects its existing entry.
          existing.directory = directory
          continue
        }
        next.push({ id: randomUUID(), directory, key, documents: {} })
      }
      storeRoots(next)
      return listRoots()
    },

    async forgetRoot(id) {
      rootFor(id)
      await history.clear(id)
      storeRoots(roots().filter(r => r.id !== id))
      return listRoots()
    },

    async list(id, relative = '') {
      const { file, stat } = await locate(rootFor(id), relative, { allowRoot: true })
      check(stat.isDirectory())
      const entries = await fs.readdir(file, { withFileTypes: true })
      return entries.filter(e => validSegment(e.name) && (e.isDirectory() || e.isFile()))
        .map(e => entry(path.posix.join(relative, e.name), e.isDirectory()))
        .sort((a, b) => a.kind.localeCompare(b.kind) || names.compare(a.name, b.name))
    },

    async readAsset(id, relative) {
      return snapshot(rootFor(id), relative, true)
    },

    async search(query) {
      check(typeof query === 'string' && query.length <= 256, 'INVALID_QUERY 搜索词不能超过 256 个字符')
      const term = query.trim().toLowerCase()
      return term ? searchRoots(roots(), term) : []
    },

    async read(id, relative) {
      const root = rootFor(id)
      const { key, bytes } = await snapshot(root, relative)
      const documentId = root.documents[key] || randomUUID()
      const result = describe(root, relative, bytes, documentId)
      if (root.paths?.[documentId] !== relative) {
        root.documents[key] = documentId
        root.paths ??= {}
        root.paths[documentId] = relative
        store(root)
      }
      return result
    },

    async readById(id, documentId, requested) {
      const { root, relative, version, bytes } = await current(id, documentId)
      if (requested == null || requested === version) return describe(root, relative, bytes, documentId)
      const old = await history.read(id, documentId, requested)
      check(old && revision(documentId, old) === requested, 'MISSING 找不到对应版本')
      return describe(root, relative, old, documentId)
    },

    async activateDraft(id, documentId, expected) {
      const { relative, version } = await current(id, documentId)
      check(expected === version, 'CONFLICT 笔记已变化，请重新打开')
      return { rootId: id, path: relative, revision: version }
    },

    async history(id, documentId) {
      const { version, stat, bytes } = await current(id, documentId)
      const versions = await history.list(id, documentId)
      return [{ revision: version, updatedAt: Number(stat.mtimeMs), size: bytes.length },
        ...versions.filter(item => item.revision !== version)]
    },

    async checkpoint(id, documentId, expected) {
      const { version, bytes } = await current(id, documentId)
      check(expected === version, 'CONFLICT 出题资料已更新，请重新选择')
      await history.remember(id, documentId, version, bytes)
    },

    async importFile(id, relative, encoded) {
      const { file } = await locate(rootFor(id), relative, { create: true })
      const signature = assetSignature(relative)
      check(signature && ['image/png', 'image/jpeg'].includes(signature[0]) &&
        typeof encoded === 'string' && encoded.length <= 12 * 1024 * 1024, 'FORMAT 仅支持 PNG 或 JPEG 关键帧')
      const bytes = Buffer.from(encoded, 'base64')
      check(bytes.length <= 8 * 1024 * 1024 && bytes.toString('base64') === encoded &&
        signature[1](bytes, bytes.toString('latin1', 0, 256)), 'FORMAT 关键帧格式或大小不正确')
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
      return entry(relative, false)
    },

    async save(id, relative, text, expected) {
      check(typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= MAX_TEXT,
        'FORMAT 请使用 4 MiB 以内的文本')
      const root = rootFor(id)
      const { file, key, stat, bytes } = await snapshot(root, relative)
      const documentId = root.documents[key]
      const conflict = 'CONFLICT 文件已在其他地方修改，请保留草稿后重新打开'
      check(documentId && expected === revision(documentId, bytes), conflict)
      const prev = describe(root, relative, bytes, documentId)
      if (prev.text === text) return prev
      // Textareas normalize CRLF on Windows. Preserve both line endings and UTF-8 BOM.
      if (prev.text.includes('\r\n') && !/(^|[^\r])\n/.test(prev.text)) text = text.replace(/\r?\n/g, '\r\n')
      const next = Buffer.from((bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])) ? '\ufeff' : '') + text)
      check(next.length <= MAX_TEXT, 'TOO_LARGE 文本超过 4 MiB')
      await fs.access(file, constants.W_OK)
      await history.remember(id, documentId, expected, bytes)
      await replace(file, next, Number(stat.mode & 0o777n), async () => {
        const current = await snapshot(root, relative)
        check(current.key === key && current.bytes.equals(bytes), conflict)
      })
      // Atomic text saves create a new inode. Keep a saved SVG's asset
      // identity while unrelated same-name replacements still get a new ID.
      if (assetSignature(relative)) {
        root.assetIds ??= {}
        root.assetIds[documentId] ??= revision(root.id, key)
      }
      delete root.documents[key]
      root.documents[identity(await fs.lstat(file, { bigint: true }))] = documentId
      store(root)
      return describe(root, relative, next, documentId)
    },

    async create(id, relative, kind = 'file') {
      const { file } = await locate(rootFor(id), relative, { create: true })
      if (kind === 'directory') await fs.mkdir(file)
      else {
        check(kind === 'file' && TEXT.test(relative), 'FORMAT 请输入文本文件名和扩展名')
        await fs.writeFile(file, '', { flag: 'wx' })
      }
      return entry(relative, kind === 'directory')
    },

    async move(id, from, to, expected) {
      const root = rootFor(id)
      const source = await locate(root, from)
      const target = await locate(root, to, { create: true })
      check(!source.stat.isFile() || !TEXT.test(from) || TEXT.test(to),
        'FORMAT 请保留可编辑的文本扩展名')
      if (expected !== undefined) {
        const { key, bytes } = await snapshot(root, from)
        const documentId = root.documents[key]
        check(key === identity(source.stat) && documentId && expected === revision(documentId, bytes),
          'CONFLICT 移动前文件已变更，请重新预览')
      }
      await fs.rename(source.file, target.file)
      for (const [docId, original] of Object.entries(root.paths || {})) {
        if (original === from || original.startsWith(from + '/')) root.paths[docId] = to + original.slice(from.length)
      }
      store(root)
      return entry(to, source.stat.isDirectory())
    },

    async copy(id, from, to) {
      const root = rootFor(id)
      const source = await locate(root, from)
      check(source.stat.isFile(), 'FORMAT 请选择要复制的文件')
      const target = await locate(root, to, { create: true })
      await fs.copyFile(source.file, target.file, constants.COPYFILE_EXCL)
      return entry(to, false)
    },

    async trash(id, relative) {
      const root = rootFor(id)
      const source = await locate(root, relative)
      if (!await confirmTrash(source.file)) return false
      const current = await locate(root, relative)
      check(identity(source.stat) === identity(current.stat), 'CONFLICT 文件已变更，请刷新')
      await trashItem(source.file)
      for (const [docId, original] of Object.entries(root.paths || {})) {
        if (original !== relative && !original.startsWith(relative + '/')) continue
        await history.clear(id, docId)
        delete root.paths[docId]
        if (root.assetIds) delete root.assetIds[docId]
        for (const [key, value] of Object.entries(root.documents)) {
          if (value === docId) delete root.documents[key]
        }
      }
      store(root)
      return true
    },

    async reveal(id, relative = '') {
      const { file } = await locate(rootFor(id), relative, { allowRoot: true })
      revealItem(file)
    },
  }

  // Avoid racing two saves of the same revision or revoking access mid-write.
  let pending = Promise.resolve()
  return Object.fromEntries(Object.entries(api).map(([name, call]) => [name, (...args) => {
    const result = pending.then(() => call(...args))
    pending = result.catch(() => {})
    return result
  }]))
}

module.exports = { createLibrary, LibraryError, sameOpenFile }
