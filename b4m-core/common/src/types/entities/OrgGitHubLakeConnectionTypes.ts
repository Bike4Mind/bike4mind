import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import type { LakeConnectionOwner } from './LakeConnectionOwner';

/**
 * A single GitHub repository bound to a single data lake through the read-only data-lake
 * GitHub App (contents:read + metadata:read, "Only select repositories").
 *
 * Deliberately separate from OrgGitHubConnection (internal issue/PR automation) and from the chat
 * MCP OAuth grant (read/write on every repo the user can reach): neither may feed a lake.
 *
 * A GitHub App has ONE installation per GitHub account, so several connections can share an
 * installationId (two lakes fed by two repos of the same org). The binding is therefore
 * (installationId, repositoryId); the installation itself is only removed with its last binding.
 *
 * 'access_lost' is the subset of 'error' a sync cannot retry its way out of. Either GitHub answered
 * 404/422 because the installation was deleted or the repository left its selection (a Re-sync
 * recovers it once access is restored on GitHub), or the account that connected the repository
 * (`connectedByGitHubId`) can no longer read it, which every Re-sync re-checks, so only a reconnect
 * by someone who can read the repository clears it. `lastError` says which.
 */
export type GitHubLakeConnectionStatus = 'connected' | 'syncing' | 'error' | 'access_lost';

/** What a sync may park a connection in when it releases its claim: never 'syncing'. */
export type GitHubLakeReleaseStatus = Exclude<GitHubLakeConnectionStatus, 'syncing'>;

/** A status a release must carry forward rather than heal, when it resolved nothing itself. */
export function isGitHubLakeFailureStatus(
  status: GitHubLakeConnectionStatus | undefined
): status is 'error' | 'access_lost' {
  return status === 'error' || status === 'access_lost';
}

/**
 * The App lost its read on the repository (uninstalled, or the repository left the installation's
 * selection). The UI answers this with the Access lost state - Fix on GitHub plus Disconnect -
 * instead of the plain error chip, because a Re-sync alone cannot resolve it.
 */
export function isGitHubLakeAccessLost(connection: {
  status: GitHubLakeConnectionStatus;
  enabled: boolean;
  disconnecting: boolean;
}): boolean {
  // A paused or disconnecting connection is not asking the user to repair anything on GitHub.
  return connection.status === 'access_lost' && connection.enabled && !connection.disconnecting;
}

export interface IOrgGitHubLakeConnection {
  /**
   * The org of an org lake's connection. Absent on a personal lake's connection, which is owned by
   * `connectedBy` instead - see LakeConnectionOwner.
   */
  organizationId?: string;
  targetDataLakeId: string;
  /** GitHub App installation id (numeric on GitHub). Shared across connections from one account. */
  installationId: number;
  /** Login of the GitHub user/org account the App is installed on. */
  accountLogin: string;
  /**
   * The account's immutable numeric GitHub id, the `target_id` of a targeted install link. Absent on
   * rows written before it was recorded, which then fall back to the untargeted install page.
   */
  accountId?: number;
  /** GitHub's immutable numeric repository id - survives renames and transfers, unlike the name. */
  repositoryId: number;
  /** `owner/name` at connect time; display only, may go stale after a rename. */
  repositoryFullName: string;
  /** The Bike4Mind user who completed the connection. */
  connectedBy: string;
  /**
   * The immutable numeric id of the GitHub account whose token proved access at connect time. Every
   * sync re-checks that this account can still read the repository. Absent on rows written before it
   * was recorded, which skip the check until reconnected.
   */
  connectedByGitHubId?: number;
  connectedAt: Date;
  /** Model default true; archiving or deleting the lake turns it off, unarchive/restore back on. */
  enabled?: boolean;
  /** Model default 'connected'. See GitHubLakeConnectionStatus for what 'error' and 'access_lost' mean. */
  status?: GitHubLakeConnectionStatus;
  lastError?: string | null;
  /** Re-read from GitHub on every sync; the branch can be renamed there. */
  defaultBranch?: string;
  /** The commit the last clean sync fully applied. A non-manual sync at the same HEAD is a no-op. */
  lastSyncedCommitSha?: string;
  lastSyncedAt?: Date;
  /** The latest tree read's split under GITHUB_LAKE_FILE_RULES, re-counted by every sync slice. */
  treeCandidateCount?: number;
  treeSkippedCount?: number;
  // Claim fields, same contract as IOrgGoogleDriveConnection's.
  syncClaimedAt?: Date;
  activeIngestBatchId?: string;
  ingestClaimToken?: string;
  /**
   * Set when the user disconnects (DELETE github-connection) and refreshed by every purge slice, so
   * its age is how long the queued purge has gone without progress (see GITHUB_DISCONNECT_STALL_MS).
   * While set the connection stays disabled; the row is hard-deleted once the purge finishes.
   */
  disconnectRequestedAt?: Date;
  /** When the scheduled reconcile last compared this repo's HEAD; drives its oldest-checked-first order. */
  reconcileCheckedAt?: Date;
  /** HEAD the reconcile last enqueued a sync for (null: access was lost before HEAD could be read). */
  reconcileEnqueuedSha?: string | null;
  /** When that enqueue happened; the reconcile's retry cooldown runs from here. */
  reconcileEnqueuedAt?: Date;
}

