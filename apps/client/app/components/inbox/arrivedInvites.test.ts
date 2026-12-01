import { describe, expect, it } from 'vitest';
import { InviteType, type IInviteDocumentWithDetails } from '@bike4mind/common';
import { arrivedSessionInvites, pendingSessionInvites } from './arrivedInvites';

const invite = (id: string, over: Partial<IInviteDocumentWithDetails> = {}) =>
  ({
    id,
    type: InviteType.Session,
    remaining: 1,
    recipients: { pending: ['me@x.com'], accepted: [], refused: [] },
    ...over,
  }) as IInviteDocumentWithDetails;

describe('arrivedSessionInvites', () => {
  it('keeps what came after the page loaded, newest first', () => {
    const invites = [invite('old'), invite('a'), invite('b')];
    const arrived = arrivedSessionInvites(pendingSessionInvites(invites, 'me@x.com'), new Set(['old']), new Set());
    expect(arrived.map(i => i.id)).toEqual(['b', 'a']);
  });

  it('drops one put off, one for somebody else, and one that is not a notebook', () => {
    const invites = [
      invite('later'),
      invite('theirs', { recipients: { pending: ['other@x.com'], accepted: [], refused: [] } }),
      invite('project', { type: InviteType.Project }),
      invite('mine'),
    ];
    const arrived = arrivedSessionInvites(pendingSessionInvites(invites, 'me@x.com'), new Set(), new Set(['later']));
    expect(arrived.map(i => i.id)).toEqual(['mine']);
  });
});
