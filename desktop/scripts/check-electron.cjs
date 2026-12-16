const fs = require('node:fs')
const path = require('node:path')

function checkFile(file) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || !stat.size) throw new Error(`文件为空或类型不符：${file}`)
  fs.accessSync(file, fs.constants.R_OK | fs.constants.X_OK)
}

// Check files before launching the process. A partially extracted macOS bundle can
// have a working-looking binary but abort in dyld before our main.js ever runs.
function checkElectron(packageDir, platform, override) {
  const read = name => fs.readFileSync(path.join(packageDir, name), 'utf8')
  const { version } = JSON.parse(read('package.json'))
  const expected = platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : platform === 'win32' ? 'electron.exe' : 'electron'
  const dist = override || path.join(packageDir, 'dist')
  let entry
  if (override) {
    // Match Electron's index.js fallback for a user-provided distribution.
    const marker = fs.existsSync(path.join(packageDir, 'path.txt')) ? read('path.txt') : ''
    entry = marker || 'electron'
  } else {
    entry = read('path.txt')
    if (entry !== expected) throw new Error(`path.txt 与当前平台不符，应为 ${expected}`)
    if (read('dist/version').trim().replace(/^v/, '') !== version) {
      throw new Error(`dist/version 与依赖版本 ${version} 不一致`)
    }
  }
  const executable = path.join(dist, entry)
  checkFile(executable)
  if (platform === 'darwin') {
    const macOS = path.dirname(fs.realpathSync(executable))
    checkFile(path.join(macOS, '../Frameworks/Electron Framework.framework/Electron Framework'))
  }
}

if (require.main === module) {
  try {
    const packageDir = path.dirname(require.resolve('electron/package.json'))
    checkElectron(packageDir, process.platform, process.env.ELECTRON_OVERRIDE_DIST_PATH)
  } catch (error) {
    console.error(`Electron 开发环境不完整（Node ${process.version}，${process.platform} ${process.arch}）。`)
    console.error(error.message.split('\n')[0])
    if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
      console.error('当前设置了 ELECTRON_SKIP_BINARY_DOWNLOAD，开发启动前请取消该变量。')
    }
    if (process.env.ELECTRON_OVERRIDE_DIST_PATH) {
      console.error('请检查 ELECTRON_OVERRIDE_DIST_PATH 指定的运行时，或取消该变量。')
    }
    console.error('请切换到 Node 22，允许安装脚本和二进制下载，在仓库根目录依次执行：')
    console.error('  npm --prefix desktop ci --ignore-scripts=false\n  npm --prefix desktop run dev')
    process.exitCode = 1
  }
}

module.exports = { checkElectron }
