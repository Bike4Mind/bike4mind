import { describe, expect, it, vi } from 'vitest';
import { readTurnMarker, TurnMarkers, type TurnMarkerStore } from './turnMarkers';

describe('TurnMarkers', () => {
  it('never lets a turn removal land after the next turn wrote its marker', async () => {
    const files = new Map<string, string>();
    let releaseFirstWrite: () => void = () => undefined;
    const firstWrite = new Promise<void>(resolve => (releaseFirstWrite = resolve));
    let writes = 0;
    const store: TurnMarkerStore = {
      writeTurnMarker: async (id, text) => {
        writes += 1;
        if (writes === 1) await firstWrite;
        files.set(id, text);
      },
      deleteTurnMarker: async id => {
        files.delete(id);
      },
    };
    const markers = new TurnMarkers(store, { warn: () => undefined });

    markers.start('s', { replyId: 'r1', startedAt: 'then' });
    markers.end('s');
    markers.start('s', { replyId: 'r2', startedAt: 'now' });
    releaseFirstWrite();
    await markers.written('s');

    expect(readTurnMarker(files.get('s') ?? '')).toEqual({ replyId: 'r2', startedAt: 'now' });
  });

  it('logs a failed write and carries on, so the turn is never failed by it', async () => {
    const warn = vi.fn();
    const deleteTurnMarker = vi.fn(async () => undefined);
    const markers = new TurnMarkers(
      {
        writeTurnMarker: async () => {
          throw new Error('disk full');
        },
        deleteTurnMarker,
      },
      { warn }
    );

    markers.start('s', { replyId: 'r1', startedAt: 'now' });
    await expect(markers.written('s')).resolves.toBeUndefined();
    markers.end('s');
    await markers.written('s');

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(deleteTurnMarker).toHaveBeenCalledWith('s');
  });
});

describe('readTurnMarker', () => {
  it('reads a whole marker, and gives null for one it cannot read', () => {
    expect(readTurnMarker('{"replyId":"r1","startedAt":"now"}')).toEqual({ replyId: 'r1', startedAt: 'now' });
    expect(readTurnMarker('{"replyId":')).toBeNull();
    expect(readTurnMarker('{"replyId":""}')).toBeNull();
    expect(readTurnMarker('')).toBeNull();
  });
});
