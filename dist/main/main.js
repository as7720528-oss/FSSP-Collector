"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const worker_threads_1 = require("worker_threads");
const path = __importStar(require("path"));
const url = __importStar(require("url"));
let duckdbWorker;
let mainWindow = null;
function createWindow() {
    mainWindow = new electron_1.BrowserWindow({
        height: 800,
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload', 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
        },
        width: 1200,
    });
    // Load renderer directly from src/renderer
    const rendererPath = path.join(electron_1.app.getAppPath(), 'src', 'renderer', 'index.html');
    const fileUrl = url.pathToFileURL(rendererPath).href;
    console.log('Loading HTML from:', fileUrl);
    mainWindow.loadURL(fileUrl);
    mainWindow.webContents.openDevTools();
}
electron_1.app.on('ready', () => {
    createWindow();
    duckdbWorker = new worker_threads_1.Worker(path.join(__dirname, '../workers/duckdb-worker.js'));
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
    electron_1.ipcMain.on('send-to-duckdb-worker', (event, message) => {
        duckdbWorker.postMessage(message);
    });
    electron_1.ipcMain.handle('import-csv-dialog', async () => {
        const result = await electron_1.dialog.showOpenDialog(mainWindow, {
            properties: ['openFile'],
            filters: [{ name: 'CSV Files', extensions: ['csv'] }],
        });
        if (!result.canceled && result.filePaths.length > 0) {
            return result.filePaths[0];
        }
        return null;
    });
    electron_1.ipcMain.handle('open-xlsx-dialog', async () => {
        const result = await electron_1.dialog.showOpenDialog(mainWindow, {
            properties: ['openFile'],
            filters: [{ name: 'Excel Files', extensions: ['xlsx', 'xls'] }],
        });
        if (!result.canceled && result.filePaths.length > 0) {
            return result.filePaths[0];
        }
        return null;
    });
    electron_1.ipcMain.handle('get-logs', async () => {
        return new Promise((resolve) => {
            if (duckdbWorker) {
                const handler = (message) => {
                    if (message.type === 'logs-response') {
                        duckdbWorker.removeListener('message', handler);
                        resolve(message.logs);
                    }
                };
                duckdbWorker.on('message', handler);
                duckdbWorker.postMessage({ type: 'get-logs' });
            }
            else {
                resolve([]);
            }
        });
    });
    electron_1.app.on('activate', () => {
        // On macOS it's common to re-create a window in the app when the
        // dock icon is clicked and there are no other windows open.
        if (electron_1.BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});
electron_1.app.on('window-all-closed', () => {
    // Quit when all windows are closed, except on macOS. There, it's common
    // for applications and their menu bar to stay active until the user quits
    // explicitly with Cmd + Q.
    if (process.platform !== 'darwin') {
        electron_1.app.quit();
        // Terminate the worker when all windows are closed
        if (duckdbWorker) {
            duckdbWorker.terminate();
        }
    }
});
