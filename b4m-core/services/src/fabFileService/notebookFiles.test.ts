import { describe, it, expect, vi } from 'vitest';
import type { IFabFileDocument } from '@bike4mind/common';
import { readNotebookFiles, type NotebookFilesAdapter } from './notebookFiles';

const OWNER = 'owner';
const READER = 'reader';

const file = (id: string) =>
  ({
    id,
    userId: OWNER,
    fileName: `${id}.txt`,
    mimeType: 'text/plain',
    filePath: `${id}.txt`,
    moderationStatus: 'clean',
    tags: [],
  }) as unknown as IFabFileDocument;

const read = async (
  userId: string,
  {
    findAccessibleById,
    generateSignedUrl = async (path: string) => `https://files.example/${path}`,
    messages = [{ fabFileIds: ['a', 'b'], attachmentsSentBy: OWNER }],
  }: {
    findAccessibleById: (id: string) => Promise<IFabFileDocument | null>;
    generateSignedUrl?: (path: string) => Promise<string>;
    messages?: { fabFileIds: string[]; attachmentsSentBy: string }[];
  }
) => {
  const warn = vi.fn();
  const adapters = {
    db: {
      users: { findById: async (id: string) => ({ id }) },
      adminSettings: { findBySettingName: async () => null, getSettingsValue: async () => undefined },
      fabFiles: { shareable: { findAccessibleById: (_user: unknown, id: string) => findAccessibleById(id) } },
    },
    storage: { generateSignedUrl },
    logger: { warn },
  } as unknown as NotebookFilesAdapter;
  const result = await readNotebookFiles(
    userId,
    {
      session: { userId: OWNER },
      messages,
      linkedFiles: [file('a'), file('b')],
    },
    adapters
  );
  return { ...result, warn };
};

describe('readNotebookFiles', () => {
  it('leaves out, uncounted and logged, a file whose read fails for another reason', async () => {
    const error = new Error('connection reset');

    const { files, omittedCount, warn } = await read(OWNER, {
      findAccessibleById: async id => {
        if (id === 'b') throw error;
        return file(id);
      },
    });

    // No reduced record for `b`: only the full read of `a` comes back.
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ id: 'a', userId: OWNER });
    expect(omittedCount).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.any(String), { fileId: 'b', error });
  });

  it('gives the reduced record for a file only the notebook opens', async () => {
    const { files, omittedCount, warn } = await read(READER, { findAccessibleById: async () => null });

    expect(files.map(f => f.id)).toEqual(['a', 'b']);
    expect(files[0]).not.toHaveProperty('userId');
    expect(omittedCount).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('counts a file the caller may not open and the notebook does not', async () => {
    const { files, omittedCount, warn } = await read(READER, {
      messages: [{ fabFileIds: ['a'], attachmentsSentBy: OWNER }],
      findAccessibleById: async () => null,
    });

    expect(files.map(f => f.id)).toEqual(['a']);
    expect(omittedCount).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still lists the other files when signing a reduced record fails', async () => {
    const { files, omittedCount, warn } = await read(READER, {
      findAccessibleById: async () => null,
      generateSignedUrl: async path => {
        if (path === 'b.txt') throw new Error('signing failed');
        return `https://files.example/${path}`;
      },
    });

    expect(files.map(f => f.id)).toEqual(['a']);
    expect(omittedCount).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ fileId: 'b' }));
  });
});
