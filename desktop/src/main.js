'use strict'

const { protectLibraryWindow, registerLibraryIpc } = require('./library-ipc')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } = require('electron')
const {
  DEFAULT_DESKTOP_PORT,
  buildBackendEnv,
  buildRuntimePath,
  findExecutable,
  findLegacyIndexedDbPort,
  findPreferredPort,
  resolvePaths,
  resolvePythonCandidate,
  terminateProcessTree,
  venvPythonPath,
  waitForBackendHealth,
} = require('./runtime')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
let mainWindow = null
let backendProc = null
let backendUrl = null
let backendExited = false
let booting = false
let quitting = false
let logStream = null
let currentPaths = null

function configFilePath() {
  return path.join(app.getPath('userData'), 'desktop-config.json')
}

function readDesktopConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFilePath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeDesktopConfig(patch) {
  const next = { ...readDesktopConfig(), ...patch }
  fs.mkdirSync(app.getPath('userData'), { recursive: true })
  fs.writeFileSync(configFilePath(), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

function readWindowBounds() {
  const saved = readDesktopConfig().windowBounds
  if (!saved || typeof saved !== 'object') {
    return { width: 1360, height: 860, maximized: false }
  }
  return {
    width: Math.max(960, Number(saved.width) || 1360),
    height: Math.max(660, Number(saved.height) || 860),
    maximized: Boolean(saved.maximized),
  }
}

function sendStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:status', payload)
  }
}

function appendLog(line) {
  if (!logStream) return
  try {
    logStream.write(line)
  } catch {
    // Ignore late log writes during shutdown.
  }
}

function stopBackend() {
  const proc = backendProc
  backendProc = null
  return terminateProcessTree(proc)
}

function runInstallUv() {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32'
    const env = {
      ...process.env,
      PATH: buildRuntimePath(process.env.PATH || ''),
    }
    sendStatus({
      message: '正在自动下载并安装 uv 运行时管理器…',
      detail: isWin ? '使用官方 Astral PowerShell 安装脚本' : '使用官方 Astral 安装脚本（~/.local/bin/uv）',
      error: false,
    })
    const cmd = isWin ? 'powershell' : 'sh'
    const args = isWin
      ? [
          '-NoLogo',
          '-NonInteractive',
          '-ExecutionPolicy',
          'ByPass',
          '-NoProfile',
          '-Command',
          '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; irm https://astral.sh/uv/install.ps1 | iex',
        ]
      : ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh']
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const tail = []
    const onData = (chunk) => {
      const text = chunk.toString('utf8')
      appendLog(text)
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim()
        if (!clean) continue
        tail.push(clean)
        if (tail.length > 8) tail.shift()
      }
      sendStatus({
        message: '正在自动下载并安装 uv 运行时管理器…',
        detail: tail.join('\n'),
        error: false,
      })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (err) => reject(err))
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`自动安装 uv 失败（退出码 ${code}）。\n${tail.join('\n')}`))
    })
  })
}

function runBootstrapVenv(uvBin, paths) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: buildRuntimePath(process.env.PATH || ''),
      UV_PROJECT_ENVIRONMENT: paths.managedVenvDir,
      ...(process.platform === 'win32' && !process.env.UV_LINK_MODE ? { UV_LINK_MODE: 'copy' } : {}),
    }
    sendStatus({
      message: '首次启动：正在使用 uv 准备本地 Python 后端与学习组件（仅需一次）…',
      detail: `环境目录：${paths.managedVenvDir}`,
      error: false,
    })
    const args = ['sync', '--project', paths.backendDir, '--frozen', '--no-dev', '--extra', 'study']
    const child = spawn(uvBin, args, { cwd: paths.backendDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const tail = []
    const onData = (chunk) => {
      const text = chunk.toString('utf8')
      appendLog(text)
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim()
        if (!clean) continue
        tail.push(clean)
        if (tail.length > 8) tail.shift()
      }
      sendStatus({
        message: '首次启动：正在安装后端依赖（仅需一次）…',
        detail: tail.join('\n'),
        error: false,
      })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (err) => reject(err))
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`uv sync 退出码 ${code}。\n${tail.join('\n')}`))
    })
  })
}

