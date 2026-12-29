import { beforeEach, describe, expect, it, vi } from 'vitest';

const put = vi.fn().mockResolvedValue({ data: {} });
const post = vi.fn().mockResolvedValue({ data: {} });
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { put: (...args: unknown[]) => put(...args), post: (...args: unknown[]) => post(...args) },
}));

import { generateNewSession, updateSessionToServer } from './sessionsAPICalls';

describe('includeLibraryFiles on the session PUT', () => {
  beforeEach(() => put.mockClear());

  it('strips a whole-session echo of the flag, so a rename cannot overwrite a newer toggle', async () => {
    await updateSessionToServer({ id: 's1', name: 'renamed', includeLibraryFiles: false });
    expect(put).toHaveBeenCalledWith('/api/sessions/s1', { id: 's1', name: 'renamed' });
  });

  it('sends a deliberate choice under the stored name, over any echoed value', async () => {
    await updateSessionToServer({ id: 's1', includeLibraryFiles: true, includeLibraryFilesChoice: false });
    expect(put).toHaveBeenCalledWith('/api/sessions/s1', { id: 's1', includeLibraryFiles: false });
  });

  it('sends a lone choice as exactly the flag', async () => {
    await updateSessionToServer({ id: 's1', includeLibraryFilesChoice: true });
    expect(put).toHaveBeenCalledWith('/api/sessions/s1', { id: 's1', includeLibraryFiles: true });
  });
});

describe('knowledgeIds on the session PUT', () => {
  beforeEach(() => put.mockClear());

  it('strips an echoed list, so a rename cannot undo a newer attach or detach', async () => {
    await updateSessionToServer({ id: 's1', name: 'renamed', knowledgeIds: ['stale'] });
    expect(put).toHaveBeenCalledWith('/api/sessions/s1', { id: 's1', name: 'renamed' });
  });

  it('sends a delta with its mode', async () => {
    await updateSessionToServer({ id: 's1', knowledgeIds: ['f1'], knowledgeIdsMode: 'add' });
    expect(put).toHaveBeenCalledWith('/api/sessions/s1', { id: 's1', knowledgeIds: ['f1'], knowledgeIdsMode: 'add' });
  });
});

describe('generateNewSession', () => {
  beforeEach(() => post.mockClear());

  it('posts the requested retentionMode with the create', async () => {
    await generateNewSession('chat', [], ['agent-1'], undefined, 'model-1', undefined, { retentionMode: 'temporary' });
    expect(post).toHaveBeenCalledWith(
      '/api/sessions/create',
      expect.objectContaining({ name: 'chat', agentIds: ['agent-1'], retentionMode: 'temporary' }),
      expect.anything()
    );
  });

  it('leaves retentionMode unset when no option is passed', async () => {
    await generateNewSession('chat');
    expect(post.mock.calls[0][1].retentionMode).toBeUndefined();
  });
});
