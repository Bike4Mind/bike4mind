import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaApiClient } from './MediaApiClient';
import { pickAndUploadImage, sniffImageMime } from './uploadPickedImage';

const showOpenDialog = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ dialog: { showOpenDialog } }));

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  showOpenDialog.mockReset();
  await Promise.all(cleanup.splice(0).map(run => run()));
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const api = {} as ConstructorParameters<typeof MediaApiClient>[0];

async function pickFile(name: string, bytes: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), 'upload-picked-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, name);
  await writeFile(path, bytes);
  showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path] });
}

describe('pickAndUploadImage', () => {
  it('uploads the picked image with its sniffed type', async () => {
    await pickFile('shoe.png', PNG);
    const upload = vi
      .spyOn(MediaApiClient.prototype, 'uploadFile')
      .mockResolvedValue({ id: 'file-1' } as Awaited<ReturnType<MediaApiClient['uploadFile']>>);
    expect(await pickAndUploadImage({ api, title: 'Upload', stillCurrent: () => true })).toEqual({
      fileId: 'file-1',
      name: 'shoe.png',
    });
    expect(upload).toHaveBeenCalledWith('shoe.png', 'image/png', expect.any(Buffer));
    expect(showOpenDialog.mock.calls[0]![0].filters[0].extensions).toEqual(['png', 'jpg', 'jpeg', 'webp']);
  });

  it('answers null when the dialog is cancelled', async () => {
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await pickAndUploadImage({ api, title: 'Upload', stillCurrent: () => true })).toBeNull();
  });

  it('refuses a file that is not an image without uploading', async () => {
    await pickFile('notes.png', Buffer.from('plain text'));
    const upload = vi.spyOn(MediaApiClient.prototype, 'uploadFile');
    await expect(pickAndUploadImage({ api, title: 'Upload', stillCurrent: () => true })).rejects.toThrow(
      'Choose a PNG, JPEG, or WebP image.'
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it('stops when the account changed during the pick', async () => {
    await pickFile('shoe.png', PNG);
    const upload = vi.spyOn(MediaApiClient.prototype, 'uploadFile');
    await expect(pickAndUploadImage({ api, title: 'Upload', stillCurrent: () => false })).rejects.toThrow(
      'Account changed.'
    );
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('sniffImageMime', () => {
  it('reads the magic bytes', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff]))).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('RIFF0000WEBP'))).toBe('image/webp');
    expect(sniffImageMime(Buffer.from('GIF89a'))).toBeNull();
  });
});