/**
 * How long a pending disconnect may go without a purge slice before a retried DELETE may enqueue a
 * fresh one. Above githubLakeRevokeQueue's 12-minute visibility timeout (infra/queues.ts), so a retry
 * never races a delivery SQS is still going to redeliver. Same window as DRIVE_DISCONNECT_STALL_MS.
 */
export const GITHUB_DISCONNECT_STALL_MS = 15 * 60 * 1000;

export function isGitHubDisconnectStalled(disconnectRequestedAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - new Date(disconnectRequestedAt).getTime() >= GITHUB_DISCONNECT_STALL_MS;
}

/**
 * How a sync's tree read split under GITHUB_LAKE_FILE_RULES: files the rules admit (the sync's
 * target, before any post-fetch content check) and files they filter out. Directories are not files
 * and count as neither.
 */
export type GitHubLakeTreeCounts = { candidateCount: number; skippedCount: number };

export interface IOrgGitHubLakeConnectionDocument extends IOrgGitHubLakeConnection, IMongoDocument {}

/** API response shape for the lake manager. Credential- and claim-free. */
export interface IOrgGitHubLakeConnectionResponse {
  id: string;
  accountLogin: string;
  repositoryId: number;
  repositoryFullName: string;
  connectedBy: string;
  connectedAt: Date;
  enabled: boolean;
  status: GitHubLakeConnectionStatus;
  lastError: string | null;
  defaultBranch: string | null;
  lastSyncedAt: Date | null;
  lastSyncedCommitSha: string | null;
  /** From the latest tree read (GitHubLakeTreeCounts); null until a sync has read the tree. */
  candidateCount: number | null;
  skippedCount: number | null;
  /**
   * 'syncing' whose claim went stale (a crashed run). Nothing resets such a row on its own, but the
   * sync route admits it, so the client offers Re-sync instead of waiting on it.
   */
  syncStale: boolean;
  /** Files this connection has ingested into the lake - what a disconnect permanently deletes. */
  fileCount: number;
  /** No other lake binds this installation; disconnecting also uninstalls the App. */
  isLastInstallationBinding: boolean;
  /** A disconnect was accepted and its file purge is running in the background. */
  disconnecting: boolean;
  /** The pending purge has made no progress for GITHUB_DISCONNECT_STALL_MS, so a retry may re-queue it. */
  disconnectStalled: boolean;
  /**
   * Where "Fix on GitHub" sends a user whose App lost access: GitHub's install page targeted at this
   * installation's account, which opens its repository access for an owner and lets any other member
   * request the change. Deliberately NOT the installation's settings page, which GitHub 404s for a
   * non-owner. Null when the data-lake App is unconfigured on this deployment.
   */
  fixAccessUrl: string | null;
}

/** Why an installation cannot feed a lake (lakeAppPolicy.ts findInstallationPolicyViolation). */
export type GitHubLakeInstallationPolicyViolation = 'all_repositories' | 'excess_permissions' | 'missing_contents_read';

export type GitHubLakeRepositoryChoice = {
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  /**
   * Null when the repository is free to connect. `dataLakeName` is null when the lake it feeds
   * belongs to another organization, whose lake names are not the caller's to see.
   */
  boundTo: { dataLakeName: string | null } | null;
};

export type GitHubLakeInstallationChoice = {
  id: number;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  /**
   * The installation's settings page on GitHub, where an owner changes its repository access or fixes
   * a policy violation. Owner-only: GitHub 404s it for anyone else.
   */
  settingsUrl: string;
  /**
   * GitHub's install page targeted at this account, bound to the same flow as installUrl: an owner
   * lands on this installation's repository access, any other member can request the change there.
   */
  addRepositoriesUrl: string;
  /** Set when the installation breaks the lake App policy; its repositories are then empty. */
  violation: { code: GitHubLakeInstallationPolicyViolation; message: string } | null;
  repositories: GitHubLakeRepositoryChoice[];
};

/** GET /api/data-lakes/:id/github-connection/repositories. */
export type GitHubLakeRepositoryChoicesResponse = {
  installations: GitHubLakeInstallationChoice[];
  /** The App install page, bound to the same flow so its return lands back in the picker. */
  installUrl: string;
};

export interface IOrgGitHubLakeConnectionRepository extends IBaseRepository<IOrgGitHubLakeConnectionDocument> {
  /**
   * The connection feeding a lake, deliberately GLOBAL (no org filter) so a teardown that runs after
   * the lake's org is unresolvable can still release it. SECURITY: server-side only; a route must
   * authorize the caller on the lake before trusting the result.
   */
  findByDataLakeIdAny(targetDataLakeId: string): Promise<IOrgGitHubLakeConnectionDocument | null>;

