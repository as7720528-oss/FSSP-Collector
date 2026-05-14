import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import { Worker } from 'worker_threads';
import * as path from 'path';
import * as url from 'url';

let duckdbWorker: Worker;
let mainWindow: BrowserWindow | null = null;

function createWindow () {
  mainWindow = new BrowserWindow({
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
    width: 1200,
  });

  // Load renderer directly from src/renderer
  const rendererPath = path.join(app.getAppPath(), 'src', 'renderer', 'index.html');
  const fileUrl = url.pathToFileURL(rendererPath).href;
  console.log('Loading HTML from:', fileUrl);
  mainWindow.loadURL(fileUrl);

  mainWindow.webContents.openDevTools();
}

app.on('ready', () => {
  createWindow();

  duckdbWorker = new Worker(path.join(__dirname, '../workers/duckdb-worker.js'));

  duckdbWorker.on('message', (message) => {
    console.log('Main Process received message from DuckDB Worker:', message);
    if (mainWindow) {
      mainWindow.webContents.send('duckdb-worker-message', message);
    }
  });

  duckdbWorker.on('error', (error) => {
    console.error('DuckDB Worker error:', error);
  });

  duckdbWorker.on('exit', (code) => {
    console.log(`DuckDB Worker exited with code ${code}`);
    if (code !== 0) {
      console.error(`DuckDB Worker stopped with exit code ${code}`);
    }
  });

  ipcMain.on('send-to-duckdb-worker', (event, message) => {
    duckdbWorker.postMessage(message);
  });

  ipcMain.handle('import-csv-dialog', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile'],
      filters: [{ name: 'CSV Files', extensions: ['csv'] }],
    });

    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0];
    }
    return null;
  });

  ipcMain.handle('open-xlsx-dialog', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile'],
      filters: [{ name: 'Excel Files', extensions: ['xlsx', 'xls'] }],
    });

    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0];
    }
    return null;
  });

  ipcMain.handle('get-logs', async () => {
    return new Promise((resolve) => {
      if (duckdbWorker) {
        const handler = (message: any) => {
          if (message.type === 'logs-response') {
            duckdbWorker.removeListener('message', handler);
            resolve(message.logs);
          }
        };
        duckdbWorker.on('message', handler);
        duckdbWorker.postMessage({ type: 'get-logs' });
      } else {
        resolve([]);
      }
    });
  });

  app.on('activate', () => {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  if (process.platform !== 'darwin') {
    app.quit();
    // Terminate the worker when all windows are closed
    if (duckdbWorker) {
      duckdbWorker.terminate();
    }
  }
});
