'use strict'

const path = require('node:path')
const { createLibrary, LibraryError } = require('./library')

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

function registerLibraryIpc({ ipcMain, dialog, shell, getWindow, getBackendUrl, readDesktopConfig, writeDesktopConfig }) {
  const library = createLibrary({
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
      if (!trustedPage(event, getWindow(), getBackendUrl())) throw new Error('FORBIDDEN 仅允许帧寻主窗口访问')
      try {
        return await operation(...args)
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

module.exports = { registerLibraryIpc }
