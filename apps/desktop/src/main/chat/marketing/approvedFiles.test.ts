import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { StudioDeliverable } from '@bike4mind/common';
import { APPROVED_FOLDER_NAME, saveApprovedFiles, type ApprovedFileSources } from './approvedFiles';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

function sources(files: Record<string, { mime: string; bytes: Buffer }>): ApprovedFileSources {
  return {
    files: {
      get: vi.fn(async (id: string) => {
        const file = files[id];
        if (!file) throw new Error(`no file ${id}`);
        return {
          mime_type: file.mime,
          moderation_status: 'clean',
          download_url: `https://files.test/${id}`,
          file_size: file.bytes.length,
        };
      }),
    } as unknown as ApprovedFileSources['files'],
    media: {
      openVideoDownload: vi.fn(async (url: string) => ({
        stream: Readable.from([files[url.split('/').pop() ?? '']?.bytes ?? Buffer.alloc(0)]),
      })),
    } as unknown as ApprovedFileSources['media'],
  };
}

async function save(deliverables: StudioDeliverable[], files: Record<string, { mime: string; bytes: Buffer }>) {
  const downloads = await mkdtemp(join(tmpdir(), 'b4m-approved-'));
  const folder = await saveApprovedFiles(
    sources(files),
    { id: 'prod1', title: 'Tags ship', deliverables, socialCopy: { x: 'Tags.' } },
    downloads
  );
  expect(folder.startsWith(join(downloads, APPROVED_FOLDER_NAME))).toBe(true);
  return (await readdir(folder)).sort();
}

describe('saveApprovedFiles', () => {
  it('saves carousel frames under numbered names, so frames of one aspect never collide', async () => {
    const names = await save(
      [0, 1, 2].map(order => ({ kind: 'image', aspectRatio: '4:5', fileId: `f${order}`, order })),
      {
        f0: { mime: 'image/png', bytes: PNG },
        f1: { mime: 'image/png', bytes: PNG },
        f2: { mime: 'image/png', bytes: PNG },
      }
    );

    expect(names).toEqual(['4x5-frame-1.png', '4x5-frame-2.png', '4x5-frame-3.png', 'captions.txt']);
  });

  it('saves an image post once even when it names itself as its poster', async () => {
    const names = await save(
      [
        { kind: 'image', aspectRatio: '1:1', fileId: 'sq', posterFileId: 'sq' },
        { kind: 'image', aspectRatio: '4:5', fileId: 'pt' },
      ],
      { sq: { mime: 'image/png', bytes: PNG }, pt: { mime: 'image/png', bytes: PNG } }
    );

    expect(names).toEqual(['1x1.png', '4x5.png', 'captions.txt']);
  });

  it('still refuses an image where a video cut is expected', async () => {
    await expect(
      save([{ kind: 'video', aspectRatio: '9:16', fileId: 'v', durationMs: 18_000 }], {
        v: { mime: 'image/png', bytes: PNG },
      })
    ).rejects.toThrow(/not a video file/);
    await expect(
      save([{ kind: 'image', aspectRatio: '1:1', fileId: 'v' }], { v: { mime: 'video/mp4', bytes: MP4 } })
    ).rejects.toThrow(/not an image file/);
  });
});
