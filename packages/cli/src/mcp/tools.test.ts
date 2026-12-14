import { constants } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { B4mApiError } from '@bike4mind/sdk';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { B4mApiClient } from './b4mApiClient';
import { NotAuthenticatedError } from '../auth/ApiClient';
import {
  TOOL_NAMES,
  registerTools,
  listFiles,
  createNotebook,
  renameNotebook,
  cloneNotebook,
  deleteNotebook,
  listProjects,
  getProject,
  createProject,
  generateSoundEffect,
  textToSpeech,
  uploadFile,
} from './tools';

const mockOpen = vi.fn();
vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  open: (...a: unknown[]) => mockOpen(...a),
  realpath: (p: string) => mockRealpath(p),
}));
const mockRealpath = vi.fn(async (p: string) => p);

const mockClient = (overrides: Partial<Record<keyof B4mApiClient, unknown>>): B4mApiClient =>
  ({ baseURL: 'http://localhost:3000', ...overrides }) as unknown as B4mApiClient;

describe('TOOL_NAMES', () => {
  it('exposes exactly the registered tools', () => {
    expect(TOOL_NAMES).toEqual([
      'get_notebook',
      'create_notebook',
      'rename_notebook',
      'clone_notebook',
      'delete_notebook',
      'list_projects',
      'get_project',
      'create_project',
      'discover_lakes',
      'follow_lake',
      'unfollow_lake',
      'list_files',
      'get_file',
      'upload_file',
      'generate_sound_effect',
      'text_to_speech',
      'create_artifact',
      'bob_read_site',
      'bob_compare_sites',
      'bob_recheck',
      'get_bob_report',
      'get_bob_comparison',
      'list_bob_reports',
      'bob_runs_left',
      'list_research_configs',
      'create_research_config',
      'update_research_config',
      'move_research_site',
      'delete_research_config',
      'run_research',
      'get_research_run',
      'list_research_runs',
      'list_research_proposals',
      'decide_research_proposal',
      'get_lake_config_history',
      'undo_lake_change',
      'list_functions',
      'call_function',
    ]);
  });
});

