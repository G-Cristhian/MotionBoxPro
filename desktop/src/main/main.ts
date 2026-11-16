/**
 * Electron main process: one window, and the file-system and process work the
 * page is not allowed to do itself (contextIsolation stays on; see preload.ts).
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { defaultOutDir, isResultFile, listVideos } from './files'
import { BACKEND_DIR, runCheck, runPipeline, stopAndWait, type RunHandle } from './pipeline'
import { createQuitGuard } from './quit'
import type { RunOptions, VideoFile } from '../shared/types'

let running: RunHandle | null = null
// a Cancel's stop that has not finished yet (on Windows, taskkill can outlast the run's end): Quit waits
// on it, as exiting would cut taskkill short
let cancelling: Promise<string | undefined> | null = null
const STOP_WAIT_MS = 5000 // how long the app waits for a run to stop before it exits anyway
// stops a run, waiting for it to end (see stopAndWait), before the app exits; one stop at a time
const quitGuard = createQuitGuard({
  isRunning: () => running !== null || cancelling !== null,
  stop: () => stopAndWait(running, STOP_WAIT_MS, cancelling),
  // the window may be gone (closing it is one way to quit), so the warning cannot go in its log
  warn: async (text) => {
    await dialog.showMessageBox({
      type: 'warning',
      title: 'Mocap backend tester',
      message: 'The detection workers may still be running',
      detail: text,
      buttons: ['OK'],
    })
  },
  quit: () => app.quit(),
})

/** Cancel: stops the run, keeping the stop until it has finished. A Cancel while one is finishing adds nothing. */
function cancelRun(): void {
  if (!running || cancelling) return
  const stop = running.cancel().catch(() => undefined)
  cancelling = stop
  void stop.finally(() => {
    if (cancelling === stop) cancelling = null
  })
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    title: 'Mocap backend tester',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  void win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'index.html'))
}

ipcMain.handle('choose-directory', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  const result = await dialog.showOpenDialog(win!, {
    title: 'Choose the folder with one take’s videos',
    properties: ['openDirectory'],
  })
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
})

ipcMain.handle('list-videos', (_event, dir: string): Promise<VideoFile[]> => listVideos(dir))

ipcMain.handle('default-out-dir', async (_event, videoDir: string): Promise<string> => defaultOutDir(BACKEND_DIR, videoDir))

ipcMain.handle('check-videos', async (event, videos: string[], clapThreshold: number) => {
  if (running) throw new Error('A run is already in progress')
  const send = (channel: string, payload: unknown) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
  }
  return runCheck(videos, clapThreshold, (line) => send('log', line))
})

ipcMain.handle('run', async (event, options: RunOptions) => {
  if (running) throw new Error('A run is already in progress')
  await fs.mkdir(options.outDir, { recursive: true })
  const send = (channel: string, payload: unknown) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
  }
  running = runPipeline(
    options,
    (line) => send('log', line),
    (progress) => send('progress', progress),
  )
  try {
    return await running.done
  } finally {
    running = null
  }
})

ipcMain.handle('cancel', async () => {
  cancelRun()
})

ipcMain.handle('read-text', async (_event, file: string): Promise<string> => {
  if (!isResultFile(file)) throw new Error('Only result files can be read')
  return fs.readFile(file, 'utf8')
})

ipcMain.handle('open-folder', async (_event, target: string) => {
  shell.showItemInFolder(target)
})

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit (Cmd+Q, the app menu, the Dock) ends the app without closing the window first, so it must stop
// a run too, and wait for it: otherwise the pipeline's detection workers keep going with no window,
// still writing their joints files into the output folder. A second Quit during that wait waits too
app.on('before-quit', (event) => {
  if (quitGuard.holdQuit()) event.preventDefault()
})

app.on('window-all-closed', () => {
  // macOS keeps the app open without a window: cancel the run, nothing exits
  if (process.platform === 'darwin') cancelRun()
  else quitGuard.stopThenQuit()
})
