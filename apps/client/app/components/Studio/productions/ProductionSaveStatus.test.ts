import { describe, expect, it } from 'vitest';
import { mergeSaveStatus } from './ProductionSaveStatus';

describe('mergeSaveStatus', () => {
  it('reports a problem before work in flight', () => {
    expect(mergeSaveStatus([{ kind: 'saving' }, { kind: 'error', message: 'No' }])).toEqual({
      kind: 'error',
      message: 'No',
    });
  });

  it('reports saving before pending', () => {
    expect(mergeSaveStatus([{ kind: 'pending' }, { kind: 'saving' }])).toEqual({ kind: 'saving' });
  });

  it('is saved when nothing is outstanding', () => {
    expect(mergeSaveStatus([])).toEqual({ kind: 'saved' });
    expect(mergeSaveStatus([{ kind: 'saved' }])).toEqual({ kind: 'saved' });
  });
});
