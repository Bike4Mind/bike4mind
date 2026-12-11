import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InviteType, IUserDocument, isLinkOnlyInvite } from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/utils';
import { cancelInvite } from './cancel';

/**
 * Authority tests for cancelInvite, which zeroes `remaining` on EVERY invite for a document and
 * returns those invites (carrying the document name and the pending recipient list). Each
 * InviteType needs its own arm; a type with no arm must fail closed rather than fall through to
 * the write.
 */
describe('sharingService - cancelInvite authority', () => {
  const CALLER_ID = 'caller-1';
  const DOC_ID = 'doc-1';

  const asUser = (id = CALLER_ID) => ({ id, email: 'c@example.com', isAdmin: false }) as IUserDocument;

  let db: any;

  const anInvite = () => ({
    id: 'invite-1',
    documentId: DOC_ID,
    name: 'Confidential Project',
    remaining: 5,
    recipients: { pending: ['victim@example.com'], accepted: [], refused: [] },
  });

  // Link-style invite: recipients.pending is `[]` (truthy), so it must never be decremented by an
  // email-scoped cancel that never targeted it - see the cancelInvite loop.
  const aLinkInvite = () => ({
    id: 'invite-2',
    documentId: DOC_ID,
    name: 'Confidential Project',
    remaining: 1000,
    recipients: { pending: [], accepted: [], refused: [] },
  });

  // In-memory stand-in for InviteRepository.cancelPendingRecipient, which the DB tests pin.
  const cancelPendingRecipient = (invite: any, email: string) => {
    const pending = invite.recipients.pending.filter((p: string) => p.toLowerCase() !== email.toLowerCase());
    return {
      ...invite,
      recipients: { ...invite.recipients, pending },
      remaining: Math.max(0, Math.min(invite.remaining - 1, pending.length)),
    };
  };
  const listInvites = (invites: any[]) => {
    db.invites.findAllByDocumentId = vi.fn(async () => invites);
    db.invites.cancelPendingRecipient = vi.fn(async (id: string, email: string) =>
      cancelPendingRecipient(
        invites.find(invite => invite.id === id),
        email
      )
    );
  };

  beforeEach(() => {
    db = {
      invites: {
        findAllByDocumentId: vi.fn(async () => [anInvite()]),
        update: vi.fn(),
        cancelPendingRecipient: vi.fn(),
        markRevoked: vi.fn(async (id: string) => ({ id, remaining: 0, revokedAt: new Date() })),
      },
      users: { findById: vi.fn() },
      sessions: { findByIdAndUserId: vi.fn(async () => null) },
      fabFiles: { findByIdAndUserId: vi.fn(async () => null) },
      organizations: { findById: vi.fn() },
      projects: { shareable: { findShareAccessById: vi.fn(async () => null) } },
      groups: { findById: vi.fn(async () => null) },
    };
  });

  const cancel = (type: InviteType, user = asUser(), email?: string) =>
    cancelInvite(user, { id: DOC_ID, type, email } as any, { db });

  it('cancels project invites for a caller with share access', async () => {
    const project = { id: DOC_ID, name: 'Confidential Project' };
    db.projects.shareable.findShareAccessById = vi.fn(async () => project);

    const result = await cancel(InviteType.Project);

    expect(db.projects.shareable.findShareAccessById).toHaveBeenCalledWith(asUser(), DOC_ID);
    expect(result[0].remaining).toBe(0);
    expect(db.invites.update).toHaveBeenCalledTimes(1);
    expect(db.invites.update.mock.calls[0][0]).toStrictEqual({ id: 'invite-1', remaining: 0 });
  });

  describe('cancelling one recipient by userId', () => {
    beforeEach(() => {
      db.projects.shareable.findShareAccessById = vi.fn(async () => ({ id: DOC_ID, name: 'Confidential Project' }));
      listInvites([anInvite(), aLinkInvite()]);
    });

    const cancelByUserId = (userId: string) =>
      cancelInvite(asUser(), { id: DOC_ID, type: InviteType.Project, userId } as any, { db });

    it('resolves the id to its address, case-insensitively, and removes only that recipient', async () => {
      db.users.findById = vi.fn(async () => ({ id: 'victim-id', email: 'Victim@Example.com' }));

      const result = await cancelByUserId('victim-id');

      expect(db.users.findById).toHaveBeenCalledWith('victim-id');
      expect(result.find((invite: any) => invite.id === 'invite-1').recipients.pending).toEqual([]);
      expect(result.find((invite: any) => invite.id === 'invite-2').remaining).toBe(1000);
    });

    it('refuses an id that resolves to nobody instead of cancelling every invite', async () => {
      db.users.findById = vi.fn(async () => null);

      await expect(cancelByUserId('nobody')).rejects.toBeInstanceOf(NotFoundError);
      expect(db.invites.update).not.toHaveBeenCalled();
      expect(db.invites.cancelPendingRecipient).not.toHaveBeenCalled();
    });
  });

  it('cancelling one email only touches the invite it was actually pending on', async () => {
    const project = { id: DOC_ID, name: 'Confidential Project' };
    db.projects.shareable.findShareAccessById = vi.fn(async () => project);
    listInvites([anInvite(), aLinkInvite()]);

    const result = await cancel(InviteType.Project, asUser(), 'victim@example.com');

    const targeted = result.find((invite: any) => invite.id === 'invite-1');
    const link = result.find((invite: any) => invite.id === 'invite-2');
    // The fixture is the inflated shape: `remaining: 5` against one named recipient. Cancelling
    // that recipient has to clamp to the surviving `pending.length`, not decrement to 4 and leave
    // four redeemable slots on a row that now names nobody.
    expect(targeted.remaining).toBe(0);
    expect(targeted.recipients.pending).not.toContain('victim@example.com');
    expect(link.remaining).toBe(1000);
    expect(link.recipients.pending).toEqual([]);

    // The link invite wasn't touched, so it must not be written - avoids churning its
    // updatedAt (and a redundant write) on every unrelated cancel for the document.
    expect(db.invites.cancelPendingRecipient.mock.calls).toStrictEqual([['invite-1', 'victim@example.com']]);
    expect(db.invites.update).not.toHaveBeenCalled();
  });

  it('leaves the other recipients their slots when several are named', async () => {
    const project = { id: DOC_ID, name: 'Confidential Project' };
    db.projects.shareable.findShareAccessById = vi.fn(async () => project);
    listInvites([
      {
        id: 'invite-3',
        documentId: DOC_ID,
        name: 'Confidential Project',
        remaining: 3,
        recipients: { pending: ['a@example.com', 'b@example.com', 'c@example.com'], accepted: [], refused: [] },
      },
    ]);

    const result = await cancel(InviteType.Project, asUser(), 'b@example.com');

    // The clamp is a ceiling, not a reset: two named recipients still hold a slot each.
    expect(result[0].remaining).toBe(2);
    expect(result[0].recipients.pending).toEqual(['a@example.com', 'c@example.com']);
    expect(db.invites.cancelPendingRecipient.mock.calls).toStrictEqual([['invite-3', 'b@example.com']]);
  });

  it('does not leave a cancelled named invite redeemable as a share link', async () => {
    // The whole chain on a row minted before `isLinkOnly` existed and with `available` inflated
    // past its recipient count, which the create body accepts verbatim. Once the only named
    // address is cancelled the legacy inference reads the row as link-only, and link-only is
    // exactly the shape canViewInvite and acceptInvite let any authenticated id-holder redeem.
    // `remaining` is the only thing standing between those two facts.
    const fabFile = { id: DOC_ID, name: 'Confidential File' };
    db.fabFiles.findByIdAndUserId = vi.fn(async () => fabFile);
    listInvites([
      {
        id: 'invite-4',
        type: InviteType.FabFile,
        documentId: DOC_ID,
        name: 'Confidential File',
        remaining: 5,
        // isLinkOnly absent - a pre-flag row, so isLinkOnlyInvite falls through to the inference.
        recipients: { pending: ['victim@example.com'], accepted: [], refused: [] },
      },
    ]);

    const [invite] = await cancel(InviteType.FabFile, asUser(), 'victim@example.com');

    expect(isLinkOnlyInvite(invite as any)).toBe(true);
    expect(invite.remaining).toBe(0);
  });

  describe('cancelling every invite on a session', () => {
    beforeEach(() => {
      db.sessions.findByIdAndUserId = vi.fn(async () => ({ id: DOC_ID }));
    });

    it('stamps a share link revoked and zeroes a named invite', async () => {
      listInvites([
        { ...aLinkInvite(), type: InviteType.Session, isLinkOnly: true },
        { ...anInvite(), type: InviteType.Session, isLinkOnly: false },
      ]);

      const result = await cancel(InviteType.Session);

      expect(db.invites.markRevoked).toHaveBeenCalledTimes(1);
      expect(db.invites.markRevoked).toHaveBeenCalledWith('invite-2');
      expect(db.invites.update).toHaveBeenCalledTimes(1);
      expect(db.invites.update).toHaveBeenCalledWith({ id: 'invite-1', remaining: 0 });
      expect(result.find(invite => invite.id === 'invite-2')?.revokedAt).toBeInstanceOf(Date);
    });

    it('does not stamp a pre-flag named invite', async () => {
      listInvites([{ ...anInvite(), type: InviteType.Session }]);

      await cancel(InviteType.Session);

      expect(db.invites.markRevoked).not.toHaveBeenCalled();
      expect(db.invites.update).toHaveBeenCalledWith({ id: 'invite-1', remaining: 0 });
    });
  });

  it('rejects a project cancel from a caller with no share access, and performs no write', async () => {
    // findShareAccessById already returns null in the default mock.
    await expect(cancel(InviteType.Project)).rejects.toThrow(NotFoundError);

    expect(db.invites.update).not.toHaveBeenCalled();
    expect(db.invites.cancelPendingRecipient).not.toHaveBeenCalled();
    // The invite list is never even read, so the document name and pending recipients are not
    // returned to a caller who cannot see the project.
    expect(db.invites.findAllByDocumentId).not.toHaveBeenCalled();
  });

  it('fails closed for an InviteType with no authorization arm', async () => {
    // Tool has no arm. It must not reach the write, and must not disclose the invite list.
    await expect(cancel(InviteType.Tool)).rejects.toThrow(NotFoundError);

    expect(db.invites.findAllByDocumentId).not.toHaveBeenCalled();
    expect(db.invites.update).not.toHaveBeenCalled();
    expect(db.invites.cancelPendingRecipient).not.toHaveBeenCalled();
  });

  it('denies every pre-existing arm when its lookup finds nothing', async () => {
    await expect(cancel(InviteType.FabFile)).rejects.toThrow(NotFoundError);
    await expect(cancel(InviteType.Session)).rejects.toThrow(NotFoundError);
    await expect(cancel(InviteType.Organization)).rejects.toThrow(NotFoundError);
    await expect(cancel(InviteType.Group)).rejects.toThrow(NotFoundError);

    expect(db.invites.update).not.toHaveBeenCalled();
    expect(db.invites.cancelPendingRecipient).not.toHaveBeenCalled();
  });

  /**
   * Positive controls. Without these the deny cases above pass trivially - the default mocks return
   * null for everything, so an arm could lose its caller scoping (or be deleted outright) and every
   * deny assertion would still hold. Each case asserts the arm both SUCCEEDS when authorized and
   * passes the acting caller to its predicate, which is what pins the scoping.
   */
  describe('positive controls - each arm authorizes on its own predicate, scoped to the caller', () => {
    it('FabFile: requires the caller own the file', async () => {
      db.fabFiles.findByIdAndUserId = vi.fn(async () => ({ id: DOC_ID }));

      const result = await cancel(InviteType.FabFile);

      expect(db.fabFiles.findByIdAndUserId).toHaveBeenCalledWith(DOC_ID, CALLER_ID);
      expect(result[0].remaining).toBe(0);
    });

    it('Session: requires the caller own the session', async () => {
      db.sessions.findByIdAndUserId = vi.fn(async () => ({ id: DOC_ID }));

      const result = await cancel(InviteType.Session);

      expect(db.sessions.findByIdAndUserId).toHaveBeenCalledWith(DOC_ID, CALLER_ID);
      expect(result[0].remaining).toBe(0);
    });

    it('Organization: billing owner can cancel org invites', async () => {
      db.organizations.findById = vi.fn(async () => ({ id: DOC_ID, userId: CALLER_ID, users: [] }));

      const result = await cancel(InviteType.Organization);

      expect(db.organizations.findById).toHaveBeenCalledWith(DOC_ID);
      expect(result[0].remaining).toBe(0);
    });

    it("Group: billing owner of the group's owning org can cancel", async () => {
      db.groups.findById = vi.fn(async () => ({ id: DOC_ID, organizationId: 'org-9' }));
      db.organizations.findById = vi.fn(async () => ({ id: 'org-9', userId: CALLER_ID, users: [] }));

      const result = await cancel(InviteType.Group);

      expect(db.organizations.findById).toHaveBeenCalledWith('org-9');
      expect(result[0].remaining).toBe(0);
    });
  });
});
