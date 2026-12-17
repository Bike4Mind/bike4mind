import mongoose from 'mongoose';
import {
  SkillListing,
  SkillListingProposal,
  SkillListingVersion,
  approvePendingListingVersion,
  claimSkillVersionScan,
  CLOSED_LISTING_STATUSES,
  clearPendingListingVersion,
  setPendingListingVersion,
  writeSkillVersionScanVerdict,
  type ISkillListingVersionDocument,
  type SkillListingDenorm,
} from '@bike4mind/database';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type ISkillListing,
  type ISkillListingVersion,
  type ISkillScanFinding,
  type ISkillSnapshot,
  type SkillRiskTier,
} from '@bike4mind/common';
import { computeTier, reviewStatusFor, runDeterministicScan, scanPublicText } from './scanRules';
import type { ClassifierLlm, ClassifierResult } from './classifySkill';
import { classifySkill } from './classifySkill';
import {
  canReviewListing,
  type MarketAudience,
  loadMarketSettings,
  notifyUser,
  skillContentHash,
  toSnapshot,
  versionSubmitterId,
  type MarketActor,
  type MarketSettings,
} from '@bike4mind/server-utils/skillMarket/market';

/**
 * Submit -> scan -> decide, for both a new listing's first version and every resubmit. The scan
 * runs inline so a clean listing is live within seconds; the claim stamp written at creation
 * (`scanClaimedAt`) guards the verdict, and `rescanVersion` re-claims an errored or abandoned scan.
 */

export type ScanDeps = {
  /** Resolves the classifier model lazily, so a deterministic fail costs no LLM call. */
  getClassifier: () => Promise<ClassifierLlm>;
  settings?: MarketSettings;
  random?: () => number;
};

const plainVersion = (doc: ISkillListingVersionDocument): ISkillListingVersion =>
  doc.toJSON() as unknown as ISkillListingVersion;

/** A different author already sells this exact content: blocks clone/copycat spam. */
async function duplicateFinding(listing: ISkillListing, contentHash: string): Promise<ISkillScanFinding | null> {
  // Only a version that actually passed (and is still live or waiting) is a real duplicate; a
  // failed copy that never published must not block the original author from re-publishing.
  const sameContent = await SkillListingVersion.find({
    contentHash,
    listingId: { $ne: String(listing.id) },
    scanStatus: 'passed',
    reviewStatus: { $in: ['pending', 'approved', 'auto_approved'] },
  })
    .select('listingId')
    .limit(50)
    .lean();
  if (sameContent.length === 0) return null;
  const clash = await SkillListing.exists({
    _id: { $in: sameContent.map(v => v.listingId) },
    authorUserId: { $ne: listing.authorUserId },
    status: { $nin: ['withdrawn', 'rejected'] },
    deletedAt: null,
  });
  return clash
    ? {
        rule: 'duplicate_listing',
        severity: 'critical',
        message: 'Identical content is already published by another author',
        source: 'rules',
      }
    : null;
}

export type VersionSubmitOptions = {
  submittedByUserId: string;
  baseVersionId?: string;
  proposalId?: string;
  /** Overrides the snapshot name, for a maintainer's imported copy that was renamed on import. */
  name?: string;
};

/** The submitter and the author, once each: both hear about a decision on the submitter's version. */
const versionParties = (listing: ISkillListing, version: Pick<ISkillListingVersion, 'submittedByUserId'>) => [
  ...new Set([versionSubmitterId(version, listing.authorUserId), listing.authorUserId]),
];

/** Tells a version's submitter that a newer submission replaced it; `waiting` is true for a held version. */
export const notifySuperseded = (
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'version'>,
  { waiting = true }: { waiting?: boolean } = {}
) =>
  notifyUser(
    versionSubmitterId(version, listing.authorUserId),
    `Your v${version.version} of /${listing.name} was replaced`,
    `Someone else submitted a newer version ${waiting ? 'while yours was waiting for review' : 'before yours went live'}. Open the listing to see the live version and resubmit your changes if you still want them.`
  );

