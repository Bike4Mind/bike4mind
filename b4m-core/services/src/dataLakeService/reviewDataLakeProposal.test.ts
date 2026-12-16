import { describe, expect, it, vi } from 'vitest';
import type { AccessContext, IDataLakeDocument, IDataLakeProposalDocument } from '@bike4mind/common';
import { FabFileSourceType, UrlBlockedError } from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';
import {
  approveDataLakeProposal,
  autoApproveDataLakeProposal,
  declineDataLakeProposal,
  restoreDataLakeProposal,
  unapproveDataLakeProposal,
  type AutoApprovalRule,
} from './reviewDataLakeProposal';
import { assertCanWriteDataLakeTags } from './authorizeLakeWrite';
import { FILE_NOT_IN_LAKE_MESSAGE } from './lakeMembership';

const OWNER = 'owner-1';

const ctx = (over: Partial<AccessContext> = {}): AccessContext =>
  ({ userId: OWNER, isAdmin: false, administeredOrgIds: [], ...over }) as AccessContext;

const lake = (over: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake-1',
    name: 'Lake',
    slug: 'lake',
    datalakeTag: 'datalake:lake-1',
    fileTagPrefix: 'lake:',
    createdByUserId: OWNER,
    status: 'active',
    ...over,
  }) as IDataLakeDocument;

const proposal = (over: Partial<IDataLakeProposalDocument> = {}): IDataLakeProposalDocument =>
  ({
    id: 'prop-1',
    dataLakeId: 'lake-1',
    status: 'pending',
    sourceUrl: 'https://example.com/report',
    canonicalSourceKey: 'https://example.com/report',
    title: 'Quarterly report',
    excerpt: 'a sample of the text',
    textHash: 'abc123',
    proposedTags: ['finance'],
    provenance: {
      producer: 'research_run',
      runId: 'run-7',
      query: 'quarterly filings',
      retrievedAt: new Date('2026-08-01T00:00:00Z'),
    },
    ...over,
  }) as IDataLakeProposalDocument;

const adapters = (
  over: {
    proposal?: IDataLakeProposalDocument | null;
    lake?: IDataLakeDocument | null;
    claimed?: IDataLakeProposalDocument | null;
    admitSource?: ReturnType<typeof vi.fn>;
    /** Active grants on the lake. Both production routes wire this repo, so the harness must too. */
    grants?: Array<{ principalType: string; principalId: string; role: string }>;
  } = {}
) => {
  const found = over.proposal === undefined ? proposal() : over.proposal;
  const findById = vi.fn(async () => found);
  const claimForReview = vi.fn(async (_id: string, input: { status: string }) =>
    over.claimed === undefined
      ? ({ ...(found as IDataLakeProposalDocument), status: input.status } as IDataLakeProposalDocument)
      : over.claimed
  );
  const recordAdmission = vi.fn(async () => undefined);
  const releaseClaim = vi.fn(async () => undefined);
  const admitSource = over.admitSource ?? vi.fn(async () => ({ id: 'file-9', fileName: 'Quarterly report' }));
  const record = vi.fn(async () => undefined);
  const serializeClaim = vi.fn(<T>(claim: () => Promise<T>) => claim());
  return {
    deps: {
      db: {
        dataLakeProposals: { findById, claimForReview, recordAdmission, releaseClaim },
        dataLakes: { findById: vi.fn(async () => (over.lake === undefined ? lake() : over.lake)) },
        ...(over.grants ? { dataLakeAccessGrants: { listByLake: vi.fn(async () => over.grants as never) } } : {}),
        lakeConfigChangeEvents: { record },
      },
      admitSource,
      serializeClaim,
    },
    serializeClaim,
    findById,
    claimForReview,
    recordAdmission,
    releaseClaim,
    admitSource,
    record,
  };
};

