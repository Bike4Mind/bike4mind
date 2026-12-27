import { describe, expect, it, vi } from 'vitest';
import type { AbuseAssessmentResult, ShadowDetectionItem } from '@bike4mind/common';

const { creditsSpentByUsers, loadCorroboration, listUngradedBefore, flaggedByOthers } = vi.hoisted(() => ({
  creditsSpentByUsers: vi.fn(),
  loadCorroboration: vi.fn(),
  listUngradedBefore: vi.fn(),
  flaggedByOthers: vi.fn(),
}));

vi.mock('./fastKeyCorroboration', () => ({ loadFastKeyCorroboration: loadCorroboration }));

vi.mock('@bike4mind/database', () => ({
  abuseAssessmentRepository: {},
  AdminAuditLogModel: {},
  shadowDetectionRepository: { listUngradedBefore, findUsersFlaggedByOtherDetectors: flaggedByOthers },
  usageEventRepository: { creditsSpentByUsers },
  User: {},
}));

import {
  AUTO_GRADED_DETECTORS,
  autoGradeReason,
  gradeStaleDetections,
  liveStaleDetectionGradeDeps,
  type StaleDetectionGradeDeps,
} from './shadowDetectionAutoGrade';

const NOW = new Date('2026-11-10T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const DETECTED_AT = new Date(NOW.getTime() - 10 * DAY_MS);

const detection = (
  id: string,
  userIds: string[],
  overrides: Partial<ShadowDetectionItem> = {}
): ShadowDetectionItem => ({
  id,
  detector: 'signupNetworkBurst',
  policyVersion: 2,
  wouldAction: 'contain',
  summary: '2 self-serve signups from one IP in 180 minutes',
  userIds,
  network: null,
  signals: [],
  windowMinutes: 180,
  group: null,
  payment: null,
  detectedAt: DETECTED_AT,
  verdict: null,
  verdicts: [],
  revision: 0,
  ...overrides,
});

const makeDeps = (
  stale: ShadowDetectionItem[],
  facts: {
    suspended?: string[];
    statusChanges?: [string, Date][];
    flagged?: string[];
    assessments?: [string, AbuseAssessmentResult][];
    spenders?: string[];
  } = {}
) => {
  const ordered = [...stale].sort(
    (a, b) => a.detectedAt.getTime() - b.detectedAt.getTime() || a.id.localeCompare(b.id)
  );
  const deps = {
    listStale: vi.fn(async (_before: Date, limit: number, after?: { detectedAt: Date; id: string }) =>
      ordered
        .filter(
          item =>
            !after ||
            item.detectedAt > after.detectedAt ||
            (item.detectedAt.getTime() === after.detectedAt.getTime() && item.id > after.id)
        )
        .slice(0, limit)
    ),
    suspendedUserIds: vi.fn(async () => new Set(facts.suspended ?? [])),
    latestStatusChanges: vi.fn(async () => new Map(facts.statusChanges ?? [])),
    flaggedByOtherDetectors: vi.fn(async () => new Set(facts.flagged ?? [])),
    latestAssessments: vi.fn(async () => new Map(facts.assessments ?? [])),
    usersWithSpend: vi.fn(async (userIds: string[]) => new Set(userIds.filter(id => facts.spenders?.includes(id)))),
    grade: vi.fn(async (input: { id: string; verdict: ShadowDetectionItem['verdict']; expectedRevision: number }) => ({
      ...stale.find(item => item.id === input.id)!,
      verdict: input.verdict,
      revision: input.expectedRevision + 1,
    })),
    writeAudit: vi.fn(async () => null),
    logger: { error: vi.fn() },
  };
  return deps satisfies StaleDetectionGradeDeps;
};

const run = (
  deps: StaleDetectionGradeDeps,
  afterDays = 7,
  limits: { limit?: number; scanLimit?: number; gradeLimit?: number; shouldStop?: () => boolean } = {}
) => gradeStaleDetections({ afterDays, now: NOW, deps, ...limits });

describe('gradeStaleDetections', () => {
  it('grades an uncorroborated stale burst insufficient evidence as automation and audits it', async () => {
    const deps = makeDeps([detection('d1', ['u1', 'u2'])]);

    const report = await run(deps);

    expect(deps.listStale).toHaveBeenCalledWith(new Date(NOW.getTime() - 7 * DAY_MS), 500, undefined);
    expect(deps.grade).toHaveBeenCalledWith({
      id: 'd1',
      expectedRevision: 0,
      verdict: 'insufficient_evidence',
      reason: autoGradeReason(7),
    });
    expect(deps.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'security.detection.reviewed',
        target: expect.objectContaining({ kind: 'system', id: 'd1' }),
        details: expect.objectContaining({ verdict: 'insufficient_evidence', source: 'automation' }),
      })
    );
    expect(report).toMatchObject({ considered: 1, graded: 1, failed: 0, scanLimitReached: false });
  });

  it('pages past a full page of skipped detections to grade the one after it', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2']), detection('d3', ['u3'])], {
      flagged: ['u1', 'u2'],
    });

    const report = await run(deps, 7, { limit: 2 });

    expect(deps.grade).toHaveBeenCalledTimes(1);
    expect(deps.grade).toHaveBeenCalledWith(expect.objectContaining({ id: 'd3' }));
    expect(deps.listStale).toHaveBeenNthCalledWith(2, expect.any(Date), 2, { detectedAt: DETECTED_AT, id: 'd2' });
    expect(report).toMatchObject({ considered: 3, graded: 1, skipped: { otherDetector: 2 }, scanLimitReached: false });
  });

  it('stops at the scan limit and reports it', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2']), detection('d3', ['u3'])], {
      flagged: ['u1', 'u2', 'u3'],
    });

    const report = await run(deps, 7, { limit: 2, scanLimit: 3 });

    expect(deps.listStale).toHaveBeenNthCalledWith(2, expect.any(Date), 1, { detectedAt: DETECTED_AT, id: 'd2' });
    expect(report).toMatchObject({ considered: 3, graded: 0, scanLimitReached: true });
  });

  it('stops when told to, before the next detection and page, and reports it', async () => {
    const deps = makeDeps(['d1', 'd2', 'd3'].map((id, n) => detection(id, [`u${n}`])));
    const shouldStop = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);

    const report = await run(deps, 7, { limit: 2, shouldStop });

    expect(deps.grade).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd1' }));
    expect(deps.listStale).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({ graded: 1, stopped: true, scanLimitReached: false, gradeLimitReached: false });
  });

  it('stops at the grade limit and reports it', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2']), detection('d3', ['u3'])]);

    const report = await run(deps, 7, { limit: 2, gradeLimit: 1 });

    expect(deps.grade).toHaveBeenCalledTimes(1);
    expect(deps.listStale).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({ considered: 2, graded: 1, gradeLimitReached: true, scanLimitReached: false });
  });

  it('grades when the latest assessment is insufficient evidence', async () => {
    const deps = makeDeps([detection('d1', ['u1'])], { assessments: [['d1', 'insufficient_evidence']] });
    expect((await run(deps)).graded).toBe(1);
  });

  it('grades a burst assessed legitimate automation when no account in it has spent', async () => {
    const deps = makeDeps([detection('d1', ['u1', 'u2']), detection('d2', ['u3'])], {
      assessments: [['d1', 'legitimate_automation']],
    });

    const report = await run(deps);

    expect(deps.usersWithSpend).toHaveBeenCalledExactlyOnceWith(['u1', 'u2']);
    expect(deps.grade).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1', verdict: 'insufficient_evidence' }));
    expect(report).toMatchObject({ graded: 2, skipped: { assessment: 0, spend: 0 } });
  });

  it('judges spend per burst when a page has several assessed legitimate automation', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2'])], {
      assessments: [
        ['d1', 'legitimate_automation'],
        ['d2', 'legitimate_automation'],
      ],
      spenders: ['u2'],
    });

    const report = await run(deps);

    expect(deps.grade).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd1' }));
    expect(report).toMatchObject({ graded: 1, skipped: { spend: 1 } });
  });

  it('does not read spend for a page without a legitimate automation assessment', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2'])], {
      assessments: [['d2', 'insufficient_evidence']],
      spenders: ['u1', 'u2'],
    });

    expect((await run(deps)).graded).toBe(2);
    expect(deps.usersWithSpend).not.toHaveBeenCalled();
  });

  it('grades nothing when the spend read fails', async () => {
    const deps = makeDeps([detection('d1', ['u1'])], { assessments: [['d1', 'legitimate_automation']] });
    deps.usersWithSpend.mockRejectedValue(new Error('read failed'));

    await expect(run(deps)).rejects.toThrow('read failed');
    expect(deps.grade).not.toHaveBeenCalled();
  });

  it.each([
    ['an account in it is suspended now', { suspended: ['u2'] }, 'accountActioned'],
    [
      'an account in it was suspended or reinstated since the detection',
      { statusChanges: [['u2', new Date(DETECTED_AT.getTime() + DAY_MS)]] as [string, Date][] },
      'accountActioned',
    ],
    ['an account in it was flagged by another detector', { flagged: ['u1'] }, 'otherDetector'],
    [
      'the latest assessment judged abuse',
      { assessments: [['d1', 'abuse']] as [string, AbuseAssessmentResult][] },
      'assessment',
    ],
    [
      'the latest assessment judged legitimate automation but an account in it has spent',
      { assessments: [['d1', 'legitimate_automation']] as [string, AbuseAssessmentResult][], spenders: ['u2'] },
      'spend',
    ],
    [
      'the latest assessment judged legitimate automation but an account in it is suspended',
      { assessments: [['d1', 'legitimate_automation']] as [string, AbuseAssessmentResult][], suspended: ['u2'] },
      'accountActioned',
    ],
    [
      'the latest assessment judged legitimate automation but another detector flagged an account in it',
      { assessments: [['d1', 'legitimate_automation']] as [string, AbuseAssessmentResult][], flagged: ['u1'] },
      'otherDetector',
    ],
    [
      'the latest assessment has a value the grader does not know',
      // Cast: stands in for a judgment added to the schema later.
      { assessments: [['d1', 'future_judgment' as AbuseAssessmentResult]] as [string, AbuseAssessmentResult][] },
      'assessment',
    ],
  ] as const)('leaves the detection for a person when %s', async (_label, facts, reason) => {
    const deps = makeDeps([detection('d1', ['u1', 'u2'])], facts);

    const report = await run(deps);

    expect(deps.grade).not.toHaveBeenCalled();
    expect(deps.writeAudit).not.toHaveBeenCalled();
    expect(report.skipped[reason]).toBe(1);
  });

  it('ignores a status change that happened before the detection', async () => {
    const deps = makeDeps([detection('d1', ['u1'])], {
      statusChanges: [['u1', new Date(DETECTED_AT.getTime() - DAY_MS)]],
    });
    expect((await run(deps)).graded).toBe(1);
  });

  it('counts a detection someone graded meanwhile without auditing it', async () => {
    const deps = makeDeps([detection('d1', ['u1'])]);
    deps.grade.mockResolvedValue(null as never);

    const report = await run(deps);

    expect(report).toMatchObject({ graded: 0, skipped: expect.objectContaining({ changedMeanwhile: 1 }) });
    expect(deps.writeAudit).not.toHaveBeenCalled();
  });

  it('keeps going when one grade or audit write throws', async () => {
    const deps = makeDeps([detection('d1', ['u1']), detection('d2', ['u2']), detection('d3', ['u3'])]);
    deps.grade.mockRejectedValueOnce(new Error('write failed'));
    deps.writeAudit.mockRejectedValueOnce(new Error('audit failed'));

    const report = await run(deps);

    expect(report).toMatchObject({ considered: 3, graded: 2, failed: 1 });
    expect(deps.writeAudit).toHaveBeenCalledTimes(2);
    expect(deps.logger.error).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 1.5])('does nothing when the age setting is %s', async afterDays => {
    const deps = makeDeps([detection('d1', ['u1'])]);
    expect((await run(deps, afterDays)).considered).toBe(0);
    expect(deps.listStale).not.toHaveBeenCalled();
  });

  it('reads the account history once for the whole batch, from the oldest detection on', async () => {
    const older = new Date(DETECTED_AT.getTime() - 3 * DAY_MS);
    const deps = makeDeps([detection('d1', ['u1', 'u2'], { detectedAt: older }), detection('d2', ['u2', 'u3'])]);

    await run(deps);

    expect(deps.latestStatusChanges).toHaveBeenCalledTimes(1);
    expect(deps.latestStatusChanges).toHaveBeenCalledWith(['u1', 'u2', 'u3'], older);
    expect(deps.latestAssessments).toHaveBeenCalledWith(['d1', 'd2']);
  });
});