const notifyListingClosed = (
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'version'>
) =>
  notifyUser(
    versionSubmitterId(version, listing.authorUserId),
    `/${listing.name} no longer accepts versions`,
    `Your v${version.version} was not published because the listing was withdrawn or removed from the Skill Market.`
  );

type LostSubmitOutcome = 'closed' | 'replaced' | 'own';

/** Why a version lost its race to go pending or live: the listing closed, someone else's newer version won, or the submitter's own did. */
async function lostSubmitOutcome(
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'version'>
): Promise<LostSubmitOutcome> {
  const fresh = await SkillListing.findById(listing.id);
  if (!fresh || fresh.deletedAt || (CLOSED_LISTING_STATUSES as readonly string[]).includes(fresh.status)) {
    return 'closed';
  }
  const winnerIds = [fresh.pendingVersionId, fresh.currentApprovedVersionId].filter(
    (id): id is string => Boolean(id) && mongoose.isObjectIdOrHexString(id)
  );
  const winners = await SkillListingVersion.find({ _id: { $in: winnerIds }, version: { $gt: version.version } });
  const submitterId = versionSubmitterId(version, listing.authorUserId);
  return winners.some(w => versionSubmitterId(w, listing.authorUserId) !== submitterId) ? 'replaced' : 'own';
}

/** Notice for a version that lost the race; nothing when the submitter's own newer version won. */
export async function notifyLostSubmit(
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'version'>
): Promise<LostSubmitOutcome> {
  const outcome = await lostSubmitOutcome(listing, version);
  if (outcome === 'closed') await notifyListingClosed(listing, version);
  else if (outcome === 'replaced') await notifySuperseded(listing, version, { waiting: false });
  return outcome;
}

/** The proposer whose accepted update was replaced before it went live hears about it too. */
async function notifyProposerSuperseded(
  listing: ISkillListing,
  displaced: Pick<ISkillListingVersion, 'submittedByUserId' | 'proposalId' | 'version'>,
  newSubmitterId?: string,
  outcome: LostSubmitOutcome = 'replaced'
) {
  if (!displaced.proposalId || !mongoose.isObjectIdOrHexString(displaced.proposalId)) return;
  const proposal = await SkillListingProposal.findById(displaced.proposalId).select('proposerUserId').lean();
  if (!proposal) return;
  const proposerId = String(proposal.proposerUserId);
  if (proposerId === newSubmitterId || proposerId === versionSubmitterId(displaced, listing.authorUserId)) return;
  if (outcome === 'closed') {
    await notifyUser(
      proposerId,
      `Your accepted update to /${listing.name} was not published`,
      'The listing was withdrawn or removed from the Skill Market before your accepted update went live.'
    );
    return;
  }
  await notifyUser(
    proposerId,
    `Your accepted update to /${listing.name} was replaced`,
    'A newer version was submitted before your accepted update went live. Open the listing to see the live version and propose your changes again if you still want them.'
  );
}

/**
 * The author's base follows a version only when the author submitted it from their source skill. A
 * proposal-derived version holds content the source skill lacks, even when the author accepted it.
 */
const authorBaseFor = (
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'id' | 'submittedByUserId' | 'proposalId'>
) =>
  !version.proposalId && versionSubmitterId(version, listing.authorUserId) === listing.authorUserId
    ? String(version.id)
    : undefined;

const notifyVersionParties = (
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId'>,
  title: string,
  message: string
) => Promise.all(versionParties(listing, version).map(id => notifyUser(id, title, message)));

/** Tells the proposer behind a proposal-derived version, unless they are already a party to it. */
async function notifyProposer(
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'proposalId'>,
  title: string,
  message: string
) {
  if (!version.proposalId || !mongoose.isObjectIdOrHexString(version.proposalId)) return;
  const proposal = await SkillListingProposal.findById(version.proposalId).select('proposerUserId').lean();
  if (!proposal || versionParties(listing, version).includes(proposal.proposerUserId)) return;
  await notifyUser(proposal.proposerUserId, title, message);
}

/** The proposer hears when the version accepted from their proposal goes live, and is told to refresh their copy. */
const notifyProposerLive = (
  listing: ISkillListing,
  version: Pick<ISkillListingVersion, 'submittedByUserId' | 'proposalId' | 'version' | 'snapshot'>
) =>
  notifyProposer(
    listing,
    version,
    `Your update to /${version.snapshot.name} is live as v${version.version}`,
    'Your proposed changes are now the live version. Open the listing page to update your copy.'
  );

