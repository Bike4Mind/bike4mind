import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logProcessExits } from './processExits';

describe('logProcessExits', () => {
  const host = new EventEmitter();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  beforeEach(() => logProcessExits(host));
  afterEach(() => {
    host.removeAllListeners();
    warn.mockClear();
  });

  it('writes the type, the reason and the exit code, and nothing else', () => {
    host.emit(
      'child-process-gone',
      {},
      { type: 'GPU', reason: 'crashed', exitCode: 5, serviceName: 'secret', name: 'x' }
    );
    host.emit('render-process-gone', {}, { url: 'https://example.com' }, { reason: 'oom', exitCode: 9 });
    expect(warn.mock.calls).toEqual([
      ['PROCESS: GPU ended: crashed, exit code 5'],
      ['PROCESS: Renderer ended: oom, exit code 9'],
    ]);
  });

  it('leaves out a clean exit, except of the GPU process', () => {
    host.emit('child-process-gone', {}, { type: 'Utility', reason: 'clean-exit', exitCode: 0 });
    host.emit('render-process-gone', {}, {}, { reason: 'clean-exit', exitCode: 0 });
    expect(warn).not.toHaveBeenCalled();
    host.emit('child-process-gone', {}, { type: 'GPU', reason: 'clean-exit', exitCode: 0 });
    expect(warn).toHaveBeenCalledExactlyOnceWith('PROCESS: GPU ended: clean-exit, exit code 0');
  });
});
