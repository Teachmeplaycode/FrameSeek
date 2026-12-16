'use strict'

const path = require('node:path')
const { createLibrary, LibraryError } = require('./library')

// An already loaded editor can finish saving its draft after Python exits.
// New navigations (including reloads at the same URL) do not inherit the grant.
const documents = new WeakMap()

function protectLibraryWindow(win, dialog) {
  const contents = win.webContents
  const reset = () => documents.set(contents, {})
  reset()
  contents.on('did-navigate', reset)
  contents.on('render-process-gone', reset)
  contents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: '还有未保存的修改，要放弃修改并离开吗？',
      buttons: ['继续编辑', '放弃修改并离开'],
      defaultId: 0,
      cancelId: 0,
    })
    // Electron's preventDefault here overrides the renderer's cancellation.
    if (choice === 1) event.preventDefault()
  })
}

function trustedPage(event, win, backendUrl) {
  if (!win || win.isDestroyed() || !backendUrl || event.sender !== win.webContents) return false
  const frame = event.senderFrame
  if (!frame || frame !== win.webContents.mainFrame) return false
  try {
    const location = new URL(frame.url)
    return location.origin === backendUrl && ['/', '/index.html'].includes(location.pathname)
  } catch {
    return false
  }
}

function registerLibraryIpc({ historyDir, ipcMain, dialog, shell, getWindow, getBackendUrl, readDesktopConfig, writeDesktopConfig }) {
  const library = createLibrary({
    historyDir,
    readRoots: () => readDesktopConfig().libraryRoots,
    storeRoots: libraryRoots => writeDesktopConfig({ libraryRoots }),
    async pickDirectories() {
      const result = await dialog.showOpenDialog(getWindow(), {
        title: '添加笔记文件夹',
        properties: ['openDirectory', 'multiSelections'],
      })
      return result.canceled ? [] : result.filePaths
    },
    async confirmTrash(file) {
      const choice = await dialog.showMessageBox(getWindow(), {
        type: 'warning',
        message: '将“' + path.basename(file) + '”移到系统回收站？',
        detail: file,
        buttons: ['取消', '移到回收站'],
        defaultId: 0,
        cancelId: 0,
      })
      return choice.response === 1
    },
    trashItem: file => shell.trashItem(file),
    revealItem: file => shell.showItemInFolder(file),
  })
  for (const [name, operation] of Object.entries(library)) {
    ipcMain.handle('desktop:library:' + name, async (event, ...args) => {
      const page = documents.get(event.sender)
      const backend = getBackendUrl()
      const saved = page?.draft
      const offlineSave = !backend && name === 'save' && saved && saved.frame === event.senderFrame
        && saved.rootId === args[0] && saved.path === args[1] && saved.revision === args[3]
      const origin = offlineSave ? saved.origin : backend
      if (!trustedPage(event, getWindow(), origin)) throw new Error('FORBIDDEN 仅允许帧寻主窗口访问')
      const frame = event.senderFrame
      try {
        const result = await operation(...args)
        // The captured page becomes unreachable on navigation, even for in-flight reads.
        // Looking at a historical version, indexing a course or loading
        // linked code must not displace the verified editor on backend loss.
        if (page && (name === 'activateDraft' || name === 'save' ||
            (!page.draft?.pinned && (name === 'read' || (name === 'readById' && !args[2]))))) {
          const { rootId, path, revision } = result
          if (name !== 'save' || !page.draft?.pinned ||
              (page.draft.rootId === rootId && page.draft.path === path)) {
            page.draft = { frame, origin, rootId, path, revision,
              pinned: name === 'activateDraft' || Boolean(page.draft?.pinned) }
          }
        }
        return result
      } catch (error) {
        // Node error messages often include absolute paths. Keep those in the main process.
        if (error instanceof LibraryError) throw error
        if (error.code === 'EEXIST') throw new Error('EXISTS 已有同名文件')
        if (['EPERM', 'EACCES', 'EROFS'].includes(error.code)) throw new Error('PERMISSION 没有访问权限，请检查文件权限')
        throw new Error('IO 文件操作失败，请刷新并检查目录状态')
      }
    })
  }
}

module.exports = { protectLibraryWindow, registerLibraryIpc }