/**
 * `skill` only supplies content: a skill, or a proposal's frozen snapshot. A maintainer's imported
 * copy is passed with `options.name` set to the listing's name.
 */
export async function submitListingVersion(
  listing: ISkillListing,
  skill: ISkillSnapshot,
  deps: ScanDeps,
  options: VersionSubmitOptions = { submittedByUserId: listing.authorUserId }
): Promise<ISkillListingVersion> {
  const snapshot = { ...toSnapshot(skill), ...(options.name ? { name: options.name } : {}) };
  const contentHash = skillContentHash(skill);

  const unchanged = await SkillListingVersion.exists({
    listingId: String(listing.id),
    contentHash,
    'snapshot.name': snapshot.name,
    // Only content that is live or already waiting is "unchanged"; an older approved version the
    // author reverted to is a legitimate new submission, not a no-op.
    $or: [
      { reviewStatus: 'pending' },
      ...(listing.currentApprovedVersionId ? [{ _id: listing.currentApprovedVersionId }] : []),
    ],
  });
  if (unchanged) throw new BadRequestError('This exact content is already live or waiting for review');

  const counter = await SkillListing.findOneAndUpdate(
    { _id: listing.id, status: { $nin: ['delisted', 'withdrawn'] }, deletedAt: null },
    { $inc: { latestVersion: 1 } },
    { returnDocument: 'after' }
  );
  if (!counter) throw new ConflictError('This listing no longer accepts new versions');

  const claimedAt = new Date();
  const created = await SkillListingVersion.create({
    listingId: String(listing.id),
    version: counter.latestVersion,
    snapshot,
    contentHash,
    scanStatus: 'scanning',
    scanClaimedAt: claimedAt,
    reviewStatus: 'not_required',
    submittedByUserId: options.submittedByUserId,
    ...(options.baseVersionId ? { baseVersionId: options.baseVersionId } : {}),
    ...(options.proposalId ? { proposalId: options.proposalId } : {}),
  });

  return scanAndDecide(listing, plainVersion(created), claimedAt, deps);
}

/** Author retry of an `error` scan, or of a `scanning` claim whose request died (older than 5 min). */
export async function rescanVersion(
  listing: ISkillListing,
  versionId: string,
  deps: ScanDeps
): Promise<ISkillListingVersion> {
  const claimedAt = new Date();
  const claimed = await claimSkillVersionScan(versionId, claimedAt, new Date(Date.now() - 5 * 60_000));
  if (!claimed) throw new ConflictError('This version is not waiting for a rescan');
  return scanAndDecide(listing, plainVersion(claimed), claimedAt, deps);
}

export type SnapshotScan =
  | { status: 'error'; findings: ISkillScanFinding[]; error: string; model?: string }
  | {
      status: 'scored';
      tier: SkillRiskTier | 'failed';
      findings: ISkillScanFinding[];
      /** Null when a deterministic critical finding failed the snapshot before the classifier ran. */
      classifier: Extract<ClassifierResult, { ok: true }> | null;
    };

/**
 * The Skill Market safety scan over one snapshot: deterministic rules, then the LLM classifier, then
 * the rules over the classifier's own summary. Shared by listing versions and global-skill saves
 * (globalSkillUpdate.ts) so both gates stay identical. `extraFindings` carries caller-specific
 * findings (the listing duplicate check) that count toward the tier like any rule finding.
 */
