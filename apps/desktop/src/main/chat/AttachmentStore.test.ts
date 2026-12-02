import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStore } from './AttachmentStore';
import { TEXT_BYTE_CAP } from './attachments';

const intakeBarrier = vi.hoisted(() => ({
  path: null as string | null,
  wait: null as Promise<void> | null,
  entered: null as (() => void) | null,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (args[0] === intakeBarrier.path) {
        intakeBarrier.entered?.();
        await intakeBarrier.wait;
      }
      return actual.readFile(...args);
    },
  };
});

const SESSION = 'session-one';
const logger = { debug: () => undefined, warn: () => undefined };

let base: string;
let scratch: string;
let store: AttachmentStore;

beforeEach(async () => {
  intakeBarrier.path = null;
  intakeBarrier.wait = null;
  intakeBarrier.entered = null;
  const root = await mkdtemp(join(tmpdir(), 'b4m-attachments-'));
  base = join(root, 'attachments');
  scratch = join(root, 'files');
  await mkdtemp(join(tmpdir(), 'unused-'));
  await mkdir(scratch, { recursive: true });
  store = new AttachmentStore(base, logger);
});

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await rm(base, { recursive: true, force: true });
});

describe('AttachmentStore.add', () => {
  it('copies staged draft bytes to the materialized session without consuming a retry', async () => {
    const draftId = 'draft-one';
    const [attachment] = (
      await store.add(draftId, [{ source: 'bytes', name: 'notes.txt', data: new TextEncoder().encode('draft notes') }])
    ).attachments;
    await store.copyDraft(draftId, SESSION, [attachment.id]);
    expect((await store.read(SESSION, attachment.id))?.toString()).toBe('draft notes');
    expect((await store.read(draftId, attachment.id))?.toString()).toBe('draft notes');
    await store.disposeDraft(draftId);
    expect(await store.read(draftId, attachment.id)).toBeNull();
    expect((await store.read(SESSION, attachment.id))?.toString()).toBe('draft notes');
  });

  it("copies a conversation's files into another, skipping any already gone", async () => {
    const [attachment] = (
      await store.add(SESSION, [{ source: 'bytes', name: 'notes.txt', data: new TextEncoder().encode('kept') }])
    ).attachments;
    await store.copyToSession(SESSION, 'copy-session', [attachment.id, 'gone']);
    expect((await store.read('copy-session', attachment.id))?.toString()).toBe('kept');
    expect((await store.read(SESSION, attachment.id))?.toString()).toBe('kept');
    await expect(store.copyToSession(SESSION, 'copy-session', ['../escape'])).rejects.toThrow('invalid attachment id');
  });

  it('refuses transfers from persisted sessions or invalid attachment ids', async () => {
    await expect(store.copyDraft('persisted', SESSION, [])).rejects.toThrow('Invalid draft');
    await expect(store.copyDraft('draft-one', SESSION, ['../escape'])).rejects.toThrow('invalid attachment id');
  });

  it('stores a text file from disk and describes it', async () => {
    const path = join(scratch, 'notes.txt');
    await writeFile(path, 'hello\nworld\n', 'utf8');

    const result = await store.add(SESSION, [{ source: 'path', path }]);

    expect(result.rejected).toEqual([]);
    expect(result.attachments).toHaveLength(1);
    const [attachment] = result.attachments;
    expect(attachment).toMatchObject({ kind: 'text', name: 'notes.txt', mediaType: 'text/plain', sourceBytes: 12 });
    expect((await store.read(SESSION, attachment.id))?.toString('utf8')).toBe('hello\nworld\n');
  });

  // The point of the path route: a 50MB log must not be pulled into main to be thrown away.
  it('reads only the cap from a file far larger than it', async () => {
    const path = join(scratch, 'big.log');
    const line = 'x'.repeat(99) + '\n';
    await writeFile(path, line.repeat(3000), 'utf8');

    const [attachment] = (await store.add(SESSION, [{ source: 'path', path }])).attachments;

    expect(attachment.truncated).toBe(true);
    expect(attachment.sourceBytes).toBe(300_000);
    expect(attachment.byteSize).toBeLessThan(TEXT_BYTE_CAP + 500);
    const stored = (await store.read(SESSION, attachment.id))?.toString('utf8') ?? '';
    expect(stored).toContain('truncated');
  });

  it('stores pasted image bytes under the media type the clipboard gave', async () => {
    const result = await store.add(SESSION, [
      { source: 'bytes', name: 'pasted.png', mediaType: 'image/png', data: new Uint8Array([1, 2, 3, 4]) },
    ]);

    expect(result.attachments[0]).toMatchObject({ kind: 'image', mediaType: 'image/png', byteSize: 4 });
  });

  it('keeps the good files and reports the rest', async () => {
    const good = join(scratch, 'ok.txt');
    const bad = join(scratch, 'bad.dat');
    await writeFile(good, 'fine', 'utf8');
    await writeFile(bad, Buffer.from([0x00, 0x01, 0x02]));

    const result = await store.add(SESSION, [
      { source: 'path', path: good },
      { source: 'path', path: bad },
    ]);

    expect(result.attachments).toHaveLength(1);
    expect(result.rejected).toEqual([{ name: 'bad.dat', reason: expect.stringContaining('binary') }]);
  });

  it('reports a missing file instead of throwing', async () => {
    const result = await store.add(SESSION, [{ source: 'path', path: join(scratch, 'nope.txt') }]);
    expect(result.attachments).toEqual([]);
    expect(result.rejected).toHaveLength(1);
  });

  it('caps how many attachments one turn can take', async () => {
    const inputs = Array.from({ length: 12 }, (_, index) => ({
      source: 'bytes' as const,
      name: `f${index}.txt`,
      data: new Uint8Array([0x61]),
    }));

    const result = await store.add(SESSION, inputs);

    expect(result.attachments).toHaveLength(10);
    expect(result.rejected.at(-1)?.reason).toContain('10 attachments');
  });
});

