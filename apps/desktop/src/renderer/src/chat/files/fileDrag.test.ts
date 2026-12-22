import { describe, expect, it } from 'vitest';
import { FILE_DRAG_TYPE, carriesFile, draggedFileId } from './fileDrag';

const transfer = (data: Record<string, string>) => ({
  types: Object.keys(data),
  getData: (type: string) => data[type] ?? '',
});

describe('fileDrag', () => {
  it('reads a valid id from our own type', () => {
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: 'abc123' }))).toBe('abc123');
  });

  it('ignores foreign drags, including OS files and session rows', () => {
    expect(carriesFile(['Files'])).toBe(false);
    expect(draggedFileId(transfer({ Files: '', 'text/plain': 'abc' }))).toBeUndefined();
    expect(draggedFileId(transfer({ 'application/x-b4m-session': 'abc' }))).toBeUndefined();
  });

  it('rejects empty, whitespace-bearing and oversize ids', () => {
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: '   ' }))).toBeUndefined();
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: 'a b' }))).toBeUndefined();
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: 'x'.repeat(201) }))).toBeUndefined();
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: 'x'.repeat(65) }))).toBeUndefined();
    expect(draggedFileId(transfer({ [FILE_DRAG_TYPE]: '../x' }))).toBeUndefined();
  });
});