export async function scanSkillSnapshot(
  snapshot: ISkillSnapshot,
  settings: MarketSettings,
  getClassifier: ScanDeps['getClassifier'],
  extraFindings: ISkillScanFinding[] = []
): Promise<SnapshotScan> {
  const findings = [
    ...runDeterministicScan(snapshot, { highRiskTools: settings.highRiskTools, urlAllowlist: settings.urlAllowlist }),
    ...extraFindings,
  ];

  // Deterministic critical findings fail the version outright; the classifier can't overturn them.
  if (findings.some(f => f.severity === 'critical'))
    return { status: 'scored', tier: 'failed', findings, classifier: null };

  let classifier: ClassifierResult;
  try {
    classifier = await classifySkill(snapshot, await getClassifier());
  } catch (error) {
    classifier = { ok: false, error: error instanceof Error ? error.message.slice(0, 300) : 'Classifier unavailable' };
  }
  if (!classifier.ok) return { status: 'error', findings, error: classifier.error, model: classifier.model };

  // The honest summary is model output an adversarial body can steer, and every field of it is
  // shown to viewers, so the whole summary is scanned - not just the prose fields. Each field is
  // scanned on its own: joining them lets a `<` in one field pair with a `>` in the next.
  const summaryFields = [
    classifier.honestSummary.whatItDoes,
    classifier.honestSummary.dataItTouches,
    ...classifier.honestSummary.riskNotes,
    classifier.honestSummary.mismatchNote ?? '',
    ...classifier.honestSummary.toolsUsed,
  ];
  // One finding per rule: a URL quoted in two summary fields is one problem, not two.
  const summaryFindings = [
    ...new Map(
      summaryFields.flatMap(field => scanPublicText(field, settings.urlAllowlist)).map(f => [f.rule, f])
    ).values(),
  ].map(f => ({ ...f, rule: `summary_${f.rule}`, severity: 'high' as const, message: `AI summary: ${f.message}` }));
  const allFindings = [...findings, ...classifier.findings, ...summaryFindings];
  const tier = computeTier(
    allFindings,
    {
      verdict: classifier.verdict,
      confidence: classifier.confidence,
      descriptionMatches: classifier.honestSummary.descriptionMatches,
    },
    settings.minConfidence
  );
  return { status: 'scored', tier, findings: allFindings, classifier };
}