  /** Every connection bound through an installation, across orgs (the installation is account-wide). */
  findByInstallationId(installationId: number): Promise<IOrgGitHubLakeConnectionDocument[]>;

  /** The connections binding any of these repositories, across orgs (a repository binds at most one lake). */
  findByRepositoryIds(repositoryIds: readonly number[]): Promise<IOrgGitHubLakeConnectionDocument[]>;

  /** Hard-deletes the row so the unique repositoryId / targetDataLakeId claims are freed. */
  release(id: string, owner: LakeConnectionOwner): Promise<boolean>;

  // Sync claim, same compare-and-set contract as IOrgGoogleDriveConnectionRepository's methods of the same names.
  // Unlike Drive's, claim/renew also refuse a disabled connection: the other half of disableIfNoLiveSyncClaim's race.
  // Adopt does not (it ingests nothing itself); it reports `enabled` so the continuation can wind the chain down.
  claimForSync(id: string): Promise<string | null>;
  adoptSyncClaim(
    id: string,
    activeIngestBatchId: string,
    claimToken: string
  ): Promise<{ token: string; enabled: boolean } | null>;
  renewSyncClaim(id: string, activeIngestBatchId: string, expectedToken: string): Promise<string | null>;
  releaseSyncClaim(
    id: string,
    expectedToken: string,
    lastError: string | null,
    status?: GitHubLakeReleaseStatus
  ): Promise<IOrgGitHubLakeConnectionDocument | null>;
  /** The clean-finish release: records the applied commit and clears lastError. */
  recordSynced(
    id: string,
    expectedToken: string,
    synced: { commitSha: string; defaultBranch: string }
  ): Promise<IOrgGitHubLakeConnectionDocument | null>;
  /**
   * Disconnect's compare-and-set: disables the connection only while no sync claim is live (the
   * isGitHubLakeSyncClaimLive notion). Reports whether the row was enabled before this call, so a caller
   * restores only what it disabled. Null means a sync is in flight (the disconnect must refuse) or no row
   * matches id + owner.
   */
  disableIfNoLiveSyncClaim(id: string, owner: LakeConnectionOwner): Promise<{ wasEnabled: boolean } | null>;
  /**
   * The DELETE route's disable: disableIfNoLiveSyncClaim's compare-and-set that also (re)stamps
   * `disconnectRequestedAt`. Null means a sync is in flight (409). `created` says no disconnect was
   * pending before - only a creator may roll back via cancelDisconnect - and `previousEnabled` is what
   * that rollback restores.
   */
  markDisconnecting(
    id: string,
    owner: LakeConnectionOwner
  ): Promise<{ stamp: Date; created: boolean; previousEnabled: boolean } | null>;
  /**
   * Undoes markDisconnecting when the purge could not be enqueued, compare-and-set on the exact
   * `stamp` so a concurrent DELETE that re-stamped since is left alone. Returns whether it matched.
   */
  cancelDisconnect(id: string, owner: LakeConnectionOwner, stamp: Date, enabled: boolean): Promise<boolean>;
  /**
   * Stores a sync's tree counts, compare-and-set on the live claim token like renewSyncClaim, so a run
   * that lost its claim cannot overwrite the counts of the one that took it. Returns whether it matched.
   */
  recordTreeCounts(id: string, expectedToken: string, counts: GitHubLakeTreeCounts): Promise<boolean>;
  /** Refreshes a pending disconnect's stamp (each purge slice); false when none is pending. */
  touchDisconnect(id: string, owner: LakeConnectionOwner): Promise<boolean>;
  /**
   * Flips `enabled` on the lake's binding (lifecycle archive pause); false when the lake has none.
   * Never re-enables a binding with a pending disconnect.
   */
  setEnabledForLake(targetDataLakeId: string, enabled: boolean): Promise<boolean>;
  /** Best-effort visibility for a failure outside any sync claim (e.g. the connect-time enqueue). */
  recordLastError(id: string, lastError: string): Promise<boolean>;
  /**
   * The scheduled reconcile's batch: enabled, not disconnecting, status connected (or legacy unset) or a
   * stale 'syncing' claim, least recently checked first. 'error' is excluded - the App cannot read it.
   */
  findDueForReconcile(limit: number): Promise<IOrgGitHubLakeConnectionDocument[]>;
  /**
   * Up to `limit` bindings whose targetDataLakeId names no DataLake document, regardless of enabled or
   * status (a soft-deleted lake keeps its document, so it is not an orphan). The orphan reaper's scan:
   * such a row would otherwise hold its unique repositoryId claim forever.
   */
  findOrphaned(limit: number): Promise<IOrgGitHubLakeConnectionDocument[]>;
  /** Stamps reconcileCheckedAt without touching updatedAt. */
  markReconcileChecked(ids: readonly string[], at: Date): Promise<void>;
  /** Records the reconcile's enqueue target for its retry cooldown, without touching updatedAt. */
  markReconcileEnqueued(id: string, sha: string | null, at: Date): Promise<void>;
}