describe('approveDataLakeProposal', () => {
  it('flags the admission as a platform lake write only for a platform lake', async () => {
    const platform = adapters({ lake: lake({ ownerKind: 'platform' }) } as never);
    await approveDataLakeProposal('prop-1', ctx({ isAdmin: true }), platform.deps);
    expect(platform.admitSource.mock.calls[0][1].platformLake).toBe(true);

    const ordinary = adapters();
    await approveDataLakeProposal('prop-1', ctx(), ordinary.deps);
    expect(ordinary.admitSource.mock.calls[0][1].platformLake).toBeUndefined();
  });

  it('admits the source through the ordinary ingestion door and records the file', async () => {
    const { deps, admitSource, recordAdmission, claimForReview } = adapters();

    const result = await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(admitSource).toHaveBeenCalledTimes(1);
    const [passedActor, params] = admitSource.mock.calls[0];
    // The whole actor, not just its id: the admission door re-gates the lake tag and needs the same
    // principal the review gate resolved, `administeredOrgIds` included.
    expect(passedActor).toMatchObject({ userId: OWNER, administeredOrgIds: [] });
    expect(params.url).toBe('https://example.com/report');
    expect(params.tags).toEqual([{ name: 'datalake:lake-1', strength: 1 }]);
    expect(recordAdmission).toHaveBeenCalledWith('prop-1', 'file-9');
    expect(claimForReview.mock.calls[0][1]).toMatchObject({ status: 'approved', reviewedByUserId: OWNER });
    expect(result.fabFile.id).toBe('file-9');
  });

  it('stamps run, source, retrieval time and approver onto the admitted file', async () => {
    const { deps, admitSource } = adapters();

    await approveDataLakeProposal('prop-1', ctx(), deps);

    const { provenance } = admitSource.mock.calls[0][1];
    expect(provenance.sourceType).toBe(FabFileSourceType.PROPOSAL_APPROVAL);
    expect(provenance.sourceMetadata).toMatchObject({
      proposalId: 'prop-1',
      sourceUrl: 'https://example.com/report',
      producer: 'research_run',
      runId: 'run-7',
      approvedByUserId: OWNER,
    });
    expect(provenance.sourceMetadata.retrievedAt).toEqual(new Date('2026-08-01T00:00:00Z'));
    expect(provenance.sourceMetadata.approvedAt).toBeInstanceOf(Date);
  });

  it('leaves the feed url out of the admitted file metadata, since a private feed address can carry a token', async () => {
    const { deps, admitSource } = adapters({
      proposal: proposal({
        provenance: {
          producer: 'research_run',
          runId: 'run-7',
          query: 'quarterly filings',
          feedUrl: 'https://example.com/feed.xml?token=secret',
          retrievedAt: new Date('2026-08-01T00:00:00Z'),
        },
      }),
    });

    await approveDataLakeProposal('prop-1', ctx(), deps);

    const { sourceMetadata } = admitSource.mock.calls[0][1].provenance;
    expect(sourceMetadata).not.toHaveProperty('feedUrl');
    expect(JSON.stringify(sourceMetadata)).not.toContain('secret');
  });

  it('leaves the review reason out of the admitted file metadata', async () => {
    const { deps, admitSource } = adapters({
      proposal: proposal({
        provenance: {
          producer: 'research_run',
          runId: 'run-7',
          retrievedAt: new Date('2026-08-01T00:00:00Z'),
          reviewReason: { kind: 'rule_match', conditions: ['About a sensitive topic'] },
        },
      }),
    });

    await approveDataLakeProposal('prop-1', ctx(), deps);

    const { sourceMetadata } = admitSource.mock.calls[0][1].provenance;
    expect(sourceMetadata).not.toHaveProperty('reviewReason');
    expect(JSON.stringify(sourceMetadata)).not.toContain('sensitive');
  });

  it('never stamps producer-proposed tags onto the file - they are advisory only', async () => {
    const { deps, admitSource } = adapters();

    await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(admitSource.mock.calls[0][1].tags.map((t: { name: string }) => t.name)).toEqual(['datalake:lake-1']);
  });

  it('claims the proposal BEFORE admitting, so a double review cannot admit twice', async () => {
    const order: string[] = [];
    const admitSource = vi.fn(async () => {
      order.push('admit');
      return { id: 'file-9', fileName: 'f' };
    });
    const { deps, claimForReview } = adapters({ admitSource });
    claimForReview.mockImplementation(async (_id, input) => {
      order.push('claim');
      return { ...proposal(), status: input.status } as IDataLakeProposalDocument;
    });

    await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(order).toEqual(['claim', 'admit']);
  });

  // The route binds `serializeClaim` to a transaction that touches the lake doc; the admission is a
  // network fetch a transaction retry would repeat, so it must run only after that phase returns.
  it('runs the gate and claim inside serializeClaim and admits only after it returns', async () => {
    const order: string[] = [];
    const { deps, findById, claimForReview, admitSource, serializeClaim } = adapters();
    serializeClaim.mockImplementation(async <T>(claim: () => Promise<T>) => {
      order.push('enter');
      const result = await claim();
      order.push('exit');
      return result;
    });
    findById.mockImplementation(async () => (order.push('gate'), proposal()));
    claimForReview.mockImplementation(async (_id: string, input: { status: string }) => {
      order.push('claim');
      return { ...proposal(), status: input.status } as IDataLakeProposalDocument;
    });
    admitSource.mockImplementation(async () => (order.push('admit'), { id: 'file-9', fileName: 'Report' }));

    await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(order).toEqual(['enter', 'gate', 'claim', 'exit', 'admit']);
  });

  it('refuses a proposal another reviewer already ruled on, without admitting anything', async () => {
    const { deps, admitSource } = adapters({ claimed: null });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(BadRequestError);
    expect(admitSource).not.toHaveBeenCalled();
  });

  it('returns the proposal to the queue when admission fails, and rethrows', async () => {
    const admitSource = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    const { deps, releaseClaim, recordAdmission } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow('fetch failed');
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
    expect(recordAdmission).not.toHaveBeenCalled();
  });

  // Both writes that follow the admission are best-effort, for the same reason the repo's own
  // releaseClaim swallows 11000: a storage failure in the bookkeeping must not overwrite the answer
  // the reviewer actually needs, in either direction.
  it('reports the admission failure even when the compensating release also fails', async () => {
    const admitSource = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    const { deps, releaseClaim } = adapters({ admitSource });
    releaseClaim.mockRejectedValue(new Error('replica set stepped down'));

    // Not the storage error: the release exists to compensate for the admission failure, so masking
    // it would leave the reviewer with a message about the compensation and none about the cause.
    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow('fetch failed');
  });

  it('still reports success when only the admitted-file pointer fails to record', async () => {
    const { deps, recordAdmission, admitSource } = adapters();
    recordAdmission.mockRejectedValue(new Error('replica set stepped down'));

    // The file is already tagged into the lake, so a 500 here would report a failure for work that
    // succeeded - and the reviewer could not act on it, since a retry hits the already-reviewed
    // guard. The missing pointer instead self-heals: the source re-proposes visibly.
    const result = await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(result.fabFile.id).toBe('file-9');
    expect(admitSource).toHaveBeenCalledTimes(1);
  });

  // A reviewer clicking Approve on a source whose page has since died used to be shown the raw
  // `Request failed with status code 404` - observed on a live walk. It names neither the cause (the
  // source, not their click) nor the consequence (nothing admitted, proposal still queued).
  it('rewrites a raw fetch failure into something the reviewer can act on', async () => {
    const admitSource = vi.fn(async () => {
      throw Object.assign(new Error('Request failed with status code 404'), {
        response: { status: 404 },
        isAxiosError: true,
      });
    });
    const { deps, releaseClaim } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(
      /Could not add this source: the source returned HTTP 404\. Nothing was added to the lake/
    );
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
  });

  it('reports a source HTTP failure as a bad gateway, not a bad request', async () => {
    const admitSource = vi.fn(async () => {
      throw Object.assign(new Error('Request failed with status code 503'), {
        response: { status: 503 },
        isAxiosError: true,
      });
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toMatchObject({ statusCode: 502 });
    expect(admitSource).toHaveBeenCalledTimes(1);
  });

  it('retries a source timeout once and succeeds when the second fetch answers', async () => {
    const timeout = Object.assign(new Error('timeout of 9725ms exceeded'), {
      code: 'ECONNABORTED',
      isAxiosError: true,
    });
    const { deps, admitSource, releaseClaim } = adapters();
    admitSource.mockRejectedValueOnce(timeout);

    const result = await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(result.fabFile.id).toBe('file-9');
    expect(admitSource).toHaveBeenCalledTimes(2);
    expect(admitSource.mock.calls[1][1]).toEqual(admitSource.mock.calls[0][1]);
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  it('reports a timeout that survives the retry as a gateway timeout and releases the claim', async () => {
    const admitSource = vi.fn(async () => {
      throw new Error('timeout of 9725ms exceeded');
    });
    const { deps, releaseClaim } = adapters({ admitSource });

    const rejection = approveDataLakeProposal('prop-1', ctx(), deps);
    await expect(rejection).rejects.toMatchObject({ statusCode: 504, expected: true });
    await expect(rejection).rejects.toThrow(/did not respond in time\. Nothing was added to the lake/);
    expect(admitSource).toHaveBeenCalledTimes(2);
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
  });

  // A storage socket timeout happens AFTER the row is written, so retrying it could admit twice.
  it('does not retry an ETIMEDOUT that did not come from the source fetch', async () => {
    const admitSource = vi.fn(async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ETIMEDOUT' });
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow();
    expect(admitSource).toHaveBeenCalledTimes(1);
  });

  it('reports an unreachable source as a bad gateway without retrying', async () => {
    const admitSource = vi.fn(async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), {
        code: 'ENOTFOUND',
        isAxiosError: true,
      });
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toMatchObject({ statusCode: 502 });
    expect(admitSource).toHaveBeenCalledTimes(1);
  });

  // createFabFileByUrl rethrows storage-upload errors from the same catch the fetch does, and a
  // reset on that side is an infrastructure failure, not evidence the source site is down - it must
  // not be misclassified as a "the reviewer can just retry" 502.
  it('does not classify a storage-upload reset as an unreachable source', async () => {
    const admitSource = vi.fn(async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    const { deps } = adapters({ admitSource });

    const rejection = approveDataLakeProposal('prop-1', ctx(), deps);
    await expect(rejection).rejects.toMatchObject({ message: 'socket hang up', code: 'ECONNRESET' });
    await expect(rejection).rejects.not.toHaveProperty('statusCode');
    await expect(rejection).rejects.not.toHaveProperty('expected');
    expect(admitSource).toHaveBeenCalledTimes(1);
  });

  it('stamps the approver name on the admitted file when the route supplies one', async () => {
    const { deps, admitSource } = adapters();

    await approveDataLakeProposal('prop-1', ctx(), deps, { approverName: 'Pat Reviewer' });

    expect(admitSource.mock.calls[0][1].provenance.sourceMetadata).toMatchObject({ approvedByName: 'Pat Reviewer' });
  });

  it('keeps a fetch failure with no status readable', async () => {
    const admitSource = vi.fn(async () => {
      throw new Error('URL blocked for security reasons: private address');
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(
      /URL blocked for security reasons: private address\. Nothing was added to the lake/
    );
  });

  it('wraps a UrlBlockedError like any other fetch failure', async () => {
    const admitSource = vi.fn(async () => {
      throw new UrlBlockedError('URL blocked for security reasons: private address');
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(
      /Could not add this source: URL blocked for security reasons: private address\. Nothing was added to the lake/
    );
  });

  // Deliberate refusals must NOT be reworded - burying a permission problem behind a fetch message
  // would send the reviewer chasing the source instead of their access.
  it('passes a deliberate refusal through untouched', async () => {
    const admitSource = vi.fn(async () => {
      throw new BadRequestError("You do not have permission to change this data lake's files");
    });
    const { deps } = adapters({ admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(
      /^You do not have permission to change this data lake's files$/
    );
  });

  it('404s an unknown proposal', async () => {
    const { deps } = adapters({ proposal: null });
    await expect(approveDataLakeProposal('nope', ctx(), deps)).rejects.toThrow(NotFoundError);
  });

  it('404s a proposal whose lake is gone', async () => {
    const { deps } = adapters({ lake: null });
    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(NotFoundError);
  });

  it('refuses a caller who cannot manage the lake as a 403, without admitting anything', async () => {
    const { deps, admitSource, claimForReview } = adapters();

    // 403, matching the sibling manage-gated read (`data-lakes/[id]/spend.ts`) - the lake read gate
    // has already cleared the caller, so a manage denial is an authorization answer, not a bad request.
    await expect(approveDataLakeProposal('prop-1', ctx({ userId: 'stranger' }), deps)).rejects.toThrow(ForbiddenError);
    expect(claimForReview).not.toHaveBeenCalled();
    expect(admitSource).not.toHaveBeenCalled();
  });

  it('refuses to admit into a lake that cannot take writes', async () => {
    const { deps, admitSource } = adapters({ lake: lake({ status: 'archived' }) });

    await expect(approveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(BadRequestError);
    expect(admitSource).not.toHaveBeenCalled();
  });

  // Approving a proposal left no trace in the lake's History tab - reviewDataLakeProposal
  // never called recordLakeConfigChange at all.
  it('records an approve-proposal history event naming the source and the reviewer', async () => {
    const { deps, record } = adapters();

    await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: OWNER,
        dataLakeId: 'lake-1',
        action: 'approve-proposal',
        changes: [
          {
            field: 'proposalReview',
            kind: 'literal',
            after: 'approved: Quarterly report (https://example.com/report)',
          },
        ],
      })
    );
  });

  it('still reports success when the history event fails to record', async () => {
    const { deps, record } = adapters();
    record.mockRejectedValue(new Error('replica set stepped down'));

    // Best-effort like recordAdmission: an audit-write failure must never turn approved work into a
    // reported failure the reviewer cannot act on.
    const result = await approveDataLakeProposal('prop-1', ctx(), deps);

    expect(result.fabFile.id).toBe('file-9');
  });
});

describe('declineDataLakeProposal', () => {
  it('records the reason and the reviewer, and admits nothing', async () => {
    const { deps, claimForReview, admitSource } = adapters();

    const result = await declineDataLakeProposal('prop-1', ctx(), { reason: 'paywalled' }, deps);

    expect(claimForReview).toHaveBeenCalledWith(
      'prop-1',
      expect.objectContaining({
        status: 'declined',
        reviewedByUserId: OWNER,
        declineReason: 'paywalled',
      })
    );
    expect(admitSource).not.toHaveBeenCalled();
    expect(result.status).toBe('declined');
  });

  it('refuses a proposal already ruled on', async () => {
    const { deps } = adapters({ claimed: null });
    await expect(declineDataLakeProposal('prop-1', ctx(), {}, deps)).rejects.toThrow(BadRequestError);
  });

  it('refuses a caller who cannot manage the lake, as a 403', async () => {
    const { deps, claimForReview } = adapters();

    await expect(declineDataLakeProposal('prop-1', ctx({ userId: 'stranger' }), {}, deps)).rejects.toThrow(
      ForbiddenError
    );
    expect(claimForReview).not.toHaveBeenCalled();
  });

  it('can be declined even when the lake no longer takes writes', async () => {
    const { deps, claimForReview } = adapters({ lake: lake({ status: 'archived' }) });

    await declineDataLakeProposal('prop-1', ctx(), {}, deps);

    expect(claimForReview).toHaveBeenCalled();
  });

  it('records a decline-proposal history event', async () => {
    const { deps, record } = adapters();

    await declineDataLakeProposal('prop-1', ctx(), { reason: 'paywalled' }, deps);

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'decline-proposal',
        changes: [
          {
            field: 'proposalReview',
            kind: 'literal',
            after: 'declined: Quarterly report (https://example.com/report)',
          },
        ],
      })
    );
  });
});

describe('restoreDataLakeProposal', () => {
  const declined = () => proposal({ status: 'declined', excerpt: null, declineReason: 'paywalled' });
  const restoreAdapters = (
    over: {
      found?: IDataLakeProposalDocument | null;
      latest?: IDataLakeProposalDocument | null;
      result?: Awaited<ReturnType<typeof restoreDataLakeProposal>> | 'not_declined' | 'pending_exists';
    } = {}
  ) => {
    const found = over.found === undefined ? declined() : over.found;
    const restoreDeclined = vi.fn(async () =>
      over.result === 'not_declined' || over.result === 'pending_exists'
        ? ({ restored: false, reason: over.result } as const)
        : ({ restored: true, proposal: { ...(found as IDataLakeProposalDocument), status: 'pending' } } as const)
    );
    const record = vi.fn(async () => undefined);
    return {
      deps: {
        db: {
          dataLakeProposals: {
            findById: vi.fn(async () => found),
            findLatestBySourceKey: vi.fn(async () => (over.latest === undefined ? found : over.latest)),
            restoreDeclined,
          },
          dataLakes: { findById: vi.fn(async () => lake()) },
          lakeConfigChangeEvents: { record },
        },
      },
      restoreDeclined,
      record,
    };
  };

  it('returns a declined proposal to the pending queue', async () => {
    const { deps, restoreDeclined } = restoreAdapters();

    const result = await restoreDataLakeProposal('prop-1', ctx(), deps);

    expect(restoreDeclined).toHaveBeenCalledWith('prop-1');
    expect(result.status).toBe('pending');
  });

  it('refuses a proposal that is not declined', async () => {
    const { deps, restoreDeclined } = restoreAdapters({ found: proposal() });

    await expect(restoreDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(BadRequestError);
    expect(restoreDeclined).not.toHaveBeenCalled();
  });

  it('refuses a tombstone a later proposal for the same source has superseded', async () => {
    const { deps, restoreDeclined } = restoreAdapters({ latest: proposal({ id: 'prop-2', status: 'approved' }) });

    await expect(restoreDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(/proposed again/);
    expect(restoreDeclined).not.toHaveBeenCalled();
  });

  it('refuses when the source already has a pending proposal', async () => {
    const { deps } = restoreAdapters({ result: 'pending_exists' });

    await expect(restoreDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(/already waiting/);
  });

  it('refuses a caller who cannot manage the lake, as a 403', async () => {
    const { deps, restoreDeclined } = restoreAdapters();

    await expect(restoreDataLakeProposal('prop-1', ctx({ userId: 'stranger' }), deps)).rejects.toThrow(ForbiddenError);
    expect(restoreDeclined).not.toHaveBeenCalled();
  });

  it('records a restore-proposal history event', async () => {
    const { deps, record } = restoreAdapters();

    await restoreDataLakeProposal('prop-1', ctx(), deps);

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'restore-proposal',
        changes: [
          {
            field: 'proposalReview',
            kind: 'literal',
            after: 'restored: Quarterly report (https://example.com/report)',
          },
        ],
      })
    );
  });
});

/**
 * The rest of this file mocks `admitSource` wholesale, which is exactly why it could not see that the
 * admission door's own lake-tag gate was NARROWER than the review gate in front of it. These drive
 * the REAL `assertCanWriteDataLakeTags` with the db the production adapter supplies, so the invariant
 * "anything the review gate honors, admission must honor too" is pinned rather than assumed.
 */
describe('approveDataLakeProposal - admission runs the real lake-tag gate', () => {
  const CURATOR = 'curator-1';
  const ORG = 'org-1';
  const orgLake = lake({ createdByUserId: 'someone-else', organizationId: ORG });

  /** Stands in for proposalAdmissionDeps: runs the real gate with whatever db it is given. */
  const admitVia = (db: Parameters<typeof assertCanWriteDataLakeTags>[2]['db']) =>
    vi.fn(async (actor: AccessContext, params: { tags: Array<{ name: string }> }) => {
      await assertCanWriteDataLakeTags(
        // Mirrors createFabFile's actor rebuild, including the administeredOrgIds it now forwards.
        { userId: actor.userId, isAdmin: !!actor.isAdmin, administeredOrgIds: actor.administeredOrgIds ?? [] },
        params.tags.map(t => t.name),
        { db }
      );
      return { id: 'file-9', fileName: 'Quarterly report' };
    });

  const lakeDb = { dataLakes: { findByDatalakeTag: vi.fn(async () => orgLake) } };
  const curatorGrant = [{ principalType: 'user', principalId: CURATOR, role: 'curator' }];
  const grantsFor = (grants: Array<{ principalType: string; principalId: string; role: string }>) => ({
    listByLake: vi.fn(async () => grants as never),
  });

  it('lets a CURATOR complete an approval, not just clear the 403', async () => {
    const admitSource = admitVia({
      ...lakeDb,
      dataLakeAccessGrants: grantsFor(curatorGrant),
    } as never);
    const { deps, releaseClaim } = adapters({ lake: orgLake, admitSource, grants: curatorGrant });

    const result = await approveDataLakeProposal('prop-1', ctx({ userId: CURATOR }), deps);

    expect(result.fabFile.id).toBe('file-9');
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  // Pins the rung the History row is recorded under, not just that the approval succeeds - dropping
  // the `grants` `resolveReviewable` returns would still let this approval through (the admission
  // door re-gates independently) while silently mis-attributing the write to owner/system.
  it('records the approval under the curator manage rung, not owner or system', async () => {
    const admitSource = admitVia({
      ...lakeDb,
      dataLakeAccessGrants: grantsFor(curatorGrant),
    } as never);
    const { deps, record } = adapters({ lake: orgLake, admitSource, grants: curatorGrant });

    await approveDataLakeProposal('prop-1', ctx({ userId: CURATOR }), deps);

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ manageRung: 'grant-curator' }));
  });

  it('lets an ORG ADMIN of the lake org complete an approval', async () => {
    // Rung 4 needs `administeredOrgIds`, which cannot be read off a user document - so it only works
    // because the adapter forwards the actor's set through createFabFile.
    const admitSource = admitVia({ ...lakeDb, dataLakeAccessGrants: grantsFor([]) } as never);
    const { deps, releaseClaim } = adapters({ lake: orgLake, admitSource });

    const result = await approveDataLakeProposal(
      'prop-1',
      ctx({ userId: 'org-admin-1', administeredOrgIds: [ORG] }),
      deps
    );

    expect(result.fabFile.id).toBe('file-9');
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  // The regression itself: a grant-BLIND admission db is what made approval unusable for every
  // reviewer who was not the lake's creator. Pinned so re-introducing it fails here loudly.
  it('would strand a curator if the admission db omitted the grant repo', async () => {
    const admitSource = admitVia(lakeDb as never);
    const { deps, releaseClaim } = adapters({ lake: orgLake, admitSource, grants: curatorGrant });

    await expect(approveDataLakeProposal('prop-1', ctx({ userId: CURATOR }), deps)).rejects.toThrow(
      /permission to change this data lake's files/
    );
    // The claim is rolled back, which is why the symptom was an unfixable "try again" rather than a
    // permanently approved-but-empty row.
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
  });

  it('still refuses a reviewer with no manage claim at all', async () => {
    const admitSource = admitVia({ ...lakeDb, dataLakeAccessGrants: grantsFor([]) } as never);
    const { deps } = adapters({ lake: orgLake, admitSource });

    await expect(approveDataLakeProposal('prop-1', ctx({ userId: 'stranger' }), deps)).rejects.toThrow(ForbiddenError);
  });
});

describe('autoApproveDataLakeProposal', () => {
  const rule = (over: Partial<AutoApprovalRule> = {}): AutoApprovalRule => ({
    configId: 'cfg-1',
    configName: 'Weekly filings',
    owner: ctx({ userId: OWNER }),
    isTrusted: (url: string) => (new URL(url).hostname.endsWith('example.com') ? 'example.com' : null),
    ...over,
  });

  const autoAdapters = (
    over: Parameters<typeof adapters>[0] & { declinedHash?: boolean; approvedKey?: boolean } = {}
  ) => {
    const base = adapters(over);
    const hasDeclinedWithTextHash = vi.fn(async () => !!over.declinedHash);
    const hasApprovedForSourceKey = vi.fn(async () => !!over.approvedKey);
    return {
      ...base,
      hasDeclinedWithTextHash,
      hasApprovedForSourceKey,
      deps: {
        ...base.deps,
        db: {
          ...base.deps.db,
          dataLakeProposals: { ...base.deps.db.dataLakeProposals, hasDeclinedWithTextHash, hasApprovedForSourceKey },
        },
      },
    };
  };

  it('admits with no reviewer, stamps the rule, and audits under the system principal', async () => {
    const { deps, admitSource, claimForReview, recordAdmission, record } = autoAdapters();
    // The door calls the predicate with the page it landed on; simulate that.
    admitSource.mockImplementation(async (_actor: unknown, params: { assertFinalUrl?: (u: string) => unknown }) => {
      params.assertFinalUrl?.('https://docs.example.com/report');
      return { id: 'file-9', fileName: 'Quarterly report' };
    });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'admitted' });
    expect(claimForReview.mock.calls[0][1]).toMatchObject({
      status: 'approved',
      reviewedByUserId: null,
      autoAdmission: { configId: 'cfg-1' },
    });
    const { sourceMetadata } = admitSource.mock.calls[0][1].provenance;
    expect(sourceMetadata).toMatchObject({
      proposalId: 'prop-1',
      autoAdmittedByConfigId: 'cfg-1',
      autoAdmittedByConfigName: 'Weekly filings',
    });
    expect(sourceMetadata).not.toHaveProperty('approvedByUserId');
    expect(recordAdmission).toHaveBeenCalledWith('prop-1', 'file-9', 'example.com');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auto-approve-proposal',
        principalKind: 'system',
        principalId: 'research-auto-admit',
      })
    );
    const change = record.mock.calls[0][0].changes[0];
    expect(change.after).toContain('config Weekly filings (cfg-1)');
    expect(change.after).toContain('trusted site example.com');
  });

  it('uses the lake owner as the file owner, with their real rights', async () => {
    const { deps, admitSource } = autoAdapters();
    const owner = ctx({ userId: OWNER, administeredOrgIds: ['org-9'] });

    await autoApproveDataLakeProposal('prop-1', rule({ owner }), deps);

    expect(admitSource.mock.calls[0][0]).toMatchObject({ userId: OWNER, administeredOrgIds: ['org-9'] });
  });

  it('releases the claim and reports left_pending when admission fails', async () => {
    const admitSource = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    const { deps, releaseClaim, recordAdmission, record } = autoAdapters({ admitSource });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'admit_failed' });
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
    expect(recordAdmission).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('leaves the row pending when the final URL is not trusted, writing nothing', async () => {
    const admitSource = vi.fn(async (_actor: unknown, params: { assertFinalUrl?: (u: string) => unknown }) => {
      params.assertFinalUrl?.('https://elsewhere.net/landing');
      return { id: 'file-9', fileName: 'f' };
    });
    const { deps, releaseClaim, recordAdmission, record } = autoAdapters({ admitSource });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'final_url_untrusted' });
    expect(releaseClaim).toHaveBeenCalledWith('prop-1');
    expect(recordAdmission).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('stamps the entry that matched the final URL after a redirect between trusted entries', async () => {
    const admitSource = vi.fn(async (_actor: unknown, params: { assertFinalUrl?: (u: string) => unknown }) => {
      params.assertFinalUrl?.('https://news.example.org/moved');
      return { id: 'file-9', fileName: 'f' };
    });
    const { deps, recordAdmission } = autoAdapters({ admitSource });
    const matches = (url: string) => (new URL(url).hostname === 'news.example.org' ? 'example.org' : 'example.com');

    await autoApproveDataLakeProposal('prop-1', rule({ isTrusted: matches }), deps);

    expect(recordAdmission).toHaveBeenCalledWith('prop-1', 'file-9', 'example.org');
  });

  it('returns left_pending without admitting when the claim is lost', async () => {
    const { deps, admitSource } = autoAdapters({ claimed: null });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'claim_lost' });
    expect(admitSource).not.toHaveBeenCalled();
  });

  it('refuses a demoted former owner, who still passes the manage rule as a curator', async () => {
    const grants = [
      { principalType: 'user', principalId: 'new-owner', role: 'owner' },
      { principalType: 'user', principalId: OWNER, role: 'curator' },
    ];
    const { deps, claimForReview, admitSource } = autoAdapters({ grants });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'owner_check_failed' });
    expect(claimForReview).not.toHaveBeenCalled();
    expect(admitSource).not.toHaveBeenCalled();
  });

  it('admits for a grant-transferred owner', async () => {
    const grants = [{ principalType: 'user', principalId: 'new-owner', role: 'owner' }];
    const { deps } = autoAdapters({ grants });

    const result = await autoApproveDataLakeProposal('prop-1', rule({ owner: ctx({ userId: 'new-owner' }) }), deps);

    expect(result).toEqual({ outcome: 'admitted' });
  });

  it('leaves a proposal pending when a declined row in the lake has the same text', async () => {
    const { deps, claimForReview, hasDeclinedWithTextHash } = autoAdapters({ declinedHash: true });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'declined_text_match' });
    expect(hasDeclinedWithTextHash).toHaveBeenCalledWith('lake-1', 'abc123');
    expect(claimForReview).not.toHaveBeenCalled();
  });

  it('leaves a proposal pending when an approved row already holds the same source key', async () => {
    const { deps, claimForReview, hasApprovedForSourceKey } = autoAdapters({ approvedKey: true });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'already_approved' });
    expect(hasApprovedForSourceKey).toHaveBeenCalledWith('lake-1', 'https://example.com/report', 'prop-1');
    expect(claimForReview).not.toHaveBeenCalled();
  });

  it('does not admit into an archived lake', async () => {
    const { deps, claimForReview } = autoAdapters({ lake: lake({ status: 'archived' }) });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'lake_not_writable' });
    expect(claimForReview).not.toHaveBeenCalled();
  });

  it('leaves a proposal that is no longer pending alone', async () => {
    const { deps, claimForReview } = autoAdapters({ proposal: proposal({ status: 'declined' }) });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'not_pending' });
    expect(claimForReview).not.toHaveBeenCalled();
  });

  it('reports a vanished proposal as left_pending rather than throwing', async () => {
    const { deps } = autoAdapters({ proposal: null });

    const result = await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(result).toEqual({ outcome: 'left_pending', reason: 'not_found' });
  });

  it('runs the gate and claim inside serializeClaim, admitting after it returns', async () => {
    const order: string[] = [];
    const { deps, serializeClaim, claimForReview, admitSource } = autoAdapters();
    serializeClaim.mockImplementation(async <T>(claim: () => Promise<T>) => {
      order.push('enter');
      const result = await claim();
      order.push('exit');
      return result;
    });
    claimForReview.mockImplementation(async (_id: string, input: { status: string }) => {
      order.push('claim');
      return { ...proposal(), status: input.status } as IDataLakeProposalDocument;
    });
    admitSource.mockImplementation(async () => (order.push('admit'), { id: 'file-9', fileName: 'f' }));

    await autoApproveDataLakeProposal('prop-1', rule(), deps);

    expect(order).toEqual(['enter', 'claim', 'exit', 'admit']);
  });
});

