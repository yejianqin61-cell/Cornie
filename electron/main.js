import { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage, screen } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDb } from './db.js'
import { createServer } from './server.js'
import { startDesktopReminders } from './backend/reminders/desktop.js'
import { handleExportRequest } from './backend/export/desktop.js'
import { resolveMemoryWikiRoot } from './backend/memory-wiki/constants.js'
import { atomicWriteFile } from './backend/persistence/atomicWrite.js'
import { diaryService } from './backend/diary/service.js'
import { runAutoDiary } from './backend/diary/autoGenerate.js'
import { singaporeDate } from '../shared/local-date.js'
import { attachToDesktopViaWorkerW } from './win32/desktopLayer.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const isDev = !app.isPackaged
const DEFAULT_CORNIE_ALWAYS_ON_TOP = false
const LOCAL_API_HOST = '127.0.0.1'
const LOCAL_API_PORT = 5174
const secureApiKeyStore = {
  encrypt(value) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('system secure storage is unavailable')
    }
    return `safeStorage:v1:${safeStorage.encryptString(value).toString('base64')}`
  },
  decrypt(value) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('system secure storage is unavailable')
    }
    if (!String(value).startsWith('safeStorage:v1:')) {
      throw new Error('stored API key is not protected by safeStorage')
    }
    return safeStorage.decryptString(Buffer.from(String(value).slice('safeStorage:v1:'.length), 'base64'))
  }
}

let mainWindow = null
let cornieWindow = null
let cornieDragState = null
let cornieAlwaysOnTop = DEFAULT_CORNIE_ALWAYS_ON_TOP

function broadcastDataChanged(detail, senderWebContents = null) {
  const windows = [mainWindow, cornieWindow].filter((win) => win && !win.isDestroyed())
  for (const win of windows) {
    if (senderWebContents && win.webContents === senderWebContents) continue
    try {
      win.webContents.send('cornie:data-changed', detail)
    } catch {}
  }
}

function clampCornieWindowPosition(win, x, y) {
  const bounds = { x, y, width: 1, height: 1 }
  const display = screen.getDisplayMatching(bounds)
  const workArea = display?.workArea || screen.getPrimaryDisplay().workArea
  const [windowWidth, windowHeight] = win.getSize()
  const maxX = workArea.x + Math.max(0, workArea.width - windowWidth)
  const maxY = workArea.y + Math.max(0, workArea.height - windowHeight)

  return {
    x: Math.min(Math.max(x, workArea.x), maxX),
    y: Math.min(Math.max(y, workArea.y), maxY)
  }
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    backgroundColor: '#0b1020',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs')
    }
  })

  if (isDev) {
    win.loadURL('http://127.0.0.1:5173')
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    win.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'))
  }

  return win
}

function createCornieWindow() {
  const win = new BrowserWindow({
    width: 360,
    height: 320,
    transparent: true,
    frame: false,
    resizable: false,
    hasShadow: false,
    alwaysOnTop: cornieAlwaysOnTop,
    focusable: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs')
    }
  })

  if (isDev) {
    win.loadURL('http://127.0.0.1:5173/cornie.html')
  } else {
    win.loadFile(path.join(app.getAppPath(), 'dist', 'cornie.html'))
  }

  win.once('ready-to-show', () => {
    try {
      if (process.platform === 'win32' && !isDev) {
        attachToDesktopViaWorkerW(win.getNativeWindowHandle())
      }
    } catch {}

    try {
      win.showInactive()
    } catch {
      win.show()
    }
  })

  return win
}

let serverInstance = null
let store = null
let reminders = null
let diaryTimer = null

// 记忆数据（data/memory-wiki）根目录：开发态用项目根（cwd），打包后固定到 userData，
// 由启动链解析一次并显式传入 createServer，消除各模块 process.cwd() 分散取值（450）。
function resolveMemoryBaseDir() {
  return isDev ? process.cwd() : app.getPath('userData')
}

async function startLocalApi() {
  const dbPath = path.join(app.getPath('userData'), 'cornie.sqlite3')
  store = await openDb(dbPath)
  const api = await createServer({ store, baseDir: resolveMemoryBaseDir(), secretStore: secureApiKeyStore })

  serverInstance = await new Promise((resolve, reject) => {
    const server = api.listen(LOCAL_API_PORT, LOCAL_API_HOST)
    server.once('listening', () => resolve(server))
    server.once('error', reject)
  })
}