describe('liveStaleDetectionGradeDeps', () => {
  it('counts only accounts with a credit total above zero as having spent', async () => {
    creditsSpentByUsers.mockResolvedValue({ u1: 0, u2: 5 });
    const deps = liveStaleDetectionGradeDeps('signupNetworkBurst', { writeAudit: vi.fn(), logger: { error: vi.fn() } });

    await expect(deps.usersWithSpend(['u1', 'u2', 'u3'])).resolves.toEqual(new Set(['u2']));
    expect(creditsSpentByUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3']);
  });

  it('grades exactly these detectors', () => {
    expect(AUTO_GRADED_DETECTORS).toEqual(['signupNetworkBurst', 'fastKeyFarming']);
  });

  it.each([
    ['signupNetworkBurst', false],
    ['fastKeyFarming', true],
  ] as const)('reads only %s detections, rechecking them: %s', async (detector, rechecked) => {
    listUngradedBefore.mockReset();
    flaggedByOthers.mockReset();
    const deps = liveStaleDetectionGradeDeps(detector, { writeAudit: vi.fn(), logger: { error: vi.fn() } });
    await deps.listStale(NOW, 10);
    await deps.flaggedByOtherDetectors(['u1']);

    expect(listUngradedBefore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detector }));
    expect(flaggedByOthers).toHaveBeenCalledExactlyOnceWith(['u1'], detector);
    expect(deps.recheck !== undefined).toBe(rechecked);
  });

  it('rejects when the spend read fails, so a failure never reads as zero spend', async () => {
    creditsSpentByUsers.mockRejectedValue(new Error('read failed'));
    const deps = liveStaleDetectionGradeDeps('signupNetworkBurst', { writeAudit: vi.fn(), logger: { error: vi.fn() } });

    await expect(deps.usersWithSpend(['u1'])).rejects.toThrow('read failed');
  });
});

