import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld(
  'electronAPI',
  {
    sendToDuckdbWorker: (message: any) => ipcRenderer.send("send-to-duckdb-worker", message),
    onDuckdbWorkerMessage: (callback: (event: Electron.IpcRendererEvent, ...args: any[]) => void) => ipcRenderer.on("duckdb-worker-message", callback),
    importCsv: () => ipcRenderer.invoke("import-csv-dialog"),
    openXlsx: () => ipcRenderer.invoke("open-xlsx-dialog"),
    getLogs: () => ipcRenderer.invoke("get-logs"),
  }
);