describe('tool handlers', () => {
  const raw = { id: 'n2', name: 'NB', lastUsedModel: 'gpt', createdAt: 'c', updatedAt: 'u', extra: 'x' };
  const summary = { id: 'n2', name: 'NB', model: 'gpt', createdAt: 'c', updatedAt: 'u' };

  it('rename_notebook renames and returns the summary', async () => {
    const rename = vi.fn().mockResolvedValue(raw);
    const result = await renameNotebook(mockClient({ renameNotebook: rename }), { notebookId: 'n1', name: 'NB' });
    expect(rename).toHaveBeenCalledWith('n1', 'NB');
    expect(result).toEqual(summary);
  });

  it('clone_notebook returns the summary of the new notebook', async () => {
    const clone = vi.fn().mockResolvedValue(raw);
    const result = await cloneNotebook(mockClient({ cloneNotebook: clone }), { notebookId: 'n1' });
    expect(clone).toHaveBeenCalledWith('n1');
    expect(result).toEqual(summary);
  });

  it('delete_notebook deletes with confirm: true', async () => {
    const del = vi.fn().mockResolvedValue({ newLastNotebookId: 'n9' });
    const result = await deleteNotebook(mockClient({ deleteNotebook: del }), { notebookId: 'n1', confirm: true });
    expect(del).toHaveBeenCalledWith('n1');
    expect(result).toEqual({ deleted: true, notebookId: 'n1', newLastNotebookId: 'n9' });
  });

  it.each([false, undefined])('delete_notebook refuses confirm: %s without calling the API', async confirm => {
    const del = vi.fn();
    await expect(deleteNotebook(mockClient({ deleteNotebook: del }), { notebookId: 'n1', confirm })).rejects.toThrow(
      'confirm: true'
    );
    expect(del).not.toHaveBeenCalled();
  });

  it('list_files forwards the requested page so a client can page past hasMore', async () => {
    const list = vi.fn().mockResolvedValue({ data: [], hasMore: false });
    const client = mockClient({ listFiles: list });

    await listFiles(client, { limit: 25, page: 3 });

    expect(list).toHaveBeenCalledWith({ limit: 25, page: 3 });
  });

  it('upload_file sends bytes to the presign and returns pending ingestion', async () => {
    const requestFileUpload = vi.fn().mockResolvedValue({ files: [{ fileId: 'f1', url: 'https://s3.example/put' }] });
    const uploadFileBytes = vi.fn().mockResolvedValue(undefined);
    const attachFileToProject = vi.fn().mockResolvedValue(undefined);
    const result = await uploadFile(
      mockClient({
        requestFileUpload,
        uploadFileBytes,
        attachFileToProject,
        getOwnKeyScopes: vi.fn().mockResolvedValue(undefined),
      }),
      { base64: 'YWJj', name: 'note.txt', projectId: 'p1' }
    );
    expect(requestFileUpload).toHaveBeenCalledWith({ fileName: 'note.txt', fileSize: 3, mimeType: 'text/plain' });
    expect(uploadFileBytes).toHaveBeenCalledWith('https://s3.example/put', Buffer.from('abc'), 'text/plain');
    expect(attachFileToProject).toHaveBeenCalledWith('f1', 'p1');
    expect(result).toEqual({ fileId: 'f1', ingestionState: 'pending' });
  });

  it('upload_file rejects ambiguous or empty bytes before presigning', async () => {
    const requestFileUpload = vi.fn();
    const client = mockClient({ requestFileUpload });
    await expect(uploadFile(client, { path: 'a.txt', base64: 'YWJj' })).rejects.toThrow('exactly one');
    await expect(uploadFile(client, { base64: '!!!', name: 'a.txt' })).rejects.toThrow('valid base64');
    expect(requestFileUpload).not.toHaveBeenCalled();
  });

  it('upload_file reports the file id when an association fails after upload', async () => {
    const client = mockClient({
      requestFileUpload: vi.fn().mockResolvedValue({ files: [{ fileId: 'f1', url: 'https://s3.example/put' }] }),
      uploadFileBytes: vi.fn().mockResolvedValue(undefined),
      attachFileToProject: vi.fn().mockRejectedValue(new Error('not permitted')),
      getOwnKeyScopes: vi.fn().mockResolvedValue(undefined),
    });
    await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).rejects.toThrow(
      'File f1 was uploaded but association failed: not permitted'
    );
  });

  describe('upload_file edge cases', () => {
    const fileHandle = (isFile: boolean, size: number, contents = Buffer.from('abc')) => {
      const handle = {
        stat: vi.fn().mockResolvedValue({ isFile: () => isFile, size }),
        readFile: vi.fn().mockResolvedValue(contents),
        close: vi.fn().mockResolvedValue(undefined),
      };
      mockOpen.mockResolvedValue(handle);
      return handle;
    };
    const presign = () => vi.fn().mockResolvedValue({ files: [{ fileId: 'f1', url: 'https://s3.example/put' }] });
    const uploadClient = (overrides: Partial<Record<keyof B4mApiClient, unknown>> = {}) =>
      mockClient({
        requestFileUpload: presign(),
        uploadFileBytes: vi.fn().mockResolvedValue(undefined),
        deleteFile: vi.fn().mockResolvedValue(undefined),
        getOwnKeyScopes: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      });

    it('reads a local path and infers the name from its basename', async () => {
      const handle = fileHandle(true, 3);
      const client = uploadClient();
      await uploadFile(client, { path: '/some/dir/report.txt' });
      expect(mockOpen).toHaveBeenCalledWith('/some/dir/report.txt', constants.O_RDONLY | constants.O_NONBLOCK);
      expect(handle.readFile).toHaveBeenCalledOnce();
      expect(handle.close).toHaveBeenCalledOnce();
      expect(client.requestFileUpload).toHaveBeenCalledWith({
        fileName: 'report.txt',
        fileSize: 3,
        mimeType: 'text/plain',
      });
    });

    it('refuses hidden files, hidden directories and links into them without opening them', async () => {
      mockOpen.mockClear();
      const client = uploadClient();
      await expect(uploadFile(client, { path: '/home/u/.env' })).rejects.toThrow('hidden');
      await expect(uploadFile(client, { path: '/home/u/.ssh/id_rsa' })).rejects.toThrow('hidden');
      mockRealpath.mockResolvedValueOnce('/home/u/.ssh/id_rsa');
      await expect(uploadFile(client, { path: '/home/u/key.txt' })).rejects.toThrow('hidden');
      expect(mockOpen).not.toHaveBeenCalled();
    });

    it('rejects a path that is not a regular file without reading it', async () => {
      const handle = fileHandle(false, 0);
      const client = uploadClient();
      await expect(uploadFile(client, { path: '/some/dir' })).rejects.toThrow('not a regular file');
      expect(handle.readFile).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledOnce();
      expect(client.requestFileUpload).not.toHaveBeenCalled();
    });

    it('rejects an oversize file without reading it', async () => {
      const handle = fileHandle(true, 100 * 1024 * 1024 + 1);
      await expect(uploadFile(uploadClient(), { path: '/big.bin' })).rejects.toThrow('upload limit');
      expect(handle.readFile).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledOnce();
    });

    it('rejects bytes that grew past the cap after stat and closes the handle', async () => {
      const handle = fileHandle(true, 3, Buffer.alloc(100 * 1024 * 1024 + 1));
      const client = uploadClient();
      await expect(uploadFile(client, { path: '/growing.txt' })).rejects.toThrow('upload limit');
      expect(handle.close).toHaveBeenCalledOnce();
      expect(client.requestFileUpload).not.toHaveBeenCalled();
    });

    it('deletes the pending file and names its id when the byte upload fails', async () => {
      const client = uploadClient({ uploadFileBytes: vi.fn().mockRejectedValue(new Error('boom')) });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt' })).rejects.toThrow(
        'Upload for file f1 failed: boom'
      );
      expect(client.deleteFile).toHaveBeenCalledWith('f1');
    });

    it('does not delete the file when association fails', async () => {
      const client = uploadClient({ attachFileToProject: vi.fn().mockRejectedValue(new Error('nope')) });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).rejects.toThrow(
        'association failed'
      );
      expect(client.deleteFile).not.toHaveBeenCalled();
    });

    it('keeps the scope hint when association is forbidden', async () => {
      const forbidden = new B4mApiError(403, { error: 'forbidden' }, new Headers());
      const client = uploadClient({ attachFileToProject: vi.fn().mockRejectedValue(forbidden) });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).rejects.toThrow(
        'association failed: API key forbidden'
      );
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).rejects.toThrow(
        'recommended scope: projects:write'
      );
    });

    it('still reports the upload failure when the cleanup delete fails', async () => {
      const client = uploadClient({
        uploadFileBytes: vi.fn().mockRejectedValue(new Error('boom')),
        deleteFile: vi.fn().mockRejectedValue(new Error('gone')),
      });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt' })).rejects.toThrow(
        'Upload for file f1 failed: boom'
      );
    });

    it('refuses an unsupported type before presigning', async () => {
      const client = uploadClient();
      await expect(uploadFile(client, { base64: 'YWJj', name: 'blob.zzunknown' })).rejects.toThrow(
        'Unsupported file type for blob.zzunknown'
      );
      await expect(uploadFile(client, { base64: 'YWJj', name: 'README' })).rejects.toThrow('pass contentType');
      expect(client.requestFileUpload).not.toHaveBeenCalled();
    });

    it('uses contentType for an extensionless name and ignores it when the extension is known', async () => {
      const client = uploadClient();
      await uploadFile(client, { base64: 'YWJj', name: 'README', contentType: 'text/plain' });
      await uploadFile(client, { base64: 'YWJj', name: 'a.txt', contentType: 'image/png' });
      expect(client.requestFileUpload).toHaveBeenNthCalledWith(1, {
        fileName: 'README',
        fileSize: 3,
        mimeType: 'text/plain',
      });
      expect(client.requestFileUpload).toHaveBeenNthCalledWith(2, {
        fileName: 'a.txt',
        fileSize: 3,
        mimeType: 'text/plain',
      });
    });

    it('accepts wrapped, unpadded and url-safe base64', async () => {
      const client = uploadClient();
      await uploadFile(client, { base64: 'YW\nJj', name: 'a.txt' });
      await uploadFile(client, { base64: '-_8', name: 'a.png' });
      expect(client.uploadFileBytes).toHaveBeenNthCalledWith(
        1,
        'https://s3.example/put',
        Buffer.from('abc'),
        'text/plain'
      );
      expect(client.uploadFileBytes).toHaveBeenNthCalledWith(
        2,
        'https://s3.example/put',
        Buffer.from([0xfb, 0xff]),
        'image/png'
      );
      await expect(uploadFile(client, { base64: 'YWJjZ', name: 'a.txt' })).rejects.toThrow('valid base64');
    });

    it('accepts a valid 10 MiB base64 upload without exhausting the regex stack', async () => {
      const contents = Buffer.alloc(10 * 1024 * 1024, 97);
      const client = uploadClient();
      await uploadFile(client, { base64: contents.toString('base64'), name: 'large.txt' });
      expect(client.requestFileUpload).toHaveBeenCalledWith({
        fileName: 'large.txt',
        fileSize: contents.length,
        mimeType: 'text/plain',
      });
      const [uploadUrl, uploadedBytes, mimeType] = vi.mocked(client.uploadFileBytes).mock.calls[0];
      expect(uploadUrl).toBe('https://s3.example/put');
      expect(uploadedBytes.equals(contents)).toBe(true);
      expect(mimeType).toBe('text/plain');
    });

    it('accepts exactly 100 MiB with padding and rejects one additional byte before presigning', async () => {
      const limit = 100 * 1024 * 1024;
      const client = uploadClient();
      await uploadFile(client, { base64: Buffer.alloc(limit).toString('base64'), name: 'limit.txt' });
      expect(client.requestFileUpload).toHaveBeenCalledWith({
        fileName: 'limit.txt',
        fileSize: limit,
        mimeType: 'text/plain',
      });
      vi.mocked(client.requestFileUpload).mockClear();
      await expect(
        uploadFile(client, {
          base64: Buffer.alloc(limit + 1).toString('base64'),
          name: 'over-limit.txt',
        })
      ).rejects.toThrow('upload limit');
      expect(client.requestFileUpload).not.toHaveBeenCalled();
    });

    it.each(['YQ==', 'YQ=', 'YQ', 'YWI=', 'YWI', 'YWJj', 'YR==', '-_8', 'Y W\nJj'])(
      'retains accepted base64 normalization for %s',
      async base64 => {
        const client = uploadClient();
        await uploadFile(client, { base64, name: 'note.txt' });
        expect(client.uploadFileBytes).toHaveBeenCalledWith(
          'https://s3.example/put',
          Buffer.from(base64, 'base64'),
          'text/plain'
        );
      }
    );

    it.each([' ', 'Y', 'YWJjZ', 'Y===', '====', 'Y=Q=', 'YQ===', 'Y!Q='])(
      'rejects malformed or empty base64 %s before presigning',
      async base64 => {
        const client = uploadClient();
        await expect(uploadFile(client, { base64, name: 'note.txt' })).rejects.toThrow('valid base64');
        expect(client.requestFileUpload).not.toHaveBeenCalled();
      }
    );

    it('rejects projectId before presigning when the key lacks projects:write', async () => {
      const client = uploadClient({ getOwnKeyScopes: vi.fn().mockResolvedValue(['files:write']) });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).rejects.toThrow(
        'projects:write'
      );
      expect(client.requestFileUpload).not.toHaveBeenCalled();
    });

    it('proceeds when the scope lookup fails', async () => {
      const client = uploadClient({
        getOwnKeyScopes: vi.fn().mockRejectedValue(new Error('network')),
        attachFileToProject: vi.fn().mockResolvedValue(undefined),
      });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).resolves.toEqual({
        fileId: 'f1',
        ingestionState: 'pending',
      });
    });

    it('fails when the presign returns no upload URL', async () => {
      const client = uploadClient({ requestFileUpload: vi.fn().mockResolvedValue({ files: [{ fileId: 'f1' }] }) });
      await expect(uploadFile(client, { base64: 'YWJj', name: 'a.txt' })).rejects.toThrow('no upload URL');
      expect(client.uploadFileBytes).not.toHaveBeenCalled();
    });
  });

  it('create_notebook defaults the name to "New Notebook" when omitted', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'nb1' });
    const client = mockClient({ createNotebook: create });

    await createNotebook(client, {});

    expect(create).toHaveBeenCalledWith({ name: 'New Notebook' });
  });

  it('create_notebook passes an explicit name through unchanged', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'nb1' });
    const client = mockClient({ createNotebook: create });

    await createNotebook(client, { name: 'My NB', projectId: 'p1' });

    expect(create).toHaveBeenCalledWith({ name: 'My NB', projectId: 'p1' });
  });

  it('create_notebook forwards a dataLakeId', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'nb1' });
    const client = mockClient({ createNotebook: create });

    await createNotebook(client, { dataLakeId: 'lake-1' });

    expect(create).toHaveBeenCalledWith({ name: 'New Notebook', dataLakeId: 'lake-1' });
  });

  it('list_projects projects each project to a summary and forwards search and page', async () => {
    const list = vi.fn().mockResolvedValue({
      data: [{ id: 'p1', name: 'Apollo', description: 'Moon', createdAt: 'c', updatedAt: 'u' }],
      hasMore: true,
    });
    const client = mockClient({ listProjects: list });

    const result = await listProjects(client, { search: 'apo', limit: 25, page: 2 });

    expect(list).toHaveBeenCalledWith({ search: 'apo', limit: 25, page: 2 });
    expect(result).toEqual({ projects: [{ id: 'p1', name: 'Apollo', createdAt: 'c' }], hasMore: true });
  });

  it('get_project returns the raw project document', async () => {
    const doc = { id: 'p1', name: 'Apollo', description: 'Moon', sessionIds: ['s1'] };
    const get = vi.fn().mockResolvedValue(doc);
    const client = mockClient({ getProject: get });

    expect(await getProject(client, { projectId: 'p1' })).toEqual(doc);
    expect(get).toHaveBeenCalledWith('p1');
  });

  it('create_project forwards its fields and returns a summary', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'p1', name: 'Apollo', description: 'Moon', createdAt: 'c' });
    const client = mockClient({ createProject: create });

    const args = { name: 'Apollo', description: 'Moon', sessionIds: ['s1'] };
    const result = await createProject(client, args);

    expect(create).toHaveBeenCalledWith(args);
    expect(result).toEqual({ id: 'p1', name: 'Apollo', createdAt: 'c' });
  });

  it('generate_sound_effect surfaces a persisted FabFile via the forwarded signed URL (no re-fetch)', async () => {
    const getFile = vi.fn();
    const client = mockClient({
      generateSoundEffect: vi.fn().mockResolvedValue({
        delivery: 'inline',
        audio: Buffer.from('abc').toString('base64'),
        contentType: 'audio/mpeg',
        saved: true,
        fabFileId: 'fab1',
        fileName: 'sound-effect.mp3',
        fileUrl: 'https://signed',
      }),
      getFile,
    });

    const result = await generateSoundEffect(client, { text: 'thunder', provider: 'elevenlabs' });

    // The signed URL comes from the response, so no GET /api/files/:id round-trip is
    // made - that re-fetch would fail closed until the async moderation scan runs.
    expect(getFile).not.toHaveBeenCalled();
    expect(result.structuredContent).toEqual({
      saved: true,
      provider: 'elevenlabs',
      contentType: 'audio/mpeg',
      byteLength: 3,
      file: { id: 'fab1', fileName: 'sound-effect.mp3', fileUrl: 'https://signed' },
    });
    expect(result.content.some(item => item.type === 'audio')).toBe(false);
  });

  it('generate_sound_effect inlines the audio but reports the saved file id when a save yields no usable URL', async () => {
    const client = mockClient({
      generateSoundEffect: vi.fn().mockResolvedValue({
        audio: Buffer.from('abc').toString('base64'),
        contentType: 'audio/mpeg',
        saved: true,
        fabFileId: 'fab1',
      }),
    });

    const result = await generateSoundEffect(client, { text: 'thunder', provider: 'elevenlabs' });

    // Persisted but no fileUrl: hand back the bytes the caller was already billed for.
    expect(result.content).toContainEqual({
      type: 'audio',
      data: Buffer.from('abc').toString('base64'),
      mimeType: 'audio/mpeg',
    });
    expect(result.structuredContent).toEqual({
      saved: true,
      provider: 'elevenlabs',
      contentType: 'audio/mpeg',
      byteLength: 3,
      file: { id: 'fab1' },
    });
  });

  it('generate_sound_effect returns the audio inline (base64) when it was not persisted', async () => {
    const client = mockClient({
      generateSoundEffect: vi.fn().mockResolvedValue({
        audio: Buffer.from('abc').toString('base64'),
        contentType: 'audio/mpeg',
        saved: false,
        saveSkippedReason: 'storage_limit',
      }),
    });

    const result = await generateSoundEffect(client, { text: 'thunder', provider: 'elevenlabs' });

    expect(result.content).toContainEqual({
      type: 'audio',
      data: Buffer.from('abc').toString('base64'),
      mimeType: 'audio/mpeg',
    });
    expect(result.structuredContent).toEqual({
      saved: false,
      provider: 'elevenlabs',
      contentType: 'audio/mpeg',
      byteLength: 3,
      saveSkippedReason: 'storage_limit',
    });
  });

  it('generate_sound_effect returns the offloaded URL and byte count for oversized audio, with no audio block', async () => {
    const client = mockClient({
      generateSoundEffect: vi.fn().mockResolvedValue({
        delivery: 'url',
        url: 'https://signed.example/big.mp3',
        bytes: 9_000_000,
        contentType: 'audio/mpeg',
        saved: true,
        fabFileId: 'fab1',
        fileName: 'sound-effect.mp3',
        fileUrl: 'https://signed.example/file.mp3',
      }),
    });

    const result = await generateSoundEffect(client, { text: 'thunder', provider: 'elevenlabs' });

    expect(result.structuredContent).toEqual({
      provider: 'elevenlabs',
      contentType: 'audio/mpeg',
      byteLength: 9_000_000,
      url: 'https://signed.example/big.mp3',
      saved: true,
      file: { id: 'fab1', fileName: 'sound-effect.mp3', fileUrl: 'https://signed.example/file.mp3' },
    });
    expect(result.content.some(item => item.type === 'audio')).toBe(false);
  });

  it('text_to_speech returns the saved file URL and actual fallback provider', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'audio',
        data: {
          audio: 'YWJj',
          format: 'mp3',
          contentType: 'audio/mpeg',
          saved: true,
          fabFileId: 'fab1',
          fileUrl: 'https://signed.example/audio.mp3',
          provider: 'elevenlabs',
          fallbackFrom: 'openai',
        },
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello', provider: 'openai' });

    expect(result.structuredContent).toEqual({
      saved: true,
      provider: 'elevenlabs',
      fallbackFrom: 'openai',
      format: 'mp3',
      contentType: 'audio/mpeg',
      byteLength: 3,
      file: { id: 'fab1', fileUrl: 'https://signed.example/audio.mp3' },
    });
    expect(result.content.some(item => item.type === 'audio')).toBe(false);
  });

  it('text_to_speech returns the offloaded URL and byte count for oversized audio, with no audio block', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'audio',
        data: {
          delivery: 'url',
          url: 'https://signed.example/offload.mp3',
          bytes: 5_000_000,
          format: 'mp3',
          contentType: 'audio/mpeg',
        },
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello' });

    expect(result.structuredContent).toEqual({
      provider: 'openai',
      format: 'mp3',
      contentType: 'audio/mpeg',
      byteLength: 5_000_000,
      url: 'https://signed.example/offload.mp3',
      saved: false,
    });
    expect(result.content.some(item => item.type === 'audio')).toBe(false);
  });

  it('text_to_speech inlines the audio but reports the saved file id if a saved copy has no URL', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'audio',
        data: { audio: 'YWJj', format: 'mp3', contentType: 'audio/mpeg', saved: true, fabFileId: 'fab1' },
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello' });

    expect(result.content).toContainEqual({ type: 'audio', data: 'YWJj', mimeType: 'audio/mpeg' });
    expect(result.structuredContent).toMatchObject({
      saved: true,
      provider: 'openai',
      byteLength: 3,
      file: { id: 'fab1' },
    });
  });

  it('text_to_speech forwards why a saved copy was skipped', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'audio',
        data: {
          audio: 'YWJj',
          format: 'mp3',
          contentType: 'audio/mpeg',
          saved: false,
          saveSkippedReason: 'storage_limit',
        },
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello' });

    expect(result.content).toContainEqual({ type: 'audio', data: 'YWJj', mimeType: 'audio/mpeg' });
    expect(result.structuredContent).toMatchObject({ saved: false, saveSkippedReason: 'storage_limit' });
  });

  it('text_to_speech reports a too-large saved file by id when it has no URL', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'saved-too-large',
        data: { provider: 'elevenlabs', fabFileId: 'fab1' },
        fallbackFrom: 'openai',
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello' });

    expect(result.structuredContent).toEqual({
      saved: true,
      provider: 'elevenlabs',
      fallbackFrom: 'openai',
      file: { id: 'fab1' },
    });
  });

  it('text_to_speech returns a saved URL when the billed response is too large', async () => {
    const client = mockClient({
      synthesizeSpeech: vi.fn().mockResolvedValue({
        kind: 'saved-too-large',
        data: { provider: 'openai', fabFileId: 'fab1', fileUrl: 'https://signed.example/audio.mp3' },
      }),
    });

    const result = await textToSpeech(client, { text: 'Hello' });

    expect(result.structuredContent).toEqual({
      saved: true,
      provider: 'openai',
      file: { id: 'fab1', fileUrl: 'https://signed.example/audio.mp3' },
    });
  });
});

