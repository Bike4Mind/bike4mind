import { afterEach, describe, expect, it, vi } from 'vitest';
import { mongoose } from '@bike4mind/database';

const h = vi.hoisted(() => ({
  run: vi.fn(async () => []),
  collections: vi.fn(async () => []),
  executor: vi.fn(),
  purgeAdmissions: vi.fn(async () => undefined),
  purgeSummaries: vi.fn(async () => undefined),
  purgeEmailAnalysis: vi.fn(async () => undefined),
}));

vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  purgeOrgFeedbackSummaryAttempts: h.purgeSummaries,
  purgeEmailAnalysisAttempts: h.purgeEmailAnalysis,
}));

vi.mock('../services/publish/purgeUserPublishedArtifacts', () => ({
  purgeUserPublishedArtifacts: vi.fn(async () => undefined),
}));
vi.mock('../services/activityInsightsReportAdmission', () => ({
  purgeActivityReportAdmissions: h.purgeAdmissions,
}));
vi.mock('../installedApps/installedAppAdapters', () => ({
  purgeUserInstalledAppFiles: vi.fn(async () => undefined),
}));
vi.mock('../auth/signupNetworkLimits', () => ({
  retainDeletedSignupTraces: vi.fn(async () => undefined),
}));
vi.mock('../callableFunctions/reviews', () => ({
  deleteReviewsOfOwnedCallableFunctions: vi.fn(async () => undefined),
}));
vi.mock('./registry/index', async importOriginal => {
  const original = await importOriginal<typeof import('./registry/index')>();
  const reference = { path: 'ownerId', matchBy: 'userId', action: 'deleteDocument' } as const;
  return {
    ...original,
    DATA_HOLDER_REGISTRY: {
      ...original.DATA_HOLDER_REGISTRY,
      StageCanonical: { kind: 'holder', references: [reference] },
      StageAlias: {
        kind: 'holder',
        collectionAliasOf: 'StageCanonical',
        references: [reference, { ...reference, afterSubjectDeleted: true }],
      },
      StageFallback: {
        kind: 'holder',
        collectionAliasOf: 'StageAbsent',
        references: [reference, { ...reference, afterSubjectDeleted: true }],
      },
    },
  };
});
vi.mock('../premium-generated/premiumDataSubjectRegistry.generated', () => ({
  premiumDataSubjectRegistries: [],
  premiumDeclaredModelNames: [],
  premiumDataSubjectStoragePrefixes: [],
}));
vi.mock('./subjectErasureExecutor', () => ({
  SubjectErasureExecutor: class {
    constructor(...args: unknown[]) {
      h.executor(...args);
    }
    run = h.run;
  },
}));
vi.mock('./subjectErasurePlan', () => ({
  SubjectErasurePlan: class {
    collections = h.collections;
  },
  unerased: (collections: unknown[]) => collections,
}));

import { erasureRegistry } from './erasureRegistry';

const subject = { userId: 'user-1', emails: ['person@example.com'] };
const assertLease = async () => {};

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('erasureRegistry with a model the registry does not classify', () => {
  const withExtraModel = () => {
    const modelNames = mongoose.modelNames();
    return vi.spyOn(mongoose, 'modelNames').mockReturnValue([...modelNames, 'SyntheticNonCoreModel']);
  };

  it('drains admitted activity placeholders before the ordinary registry scan and stops on cleanup failure', async () => {
    h.purgeAdmissions.mockRejectedValueOnce(new Error('admission cleanup failed'));
    await expect(erasureRegistry.erase(subject, assertLease, 'beforeDelete')).rejects.toThrow(
      'admission cleanup failed'
    );
    expect(h.run).not.toHaveBeenCalled();
    await erasureRegistry.erase(subject, assertLease, 'beforeDelete');
    expect(h.purgeAdmissions.mock.invocationCallOrder.at(-1)).toBeLessThan(h.run.mock.invocationCallOrder.at(-1)!);
  });

  it('erases the classified holders instead of refusing', async () => {
    withExtraModel();
    await expect(erasureRegistry.erase(subject, assertLease)).resolves.toBeUndefined();
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('lists the model as unclassified in the audit', async () => {
    withExtraModel();
    await expect(erasureRegistry.audit(subject)).resolves.toEqual({
      remaining: [],
      unclassified: ['SyntheticNonCoreModel'],
    });
  });

  it('still refuses to scope an admin erasure', async () => {
    withExtraModel();
    await expect(erasureRegistry.scope(subject, assertLease)).rejects.toThrow(/SyntheticNonCoreModel/);
  });
});

it('keeps an alias shadowed after deleting the subject even if its canonical holder has no references in that stage', async () => {
  await erasureRegistry.erase(subject, assertLease, 'afterDelete');

  const staged = h.executor.mock.lastCall?.[2];
  expect(staged).not.toHaveProperty('StageCanonical');
  expect(staged).not.toHaveProperty('StageAlias');
  expect(staged).toHaveProperty('StageFallback.references', [
    { path: 'ownerId', matchBy: 'userId', action: 'deleteDocument', afterSubjectDeleted: true },
  ]);
});

it('fences org-feedback recovery before the registry erases identities and refuses partial cleanup', async () => {
  h.purgeSummaries.mockRejectedValueOnce(new Error('summary recovery fence unavailable'));
  await expect(erasureRegistry.erase(subject, assertLease, 'beforeDelete')).rejects.toThrow(
    'summary recovery fence unavailable'
  );
  expect(h.run).not.toHaveBeenCalled();
  await erasureRegistry.erase(subject, assertLease, 'beforeDelete');
  expect(h.purgeSummaries).toHaveBeenCalledWith(subject.userId);
  expect(h.purgeSummaries.mock.invocationCallOrder.at(-1)).toBeLessThan(h.run.mock.invocationCallOrder.at(-1)!);
});

it('fences email recovery before erasing identities and stops when cleanup fails', async () => {
  h.purgeEmailAnalysis.mockRejectedValueOnce(new Error('email recovery fence unavailable'));
  await expect(erasureRegistry.erase(subject, assertLease, 'beforeDelete')).rejects.toThrow(
    'email recovery fence unavailable'
  );
  expect(h.run).not.toHaveBeenCalled();
  await erasureRegistry.erase(subject, assertLease, 'beforeDelete');
  expect(h.purgeEmailAnalysis).toHaveBeenCalledWith(subject.userId);
  expect(h.purgeEmailAnalysis.mock.invocationCallOrder.at(-1)).toBeLessThan(h.run.mock.invocationCallOrder.at(-1)!);
});
