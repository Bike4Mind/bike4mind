import type { ChatAttachment } from '@shared/chat';
import { describe, expect, it, vi } from 'vitest';
import type { AttachmentStore } from './AttachmentStore';
import { ChatService } from './ChatService';
import type { SessionStore } from './SessionStore';
import type { AccessStore } from './tools/AccessStore';
import type { AttachedImage } from './tools/types';

vi.mock('../git/hostGitArgs', async importOriginal =>
  (await import('./plainFolderGit.testHelper')).skipGitOutsideRepositories(await importOriginal())
);

function attachment(id: string, name: string, kind: ChatAttachment['kind'] = 'image'): ChatAttachment {
  return {
    id,
    kind,
    name,
    mediaType: kind === 'image' ? 'image/png' : 'application/pdf',
    byteSize: 10,
    sourceBytes: 10,
  };
}

const ATTACHMENTS_ROOT = '/data/attachments';

function build(
  sessions: Record<string, ChatAttachment[][]>,
  locate: (sessionId: string, id: string) => Promise<string | null> = async (sessionId, id) =>
    `${ATTACHMENTS_ROOT}/${sessionId}/${id}`
) {
  const store = {
    get: async (sessionId: string) =>
      sessions[sessionId]
        ? { id: sessionId, messages: sessions[sessionId].map(attachments => ({ role: 'user', attachments })) }
        : null,
  } as unknown as SessionStore;
  const attachments = { locate: vi.fn(locate) };
  const service = new ChatService({
    store,
    attachments: attachments as unknown as AttachmentStore,
    access: { list: async () => [] } as unknown as AccessStore,
    logger: { debug: vi.fn(), warn: vi.fn() },
    getApiClient: () => null,
    getEnvironmentUrl: () => 'http://localhost:3000',
    emit: vi.fn(),
  });
  const find = (sessionId: string, reference: string) =>
    (
      service as unknown as { findAttachedImage(s: string, r: string): Promise<AttachedImage | null> }
    ).findAttachedImage(sessionId, reference);
  return { find, locate: attachments.locate };
}

describe('ChatService.findAttachedImage', () => {
  it('finds an image attachment by its id', async () => {
    const { find, locate } = build({ s1: [[attachment('a1', 'kite.png')]] });

    expect(await find('s1', 'a1')).toEqual({
      name: 'kite.png',
      path: `${ATTACHMENTS_ROOT}/s1/a1`,
      mediaType: 'image/png',
      size: 10,
    });
    expect(locate).toHaveBeenCalledWith('s1', 'a1');
  });

  it('finds an image attachment by the stored path its note gives', async () => {
    const { find } = build({ s1: [[attachment('a1', 'kite.png')]] });

    expect((await find('s1', `${ATTACHMENTS_ROOT}/s1/a1`))?.path).toBe(`${ATTACHMENTS_ROOT}/s1/a1`);
  });

  it('takes the latest attachment when several share a name', async () => {
    const { find } = build({
      s1: [[attachment('a1', 'kite.png')], [attachment('a2', 'other.png'), attachment('a3', 'kite.png')]],
    });

    expect((await find('s1', 'kite.png'))?.path).toBe(`${ATTACHMENTS_ROOT}/s1/a3`);
  });

  it("does not find another conversation's attachment, by id or by its path", async () => {
    const { find, locate } = build({ s1: [[attachment('a1', 'kite.png')]], s2: [[attachment('b1', 'theirs.png')]] });

    expect(await find('s1', 'b1')).toBeNull();
    expect(await find('s1', `${ATTACHMENTS_ROOT}/s2/b1`)).toBeNull();
    expect(await find('s1', 'theirs.png')).toBeNull();
    expect(locate).not.toHaveBeenCalled();
  });

  it('ignores an attachment that is not an image', async () => {
    const { find } = build({ s1: [[attachment('d1', 'spec.pdf', 'pdf')]] });

    expect(await find('s1', 'd1')).toBeNull();
    expect(await find('s1', 'spec.pdf')).toBeNull();
  });

  it('finds nothing when the stored file is gone', async () => {
    const { find, locate } = build({ s1: [[attachment('a1', 'kite.png')]] }, async () => null);

    expect(await find('s1', 'a1')).toBeNull();
    expect(locate).toHaveBeenCalledWith('s1', 'a1');
  });
});
