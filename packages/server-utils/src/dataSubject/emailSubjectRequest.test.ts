import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  scoped: [{ collection: 'signups', deleted: 1, anonymized: 0, kept: 0 }],
  scope: vi.fn(async (): Promise<unknown[]> => h.scoped),
  erase: vi.fn(async () => undefined),
  audit: vi.fn(async () => ({ remaining: [], unclassified: [] })),
  recordAdminAction: vi.fn(async () => null),
}));

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));
vi.mock('./erasureRegistry', () => ({ erasureRegistry: { scope: h.scope, erase: h.erase, audit: h.audit } }));
vi.mock('./subjectMatcher', () => ({ assertEveryModelClassified: vi.fn() }));
vi.mock('@bike4mind/services', () => ({ adminAuditService: { recordAdminAction: h.recordAdminAction } }));
vi.mock('../privacy/erasureHash', () => ({
  erasureEmailsHash: (emails: readonly string[]) => `hash-of-${emails.length}`,
  erasureKeyId: () => 'key-1',
}));

import { eraseEmailSubject } from './emailSubjectRequest';

describe('eraseEmailSubject', () => {
  it('records the erasure after it runs, naming the person by hash only', async () => {
    const subject = { userId: null, emails: ['person@example.com'] };

    await expect(eraseEmailSubject(subject)).resolves.toEqual({ remaining: [], unclassified: [] });

    expect(h.erase.mock.invocationCallOrder[0]).toBeLessThan(h.recordAdminAction.mock.invocationCallOrder[0]);
    const [entry] = h.recordAdminAction.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(entry).toMatchObject({
      action: 'data_subject.email_erasure.completed',
      actor: { kind: 'script' },
      target: { kind: 'system', id: 'email-subject:hash-of-1' },
      details: { keyId: 'key-1', addressCount: 1, scope: h.scoped },
      context: { source: 'script' },
    });
    expect(JSON.stringify(entry)).not.toContain('person@example.com');
  });
});