describe('stale fast-key farming detections', () => {
  const fastKey = (id: string, userId: string) =>
    detection(id, [userId], { detector: 'fastKeyFarming', wouldAction: 'none' });
  const facts = {
    signedUpAt: DETECTED_AT,
    linkDetectors: [],
    sameMailboxAccounts: 0,
    grant: null,
    paying: false,
    usage: [{ at: DETECTED_AT, credits: 0, apiEvents: 1, nonApiEvents: 4 }],
  };
  const live = () => liveStaleDetectionGradeDeps('fastKeyFarming', { writeAudit: vi.fn(), logger: { error: vi.fn() } });
  const makeFastKeyDeps = (stale: ShadowDetectionItem[], known?: Parameters<typeof makeDeps>[1]) => ({
    ...makeDeps(stale, known),
    recheck: live().recheck,
  });

  it('grades a standalone detection, giving the current usage outside the API', async () => {
    loadCorroboration.mockResolvedValue(facts);
    const deps = makeFastKeyDeps([fastKey('d1', 'u1')]);

    expect(await run(deps)).toMatchObject({ graded: 1, skipped: { corroborated: 0 } });

    expect(loadCorroboration).toHaveBeenCalledWith('u1', expect.any(Date));
    const reason =
      `${autoGradeReason(7)}. No link to other accounts, unusual spend or sustained API-only use. ` +
      'Usage events outside the API now: 4';
    expect(deps.grade).toHaveBeenCalledWith(expect.objectContaining({ verdict: 'insufficient_evidence', reason }));
    expect(deps.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ reason }));
  });

  it('grades a detection whose account is gone, and says so', async () => {
    loadCorroboration.mockResolvedValue(null);
    const deps = makeFastKeyDeps([fastKey('d1', 'u1')]);

    expect(await run(deps)).toMatchObject({ graded: 1, failed: 0 });
    expect(deps.grade).toHaveBeenCalledWith(
      expect.objectContaining({ reason: `${autoGradeReason(7)}. The account no longer exists` })
    );
  });

  it('leaves a detection that is corroborated now for a person', async () => {
    loadCorroboration.mockResolvedValue({ ...facts, linkDetectors: ['signupNetworkBurst'] });
    const deps = makeFastKeyDeps([fastKey('d1', 'u1')]);

    expect(await run(deps)).toMatchObject({ graded: 0, skipped: { corroborated: 1 } });
    expect(deps.grade).not.toHaveBeenCalled();
  });

  it('counts a failed corroboration read, grades nothing for it and goes on', async () => {
    loadCorroboration.mockRejectedValueOnce(new Error('read failed')).mockResolvedValue(facts);
    const deps = makeFastKeyDeps([fastKey('d1', 'u1'), fastKey('d2', 'u2')]);

    expect(await run(deps)).toMatchObject({ graded: 1, failed: 1 });
    expect(deps.grade).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd2' }));
  });

  it('does not read corroboration for a detection already left for a person', async () => {
    loadCorroboration.mockReset();
    await run(makeFastKeyDeps([fastKey('d1', 'u1')], { flagged: ['u1'] }));
    expect(loadCorroboration).not.toHaveBeenCalled();
  });
});
