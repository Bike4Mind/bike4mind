import { describe, it, expect, beforeEach } from 'vitest';
import { KnowledgeType } from '@bike4mind/common';
import { FabFile } from '../models/content/FabFileModel';
import { setupMongoTest } from '../__test__/utils';
import { migrateLowercaseFields } from './lowercaseField';

const makeFile = (fileName: string) =>
  FabFile.create({ userId: 'user-1', fileName, type: KnowledgeType.FILE, mimeType: 'text/plain' });

const lowerOf = async (id: unknown) => (await FabFile.findById(id).lean<{ fileNameLower?: string }>())?.fileNameLower;

describe('addLowercaseField on FabFile', () => {
  setupMongoTest();

  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('sets fileNameLower on save', async () => {
    const file = await makeFile('TestFile.TXT');
    expect(await lowerOf(file._id)).toBe('testfile.txt');
  });

  it('keeps fileNameLower in step on updateOne and findOneAndUpdate', async () => {
    const file = await makeFile('Original.txt');

    await FabFile.updateOne({ _id: file._id }, { $set: { fileName: 'Updated.TXT' } });
    expect(await lowerOf(file._id)).toBe('updated.txt');

    await FabFile.findOneAndUpdate({ _id: file._id }, { $set: { fileName: 'Again.PDF' } });
    expect(await lowerOf(file._id)).toBe('again.pdf');
  });

  it('declares the fileNameLower index', () => {
    expect(FabFile.schema.indexes().some(([keys]) => keys.fileNameLower === 1)).toBe(true);
  });

  it('backfills documents written without the hook', async () => {
    await FabFile.collection.insertMany([
      { userId: 'user-1', fileName: 'Raw.TXT', type: KnowledgeType.FILE },
      { userId: 'user-1', fileName: 'Other.md', type: KnowledgeType.FILE },
    ]);

    expect(await migrateLowercaseFields(FabFile, ['fileName'], 1)).toBe(2);
    const rows = await FabFile.find({}).lean<{ fileName: string; fileNameLower?: string }[]>();
    expect(rows.map(row => row.fileNameLower).sort()).toEqual(['other.md', 'raw.txt']);
  });
});
