import { describe, expect, it } from 'vitest';
import { ipcErrorDetail } from './ipcErrorDetail';

describe('ipcErrorDetail', () => {
  it('strips the wrapper Electron adds to a rejected IPC call', () => {
    const wrapped = new Error("Error invoking remote method 'chat:addAttachments': Error: That file is too large.");
    expect(ipcErrorDetail(wrapped)).toBe('That file is too large.');
  });

  it('leaves any other message as it is', () => {
    expect(ipcErrorDetail(new Error('disk full'))).toBe('disk full');
    expect(ipcErrorDetail('plain')).toBe('plain');
  });
});