describe('unapproveDataLakeProposal', () => {
  const approved = proposal({ status: 'approved', admittedFabFileId: 'file-9' });
  const unapproveDeps = (
    over: {
      latest?: IDataLakeProposalDocument | null;
      unapprove?: ReturnType<typeof vi.fn>;
      removeAdmittedFile?: ReturnType<typeof vi.fn>;
    } = {}
  ) => {
    const base = adapters({ proposal: approved });
    const unapprove =
      over.unapprove ??
      vi.fn(async () => ({
        unapproved: true,
        previous: approved,
        proposal: { ...approved, status: 'pending', admittedFabFileId: undefined },
      }));
    const rollbackUnapprove = vi.fn(async () => undefined);
    const removeAdmittedFile = over.removeAdmittedFile ?? vi.fn(async () => undefined);
    return {
      deps: {
        ...base.deps,
        db: {
          ...base.deps.db,
          dataLakeProposals: {
            ...base.deps.db.dataLakeProposals,
            findLatestBySourceKey: vi.fn(async () => (over.latest === undefined ? approved : over.latest)),
            unapprove,
            rollbackUnapprove,
          },
        },
        removeAdmittedFile,
      } as never,
      unapprove,
      rollbackUnapprove,
      removeAdmittedFile,
      record: base.record,
    };
  };

  it('returns the proposal to pending, removes the file and records one linked row', async () => {
    const { deps, removeAdmittedFile, record } = unapproveDeps();

    const result = await unapproveDataLakeProposal('prop-1', ctx(), deps);

    expect(result.removedFabFileId).toBe('file-9');
    expect(removeAdmittedFile).toHaveBeenCalledWith(expect.anything(), 'lake-1', 'file-9', {
      causedByEventId: result.eventId,
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      eventId: result.eventId,
      action: 'restore-proposal',
      admittedFabFileId: 'file-9',
    });
  });

  it('takes the file id from the approval event when the proposal row lost it', async () => {
    const bare = proposal({ status: 'approved', admittedFabFileId: undefined });
    const { deps, removeAdmittedFile, record } = unapproveDeps({
      unapprove: vi.fn(async () => ({
        unapproved: true,
        previous: bare,
        proposal: { ...bare, status: 'pending' },
      })),
    });

    const result = await unapproveDataLakeProposal('prop-1', ctx(), deps, { admittedFabFileId: 'file-7' });

    expect(result.removedFabFileId).toBe('file-7');
    expect(removeAdmittedFile).toHaveBeenCalledWith(expect.anything(), 'lake-1', 'file-7', expect.anything());
    expect(record.mock.calls[0][0]).toMatchObject({ admittedFabFileId: 'file-7' });
  });

  it('counts a file already out of the lake as done', async () => {
    const { deps, rollbackUnapprove } = unapproveDeps({
      removeAdmittedFile: vi.fn(async () => {
        throw new NotFoundError(FILE_NOT_IN_LAKE_MESSAGE);
      }),
    });

    await expect(unapproveDataLakeProposal('prop-1', ctx(), deps)).resolves.toBeDefined();
    expect(rollbackUnapprove).not.toHaveBeenCalled();
  });

  it('rolls the proposal back when the removal fails', async () => {
    const { deps, rollbackUnapprove, record } = unapproveDeps({
      removeAdmittedFile: vi.fn(async () => {
        throw new Error('boom');
      }),
    });

    await expect(unapproveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow('boom');
    expect(rollbackUnapprove).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses when a newer row exists for the same source', async () => {
    const { deps, unapprove } = unapproveDeps({ latest: proposal({ id: 'prop-2', status: 'pending' }) });

    await expect(unapproveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(/waiting for review again/);
    expect(unapprove).not.toHaveBeenCalled();
  });

  it('leaves the file alone when a pending row appears first', async () => {
    const { deps, removeAdmittedFile } = unapproveDeps({
      unapprove: vi.fn(async () => ({ unapproved: false, reason: 'pending_exists' })),
    });

    await expect(unapproveDataLakeProposal('prop-1', ctx(), deps)).rejects.toThrow(/already waiting for review/);
    expect(removeAdmittedFile).not.toHaveBeenCalled();
  });
});