async function scanAndDecide(
  listing: ISkillListing,
  version: ISkillListingVersion,
  claimedAt: Date,
  deps: ScanDeps
): Promise<ISkillListingVersion> {
  const settings = deps.settings ?? (await loadMarketSettings());
  const listingId = String(listing.id);
  const versionId = String(version.id);

  const duplicate = await duplicateFinding(listing, version.contentHash);
  const scan = await scanSkillSnapshot(version.snapshot, settings, deps.getClassifier, duplicate ? [duplicate] : []);

  if (scan.status === 'error') {
    // Fail closed: an unscanned version is never publishable. The author can rescan.
    await writeSkillVersionScanVerdict(versionId, claimedAt, {
      scanStatus: 'error',
      scanFindings: scan.findings,
      scanError: scan.error,
      scanModel: scan.model,
      reviewStatus: 'not_required',
    });
    await notifyVersionParties(
      listing,
      version,
      `Safety scan could not finish for /${version.snapshot.name}`,
      'The automated safety scan hit an error, so nothing was published. Open My listings to retry the scan.'
    );
    return reload(versionId);
  }

  const { tier, findings: allFindings, classifier } = scan;
  if (tier === 'failed') {
    const landed = await writeSkillVersionScanVerdict(versionId, claimedAt, {
      scanStatus: 'failed',
      scanFindings: allFindings,
      ...(classifier?.ok ? { honestSummary: classifier.honestSummary, scanModel: classifier.model } : {}),
      reviewStatus: 'not_required',
    });
    if (landed) {
      await SkillListing.updateOne(
        { _id: listingId, currentApprovedVersionId: null, pendingVersionId: null, status: 'in_review' },
        { $set: { status: 'rejected' } }
      );
      await notifyVersionParties(
        listing,
        version,
        `/${version.snapshot.name} did not pass the safety scan`,
        'Your submission was not published. Open My listings to see what the scan found, fix the skill and resubmit.'
      );
      await notifyProposer(
        listing,
        version,
        `Your accepted update to /${version.snapshot.name} did not pass the safety scan`,
        'It was not published. The listing maintainers can see what the scan found.'
      );
    }
    return reload(versionId);
  }

  const reviewStatus = reviewStatusFor(tier, listing.visibility);
  const auto = reviewStatus === 'auto_approved';
  const landed = await writeSkillVersionScanVerdict(versionId, claimedAt, {
    scanStatus: 'passed',
    scanFindings: allFindings,
    riskTier: tier,
    ...(classifier?.ok ? { honestSummary: classifier.honestSummary, scanModel: classifier.model } : {}),
    reviewStatus,
    ...(auto ? { auditSample: (deps.random ?? Math.random)() < settings.auditSampleRate } : {}),
  });
  if (!landed) return reload(versionId);

  const pending = await setPendingListingVersion(listingId, versionId, version.version);
  if (pending === false) {
    await SkillListingVersion.updateOne({ _id: versionId }, { $set: { reviewStatus: 'superseded' } });
    const outcome = await notifyLostSubmit(listing, version);
    await notifyProposerSuperseded(listing, version, undefined, outcome);
    return reload(versionId);
  }
  if (pending.displacedVersionId) {
    const displaced = await SkillListingVersion.findOneAndUpdate(
      { _id: pending.displacedVersionId, reviewStatus: 'pending' },
      { $set: { reviewStatus: 'superseded' } },
      { returnDocument: 'after' }
    );
    if (displaced) {
      const newSubmitterId = versionSubmitterId(version, listing.authorUserId);
      if (versionSubmitterId(displaced, listing.authorUserId) !== newSubmitterId) {
        await notifySuperseded(listing, displaced);
      }
      await notifyProposerSuperseded(listing, displaced, newSubmitterId);
    }
  }

  const fresh = await reload(versionId);
  if (auto) {
    // A newer version can take `pendingVersionId` between the two writes; then this one is superseded.
    const won = await approvePendingListingVersion(
      listingId,
      versionId,
      version.version,
      denormFor(fresh, true),
      authorBaseFor(listing, fresh)
    );
    if (!won) {
      await SkillListingVersion.updateOne({ _id: versionId }, { $set: { reviewStatus: 'superseded' } });
      const outcome = await notifyLostSubmit(listing, version);
      await notifyProposerSuperseded(listing, version, undefined, outcome);
      return reload(versionId);
    }
    await notifyVersionParties(
      listing,
      version,
      `/${version.snapshot.name} v${version.version} is live`,
      'It passed the automated safety scan and is now on the Skill Market.'
    );
    await notifyProposerLive(listing, version);
  } else {
    await notifyVersionParties(
      listing,
      version,
      `/${version.snapshot.name} v${version.version} is waiting for review`,
      'It passed the automated scan but needs a human reviewer before it goes live. Any earlier live version stays available meanwhile.'
    );
  }
  return reload(versionId);
}

async function reload(versionId: string): Promise<ISkillListingVersion> {
  const doc = await SkillListingVersion.findById(versionId);
  if (!doc) throw new NotFoundError('Version not found');
  return plainVersion(doc);
}

export function denormFor(version: ISkillListingVersion, autoChecked: boolean): SkillListingDenorm {
  return {
    name: version.snapshot.name,
    description: version.snapshot.description,
    honestSummaryText: version.honestSummary?.whatItDoes,
    descriptionMatches: version.honestSummary?.descriptionMatches ?? true,
    usesTools:
      (version.snapshot.allowedTools?.length ?? 0) + (version.snapshot.claudeCodeAllowedTools?.length ?? 0) > 0,
    riskTier: version.riskTier,
    autoChecked,
  };
}

export type ReviewDecision =
  | { action: 'approve'; ackHighRisk?: boolean; ackMismatch?: boolean; note?: string }
  | { action: 'reject'; note: string };

/**
 * A human decision on a held version. Both actions first CAS the version from `pending`, so approve
 * and reject serialize on it; approve then CASes the listing's `pendingVersionId`, so a stale
 * approve of a superseded version answers 409.
 */