async function bootBackend({ allowAutoInstallUv = false } = {}) {
  if (booting) return
  booting = true
  try {
    await stopBackend()

    const paths = resolvePaths({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      repoRoot: REPO_ROOT,
      userDataDir: app.getPath('userData'),
    })
    currentPaths = paths
    fs.mkdirSync(paths.dataDir, { recursive: true })
    fs.mkdirSync(paths.configDir, { recursive: true })
    fs.mkdirSync(paths.logsDir, { recursive: true })

    if (logStream) logStream.end()
    const logPath = path.join(paths.logsDir, 'backend.log')
    logStream = fs.createWriteStream(logPath, { flags: 'a' })
    appendLog(`\n--- FrameSeek Desktop boot ${new Date().toISOString()} ---\n`)

    if (!fs.existsSync(path.join(paths.frontDistDir, 'index.html'))) {
      throw new Error(`未找到前端构建产物：${paths.frontDistDir}\n请先运行 npm --prefix front run build。`)
    }

    const saved = readDesktopConfig()
    let { python, needsBootstrap } = resolvePythonCandidate({ paths, savedConfig: saved })
    if (needsBootstrap) {
      const runtimePath = buildRuntimePath(process.env.PATH || '')
      let uvBin = findExecutable('uv', runtimePath)
      if (!uvBin && !allowAutoInstallUv) {
        sendStatus({
          message: '检测到本地后端环境尚未初始化',
          detail: '需要下载 uv 与 Python 后端运行环境（含学习工作台组件），点击下方「一键自动下载配置」即可全自动完成。',
          error: true,
          canAutoSetup: true,
        })
        return
      }
      if (!uvBin) {
        await runInstallUv()
        uvBin = findExecutable('uv', buildRuntimePath(process.env.PATH || ''))
        if (!uvBin) {
          throw new Error('uv 安装完成但未在 PATH 中找到，请重启应用或手动选择 Python 环境。')
        }
      }
      await runBootstrapVenv(uvBin, paths)
      python = venvPythonPath(paths.managedVenvDir)
      if (!fs.existsSync(python)) {
        throw new Error(`依赖同步完成但未找到解释器：${python}`)
      }
    }

    const envPort = Number(process.env.FRAMESEEK_PORT)
    const savedPort = Number(saved.preferredPort)
    const hasEnvPort = Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535
    const hasSavedPort = Number.isInteger(savedPort) && savedPort >= 1024 && savedPort <= 65535
    const legacyPort = !hasSavedPort ? findLegacyIndexedDbPort(app.getPath('userData')) : null
    const preferredCandidates = [
      ...(hasEnvPort ? [envPort] : []),
      ...(hasSavedPort ? [savedPort] : []),
      ...(legacyPort ? [legacyPort] : []),
      DEFAULT_DESKTOP_PORT,
    ]
    const port = await findPreferredPort(preferredCandidates, '127.0.0.1')
    // Only persist preferredPort on initial selection; never overwrite an existing data-bearing
    // savedPort if it was only temporarily occupied by another process.
    if (!hasEnvPort && !hasSavedPort) {
      writeDesktopConfig({ preferredPort: port })
    }
    backendUrl = `http://127.0.0.1:${port}`
    const env = buildBackendEnv({ paths, port, python })
    if (app.isPackaged) env.APP_VERSION = 'v' + app.getVersion()
    sendStatus({ message: '正在启动帧寻本地后端服务…', detail: '', error: false })

    backendExited = false
    const stderrTail = []
    const bundled = python === paths.bundledPython
    // Keep system Python settings and user packages out of the bundled runtime.
    const flags = bundled ? ['-I', '-B', '-X', 'utf8', '-u'] : []
    if (bundled) appendLog('[backend] bundled Python 3.12\n')
    const args = [...flags, '-m', 'uvicorn', 'cloud_app:app', '--app-dir', paths.backendDir, '--host', '127.0.0.1', '--port', String(port)]
    const proc = spawn(python, args, { cwd: paths.backendDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    backendProc = proc

    const capture = (chunk) => {
      const text = chunk.toString('utf8')
      appendLog(text)
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim()
        if (!clean) continue
        stderrTail.push(clean)
        if (stderrTail.length > 10) stderrTail.shift()
      }
    }
    proc.stdout.on('data', capture)
    proc.stderr.on('data', capture)
    proc.once('error', (error) => {
      backendExited = true
      appendLog(`[backend error] ${error.message}\n`)
    })
    proc.on('exit', (code, signal) => {
      backendExited = true
      appendLog(`[backend exit] code=${code} signal=${signal}\n`)
    })

    const slowHintTimer = setTimeout(() => {
      sendStatus({
        message: '首次启动正在初始化 Python 与 AI 扩展，请稍候…',
        detail: '首次冷启动约需 30–60 秒，之后启动仅需 1–2 秒。',
        error: false,
      })
    }, 6000)

    try {
      await waitForBackendHealth(`${backendUrl}/api/health`, {
        timeoutMs: needsBootstrap ? 150000 : 90000,
        intervalMs: 250,
        isExited: () => backendExited,
      })
    } finally {
      clearTimeout(slowHintTimer)
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.webContents.session.clearCache().catch(() => {})
      await mainWindow.loadURL(backendUrl)
    }
  } catch (err) {
    await stopBackend()
    const detail = err instanceof Error ? err.message : String(err)
    appendLog(`[boot error] ${detail}\n`)
    sendStatus({
      message: '启动本地后端失败',
      detail,
      error: true,
    })
  } finally {
    booting = false
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin'
  const template = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about', label: '关于 帧寻 FrameSeek' },
            { type: 'separator' },
            {
              label: '打开数据目录',
              click: () => currentPaths && shell.openPath(currentPaths.dataDir),
            },
            {
              label: '打开配置目录',
              click: () => currentPaths && shell.openPath(currentPaths.configDir),
            },
            {
              label: '打开日志目录',
              click: () => currentPaths && shell.openPath(currentPaths.logsDir),
            },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: '隐藏 帧寻' },
            { role: 'hideOthers', label: '隐藏其他' },
            { role: 'unhide', label: '显示全部' },
            { type: 'separator' },
            { role: 'quit', label: '退出 帧寻 FrameSeek' },
          ],
        }]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '重新加载工作台',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow && backendUrl) mainWindow.loadURL(backendUrl)
          },
        },
        {
          label: '打开数据目录',
          click: () => currentPaths && shell.openPath(currentPaths.dataDir),
        },
        {
          label: '打开配置目录',
          click: () => currentPaths && shell.openPath(currentPaths.configDir),
        },
        {
          label: '打开日志目录',
          click: () => currentPaths && shell.openPath(currentPaths.logsDir),
        },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入/退出全屏' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front', label: '前置全部窗口' }] : []),
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function windowBackgroundColor() {
  return nativeTheme.shouldUseDarkColors ? '#141413' : '#F5F3EF'
}

