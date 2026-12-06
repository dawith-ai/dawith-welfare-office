import { app, BrowserWindow, shell } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDesktopServer } from '../server.mjs';
import { createUpdater } from './updater.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const startupTracePath = process.env.DAWITH_STARTUP_TRACE_FILE;
const traceStartup = (message) => {
  if (!startupTracePath) return;
  try {
    mkdirSync(path.dirname(startupTracePath), { recursive: true });
    appendFileSync(startupTracePath, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch { /* test-only diagnostics must not affect app startup */ }
};
traceStartup('main-loaded');
let mainWindow;
let localRuntime;
let shuttingDown = false;

// The app is a document/PDF utility, not a WebGPU application. Disabling
// hardware acceleration lets the slim Windows package omit optional shader
// runtimes while keeping the UI and file workflows deterministic.
app.disableHardwareAcceleration();

async function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1024,
    minHeight: 700,
    title: 'Dawith Welfare Office',
    backgroundColor: '#f7f9f6',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  await mainWindow.loadURL(url);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1:')) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
traceStartup(`single-instance-lock=${hasSingleInstanceLock}`);

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

app.whenReady().then(async () => {
  traceStartup('app-ready');
  if (!hasSingleInstanceLock) return;
  try {
    traceStartup('server-starting');
    localRuntime = await startDesktopServer({ host: '127.0.0.1', dataDir: path.join(app.getPath('userData'), 'data'), updater: createUpdater({ app }) });
    traceStartup(`server-started=${localRuntime.url}`);
    await createWindow(`${localRuntime.url}/?desktop=1`);
    traceStartup('window-created');
  } catch (error) {
    traceStartup(`startup-error=${error?.stack ?? error}`);
    console.error('Dawith Welfare Office failed to start:', error);
    try {
      const startupLog = path.join(app.getPath('userData'), 'startup-error.log');
      const { appendFileSync, mkdirSync } = await import('node:fs');
      mkdirSync(path.dirname(startupLog), { recursive: true });
      appendFileSync(startupLog, `${new Date().toISOString()}\n${error?.stack ?? error}\n`, 'utf8');
    } catch (logError) {
      console.error('Dawith Welfare Office could not write startup log:', logError);
    }
    app.exit(1);
    return;
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow().catch((error) => console.error('window_create_failed', error)); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  traceStartup('before-quit');
  if (shuttingDown) return;
  shuttingDown = true;
  localRuntime?.server.close();
});

void here;