export async function decideVersion(
  versionId: string,
  actor: MarketActor,
  adminAudience: MarketAudience,
  decision: ReviewDecision
): Promise<ISkillListingVersion> {
  const versionDoc = mongoose.isObjectIdOrHexString(versionId) ? await SkillListingVersion.findById(versionId) : null;
  if (!versionDoc) throw new NotFoundError('Version not found');
  const version = plainVersion(versionDoc);
  const listingDoc = await SkillListing.findById(version.listingId);
  if (!listingDoc) throw new NotFoundError('Listing not found');
  const listing = listingDoc.toJSON() as unknown as ISkillListing;

  if (!canReviewListing(listing, actor, adminAudience)) {
    throw new ForbiddenError(
      listing.authorUserId === actor.id && listing.visibility === 'public'
        ? 'You cannot review your own Public listing'
        : "You don't have permission to review this listing"
    );
  }
  if (version.reviewStatus !== 'pending') throw new ConflictError('This version is no longer waiting for review');

  const now = new Date();
  if (decision.action === 'approve') {
    // Required at every visibility: an org admin can approve their own Organization listing, and the
    // audit queue only catches that after it is live.
    if (version.riskTier === 'high' && !decision.ackHighRisk) {
      throw new BadRequestError('Acknowledge the high-risk findings before approving');
    }
    if (version.honestSummary?.descriptionMatches === false && !decision.ackMismatch) {
      throw new BadRequestError('Acknowledge the description mismatch before approving');
    }
    // Stamp the version before publishing it, so a crash can never leave the listing pointing at a
    // version that is still `pending`. Approve and reject both stamp first, so they serialize here.
    const stamped = await SkillListingVersion.updateOne(
      { _id: versionId, reviewStatus: 'pending' },
      {
        $set: {
          reviewStatus: 'approved',
          reviewerUserId: actor.id,
          reviewedAt: now,
          reviewAckHighRisk: Boolean(decision.ackHighRisk),
          reviewAckMismatch: Boolean(decision.ackMismatch),
          ...(decision.note ? { reviewNote: decision.note } : {}),
          // An org admin may approve their own (or, as a maintainer, their own submitted) version so sharing isn't blocked, but a
          // compromised admin must not publish unseen: every self-approval lands in the audit queue.
          ...(versionSubmitterId(version, listing.authorUserId) === actor.id
            ? { auditSample: true, auditedAt: null }
            : {}),
        },
      }
    );
    if (stamped.modifiedCount === 0) throw new ConflictError('This version was superseded or already decided');
    const won = await approvePendingListingVersion(
      String(listing.id),
      versionId,
      version.version,
      denormFor(version, false),
      authorBaseFor(listing, version)
    );
    if (!won) {
      // Only a supersede, withdraw or delist moves the pointer off a version stamped approved, and
      // their sweeps skipped it (they match `pending`), so it is retired here rather than left
      // pending with nothing pointing at it.
      await SkillListingVersion.updateOne(
        { _id: versionId, reviewStatus: 'approved', reviewedAt: now },
        {
          $set: { reviewStatus: 'superseded' },
          $unset: {
            reviewerUserId: 1,
            reviewedAt: 1,
            reviewAckHighRisk: 1,
            reviewAckMismatch: 1,
            reviewNote: 1,
            auditSample: 1,
            auditedAt: 1,
          },
        }
      );
      const outcome = await notifyLostSubmit(listing, version);
      await notifyProposerSuperseded(listing, version, undefined, outcome);
      throw new ConflictError('This version was superseded or already decided');
    }
    await notifyVersionParties(
      listing,
      version,
      `/${version.snapshot.name} v${version.version} was approved`,
      'A reviewer approved your skill and it is now live on the Skill Market.'
    );
    await notifyProposerLive(listing, version);
  } else {
    const stamped = await SkillListingVersion.updateOne(
      { _id: versionId, reviewStatus: 'pending' },
      { $set: { reviewStatus: 'rejected', reviewerUserId: actor.id, reviewedAt: now, reviewNote: decision.note } }
    );
    if (stamped.modifiedCount === 0) throw new ConflictError('This version was superseded or already decided');
    // A newer submit, withdraw or delist may already have moved the pointer; the reject still stands.
    await clearPendingListingVersion(String(listing.id), versionId);
    await notifyVersionParties(
      listing,
      version,
      `/${version.snapshot.name} v${version.version} was not approved`,
      `Reviewer note: ${decision.note}`
    );
    await notifyProposer(
      listing,
      version,
      `Your accepted update to /${version.snapshot.name} was not approved`,
      `It was not published. Reviewer note: ${decision.note}`
    );
  }
  return reload(versionId);
}