// getQuest and cloneNotebook go through @bike4mind/sdk, so their failures are B4mApiErrors.
const apiError = (status: number, opts: { headers?: Record<string, string> } = {}) =>
  new B4mApiError(status, {}, new Headers(opts.headers));

describe('registerTools', () => {
  const collectTools = (client: B4mApiClient) => {
    const tools = new Map<string, (args: unknown) => Promise<CallToolResult>>();
    const schemas = new Map<string, z.ZodRawShape>();
    const server = {
      registerTool: (
        name: string,
        config: { inputSchema: z.ZodRawShape },
        cb: (args: unknown) => Promise<CallToolResult>
      ) => {
        tools.set(name, cb);
        schemas.set(name, config.inputSchema);
      },
    } as unknown as McpServer;
    registerTools(server, client);
    return Object.assign(tools, { schemas });
  };

  // The SDK validates arguments against inputSchema before the handler runs, so a field
  // missing from a shape is silently stripped and never reaches the client.
  it('create_notebook input schema keeps dataLakeId', () => {
    const shape = collectTools(mockClient({})).schemas.get('create_notebook')!;
    expect(z.object(shape).parse({ name: 'n', dataLakeId: 'l1' })).toEqual({ name: 'n', dataLakeId: 'l1' });
  });

  const NB_ID = '64b7f0c2a1e4d5f6a7b8c9d0';

  it('delete_notebook input schema rejects a missing or false confirm', () => {
    const schema = z.object(collectTools(mockClient({})).schemas.get('delete_notebook')!);
    expect(schema.safeParse({ notebookId: NB_ID }).success).toBe(false);
    expect(schema.safeParse({ notebookId: NB_ID, confirm: false }).success).toBe(false);
    expect(schema.safeParse({ notebookId: NB_ID, confirm: true }).success).toBe(true);
  });

  it('rename_notebook input schema rejects an empty name', () => {
    const schema = z.object(collectTools(mockClient({})).schemas.get('rename_notebook')!);
    expect(schema.safeParse({ notebookId: NB_ID, name: '' }).success).toBe(false);
  });

  it('generate_sound_effect input schema accepts 450 characters and rejects 451', () => {
    const schema = z.object(collectTools(mockClient({})).schemas.get('generate_sound_effect')!);
    expect(schema.safeParse({ text: 'x'.repeat(450) }).success).toBe(true);
    expect(schema.safeParse({ text: 'x'.repeat(451) }).success).toBe(false);
  });

  it('upload_file registers inputs and maps scope errors', async () => {
    const requestFileUpload = vi.fn().mockRejectedValue(
      new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
        status: 403,
        statusText: '',
        data: {},
        headers: {},
        config: {} as InternalAxiosRequestConfig,
      } as AxiosResponse)
    );
    const tools = collectTools(mockClient({ requestFileUpload }));
    const schema = z.object(tools.schemas.get('upload_file')!);
    expect(Object.keys(schema.shape)).not.toContain('notebookId');
    expect(schema.parse({ base64: 'YWJj', name: 'a.txt', projectId: 'p1' })).toEqual({
      base64: 'YWJj',
      name: 'a.txt',
      projectId: 'p1',
    });
    const result = await tools.get('upload_file')!({ base64: 'YWJj', name: 'a.txt' });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('recommended scope: files:write');
  });

  // An empty or dot-segment id collapses the URL onto /api/sessions, whose DELETE wipes every notebook.
  it.each([
    ['get_notebook', {}],
    ['rename_notebook', { name: 'x' }],
    ['clone_notebook', {}],
    ['delete_notebook', { confirm: true }],
  ] as const)('%s input schema accepts only an ObjectId notebookId', (tool, rest) => {
    const schema = z.object(collectTools(mockClient({})).schemas.get(tool)!);
    for (const bad of ['', '.', '..', 'n1', `${NB_ID}/..`, NB_ID.slice(1)]) {
      expect(schema.safeParse({ notebookId: bad, ...rest }).success).toBe(false);
    }
    expect(schema.safeParse({ notebookId: NB_ID, ...rest }).success).toBe(true);
  });

  it.each([
    ['rename_notebook', 'renameNotebook', { notebookId: NB_ID, name: 'x' }],
    ['clone_notebook', 'cloneNotebook', { notebookId: NB_ID }],
    ['delete_notebook', 'deleteNotebook', { notebookId: NB_ID, confirm: true }],
    ['create_artifact', 'createArtifact', { type: 'html', title: 'Spec', content: '<p>x</p>' }],
  ] as const)('%s maps a 403 to an isError naming notebooks:write', async (tool, method, args) => {
    const forbidden = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ [method]: vi.fn().mockRejectedValue(forbidden) }));

    const result = await tools.get(tool)!(args);

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('recommended scope: notebooks:write');
  });

  it('create_artifact forwards the input and returns the new artifact for publish_artifact', async () => {
    const created = { id: 'a1', type: 'html', title: 'Spec', version: 1, createdAt: 'c' };
    const createArtifact = vi.fn().mockResolvedValue(created);
    const tools = collectTools(mockClient({ createArtifact }));
    const args = { type: 'html', title: 'Spec', content: '<p>x</p>', notebookId: NB_ID };

    const result = await tools.get('create_artifact')!(args);

    expect(createArtifact).toHaveBeenCalledWith(args);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(created);
  });

  it.each([
    [{ error: 'Session not found' }, 'Session not found'],
    [{}, 'does not have this API route'],
  ])('create_artifact maps a v1 404 (%o) to an isError', async (body, expected) => {
    const createArtifact = vi.fn().mockRejectedValue(new B4mApiError(404, body, new Headers()));
    const tools = collectTools(mockClient({ createArtifact }));

    const result = await tools.get('create_artifact')!({ type: 'html', title: 'Spec', content: '<p>x</p>' });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain(expected);
  });

  it('create_artifact input schema requires a known type, a title and non-empty content', () => {
    const schema = z.object(collectTools(mockClient({})).schemas.get('create_artifact')!);
    const valid = { type: 'mermaid', title: 'Flow', content: 'graph TD; A-->B' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, type: 'markdown' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, title: '' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, title: 'x'.repeat(256) }).success).toBe(false);
    expect(schema.safeParse({ ...valid, content: '' }).success).toBe(false);
    expect(schema.safeParse({ ...valid, notebookId: 'n1' }).success).toBe(false);
  });

  it.each([
    [404, 'Session not found'],
    [409, 'Session is being modified, retry'],
  ])('delete_notebook surfaces the server message of a %s', async (status, message) => {
    const err = new AxiosError('failed', undefined, {} as InternalAxiosRequestConfig, {}, {
      status,
      statusText: '',
      data: { message },
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ deleteNotebook: vi.fn().mockRejectedValue(err) }));

    const result = await tools.get('delete_notebook')!({ notebookId: NB_ID, confirm: true });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toBe(message);
  });

  it('clone_notebook surfaces a 429 with its Retry-After', async () => {
    const err = apiError(429, { headers: { 'retry-after': '42' } });
    const tools = collectTools(mockClient({ cloneNotebook: vi.fn().mockRejectedValue(err) }));

    const result = await tools.get('clone_notebook')!({ notebookId: NB_ID });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toBe('rate limit exceeded (retry after 42s)');
  });

  it('create_project input schema requires name and description and keeps id lists', () => {
    const shape = z.object(collectTools(mockClient({})).schemas.get('create_project')!);
    expect(shape.safeParse({ name: 'n' }).success).toBe(false);
    expect(shape.safeParse({ name: '', description: 'd' }).success).toBe(false);
    expect(shape.safeParse({ name: '  ', description: 'd' }).success).toBe(false);
    expect(shape.parse({ name: 'n', description: 'd', sessionIds: ['s1'], fileIds: ['f1'] })).toEqual({
      name: 'n',
      description: 'd',
      sessionIds: ['s1'],
      fileIds: ['f1'],
    });
  });

  it('registers every tool in TOOL_NAMES', () => {
    const tools = collectTools(mockClient({}));
    expect([...tools.keys()]).toEqual(TOOL_NAMES);
  });

  it('returns a structured result on success', async () => {
    const tools = collectTools(mockClient({ listProjects: vi.fn().mockResolvedValue({ data: [], hasMore: false }) }));
    const result = await tools.get('list_projects')!({ limit: 25 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ projects: [], hasMore: false });
  });

  it('maps a no-credential failure to a structured isError naming B4M_API_KEY and b4m login', async () => {
    const tools = collectTools(
      mockClient({ listProjects: vi.fn().mockRejectedValue(new NotAuthenticatedError('Authentication failed')) })
    );

    const result = await tools.get('list_projects')!({ limit: 25 });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    const text = (result.content[0] as { type: 'text'; text: string }).text;
    expect(text).toContain('B4M_API_KEY');
    expect(text).toContain('b4m login');
    expect(text).not.toContain('expired');
  });

  it('maps an API failure to a structured isError result naming the scope', async () => {
    const forbidden = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ getFile: vi.fn().mockRejectedValue(forbidden) }));

    const result = await tools.get('get_file')!({ fileId: 'f1' });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: "API key forbidden: check the key's scopes and account access (recommended scope: files:read)",
    });
  });

  it('maps a FEATURE_DISABLED 403 to a feature-disabled message, not a scope hint', async () => {
    const disabled = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: { error: 'Feature not available', code: 'FEATURE_DISABLED' },
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ listProjects: vi.fn().mockRejectedValue(disabled) }));

    const result = await tools.get('list_projects')!({ limit: 25 });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: 'feature disabled on this Bike4Mind instance (ask an admin to enable it)',
    });
  });

  it.each([
    ['list_projects', 'listProjects', { limit: 25 }, 'projects:read'],
    ['get_project', 'getProject', { projectId: 'p1' }, 'projects:read'],
    ['create_project', 'createProject', { name: 'n', description: 'd' }, 'projects:write'],
  ] as const)('%s maps a 403 to a structured isError naming its scope', async (tool, method, args, scope) => {
    const forbidden = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ [method]: vi.fn().mockRejectedValue(forbidden) }));

    const result = await tools.get(tool)!(args);

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: `API key forbidden: check the key's scopes and account access (recommended scope: ${scope})`,
    });
  });

  it('generate_sound_effect surfaces a persisted file as a JSON result with the signed URL', async () => {
    const tools = collectTools(
      mockClient({
        generateSoundEffect: vi.fn().mockResolvedValue({
          audio: Buffer.from('abc').toString('base64'),
          contentType: 'audio/mpeg',
          saved: true,
          fabFileId: 'fab1',
          fileName: 'sound-effect.mp3',
          fileUrl: 'https://signed',
        }),
      })
    );

    const result = await tools.get('generate_sound_effect')!({ text: 'rain', provider: 'elevenlabs' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ saved: true, file: { id: 'fab1', fileUrl: 'https://signed' } });
    expect(result.content.some(c => c.type === 'audio')).toBe(false);
  });

  it('generate_sound_effect returns an audio content block when the bytes were not persisted', async () => {
    const tools = collectTools(
      mockClient({
        generateSoundEffect: vi.fn().mockResolvedValue({
          audio: Buffer.from('abc').toString('base64'),
          contentType: 'audio/mpeg',
          saved: false,
        }),
      })
    );

    const result = await tools.get('generate_sound_effect')!({ text: 'rain', provider: 'elevenlabs' });

    expect(result.isError).toBeFalsy();
    expect(result.content).toContainEqual({
      type: 'audio',
      data: Buffer.from('abc').toString('base64'),
      mimeType: 'audio/mpeg',
    });
    // The base64 payload stays out of structuredContent to avoid duplicating it.
    expect(result.structuredContent).toEqual({
      saved: false,
      provider: 'elevenlabs',
      contentType: 'audio/mpeg',
      byteLength: 3,
    });
  });

  it('generate_sound_effect maps an API failure to a structured isError naming ai:generate', async () => {
    const forbidden = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ generateSoundEffect: vi.fn().mockRejectedValue(forbidden) }));

    const result = await tools.get('generate_sound_effect')!({ text: 'rain', provider: 'elevenlabs' });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: "API key forbidden: check the key's scopes and account access (recommended scope: ai:generate)",
    });
  });

  it('text_to_speech maps a scope failure to an MCP error', async () => {
    const forbidden = new AxiosError('forbidden', undefined, {} as InternalAxiosRequestConfig, {}, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);
    const tools = collectTools(mockClient({ synthesizeSpeech: vi.fn().mockRejectedValue(forbidden) }));

    const result = await tools.get('text_to_speech')!({ text: 'Hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: "API key forbidden: check the key's scopes and account access (recommended scope: ai:generate)",
    });
  });

  const ttsFailure = (status: number, data: Record<string, unknown>) =>
    new AxiosError('request failed', undefined, {} as InternalAxiosRequestConfig, {}, {
      status,
      statusText: '',
      data,
      headers: {},
      config: {} as InternalAxiosRequestConfig,
    } as AxiosResponse);

  it.each(['provider_not_configured', 'provider_rejected'])(
    'text_to_speech maps a 401 %s to a provider-key hint rather than b4m login',
    async errorCode => {
      const failure = ttsFailure(401, { error: 'No usable TTS provider', errorCode });
      const tools = collectTools(mockClient({ synthesizeSpeech: vi.fn().mockRejectedValue(failure) }));

      const result = await tools.get('text_to_speech')!({ text: 'Hello' });

      expect(result.isError).toBe(true);
      const [first] = result.content;
      const text = first.type === 'text' ? first.text : '';
      expect(text).toContain('No usable TTS provider');
      expect(text).toContain('provider API key');
      expect(text).not.toContain('b4m login');
    }
  );

  it('text_to_speech surfaces the server message for insufficient credits', async () => {
    const failure = ttsFailure(422, { error: 'Not enough credits for TTS', errorCode: 'insufficient_credits' });
    const tools = collectTools(mockClient({ synthesizeSpeech: vi.fn().mockRejectedValue(failure) }));

    const result = await tools.get('text_to_speech')!({ text: 'Hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: 'text', text: 'Not enough credits for TTS' });
  });
});
