/**
 * Electron main process: one window, and the file-system and process work the
 * page is not allowed to do itself (contextIsolation stays on; see preload.ts).
 */
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { defaultOutDir, isResultFile, listVideos } from './files'
import { BACKEND_DIR, runCheck, runCompare, runPipeline } from './pipeline'
import { createQuitGuard } from './quit'
import { createRunKeeper } from './runs'
import type { RunOptions, Smoother, VideoFile } from '../shared/types'

const STOP_WAIT_MS = 5000 // how long the app waits for a run to stop before it exits anyway
// the run or comparison going now and the stops still finishing (on Windows, taskkill can outlast its
// run): see runs.ts
const runs = createRunKeeper(STOP_WAIT_MS)
// stops a run, waiting for it and every unfinished stop (see stopAndWait), before the app exits
const quitGuard = createQuitGuard({
  isRunning: () => runs.busy(),
  stop: () => runs.stopForQuit(),
  // the window may be gone (closing it is one way to quit), so the warning cannot go in its log
  warn: async (text) => {
    await dialog.showMessageBox({
      type: 'warning',
      title: 'Mocap backend tester',
      message: 'Check Task Manager before you run again',
      detail: text,
      buttons: ['OK'],
    })
  },
  quit: () => app.quit(),
})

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
  runs.refuseNewWork()
  const send = (channel: string, payload: unknown) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
  }
  return runCheck(videos, clapThreshold, (line) => send('log', line))
})

ipcMain.handle('run', async (event, options: RunOptions) => {
  const send = (channel: string, payload: unknown) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
  }
  // reserved before the output folder is made, so a Cancel or Quit meanwhile stops it before it starts
  return runs.track(
    () =>
      runPipeline(
        options,
        (line) => send('log', line),
        (progress) => send('progress', progress),
      ),
    () => fs.mkdir(options.outDir, { recursive: true }),
  )
})

ipcMain.handle('compare-triangulation', async (event, outDir: string, smoother: Smoother) => {
  const send = (channel: string, payload: unknown) => {
    if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
  }
  // kept like a run: refused beside a run or another comparison (a check going is not tracked yet), and Quit waits for its stop
  return runs.track(() => runCompare(outDir, smoother, (line) => send('log', line)))
})

// the keeper holds one job at a time, and the window only offers this while its comparison goes
ipcMain.handle('cancel-comparison', async () => {
  runs.cancel()
})

ipcMain.handle('cancel', async () => {
  runs.cancel()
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
  if (process.platform === 'darwin') runs.cancel()
  else quitGuard.stopThenQuit()
})
