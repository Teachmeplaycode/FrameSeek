'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function markDesktopPlatform() {
  if (document.documentElement) {
    document.documentElement.dataset.desktop = process.platform
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', markDesktopPlatform, { once: true })
} else {
  markDesktopPlatform()
}

contextBridge.exposeInMainWorld('frameSeekDesktop', {
  platform: process.platform,
  library: {
    listRoots: () => ipcRenderer.invoke('desktop:library:listRoots'),
    pickRoots: () => ipcRenderer.invoke('desktop:library:pickRoots'),
    forgetRoot: id => ipcRenderer.invoke('desktop:library:forgetRoot', id),
    list: (id, path) => ipcRenderer.invoke('desktop:library:list', id, path),
    readById: (id, documentId, revision) => ipcRenderer.invoke('desktop:library:readById', id, documentId, revision),
    activateDraft: (id, doc, rev) => ipcRenderer.invoke('desktop:library:activateDraft', id, doc, rev),
    history: (id, doc) => ipcRenderer.invoke('desktop:library:history', id, doc),
    checkpoint: (id, doc, rev) => ipcRenderer.invoke('desktop:library:checkpoint', id, doc, rev),
    importFile: (id, path, data) => ipcRenderer.invoke('desktop:library:importFile', id, path, data),
    readAsset: (id, path) => ipcRenderer.invoke('desktop:library:readAsset', id, path),
    search: query => ipcRenderer.invoke('desktop:library:search', query),
    read: (id, path) => ipcRenderer.invoke('desktop:library:read', id, path),
    save: (id, path, text, revision) => ipcRenderer.invoke('desktop:library:save', id, path, text, revision),
    create: (id, path, kind) => ipcRenderer.invoke('desktop:library:create', id, path, kind),
    move: (id, from, to, revision) => ipcRenderer.invoke('desktop:library:move', id, from, to, revision),
    copy: (id, from, to) => ipcRenderer.invoke('desktop:library:copy', id, from, to),
    reveal: (id, path) => ipcRenderer.invoke('desktop:library:reveal', id, path),
    trash: (id, path) => ipcRenderer.invoke('desktop:library:trash', id, path),
  },
  onStatus: (callback) => {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('desktop:status', listener)
    return () => ipcRenderer.removeListener('desktop:status', listener)
  },
  retryBoot: () => ipcRenderer.invoke('desktop:retry-boot'),
  autoSetupBackend: () => ipcRenderer.invoke('desktop:auto-setup-backend'),
  pickPython: () => ipcRenderer.invoke('desktop:pick-python'),
  openDataDir: () => ipcRenderer.invoke('desktop:open-data-dir'),
  openLogsDir: () => ipcRenderer.invoke('desktop:open-logs-dir'),
  setTheme: (choice) => ipcRenderer.invoke('desktop:set-theme', choice),
})