app.whenReady().then(async () => {
  // Windows 通知要求进程的 AppUserModelID 与安装器一致（package.json build.appId），否则会被静默丢弃。
  if (process.platform === 'win32') app.setAppUserModelId('com.cornie.desktop')
  try {
    await startLocalApi()
  } catch (error) {
    const detail = error?.code === 'EADDRINUSE'
      ? `本地 API 端口 ${LOCAL_API_PORT} 已被占用，请关闭占用该端口的程序后重试。`
      : `本地 API 启动失败：${error?.message ?? String(error)}`
    dialog.showErrorBox('Cornie 无法启动', detail)
    app.quit()
    return
  }
  mainWindow = createMainWindow()
  cornieWindow = createCornieWindow()

  // 精灵页面加载完才开始提醒：启动时的补发在页面订阅 cornie:reminder 之前发出会丢失气泡。
  const startReminders = () => {
    if (reminders) return
    reminders = startDesktopReminders({
    store,
    notify: ({ title, body }) => {
      if (Notification.isSupported()) new Notification({ title, body }).show()
    },
    sendToPet: (payload) => {
      if (cornieWindow && !cornieWindow.isDestroyed()) cornieWindow.webContents.send('cornie:reminder', payload)
    }
    })
  }
  if (cornieWindow.webContents.isLoading()) cornieWindow.webContents.once('did-finish-load', startReminders)
  else startReminders()
  setTimeout(startReminders, 15_000)

  const diary = diaryService(store, { baseDir: resolveMemoryBaseDir() })
  let diaryRunning = false
  const runDiary = async () => {
    if (diaryRunning) return
    diaryRunning = true
    try {
      const result = await runAutoDiary({
        store,
        today: singaporeDate(),
        generate: async ({ date }) => {
          await diary.generateCornie({ date }, { strict: true })
          broadcastDataChanged({ domain: 'diary' })
        }
      })
      if (result.error) console.error('[diary] auto generate stopped', result.error)
    } catch (error) {
      console.error('[diary] auto generate failed', error)
    } finally {
      diaryRunning = false
    }
  }
  runDiary()
  diaryTimer = setInterval(runDiary, 60 * 60 * 1000)

  ipcMain.on('cornie:drag-start', (_evt, payload) => {
    if (!cornieWindow || cornieWindow.isDestroyed()) return
    const { screenX, screenY } = payload || {}
    if (typeof screenX !== 'number' || typeof screenY !== 'number') return
    const [winX, winY] = cornieWindow.getPosition()
    cornieDragState = { startScreenX: screenX, startScreenY: screenY, startWinX: winX, startWinY: winY }
  })

  ipcMain.on('cornie:drag-move', (_evt, payload) => {
    if (!cornieWindow || cornieWindow.isDestroyed()) return
    if (!cornieDragState) return
    const { screenX, screenY } = payload || {}
    if (typeof screenX !== 'number' || typeof screenY !== 'number') return
    const dx = screenX - cornieDragState.startScreenX
    const dy = screenY - cornieDragState.startScreenY
    const x = Math.round(cornieDragState.startWinX + dx)
    const y = Math.round(cornieDragState.startWinY + dy)
    const clamped = clampCornieWindowPosition(cornieWindow, x, y)
    try {
      cornieWindow.setPosition(clamped.x, clamped.y, false)
    } catch {}
  })

  ipcMain.on('cornie:drag-end', () => {
    cornieDragState = null
  })

  ipcMain.on('cornie:show-main', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow()
      return
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  })

  ipcMain.on('cornie:data-changed', (evt, detail) => {
    broadcastDataChanged(detail, evt.sender)
  })

  ipcMain.handle('cornie:export-data', () =>
    handleExportRequest({
      store,
      memoryRoot: resolveMemoryWikiRoot(resolveMemoryBaseDir()),
      showSaveDialog: (options) => dialog.showSaveDialog(mainWindow ?? undefined, options),
      writeFile: atomicWriteFile
    })
  )

  ipcMain.handle('cornie:get-always-on-top', () => cornieAlwaysOnTop)
  ipcMain.handle('cornie:set-always-on-top', (_evt, value) => {
    cornieAlwaysOnTop = Boolean(value)
    if (cornieWindow && !cornieWindow.isDestroyed()) {
      cornieWindow.setAlwaysOnTop(cornieAlwaysOnTop)
    }
    return cornieAlwaysOnTop
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  try {
    reminders?.stop?.()
  } catch {}
  clearInterval(diaryTimer)
  try {
    serverInstance?.close?.()
  } catch {}
  try {
    store?.close?.()
  } catch {}
})
