'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

// Private, bounded history outside the selected folders. Never use a path
// supplied by the renderer here. The library checks the live grant and inode.
const MAX_VERSIONS = 32
const MAX_BYTES = 32 * 1024 * 1024
const isRevision = name => /^[0-9a-f]{64}$/.test(name)
const emptyIfMissing = error => {
  if (error.code !== 'ENOENT') throw error
  return []
}

function createHistory(directory) {
  function folder(...ids) {
    if (!directory || !ids.every(id => /^[a-f0-9-]{36}$/.test(id))) throw new Error('Invalid history key')
    return path.join(directory, ...ids)
  }

  async function list(root, doc) {
    if (!directory) return []
    const dir = folder(root, doc)
    const names = await fs.readdir(dir).catch(emptyIfMissing)
    const versions = []
    for (const revision of names.filter(isRevision)) {
      const stat = await fs.lstat(path.join(dir, revision))
      if (stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024) {
        versions.push({ revision, updatedAt: stat.mtimeMs, size: stat.size })
      }
    }
    return versions.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async function remember(root, doc, revision, bytes) {
    if (!directory) return
    const dir = folder(root, doc)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    // Revisit a previously restored version without duplicating it.
    const file = path.join(dir, revision)
    try {
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length ||
          !(await fs.readFile(file)).equals(bytes)) throw error
      const now = new Date()
      await fs.utimes(file, now, now)
    }
    let size = bytes.length, count = 1
    for (const item of await list(root, doc)) {
      if (item.revision === revision) continue
      size += item.size
      if (++count > MAX_VERSIONS || size > MAX_BYTES) await fs.unlink(path.join(dir, item.revision))
    }
  }

  async function read(root, doc, revision) {
    if (!isRevision(revision) || !(await list(root, doc)).some(item => item.revision === revision)) return null
    return fs.readFile(path.join(folder(root, doc), revision))
  }

  return { remember, read, list, clear: (...ids) => directory && fs.rm(folder(...ids), { recursive: true, force: true }) }
}

module.exports = { createHistory }