describe('AttachmentStore lifecycle', () => {
  it('returns null for an attachment that is gone', async () => {
    expect(await store.read(SESSION, 'missing-id')).toBeNull();
  });

  it('refuses an id that would escape the session directory', async () => {
    await expect(store.read(SESSION, '../../../etc/passwd')).rejects.toThrow(/invalid attachment id/);
    await expect(store.read('../elsewhere', 'abc')).rejects.toThrow(/invalid session id/);
  });

  it('discards one attachment', async () => {
    const [attachment] = (await store.add(SESSION, [{ source: 'bytes', name: 'a.txt', data: new Uint8Array([0x61]) }]))
      .attachments;

    await store.discard(SESSION, attachment.id);

    expect(await store.read(SESSION, attachment.id)).toBeNull();
  });

  // Every "that image is no longer available" answer goes through locate.
  it('locates a stored attachment, then reports a discarded one as gone', async () => {
    const [attachment] = (
      await store.add(SESSION, [
        { source: 'bytes', name: 'a.png', mediaType: 'image/png', data: new Uint8Array([1, 2]) },
      ])
    ).attachments;

    const path = await store.locate(SESSION, attachment.id);
    expect(path).toBe(join(base, SESSION, attachment.id));
    expect((await stat(path!)).isFile()).toBe(true);

    await store.discard(SESSION, attachment.id);

    expect(await store.locate(SESSION, attachment.id)).toBeNull();
  });

  it('locates nothing for an id that would escape the session directory', async () => {
    expect(await store.locate(SESSION, '../../../etc/passwd')).toBeNull();
    expect(await store.locate('../elsewhere', 'abc')).toBeNull();
  });

  // Only ENOENT means gone; an I/O failure must not be swallowed as "no longer available".
  it('rethrows a stat failure that is not ENOENT', async () => {
    await mkdir(base, { recursive: true });
    await writeFile(join(base, SESSION), '', 'utf8');

    await expect(store.locate(SESSION, 'abc')).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('deletes everything a conversation owns', async () => {
    await store.add(SESSION, [{ source: 'bytes', name: 'a.txt', data: new Uint8Array([0x61]) }]);
    await store.deleteSession(SESSION);
    await expect(readdir(join(base, SESSION))).rejects.toThrow();
  });

  // An attachment added to the composer and then removed is unreachable once a turn is sent.
  it('prunes files no message references', async () => {
    const kept = (await store.add(SESSION, [{ source: 'bytes', name: 'a.txt', data: new Uint8Array([0x61]) }]))
      .attachments[0];
    const dropped = (await store.add(SESSION, [{ source: 'bytes', name: 'b.txt', data: new Uint8Array([0x62]) }]))
      .attachments[0];

    await store.prune(SESSION, new Set([kept.id]));

    expect(await store.read(SESSION, kept.id)).not.toBeNull();
    expect(await store.read(SESSION, dropped.id)).toBeNull();
  });

  it('pruning a session with no attachments is a no-op', async () => {
    await expect(store.prune('never-used', new Set())).resolves.toBeUndefined();
  });

  it('refuses a folder with advice that names the other feature', async () => {
    const result = await store.add(SESSION, [{ source: 'path', path: scratch }]);
    expect(result.rejected[0].reason).toContain('folder');
  });
});

describe('AttachmentStore image handling', () => {
  it('passes an oversized image to the injected shrinker', async () => {
    const shrunk = Buffer.alloc(64, 0x41);
    const shrinking = new AttachmentStore(base, logger, () => ({ bytes: shrunk, mediaType: 'image/jpeg' }));
    const path = join(scratch, 'shot.png');
    await writeFile(path, Buffer.alloc(8 * 1024 * 1024, 0x41));

    const [attachment] = (await shrinking.add(SESSION, [{ source: 'path', path }])).attachments;

    expect(attachment.mediaType).toBe('image/jpeg');
    expect(attachment.byteSize).toBe(64);
    expect(attachment.sourceBytes).toBe(8 * 1024 * 1024);
    expect((await readFile(join(base, SESSION, attachment.id))).length).toBe(64);
  });
});

describe('AttachmentStore staged upload classification', () => {
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  async function stage(name: string, bytes: Buffer): Promise<string> {
    await mkdir(store.stagingDirectory, { recursive: true });
    const path = join(store.stagingDirectory, name);
    await writeFile(path, bytes);
    return path;
  }

  it('stores text bytes as text when the upload declares an image type', async () => {
    const path = await stage('notes.txt', Buffer.from('not an image'));

    const result = await store.addStaged(SESSION, { path, name: 'notes.txt', mediaType: 'image/png' });

    expect(result.attachments[0]).toMatchObject({ kind: 'text', name: 'notes.txt' });
  });

  it('stores real image bytes as an image whatever the name says', async () => {
    const path = await stage('upload.bin', Buffer.concat([PNG_SIGNATURE, Buffer.alloc(8, 0)]));

    const result = await store.addStaged(SESSION, { path, name: 'upload', mediaType: 'image/png' });

    expect(result.attachments[0]).toMatchObject({ kind: 'image', mediaType: 'image/png' });
  });
});

describe('discarded draft intake', () => {
  it('refuses a picker result arriving after disposal without recreating its directory', async () => {
    const id = 'draft-late-picker';
    const file = join(scratch, 'private.txt');
    await writeFile(file, 'private draft bytes');
    await store.disposeDraft(id);
    await expect(store.add(id, [{ source: 'path', path: file }])).rejects.toThrow('discarded');
    await expect(stat(join(base, id))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('settles an active file read before disposal completes and removes its files', async () => {
    const id = 'draft-active-intake';
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    const path = join(scratch, 'private.png');
    await writeFile(path, Buffer.alloc(8 * 1024 * 1024, 0x41));
    intakeBarrier.path = path;
    intakeBarrier.wait = barrier;
    intakeBarrier.entered = entered;
    const shrinking = new AttachmentStore(base, logger, () => ({
      bytes: Buffer.from('private image'),
      mediaType: 'image/jpeg',
    }));
    const writing = shrinking.add(id, [{ source: 'path', path }]);
    const rejected = expect(writing).rejects.toThrow('discarded');
    await started;
    const disposing = shrinking.disposeDraft(id);
    release();
    await rejected;
    await disposing;
    await expect(stat(join(base, id))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(shrinking.add(id, [])).rejects.toThrow('discarded');
  });

  it('leaves ordinary persisted-session deletion reusable', async () => {
    await store.deleteSession(SESSION);
    const added = await store.add(SESSION, [
      { source: 'bytes', name: 'notes.txt', data: new TextEncoder().encode('persisted') },
    ]);
    expect(added.attachments).toHaveLength(1);
    expect(await store.read(SESSION, added.attachments[0].id)).toEqual(Buffer.from('persisted'));
  });
});
