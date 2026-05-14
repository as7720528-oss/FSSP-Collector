"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld('electronAPI', {
    sendToDuckdbWorker: (message) => electron_1.ipcRenderer.send("send-to-duckdb-worker", message),
    onDuckdbWorkerMessage: (callback) => electron_1.ipcRenderer.on("duckdb-worker-message", callback),
    importCsv: () => electron_1.ipcRenderer.invoke("import-csv-dialog"),
    openXlsx: () => electron_1.ipcRenderer.invoke("open-xlsx-dialog"),
    getLogs: () => electron_1.ipcRenderer.invoke("get-logs"),
});