function syncWindowChromeTheme() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.setBackgroundColor(windowBackgroundColor())
  if (process.platform === 'win32' && typeof mainWindow.setTitleBarOverlay === 'function') {
    mainWindow.setTitleBarOverlay({
      color: '#00000000',
      symbolColor: nativeTheme.shouldUseDarkColors ? '#F2F0EC' : '#1A1A1A',
      height: 44,
    })
  }
}

function createWindow() {
  const bounds = readWindowBounds()
  const isMac = process.platform === 'darwin'
  const isWin = process.platform === 'win32'
  const icoPath = path.join(__dirname, '..', 'build', 'icon.ico')
  const pngPath = path.join(__dirname, '..', 'build', 'icon.png')
  const iconPath = isWin && fs.existsSync(icoPath) ? icoPath : pngPath
  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 960,
    minHeight: 640,
    title: '帧寻 FrameSeek',
    backgroundColor: windowBackgroundColor(),
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 15 },
        }
      : isWin
        ? {
            autoHideMenuBar: true,
            titleBarStyle: 'hidden',
            titleBarOverlay: {
              color: '#00000000',
              symbolColor: nativeTheme.shouldUseDarkColors ? '#F2F0EC' : '#1A1A1A',
              height: 44,
            },
          }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  protectLibraryWindow(mainWindow, dialog)
  if (bounds.maximized) mainWindow.maximize()

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (backendUrl && url.startsWith(backendUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1200,
          height: 820,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      }
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.on('close', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const [width, height] = mainWindow.getSize()
    writeDesktopConfig({ windowBounds: { width, height, maximized: mainWindow.isMaximized() } })
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.loadFile(path.join(__dirname, 'splash.html'))
}

registerLibraryIpc({
  historyDir: path.join(app.getPath('userData'), '.library-history'),
  ipcMain, dialog, shell, readDesktopConfig, writeDesktopConfig,
  getWindow: () => mainWindow,
  getBackendUrl: () => backendProc && !backendExited ? backendUrl : null,
})

ipcMain.handle('desktop:retry-boot', async () => {
  await bootBackend({ allowAutoInstallUv: true })
})

ipcMain.handle('desktop:auto-setup-backend', async () => {
  await bootBackend({ allowAutoInstallUv: true })
})

ipcMain.handle('desktop:pick-python', async () => {
  const isWin = process.platform === 'win32'
  const result = await dialog.showOpenDialog(mainWindow, {
    title: isWin
      ? '选择 Python 解释器（例如 backend\\.venv\\Scripts\\python.exe）'
      : '选择 Python 解释器（例如 backend/.venv/bin/python）',
    properties: ['openFile', 'showHiddenFiles'],
    ...(isWin ? { filters: [{ name: 'Python 解释器', extensions: ['exe'] }] } : {}),
  })
  if (result.canceled || !result.filePaths.length) return false
  writeDesktopConfig({ pythonPath: result.filePaths[0] })
  await bootBackend()
  return true
})

ipcMain.handle('desktop:open-data-dir', () => {
  if (currentPaths) shell.openPath(currentPaths.dataDir)
})

ipcMain.handle('desktop:open-logs-dir', () => {
  if (currentPaths) shell.openPath(currentPaths.logsDir)
})

ipcMain.handle('desktop:set-theme', (_event, choice) => {
  if (['system', 'light', 'dark'].includes(choice)) {
    nativeTheme.themeSource = choice
    syncWindowChromeTheme()
  }
})

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    app.setName('帧寻 FrameSeek')
    nativeTheme.on('updated', syncWindowChromeTheme)
    buildMenu()
    createWindow()

    app.on('activate', () => {
      if (!app.isReady()) return
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
        if (backendUrl && !backendExited) mainWindow.loadURL(backendUrl)
        else bootBackend()
      }
    })

    await bootBackend()
  })

  // Stop Python only after the windows have accepted beforeunload. Calling
  // app.exit() from before-quit would discard unsaved drafts on Cmd+Q.
  app.on('will-quit', (event) => {
    if (quitting) return
    quitting = true
    event.preventDefault()
    stopBackend().finally(() => {
      if (logStream) logStream.end()
      app.exit(0)
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
