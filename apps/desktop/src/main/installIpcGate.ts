import { ipcMain } from 'electron';
import { installIpcSenderGate } from './ipcGate';

// Side-effect module: main/index.ts imports it right after bootstrapIdentity, so the gate wraps ipcMain before any other
// module can register a handler (ipcGate.ts). ipcGate.test.ts holds it to that place.
installIpcSenderGate(ipcMain);
