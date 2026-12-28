import { contextBridge, ipcRenderer } from 'electron';
import type { ProductionExportBridge } from '@shared/productionExport';

/** Spelled out for the same reason as MINI_CHANNELS (mini.ts); bridges.test.ts holds them equal to IPC_CHANNELS. */
export const PRODUCTION_EXPORT_CHANNELS = {
  productionExportJob: 'production-export:job',
  productionExportRead: 'production-export:read',
  productionExportWrite: 'production-export:write',
  productionExportProgress: 'production-export:progress',
  productionExportFinish: 'production-export:finish',
} as const;

// Main answers these on this one window's own ipc (localExport/exportWindow.ts), so no other renderer can call them.
const bridge: ProductionExportBridge = {
  job: () => ipcRenderer.invoke(PRODUCTION_EXPORT_CHANNELS.productionExportJob),
  read: (fileId, start, end) => ipcRenderer.invoke(PRODUCTION_EXPORT_CHANNELS.productionExportRead, fileId, start, end),
  write: (position, data) => ipcRenderer.invoke(PRODUCTION_EXPORT_CHANNELS.productionExportWrite, position, data),
  progress: fraction => ipcRenderer.invoke(PRODUCTION_EXPORT_CHANNELS.productionExportProgress, fraction),
  finish: failure => ipcRenderer.invoke(PRODUCTION_EXPORT_CHANNELS.productionExportFinish, failure),
};

// Key must stay in sync with the Window declaration in src/preload/index.d.ts.
contextBridge.exposeInMainWorld('b4mProductionExport', bridge);
