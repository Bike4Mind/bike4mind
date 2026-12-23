/**
 * GitHub Service
 *
 * Unified service for outbound GitHub API calls, supporting both:
 * - GitHub App authentication (preferred for production)
 * - Service Account PAT authentication (simpler setup)
 *
 * Follows the SlackClient pattern with:
 * - Factory methods for initialization
 * - Structured logging
 * - Rate limit tracking
 * - Health metrics
 */

import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { Logger } from '@bike4mind/observability';
import {
  IOrgGitHubConnectionDocument,
  IRateLimitInfo,
  IHealthInfo,
  ITestConnectionResult,
  parseRateLimitHeaders,
  isNearLimit,
  buildRateLimitLogEntry,
  RateLimitInfo,
} from '@bike4mind/common';
import { orgGitHubConnectionRepository } from '@bike4mind/database';
import { Config } from '../utils/config';
import { createOctokitLog } from '../integrations/github/octokitLog';
import { createOctokitTimeoutFetch } from '../integrations/github/octokitTimeout';
import { encryptSecret, isEncrypted } from '../security/secretEncryption';
import { decryptToken } from '../security/tokenEncryption';

const USER_AGENT = 'bike4mind-github-service/1.0';
const GITHUB_REQUEST_TIMEOUT_MS = 10000; // 10s — fail fast on hung connections (GitHub gateway timeout is ~11s)

/**
 * Parameters for creating a GitHub issue
 */
export interface CreateIssueParams {
  title: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
}

/**
 * Parameters for updating a GitHub issue
 */
export interface UpdateIssueParams {
  title?: string;
  body?: string;
  state?: 'open' | 'closed';
  labels?: string[];
  assignees?: string[];
}

/**
 * Parameters for creating a label
 */
export interface CreateLabelParams {
  name: string;
  color: string;
  description?: string;
}

/**
 * GitHub issue representation
 */
export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  labels: Array<{ name: string; color: string }>;
  assignees: Array<{ login: string }>;
  user: { login: string } | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null; // Available for closed issues
  state_reason?: string | null;
}

/**
 * GitHub label representation
 */
export interface GitHubLabel {
  id: number;
  name: string;
  color: string;
  description: string | null;
}

/**
 * GitHub repository representation
 */
export interface GitHubRepository {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  description: string | null;
  archived?: boolean;
  has_issues?: boolean;
  default_branch?: string;
  updated_at?: string | null;
  pushed_at?: string | null;
  open_issues_count?: number;
}

/**
 * GitHub comment representation
 */
export interface GitHubComment {
  id: number;
  body: string;
  html_url: string;
  created_at: string;
  author?: { login: string; type: string };
  authorAssociation?: string;
}

/**
 * GitHub pull request representation
 */
export interface GitHubPullRequest {
  number: number;
  title: string;
  body: string | null;
  state: string;
  html_url: string;
  merged_at: string | null;
  created_at: string;
  updated_at: string;
  user: { login: string } | null;
  labels: Array<{ name: string }>;
}

/**
 * An OPEN pull request as the PR status digest needs it: the draft flag, assignees
 * and requested reviewers matter here, and none of them appear on GitHubPullRequest.
 */
export interface GitHubOpenPullRequest {
  number: number;
  title: string;
  html_url: string;
  draft: boolean;
  user: { login: string } | null;
  assignees: Array<{ login: string }>;
  requested_reviewers: Array<{ login: string }>;
  labels: Array<{ name: string }>;
}

export interface ListOpenPullRequestsResult {
  prs: GitHubOpenPullRequest[];
  /**
   * True when the bounded page walk stopped before GitHub signalled its last page.
   * Callers MUST surface this - a silent page cap drops PRs below the digest's
   * classifier, where its catch-all cannot absorb them.
   */
  truncated: boolean;
}

/**
 * A throttled GitHub response, carrying the provider's own retry advice. Both
 * fields are nullable because providers vary: some send `Retry-After`, some only a
 * reset timestamp, some neither - a throttle with no advice is still a throttle.
 */
export class GitHubRateLimitedError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number | null,
    readonly resetAt: string | null
  ) {
    super(message);
    this.name = 'GitHubRateLimitedError';
  }
}

/**
 * GitHub commit representation
 */
export interface GitHubCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
}

/**
 * Options for listing merged pull requests
 */
export interface ListMergedPRsOptions {
  /** Target branch; omit to include PRs merged into any branch. */
  base?: string;
  since: Date;
  perPage?: number;
}

/**
 * Options for listing commits
 */
export interface ListCommitsOptions {
  /** Branch, tag or commit; omit to use the default branch. */
  sha?: string;
  since: Date;
  perPage?: number;
}

/**
 * Directory entry from GitHub Contents API
 */
export interface GitHubDirectoryEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  size: number;
}

/**
 * Code search result from GitHub Search API
 */
export interface GitHubCodeSearchResult {
  path: string;
  repository: string;
  textMatches: string[];
}

/**
 * Thrown when GitHub Code Search hits a 403/429 rate limit.
 * Callers can detect this to surface actionable guidance to the LLM
 * instead of silently returning empty results.
 */
export class GitHubRateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds?: number,
    readonly resetAt?: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'GitHubRateLimitError';
  }
}

/** Thrown by the read methods when a repository is outside the connection's whitelist. */
export class GitHubRepoNotAllowedError extends Error {
  constructor(readonly repo: string) {
    super('Repository is not permitted for this connection');
    this.name = 'GitHubRepoNotAllowedError';
  }
}

/** Thrown by the read methods for a non-2xx GitHub response that is not a rate limit. */
export class GitHubRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'GitHubRequestError';
  }
}

export type GitHubOrganizationServiceResult =
  | { ok: true; service: GitHubService; connectionType: 'github_app' | 'service_account' }
  | { ok: false; reason: 'missing' | 'disabled' | 'suspended' | 'misconfigured' | 'error' };

export type GitHubPlatformServiceResult =
  | { ok: true; service: GitHubService; connectionType: 'github_app' | 'service_account' }
  | { ok: false; reason: 'missing' | 'not_platform' | 'disabled' | 'suspended' | 'misconfigured' | 'error' };

export interface GitHubContributor {
  login: string;
  contributions: number;
  avatarUrl: string;
  htmlUrl: string;
}

export interface GitHubCommitActivityWeek {
  total: number;
  week: number;
  days: number[];
}

export type GitHubCommitActivityResult = { status: 'pending' } | { status: 'ok'; weeks: GitHubCommitActivityWeek[] };

export interface GitHubPullRequestDetail extends GitHubPullRequest {
  draft: boolean;
  merged: boolean;
  closed_at: string | null;
  additions: number;
  deletions: number;
  changed_files: number;
  commits: number;
  base_ref: string;
  head_ref: string;
  requestedReviewers: Array<{ login: string; avatarUrl: string }>;
}

export interface GitHubUser {
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
}

export interface ListCommitsByAuthorOptions {
  author: string;
  since?: Date;
  until?: Date;
}

export interface GitHubAuthoredCommit {
  sha: string;
  message: string;
  authorName: string;
  /** GitHub login of the author, null when the commit email is not linked to an account. */
  authorLogin: string | null;
  date: string;
}

export interface SearchIssuesAndPullsOptions {
  perPage?: number;
  page?: number;
}

export interface GitHubIssueOrPullItem {
  repo: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  htmlUrl: string;
  isPullRequest: boolean;
  user: string | null;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Null for issues and for pull requests that are not merged. */
  mergedAt: string | null;
  draft: boolean;
}

export interface SearchIssuesAndPullsResult {
  items: GitHubIssueOrPullItem[];
  /** GitHub's own total_count; it can exceed the number of items returned. */
  totalCount: number;
}

/**
 * Coarse, non-sensitive classification of an auth-init failure, logged alongside a
 * human-readable detail so operators can tell a misconfigured connection record
 * ('missing-fields') apart from a decryption / key-rotation failure ('decrypt-failed').
 * The message strings carried here are a bounded, sanitized set - safe to log because
 * decryption internals are stripped in createOctokitFor{App,PAT} before this is thrown -
 * so the catch surfaces them.
 */
export type GitHubAuthInitReason = 'missing-fields' | 'decrypt-failed';

export class GitHubAuthInitError extends Error {
  constructor(
    message: string,
    readonly reason: GitHubAuthInitReason
  ) {
    super(message);
    this.name = 'GitHubAuthInitError';
  }
}

/** A permanent setup fault (missing key, unusable credentials) that retrying cannot fix. */
class GitHubConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GitHubConfigurationError';
  }
}

export class GitHubService {
  private octokit: Octokit;
  private logger: Logger;
  private connectionId: string;
  private connectionType: 'github_app' | 'service_account';
  private allowedRepositories: string[];

  /**
   * Private constructor - use factory methods
   */
  private constructor(
    octokit: Octokit,
    logger: Logger,
    connectionId: string,
    connectionType: 'github_app' | 'service_account',
    allowedRepositories: string[]
  ) {
    this.octokit = octokit;
    this.logger = logger;
    this.connectionId = connectionId;
    this.connectionType = connectionType;
    this.allowedRepositories = allowedRepositories;
  }

  /**
   * Factory method to create a GitHubService for a specific organization
   */
  static async forOrganization(orgId: string, logger: Logger): Promise<GitHubService | null> {
    try {
      const connection = await orgGitHubConnectionRepository.findByOrganizationIdWithCredentials(orgId);
      if (!connection) {
        logger.warn('[GitHubService] No GitHub connection found for organization', { orgId });
        return null;
      }

      if (!connection.enabled) {
        logger.warn('[GitHubService] GitHub connection is disabled', { orgId });
        return null;
      }

      if (connection.suspendedAt) {
        logger.warn('[GitHubService] GitHub connection is suspended', {
          orgId,
          suspendedAt: connection.suspendedAt,
          suspendedBy: connection.suspendedBy,
        });
        return null;
      }

      return GitHubService.createFromConnection(connection, logger);
    } catch (error) {
      logger.error('[GitHubService] Error creating service for organization', { orgId, error });
      return null;
    }
  }

  /**
   * Like forOrganization, but reports why no service was produced instead of returning null.
   */
  static async forOrganizationResult(orgId: string, logger: Logger): Promise<GitHubOrganizationServiceResult> {
    try {
      const connection = await orgGitHubConnectionRepository.findByOrganizationIdWithCredentials(orgId);
      if (!connection) {
        logger.warn('[GitHubService] No GitHub connection found for organization', { orgId });
        return { ok: false, reason: 'missing' };
      }

      if (!connection.enabled) {
        logger.warn('[GitHubService] GitHub connection is disabled', { orgId });
        return { ok: false, reason: 'disabled' };
      }

      if (connection.suspendedAt) {
        logger.warn('[GitHubService] GitHub connection is suspended', {
          orgId,
          suspendedAt: connection.suspendedAt,
          suspendedBy: connection.suspendedBy,
        });
        return { ok: false, reason: 'suspended' };
      }

      const service = await GitHubService.createFromConnection(connection, logger);
      return { ok: true, service, connectionType: connection.connectionType };
    } catch (error) {
      logger.error('[GitHubService] Error creating service for organization', { orgId, error });
      return { ok: false, reason: error instanceof GitHubConfigurationError ? 'misconfigured' : 'error' };
    }
  }

  /**
   * Factory for a named platform connection (no organization, not the system default).
   * Refuses with 'not_platform' for the system default and for organization rows.
   */
  static async forPlatformConnection(connectionId: string, logger: Logger): Promise<GitHubPlatformServiceResult> {
    try {
      const row = await orgGitHubConnectionRepository.findById(connectionId);
      if (!row) {
        logger.warn('[GitHubService] No GitHub connection found for id', { connectionId });
        return { ok: false, reason: 'missing' };
      }

      if (row.isSystemDefault || row.organizationId || row.connectionType !== 'github_app') {
        logger.warn('[GitHubService] GitHub connection is not a platform connection', { connectionId });
        return { ok: false, reason: 'not_platform' };
      }

      const connection = await orgGitHubConnectionRepository.findPlatformConnectionByIdWithCredentials(connectionId);
      if (!connection) {
        logger.warn('[GitHubService] GitHub connection is not a platform connection', { connectionId });
        return { ok: false, reason: 'not_platform' };
      }

      if (!connection.enabled) {
        logger.warn('[GitHubService] GitHub connection is disabled', { connectionId });
        return { ok: false, reason: 'disabled' };
      }

      if (connection.suspendedAt) {
        logger.warn('[GitHubService] GitHub connection is suspended', {
          connectionId,
          suspendedAt: connection.suspendedAt,
          suspendedBy: connection.suspendedBy,
        });
        return { ok: false, reason: 'suspended' };
      }

      const service = await GitHubService.createFromConnection(connection, logger);
      return { ok: true, service, connectionType: connection.connectionType };
    } catch (error) {
      logger.error('[GitHubService] Error creating service for platform connection', { connectionId, error });
      return { ok: false, reason: error instanceof GitHubConfigurationError ? 'misconfigured' : 'error' };
    }
  }

  /**
   * Factory method to create a GitHubService using the system default connection.
   *
   * Returns null for permanent config states (no connection / disabled / suspended /
   * missing SECRET_ENCRYPTION_KEY) - callers should swallow the message without retrying
   * since retries will never help.
   *
   * Throws for transient failures (DB error, or auth-init failure inside
   * createFromConnection) so SQS retries the message and routes it to the DLQ if retries
   * are exhausted.
   */
  static async forSystem(logger: Logger): Promise<GitHubService | null> {
    // DB failure is transient - propagates so callers retry rather than silently drop.
    const connection = await orgGitHubConnectionRepository.findSystemDefaultWithCredentials();

    if (!connection) {
      logger.warn('[GitHubService] No system default GitHub connection found');
      return null;
    }

    if (!connection.enabled) {
      logger.warn('[GitHubService] System default GitHub connection is disabled');
      return null;
    }

    if (connection.suspendedAt) {
      logger.warn('[GitHubService] System default GitHub connection is suspended', {
        suspendedAt: connection.suspendedAt,
        suspendedBy: connection.suspendedBy,
      });
      return null;
    }

    // Missing encryption key is a permanent deploy misconfiguration, not transient:
    // stored credentials can never be decrypted, so retrying will never succeed. Return
    // null (like disabled/suspended) so the SQS consumer swallows the message rather than
    // retrying it to the DLQ.
    if (!Config.SECRET_ENCRYPTION_KEY) {
      logger.error('[GitHubService] SECRET_ENCRYPTION_KEY not configured - permanent config error, not retrying');
      return null;
    }

    // DB failure (above) and auth-init failure (inside createFromConnection) remain
    // transient and propagate so the SQS consumer retries / escalates to the DLQ.
    return GitHubService.createFromConnection(connection, logger);
  }

  /**
   * Create a GitHubService from a connection document
   *
   * @throws Error if SECRET_ENCRYPTION_KEY is not configured (P0 security requirement)
   * @throws Error if Octokit authentication initialization fails
   */
  private static async createFromConnection(
    connection: IOrgGitHubConnectionDocument,
    logger: Logger
  ): Promise<GitHubService> {
    const encryptionKey = Config.SECRET_ENCRYPTION_KEY;
    if (!encryptionKey) {
      // Fail hard: without this key, stored credentials cannot be decrypted
      const errorMsg = '[GitHubService] CRITICAL: SECRET_ENCRYPTION_KEY not configured. Cannot decrypt credentials.';
      logger.error(errorMsg);
      throw new GitHubConfigurationError('GitHub service configuration error. Please contact administrator.');
    }

    let octokit: Octokit;

    try {
      if (connection.connectionType === 'github_app') {
        octokit = await GitHubService.createOctokitForApp(connection, encryptionKey, logger);
      } else {
        octokit = GitHubService.createOctokitForPAT(connection, logger);
      }
    } catch (error) {
      // Log a coarse reason plus a safe detail so operators can distinguish a misconfigured
      // connection record from a decryption/key-rotation failure. For our typed error the
      // message is one of a bounded set of sanitized strings (crypto internals are stripped
      // in createOctokitFor{App,PAT} before it is thrown); for any other error we log only
      // the class name, never its message, which could carry decryption internals.
      // Init failures here are configuration faults (the Octokit and auth constructors are lazy
      // and make no network calls), which is why they map to 'misconfigured'.
      logger.error('[GitHubService] Failed to initialize authentication', {
        connectionId: connection.id,
        connectionType: connection.connectionType,
        reason: error instanceof GitHubAuthInitError ? error.reason : 'unknown',
        detail: error instanceof GitHubAuthInitError ? error.message : error instanceof Error ? error.name : 'unknown',
      });
      throw new GitHubConfigurationError('[GitHubService] Failed to initialize GitHub authentication', {
        cause: error,
      });
    }

    // Filter out empty/whitespace-only entries from whitelist to prevent bypass
    const filteredWhitelist = (connection.allowedRepositories || []).filter(repo => repo?.trim());

    const service = new GitHubService(octokit, logger, connection.id, connection.connectionType, filteredWhitelist);

    // Set up rate limit tracking hooks
    service.setupRateLimitHooks();

    return service;
  }

  /**
   * Create Octokit instance with GitHub App authentication
   *
   * @throws Error if decryption fails (sanitized message)
   */
  private static async createOctokitForApp(
    connection: IOrgGitHubConnectionDocument,
    encryptionKey: string,
    logger: Logger
  ): Promise<Octokit> {
    if (!connection.appId || !connection.installationId || !connection.privateKey) {
      throw new GitHubAuthInitError('GitHub App connection missing required fields', 'missing-fields');
    }

    // Decrypt the private key with sanitized error handling. Route through decryptToken()
    // for key-rotation fallback: it tries SECRET_ENCRYPTION_KEY, then
    // SECRET_ENCRYPTION_KEY_PREVIOUS. This mirrors the GitHub webhook decrypt paths so a
    // credential encrypted under a pre-rotation key still authenticates.
    let privateKey = connection.privateKey;
    if (isEncrypted(privateKey)) {
      try {
        privateKey = decryptToken(privateKey) ?? privateKey;
      } catch {
        // Never expose decryption errors - they may reveal encryption structure
        throw new GitHubAuthInitError('Failed to decrypt credentials. Key may need rotation.', 'decrypt-failed');
      }
    }

    // Create custom cache for serverless token persistence
    const cache = GitHubService.createTokenCache(connection.id, encryptionKey, logger);

    const octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: {
        appId: connection.appId,
        privateKey,
        installationId: connection.installationId,
        cache,
      },
      userAgent: USER_AGENT,
      log: createOctokitLog(logger),
      request: {
        fetch: createOctokitTimeoutFetch(GITHUB_REQUEST_TIMEOUT_MS),
      },
    });

    return octokit;
  }

  /**
   * Create Octokit instance with PAT authentication
   *
   * @throws Error if decryption fails (sanitized message)
   */
  private static createOctokitForPAT(connection: IOrgGitHubConnectionDocument, logger: Logger): Octokit {
    if (!connection.accessToken) {
      throw new GitHubAuthInitError('Service account connection missing credentials', 'missing-fields');
    }

    // Decrypt the token with sanitized error handling. Route through decryptToken() for
    // key-rotation fallback (current key, then SECRET_ENCRYPTION_KEY_PREVIOUS).
    let token = connection.accessToken;
    if (isEncrypted(token)) {
      try {
        token = decryptToken(token) ?? token;
      } catch {
        // Never expose decryption errors - they may reveal encryption structure
        throw new GitHubAuthInitError('Failed to decrypt credentials. Token may need rotation.', 'decrypt-failed');
      }
    }

    const octokit = new Octokit({
      auth: token,
      userAgent: USER_AGENT,
      log: createOctokitLog(logger),
      request: {
        fetch: createOctokitTimeoutFetch(GITHUB_REQUEST_TIMEOUT_MS),
      },
    });

    return octokit;
  }

  /**
   * Create a custom token cache for serverless environments
   * Stores tokens in MongoDB to persist across Lambda invocations
   *
   * Uses optimistic concurrency control to prevent race conditions
   * when multiple Lambda invocations try to refresh the token simultaneously.
   */
  private static createTokenCache(connectionId: string, encryptionKey: string, logger: Logger) {
    return {
      async get(key: string): Promise<{ token: string; expiresAt: string } | undefined> {
        try {
          const conn = await orgGitHubConnectionRepository.findById(connectionId);
          if (conn?.cachedAccessToken && conn.tokenExpiresAt) {
            // Check if token is still valid (with 5 minute buffer)
            const expiresAt = new Date(conn.tokenExpiresAt);
            const buffer = 5 * 60 * 1000; // 5 minutes
            if (expiresAt.getTime() - buffer > Date.now()) {
              let token = conn.cachedAccessToken;
              if (isEncrypted(token)) {
                try {
                  // Key-rotation fallback: current key, then SECRET_ENCRYPTION_KEY_PREVIOUS.
                  token = decryptToken(token) ?? token;
                } catch {
                  // Sanitize decryption errors
                  logger.warn('[GitHubService] Cached token decryption failed, will regenerate');
                  return undefined;
                }
              }
              return {
                token,
                expiresAt: expiresAt.toISOString(),
              };
            }
          }
          return undefined;
        } catch (error) {
          logger.warn('[GitHubService] Error reading cached token');
          return undefined;
        }
      },
      async set(key: string, value: { token: string; expiresAt: string }): Promise<void> {
        try {
          const encryptedToken = encryptSecret(value.token, encryptionKey);
          const newExpiresAt = new Date(value.expiresAt);

          // Atomic update in repository handles race condition check
          // No need for app-level pre-check - updateCachedToken uses conditional update
          await orgGitHubConnectionRepository.updateCachedToken(connectionId, encryptedToken, newExpiresAt);
        } catch (error) {
          logger.warn('[GitHubService] Error caching token');
        }
      },
    };
  }

  /**
   * Set up rate limit tracking hooks on the Octokit instance
   */
  private setupRateLimitHooks(): void {
    // Track rate limits on successful responses
    this.octokit.hook.after('request', async (response, options) => {
      const headers = (response as { headers?: Record<string, string> }).headers;
      if (!headers) return;

      const rateLimitInfo = parseRateLimitHeaders(headers);
      if (rateLimitInfo.remaining !== null) {
        // Update rate limit info in database
        await this.updateRateLimitFromInfo(rateLimitInfo);

        // Log rate limit status
        const logEntry = buildRateLimitLogEntry('github', String(options.url ?? ''), rateLimitInfo);
        this.logger.debug('[GitHubService] Rate limit status', logEntry);

        // Warn if near limit
        if (isNearLimit(rateLimitInfo)) {
          this.logger.warn('[GitHubService] Rate limit warning', {
            usagePercent: rateLimitInfo.usagePercent,
            remaining: rateLimitInfo.remaining,
            limit: rateLimitInfo.limit,
          });
        }
      }
    });

    // Track rate limit errors
    this.octokit.hook.error('request', async (error, options) => {
      const status = (error as { status?: number }).status;
      const responseHeaders = (error as { response?: { headers?: Record<string, string> } }).response?.headers;

      if (status === 403 || status === 429) {
        const rateLimitInfo = parseRateLimitHeaders(responseHeaders ?? {});
        const logEntry = buildRateLimitLogEntry('github', String(options.url ?? ''), rateLimitInfo, true);
        this.logger.error('[GitHubService] Rate limit exceeded', logEntry);
      }

      throw error;
    });
  }

  /**
   * Update rate limit info in the database
   */
  private async updateRateLimitFromInfo(info: RateLimitInfo): Promise<void> {
    if (info.limit === null || info.remaining === null) return;

    try {
      const rateLimitInfo: IRateLimitInfo = {
        rateLimitRemaining: info.remaining,
        rateLimitLimit: info.limit,
        rateLimitResetAt: info.resetAt || new Date(),
      };
      await orgGitHubConnectionRepository.updateRateLimitInfo(this.connectionId, rateLimitInfo);
    } catch (error) {
      this.logger.warn('[GitHubService] Error updating rate limit info', { error });
    }
  }

  /**
   * Update health metrics after an API call
   */
  private async updateHealthMetrics(latencyMs: number, error?: string): Promise<void> {
    try {
      const healthInfo: IHealthInfo = {
        lastUsedAt: new Date(),
        lastLatencyMs: latencyMs,
        lastError: error,
      };
      await orgGitHubConnectionRepository.updateHealthInfo(this.connectionId, healthInfo);
    } catch (err) {
      this.logger.warn('[GitHubService] Error updating health metrics', { error: err });
    }
  }

  /**
   * Normalize repository name for comparison.
   * Prevents whitelist bypass via malformed input (trailing spaces, case differences).
   */
  private normalizeRepo(repo: string): string {
    return repo.trim().toLowerCase();
  }

  /**
   * Public read of the whitelist decision, for callers that must distinguish
   * "not allowed" from "allowed but empty". Most list methods here return `[]`
   * for a denied repo, which a caller cannot tell apart from a genuinely empty
   * result; check this first when that difference matters.
   */
  isRepositoryAllowed(repo: string): boolean {
    return this.isRepoAllowed(repo);
  }

  /**
   * Check if a repository is allowed by the whitelist.
   * Fail-closed: empty whitelist blocks all repos. Uses normalized comparison to prevent bypass attacks.
   */
  private isRepoAllowed(repo: string): boolean {
    if (!this.allowedRepositories || this.allowedRepositories.length === 0) {
      this.logger.warn('[GitHubService] SECURITY: Repository access denied - no whitelist configured', {
        repo,
        connectionId: this.connectionId,
        reason: 'empty_whitelist',
      });
      return false;
    }
    const normalizedRepo = this.normalizeRepo(repo);
    const isAllowed = this.allowedRepositories.some(allowed => this.normalizeRepo(allowed) === normalizedRepo);

    if (!isAllowed) {
      this.logger.warn('[GitHubService] SECURITY: Repository access denied - not in whitelist', {
        repo,
        normalizedRepo,
        connectionId: this.connectionId,
        whitelistCount: this.allowedRepositories.length,
        reason: 'not_in_whitelist',
      });
    }
    return isAllowed;
  }

  /**
   * Validate GitHub owner/org name format.
   * GitHub usernames: 1-39 chars, alphanumeric and hyphens, no leading/trailing/consecutive hyphens.
   */
  private isValidGitHubOwner(owner: string): boolean {
    // GitHub username constraints
    const ownerRegex = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
    return ownerRegex.test(owner);
  }

  /**
   * Validate GitHub repository name format.
   * Repo names: 1-100 chars, alphanumeric, hyphens, underscores, periods.
   */
  private isValidGitHubRepoName(repoName: string): boolean {
    // GitHub repo name constraints (simplified - allows alphanumeric, hyphen, underscore, period)
    const repoRegex = /^[a-zA-Z0-9._-]{1,100}$/;
    return repoRegex.test(repoName);
  }

  /**
   * Parse owner and repo from a full repo name.
   * Validates both are non-empty and match GitHub naming constraints.
   */
  private parseRepo(repo: string): { owner: string; repo: string } {
    const parts = repo.split('/');
    if (parts.length !== 2) {
      throw new Error(`Invalid repository format: ${repo}. Expected owner/repo`);
    }
    const [owner, repoName] = parts;
    if (!owner?.trim() || !repoName?.trim()) {
      throw new Error(`Invalid repository format: ${repo}. Owner and repo name cannot be empty`);
    }
    const trimmedOwner = owner.trim();
    const trimmedRepo = repoName.trim();
    if (!this.isValidGitHubOwner(trimmedOwner)) {
      throw new Error(`Invalid GitHub owner/org name: ${trimmedOwner}`);
    }
    if (!this.isValidGitHubRepoName(trimmedRepo)) {
      throw new Error(`Invalid GitHub repository name: ${trimmedRepo}`);
    }
    return { owner: trimmedOwner, repo: trimmedRepo };
  }

  /**
   * Execute an API call with timing and error handling
   */
  private async executeWithMetrics<T>(operation: () => Promise<T>): Promise<T> {
    const startTime = Date.now();
    try {
      const result = await operation();
      await this.updateHealthMetrics(Date.now() - startTime);
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await this.updateHealthMetrics(Date.now() - startTime, errorMessage);
      throw error;
    }
  }

  // ============================================
  // Issue Operations
  // ============================================

  /**
   * Sanitize search query to prevent injection of GitHub search qualifiers
   * Only strips qualifiers that could escape the intended repository scope.
   * All other qualifiers (is:, label:, closed:, etc.) are safe because
   * the repo: qualifier is always prepended by searchIssues().
   */
  private sanitizeSearchQuery(query: string): string {
    // Only strip qualifiers that could escape the intended repository scope
    const repoEscapingQualifiers = /\b(repo|org|user):(?:"[^"]*"|[^\s]*)/gi;
    return query.replace(repoEscapingQualifiers, '').trim();
  }

  /**
   * Search for issues in a repository
   */
  async searchIssues(repo: string, query: string): Promise<GitHubIssue[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);
    const sanitizedQuery = this.sanitizeSearchQuery(query);

    return this.executeWithMetrics(async () => {
      const fullQuery = `repo:${owner}/${repoName} ${sanitizedQuery}`;
      const result = await this.octokit.search.issuesAndPullRequests({
        q: fullQuery,
        per_page: 100,
      });

      return result.data.items
        .filter(item => !item.pull_request) // Exclude PRs
        .map(issue => ({
          number: issue.number,
          title: issue.title,
          body: issue.body ?? null,
          state: issue.state,
          html_url: issue.html_url,
          labels: issue.labels.map(l => ({
            name: typeof l === 'string' ? l : l.name || '',
            color: typeof l === 'string' ? '' : l.color || '',
          })),
          assignees: issue.assignees?.map(a => ({ login: a.login })) || [],
          user: issue.user ? { login: issue.user.login } : null,
          created_at: issue.created_at,
          updated_at: issue.updated_at,
          closed_at: issue.closed_at ?? null,
        }));
    });
  }

  /**
   * List issues in a repository using the Issues API (not Search API)
   * Use this for listing issues with specific filters like state, labels, since date
   * For complex queries, use searchIssues() instead
   */
  async listIssues(
    repo: string,
    params: {
      state?: 'open' | 'closed' | 'all';
      labels?: string; // Comma-separated list of label names
      since?: string; // ISO 8601 date - only issues updated at or after this time
      per_page?: number;
      page?: number;
      sort?: 'created' | 'updated' | 'comments';
      direction?: 'asc' | 'desc';
    } = {}
  ): Promise<GitHubIssue[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const result = await this.octokit.issues.listForRepo({
        owner,
        repo: repoName,
        state: params.state || 'open',
        labels: params.labels,
        since: params.since,
        per_page: params.per_page || 100,
        page: params.page || 1,
        sort: params.sort || 'updated',
        direction: params.direction || 'desc',
      });

      return result.data
        .filter(item => !item.pull_request) // Exclude PRs
        .map(issue => ({
          number: issue.number,
          title: issue.title,
          body: issue.body ?? null,
          state: issue.state,
          html_url: issue.html_url,
          labels: issue.labels.map(l => ({
            name: typeof l === 'string' ? l : l.name || '',
            color: typeof l === 'string' ? '' : l.color || '',
          })),
          assignees: issue.assignees?.map(a => ({ login: a.login })) || [],
          user: issue.user ? { login: issue.user.login } : null,
          created_at: issue.created_at,
          updated_at: issue.updated_at,
          closed_at: issue.closed_at ?? null,
          state_reason: issue.state_reason ?? null,
        }));
    });
  }

  /**
   * Create a new issue
   */
  async createIssue(repo: string, params: CreateIssueParams): Promise<GitHubIssue | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const result = await this.octokit.issues.create({
        owner,
        repo: repoName,
        title: params.title,
        body: params.body,
        labels: params.labels,
        assignees: params.assignees,
      });

      this.logger.info('[GitHubService] Created issue', {
        repo,
        issueNumber: result.data.number,
        title: params.title,
      });

      return {
        number: result.data.number,
        title: result.data.title,
        body: result.data.body ?? null,
        state: result.data.state,
        html_url: result.data.html_url,
        labels: result.data.labels.map(l => ({
          name: typeof l === 'string' ? l : l.name || '',
          color: typeof l === 'string' ? '' : l.color || '',
        })),
        assignees: result.data.assignees?.map(a => ({ login: a.login })) || [],
        user: result.data.user ? { login: result.data.user.login } : null,
        created_at: result.data.created_at,
        updated_at: result.data.updated_at,
        closed_at: result.data.closed_at ?? null,
      };
    });
  }

  /**
   * Get an issue by number
   */
  async getIssue(repo: string, issueNumber: number): Promise<GitHubIssue | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.issues.get({
          owner,
          repo: repoName,
          issue_number: issueNumber,
        });

        return {
          number: result.data.number,
          title: result.data.title,
          body: result.data.body ?? null,
          state: result.data.state,
          html_url: result.data.html_url,
          labels: result.data.labels.map(l => ({
            name: typeof l === 'string' ? l : l.name || '',
            color: typeof l === 'string' ? '' : l.color || '',
          })),
          assignees: result.data.assignees?.map(a => ({ login: a.login })) || [],
          user: result.data.user ? { login: result.data.user.login } : null,
          created_at: result.data.created_at,
          updated_at: result.data.updated_at,
          closed_at: result.data.closed_at ?? null,
          state_reason: result.data.state_reason ?? null,
        };
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          return null;
        }
        throw error;
      }
    });
  }

  /**
   * Update an existing issue
   */
  async updateIssue(repo: string, issueNumber: number, params: UpdateIssueParams): Promise<GitHubIssue | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const result = await this.octokit.issues.update({
        owner,
        repo: repoName,
        issue_number: issueNumber,
        title: params.title,
        body: params.body,
        state: params.state,
        labels: params.labels,
        assignees: params.assignees,
      });

      this.logger.info('[GitHubService] Updated issue', {
        repo,
        issueNumber,
      });

      return {
        number: result.data.number,
        title: result.data.title,
        body: result.data.body ?? null,
        state: result.data.state,
        html_url: result.data.html_url,
        labels: result.data.labels.map(l => ({
          name: typeof l === 'string' ? l : l.name || '',
          color: typeof l === 'string' ? '' : l.color || '',
        })),
        assignees: result.data.assignees?.map(a => ({ login: a.login })) || [],
        user: result.data.user ? { login: result.data.user.login } : null,
        created_at: result.data.created_at,
        updated_at: result.data.updated_at,
        closed_at: result.data.closed_at ?? null,
        state_reason: result.data.state_reason ?? null,
      };
    });
  }

  /**
   * Add a comment to an issue
   */
  async addIssueComment(repo: string, issueNumber: number, body: string): Promise<GitHubComment | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const result = await this.octokit.issues.createComment({
        owner,
        repo: repoName,
        issue_number: issueNumber,
        body,
      });

      this.logger.info('[GitHubService] Added comment to issue', {
        repo,
        issueNumber,
      });

      return {
        id: result.data.id,
        body: result.data.body || '',
        html_url: result.data.html_url,
        created_at: result.data.created_at,
      };
    });
  }

  /**
   * List comments on an issue, filtering out bot comments.
   * Returns up to `limit` most recent human comments, sorted newest-first.
   */
  async listIssueComments(repo: string, issueNumber: number, limit = 10): Promise<GitHubComment[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const result = await this.octokit.issues.listComments({
        owner,
        repo: repoName,
        issue_number: issueNumber,
        per_page: 100,
      });

      const humanComments = result.data
        .filter(c => c.user?.type !== 'Bot')
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, limit)
        .map(c => ({
          id: c.id,
          body: c.body || '',
          html_url: c.html_url,
          created_at: c.created_at,
          author: c.user ? { login: c.user.login, type: c.user.type || 'User' } : undefined,
          authorAssociation: c.author_association,
        }));

      this.logger.info('[GitHubService] Listed issue comments', {
        repo,
        issueNumber,
        total: result.data.length,
        humanCount: humanComments.length,
      });

      return humanComments;
    });
  }

  /**
   * Check whether any comment on an issue contains a given marker string.
   * Unlike listIssueComments, this includes bot-authored comments so it can
   * detect markers placed by prior automation runs (e.g., escalation HTML
   * comments like `<!-- sre-recurrence-escalation -->`).
   *
   * Returns true if at least one comment's body includes the marker.
   */
  async hasCommentWithMarker(repo: string, issueNumber: number, marker: string): Promise<boolean> {
    if (!this.isRepoAllowed(repo)) return false;

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const comments = await this.octokit.paginate(this.octokit.issues.listComments, {
        owner,
        repo: repoName,
        issue_number: issueNumber,
        per_page: 100,
      });
      return comments.some(c => (c.body || '').includes(marker));
    });
  }

  /**
   * Close an issue
   */
  async closeIssue(repo: string, issueNumber: number): Promise<GitHubIssue | null> {
    return this.updateIssue(repo, issueNumber, { state: 'closed' });
  }

  /**
   * Reopen a closed issue
   */
  async reopenIssue(repo: string, issueNumber: number): Promise<GitHubIssue | null> {
    return this.updateIssue(repo, issueNumber, { state: 'open' });
  }

  // ============================================
  // Label Operations
  // ============================================

  /**
   * List labels in a repository
   */
  async listLabels(repo: string): Promise<GitHubLabel[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const allLabels = await this.octokit.paginate(this.octokit.issues.listLabelsForRepo, {
        owner,
        repo: repoName,
        per_page: 100,
      });

      return allLabels.map(label => ({
        id: label.id,
        name: label.name,
        color: label.color,
        description: label.description,
      }));
    });
  }

  /**
   * Create a new label
   */
  async createLabel(repo: string, params: CreateLabelParams): Promise<GitHubLabel | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.issues.createLabel({
          owner,
          repo: repoName,
          name: params.name,
          color: params.color.replace('#', ''), // Remove # prefix if present
          description: params.description,
        });

        this.logger.info('[GitHubService] Created label', {
          repo,
          label: params.name,
        });

        return {
          id: result.data.id,
          name: result.data.name,
          color: result.data.color,
          description: result.data.description,
        };
      } catch (error) {
        const status = (error as { status?: number }).status;
        const message = error instanceof Error ? error.message : String(error);

        // Handle "already_exists" error (422) - label exists but wasn't found due to case sensitivity or pagination
        if (status === 422 && message.includes('already_exists')) {
          this.logger.info('[GitHubService] Label already exists, fetching it', {
            repo,
            label: params.name,
          });

          // Try to get the existing label (case-insensitive search)
          try {
            const result = await this.octokit.issues.getLabel({
              owner,
              repo: repoName,
              name: params.name,
            });

            return {
              id: result.data.id,
              name: result.data.name,
              color: result.data.color,
              description: result.data.description,
            };
          } catch {
            // If we can't fetch it, log and continue
            this.logger.warn('[GitHubService] Label exists but could not fetch it', {
              repo,
              label: params.name,
            });
          }
        }

        // Log the specific error for debugging
        this.logger.error('[GitHubService] Failed to create label', {
          repo,
          label: params.name,
          status,
          error: message,
        });

        // Return null to indicate failure (don't throw)
        return null;
      }
    });
  }

  /**
   * Ensure a label exists, creating it if necessary
   */
  async ensureLabelExists(repo: string, params: CreateLabelParams): Promise<GitHubLabel | null> {
    const labels = await this.listLabels(repo);
    // GitHub labels are case-insensitive, so do case-insensitive comparison
    const existing = labels.find(l => l.name.toLowerCase() === params.name.toLowerCase());

    if (existing) {
      return existing;
    }

    return this.createLabel(repo, params);
  }

  // ============================================
  // Repository Operations
  // ============================================

  /**
   * Every issue across all pages, pull requests dropped after collection. Stops at maxPages
   * and reports `truncated` when the response still links a next page. A denied repo and
   * rate limits throw typed errors.
   */
  async listAllIssues(
    repo: string,
    params: { state: 'open' | 'closed' | 'all'; since?: string; maxPages?: number }
  ): Promise<{ issues: GitHubIssue[]; truncated: boolean }> {
    const perPage = 100;
    const requested = Math.floor(params.maxPages ?? NaN);
    const maxPages = Number.isFinite(requested) ? Math.max(1, requested) : 50;

    return this.executeRead(async () => {
      const { owner, repo: repoName } = this.assertRepoAllowed(repo);
      let pages = 0;
      let truncated = false;
      const items = await this.octokit.paginate(
        this.octokit.issues.listForRepo,
        { owner, repo: repoName, state: params.state, since: params.since, per_page: perPage },
        (response, done) => {
          pages++;
          if (pages >= maxPages) {
            truncated = /rel="next"/.test(String(response.headers?.link ?? ''));
            done();
          }
          return response.data;
        }
      );

      const issues = items
        .filter(item => !item.pull_request)
        .map(issue => ({
          number: issue.number,
          title: issue.title,
          body: issue.body ?? null,
          state: issue.state,
          html_url: issue.html_url,
          labels: issue.labels.map(l => ({
            name: typeof l === 'string' ? l : l.name || '',
            color: typeof l === 'string' ? '' : l.color || '',
          })),
          assignees: issue.assignees?.map(a => ({ login: a.login })) || [],
          user: issue.user ? { login: issue.user.login } : null,
          created_at: issue.created_at,
          updated_at: issue.updated_at,
          closed_at: issue.closed_at ?? null,
          state_reason: issue.state_reason ?? null,
        }));

      return { issues, truncated };
    });
  }

  /**
   * Get repository information
   */
  async getRepository(repo: string): Promise<GitHubRepository | null> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.repos.get({
          owner,
          repo: repoName,
        });

        return {
          id: result.data.id,
          name: result.data.name,
          full_name: result.data.full_name,
          private: result.data.private,
          html_url: result.data.html_url,
          description: result.data.description,
          archived: result.data.archived,
          has_issues: result.data.has_issues,
          default_branch: result.data.default_branch,
          updated_at: result.data.updated_at,
          pushed_at: result.data.pushed_at,
          open_issues_count: result.data.open_issues_count,
        };
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          return null;
        }
        throw error;
      }
    });
  }

  /**
   * List accessible repositories. Filters by whitelist if configured (unless skipWhitelistFilter is true).
   * @param options.skipWhitelistFilter - If true, returns ALL accessible repos (for admin configuration UI)
   */
  async listRepositories(options?: { skipWhitelistFilter?: boolean }): Promise<GitHubRepository[]> {
    return this.executeWithMetrics(async () => {
      // For GitHub App, list installation repositories
      // For PAT, list user's repositories
      const result =
        this.connectionType === 'github_app'
          ? await this.octokit.apps.listReposAccessibleToInstallation({ per_page: 100 })
          : await this.octokit.repos.listForAuthenticatedUser({ per_page: 100 });

      const repos = 'repositories' in result.data ? result.data.repositories : result.data;

      // Filter by whitelist unless explicitly skipped (for admin config UI)
      const filteredRepos = options?.skipWhitelistFilter
        ? repos
        : repos.filter((repo: { full_name: string }) => this.isRepoAllowed(repo.full_name));

      return filteredRepos.map(
        (repo: {
          id: number;
          name: string;
          full_name: string;
          private: boolean;
          html_url: string;
          description: string | null;
        }) => ({
          id: repo.id,
          name: repo.name,
          full_name: repo.full_name,
          private: repo.private,
          html_url: repo.html_url,
          description: repo.description,
        })
      );
    });
  }

  // ============================================
  // Pull Request Operations
  // ============================================

  /**
   * List merged pull requests for a repository
   * Fetches closed PRs and filters by merged_at date
   */
  async listMergedPullRequests(repo: string, options: ListMergedPRsOptions): Promise<GitHubPullRequest[]> {
    if (!this.isRepoAllowed(repo)) {
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const allPRs = await this.octokit.paginate(this.octokit.pulls.list, {
        owner,
        repo: repoName,
        state: 'closed',
        ...(options.base ? { base: options.base } : {}),
        sort: 'updated',
        direction: 'desc',
        per_page: options.perPage || 100,
      });

      // Filter to PRs merged after the since date
      return allPRs
        .filter(pr => {
          if (!pr.merged_at) return false;
          return new Date(pr.merged_at) >= options.since;
        })
        .map(pr => ({
          number: pr.number,
          title: pr.title,
          body: pr.body ?? null,
          state: pr.state,
          html_url: pr.html_url,
          merged_at: pr.merged_at ?? null,
          created_at: pr.created_at,
          updated_at: pr.updated_at,
          user: pr.user ? { login: pr.user.login } : null,
          labels: pr.labels.map(l => ({ name: l.name || '' })),
        }));
    });
  }

  /**
   * List OPEN pull requests for the PR status digest, with a BOUNDED page walk.
   *
   * Unlike the other list methods here, this one THROWS when the repo is not
   * allowed instead of returning `[]`. It backs a required signal: an empty array
   * would render as a complete digest reporting zero open PRs, which is a report
   * that lies rather than one that errors.
   *
   * The walk is bounded rather than exhaustive (`octokit.paginate` would follow
   * every page): paginating a large repo multiplies request volume against the same
   * rate-limit budget, and the generate has a synchronous time budget to fit inside.
   * Reaching the bound is not a failure - it returns `truncated: true` so the caller
   * can say so in the digest.
   *
   * Sorted OLDEST FIRST on purpose. A page cap drops PRs below the classifier, where
   * the catch-all cannot absorb them, so the sort decides WHICH PRs vanish. Ascending
   * order sheds the freshest instead of the oldest, most-stuck ones - the opposite
   * order would silently drop exactly the PRs a nudge digest exists to surface.
   */
  async listOpenPullRequests(
    repo: string,
    options: { maxPages?: number; perPage?: number } = {}
  ): Promise<ListOpenPullRequestsResult> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed.
      throw new Error('Repository is not permitted for this connection');
    }

    const { owner, repo: repoName } = this.parseRepo(repo);
    const perPage = options.perPage ?? 100;
    const maxPages = options.maxPages ?? 2;

    return this.executeWithMetrics(async () => {
      const prs: GitHubOpenPullRequest[] = [];
      let truncated = false;
      let pages = 0;

      try {
        const iterator = this.octokit.paginate.iterator(this.octokit.pulls.list, {
          owner,
          repo: repoName,
          state: 'open',
          sort: 'created',
          direction: 'asc',
          per_page: perPage,
        });

        for await (const { data } of iterator) {
          for (const pr of data) {
            prs.push({
              number: pr.number,
              title: pr.title,
              html_url: pr.html_url,
              draft: pr.draft ?? false,
              user: pr.user ? { login: pr.user.login } : null,
              assignees: (pr.assignees ?? []).map(a => ({ login: a.login })),
              // ALWAYS an array, never undefined. The report's roster gate treats an
              // absent field as a configuration error rather than an open gate, so
              // this must not degrade to undefined on a PR with no reviewers.
              requested_reviewers: (pr.requested_reviewers ?? []).map(r => ({ login: r.login })),
              labels: pr.labels.map(l => ({ name: (typeof l === 'string' ? l : l.name) || '' })),
            });
          }

          pages++;
          if (pages >= maxPages) {
            // A full final page means more almost certainly remain. Over-reporting
            // truncation on an exact multiple is the safe direction: an unnecessary
            // advisory line beats a silently short digest.
            truncated = data.length === perPage;
            break;
          }
        }
      } catch (error) {
        throw this.asRateLimitedErrorOrRethrow(error);
      }

      return { prs, truncated };
    });
  }

  /**
   * PR numbers GitHub considers approved, via ONE repo-wide search rather than a
   * per-PR reviews call (which would be one request per PR).
   *
   * An intentional approximation: the `review:approved` qualifier does not account
   * for branch protection requiring N>1 approvals, so a 1-of-N PR counts as
   * approved. Acceptable because the digest is a workflow nudge, not a merge gate.
   *
   * Note the search endpoint draws from a much smaller rate-limit budget than the
   * REST reads, so it is usually the first call to throttle. Callers treat a throttle
   * here as a degradation, not a failure.
   */
  async searchApprovedPullRequestNumbers(repo: string): Promise<Set<number>> {
    if (!this.isRepoAllowed(repo)) {
      throw new Error('Repository is not permitted for this connection');
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.search.issuesAndPullRequests({
          q: `repo:${owner}/${repoName} is:pr is:open review:approved`,
          per_page: 100,
        });
        return new Set(result.data.items.map(item => item.number));
      } catch (error) {
        throw this.asRateLimitedErrorOrRethrow(error);
      }
    });
  }

  /**
   * Convert a throttled GitHub response into a typed error carrying the provider's
   * own retry advice, so callers can tell the admin WHEN to retry instead of
   * hammering an already-exhausted budget. Anything else is rethrown untouched.
   */
  private asRateLimitedErrorOrRethrow(error: unknown): unknown {
    const throttle = this.classifyThrottle(error);
    if (!throttle) return error;
    return new GitHubRateLimitedError('GitHub rate limit exceeded', throttle.retryAfterSeconds, throttle.resetAt);
  }

  /**
   * Single rate-limit decision for a failed GitHub response. A 403 is only a throttle
   * when the budget is exhausted or a retry-after header is present (or, with
   * matchMessage, the body says "rate limit"); otherwise it is a permissions error.
   */
  private classifyThrottle(
    error: unknown,
    options: { matchMessage?: boolean } = {}
  ): { retryAfterSeconds: number | null; resetAt: string | null } | null {
    const status = (error as { status?: number }).status;
    if (status !== 403 && status !== 429) return null;

    const response = (error as { response?: { headers?: Record<string, string>; data?: unknown } }).response;
    const info = parseRateLimitHeaders(response?.headers ?? {});

    let isThrottle = status === 429 || info.remaining === 0 || info.retryAfterMs !== null;
    if (!isThrottle && options.matchMessage) {
      const body = response?.data as { message?: unknown } | undefined;
      const text = [error instanceof Error ? error.message : '', typeof body?.message === 'string' ? body.message : ''];
      isThrottle = text.join(' ').toLowerCase().includes('rate limit');
    }
    if (!isThrottle) return null;

    return {
      retryAfterSeconds: info.retryAfterMs === null ? null : Math.ceil(info.retryAfterMs / 1000),
      resetAt: info.resetAt ? info.resetAt.toISOString() : null,
    };
  }

  // ============================================
  // Commit Operations
  // ============================================

  /**
   * List commits for a repository branch since a given date
   */
  async listCommits(repo: string, options: ListCommitsOptions): Promise<GitHubCommit[]> {
    if (!this.isRepoAllowed(repo)) {
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      const allCommits = await this.octokit.paginate(this.octokit.repos.listCommits, {
        owner,
        repo: repoName,
        ...(options.sha ? { sha: options.sha } : {}),
        since: options.since.toISOString(),
        per_page: options.perPage || 100,
      });

      return allCommits.map(c => ({
        sha: c.sha.substring(0, 7),
        message: c.commit.message,
        author: c.commit.author?.name || 'unknown',
        date: c.commit.author?.date || '',
      }));
    });
  }

  // ============================================
  // Read Operations (typed errors)
  // ============================================

  private assertRepoAllowed(repo: string): { owner: string; repo: string } {
    if (!this.isRepoAllowed(repo)) {
      throw new GitHubRepoNotAllowedError(repo);
    }
    return this.parseRepo(repo);
  }

  /**
   * Map a failed GitHub response to GitHubRateLimitError or GitHubRequestError.
   * A 403 is a rate limit only with an exhausted budget, a retry-after header or a
   * rate-limit message; a plain 403 is a permission error.
   */
  private toReadError(error: unknown): unknown {
    if (error instanceof GitHubRepoNotAllowedError) return error;
    const status = (error as { status?: number }).status;
    if (typeof status !== 'number') return error;

    const throttle = this.classifyThrottle(error, { matchMessage: true });
    if (throttle) {
      return new GitHubRateLimitError(
        'GitHub rate limit exceeded',
        throttle.retryAfterSeconds ?? undefined,
        throttle.resetAt ?? undefined,
        { cause: error }
      );
    }

    return new GitHubRequestError(`GitHub API error (${status})`, status, { cause: error });
  }

  private async executeRead<T>(operation: () => Promise<T>): Promise<T> {
    return this.executeWithMetrics(async () => {
      try {
        return await operation();
      } catch (error) {
        throw this.toReadError(error);
      }
    });
  }

  /**
   * All contributors of a repository, across every page. An empty repository yields [].
   */
  async listContributors(repo: string): Promise<GitHubContributor[]> {
    const { owner, repo: repoName } = this.assertRepoAllowed(repo);

    return this.executeRead(async () => {
      const perPage = 100;
      const contributors: GitHubContributor[] = [];
      for (let page = 1; ; page++) {
        const response = await this.octokit.request('GET /repos/{owner}/{repo}/contributors', {
          owner,
          repo: repoName,
          per_page: perPage,
          page,
        });
        const data = (response.status as number) === 204 || !Array.isArray(response.data) ? [] : response.data;
        for (const c of data) {
          if (!c.login) continue;
          contributors.push({
            login: c.login,
            contributions: c.contributions,
            avatarUrl: c.avatar_url ?? '',
            htmlUrl: c.html_url ?? '',
          });
        }
        if (data.length < perPage) break;
      }
      return contributors;
    });
  }

  /**
   * Weekly commit counts for the last year. GitHub computes these lazily, so a 202
   * returns `pending` and the caller should retry later.
   */
  async getCommitActivity(repo: string): Promise<GitHubCommitActivityResult> {
    const { owner, repo: repoName } = this.assertRepoAllowed(repo);

    return this.executeRead(async () => {
      const response = await this.octokit.request('GET /repos/{owner}/{repo}/stats/commit_activity', {
        owner,
        repo: repoName,
      });
      if (response.status === 202) return { status: 'pending' as const };
      const data = (response.status as number) === 204 || !Array.isArray(response.data) ? [] : response.data;
      return {
        status: 'ok' as const,
        weeks: data.map(w => ({ total: w.total, week: w.week, days: [...w.days] })),
      };
    });
  }

  async getPullRequest(repo: string, number: number): Promise<GitHubPullRequestDetail> {
    const { owner, repo: repoName } = this.assertRepoAllowed(repo);

    return this.executeRead(async () => {
      const { data: pr } = await this.octokit.pulls.get({ owner, repo: repoName, pull_number: number });
      return {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? null,
        state: pr.state,
        html_url: pr.html_url,
        merged_at: pr.merged_at ?? null,
        created_at: pr.created_at,
        updated_at: pr.updated_at,
        closed_at: pr.closed_at ?? null,
        user: pr.user ? { login: pr.user.login } : null,
        labels: pr.labels.map(l => ({ name: l.name || '' })),
        draft: pr.draft ?? false,
        merged: pr.merged,
        additions: pr.additions,
        deletions: pr.deletions,
        changed_files: pr.changed_files,
        commits: pr.commits,
        base_ref: pr.base.ref,
        head_ref: pr.head.ref,
        requestedReviewers: (pr.requested_reviewers ?? []).map(r => ({
          login: r.login,
          avatarUrl: r.avatar_url,
        })),
      };
    });
  }

  async getUser(login: string): Promise<GitHubUser> {
    return this.executeRead(async () => {
      const { data: user } = await this.octokit.users.getByUsername({ username: login });
      return {
        login: user.login,
        name: user.name ?? null,
        avatarUrl: user.avatar_url,
        htmlUrl: user.html_url,
      };
    });
  }

  /**
   * Commits by one author, across every page. Unlike listCommits this keeps the
   * GitHub login next to the git name. An empty repository yields [].
   */
  async listCommitsByAuthor(repo: string, options: ListCommitsByAuthorOptions): Promise<GitHubAuthoredCommit[]> {
    const { owner, repo: repoName } = this.assertRepoAllowed(repo);

    return this.executeRead(async () => {
      try {
        const commits = await this.octokit.paginate(this.octokit.repos.listCommits, {
          owner,
          repo: repoName,
          author: options.author,
          since: options.since?.toISOString(),
          until: options.until?.toISOString(),
          per_page: 100,
        });
        return commits.map(c => ({
          sha: c.sha,
          message: c.commit.message,
          authorName: c.commit.author?.name || 'unknown',
          authorLogin: c.author?.login ?? null,
          date: c.commit.author?.date || '',
        }));
      } catch (error) {
        // GitHub answers 409 for a repository with no commits.
        if ((error as { status?: number }).status === 409) return [];
        throw error;
      }
    });
  }

  /**
   * One search over several repositories, returning issues and pull requests together.
   * Every repository must be whitelisted; user qualifiers are sanitized as in searchIssues.
   */
  async searchIssuesAndPulls(
    repos: string[],
    query: string,
    options?: SearchIssuesAndPullsOptions
  ): Promise<SearchIssuesAndPullsResult> {
    const scopes = repos.map(repo => {
      const { owner, repo: repoName } = this.assertRepoAllowed(repo);
      return `repo:${owner}/${repoName}`;
    });
    // Without a repo qualifier the search would span all of GitHub.
    if (scopes.length === 0) return { items: [], totalCount: 0 };

    const sanitizedQuery = this.sanitizeSearchQuery(query);

    return this.executeRead(async () => {
      const result = await this.octokit.search.issuesAndPullRequests({
        q: `${scopes.join(' ')} ${sanitizedQuery}`.trim(),
        per_page: options?.perPage ?? 100,
        page: options?.page,
      });

      const requested = new Set(repos.map(repo => this.normalizeRepo(repo)));
      const items = result.data.items
        .filter(item => {
          const itemRepo = item.repository_url.split('/').slice(-2).join('/');
          return this.isRepoAllowed(itemRepo) && requested.has(this.normalizeRepo(itemRepo));
        })
        .map(item => ({
          repo: item.repository_url.split('/').slice(-2).join('/'),
          number: item.number,
          title: item.title,
          body: item.body ?? null,
          state: item.state,
          htmlUrl: item.html_url,
          isPullRequest: !!item.pull_request,
          user: item.user?.login ?? null,
          labels: item.labels.map(l => (typeof l === 'string' ? l : l.name || '')),
          createdAt: item.created_at,
          updatedAt: item.updated_at,
          closedAt: item.closed_at ?? null,
          mergedAt: item.pull_request?.merged_at ?? null,
          draft: item.draft ?? false,
        }));

      return { totalCount: result.data.total_count, items };
    });
  }

  /**
   * Every repository the connection can see (installation repos or the PAT owner's),
   * across all pages and without the whitelist filter.
   */
  async listAllRepositories(): Promise<GitHubRepository[]> {
    return this.executeRead(async () => {
      const repos =
        this.connectionType === 'github_app'
          ? await this.octokit.paginate(this.octokit.apps.listReposAccessibleToInstallation, { per_page: 100 })
          : await this.octokit.paginate(this.octokit.repos.listForAuthenticatedUser, { per_page: 100 });

      return repos.map(repo => ({
        id: repo.id,
        name: repo.name,
        full_name: repo.full_name,
        private: repo.private,
        html_url: repo.html_url,
        description: repo.description,
        archived: repo.archived,
        has_issues: repo.has_issues,
      }));
    });
  }

  // ============================================
  // File Content Operations
  // ============================================

  /**
   * Get file content from a repository
   * Returns the decoded text content, or null if the file doesn't exist
   */
  async getFileContent(repo: string, path: string, ref?: string): Promise<string | null> {
    if (!this.isRepoAllowed(repo)) {
      return null;
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.repos.getContent({
          owner,
          repo: repoName,
          path,
          ref,
        });

        // getContent returns a file object when path is a file
        const data = result.data;
        if ('content' in data && data.encoding === 'base64') {
          return Buffer.from(data.content, 'base64').toString('utf-8');
        }

        return null;
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          return null;
        }
        throw error;
      }
    });
  }

  /**
   * List directory contents from a repository
   * Returns an array of directory entries, or [] if the path doesn't exist or is a file
   */
  async listDirectoryContents(repo: string, path: string, ref?: string): Promise<GitHubDirectoryEntry[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    return this.executeWithMetrics(async () => {
      try {
        const result = await this.octokit.repos.getContent({
          owner,
          repo: repoName,
          path,
          ref,
        });

        if (!Array.isArray(result.data)) {
          this.logger.warn('[GitHubService] listDirectoryContents called with a file path, returning []', {
            repo,
            path,
          });
          return [];
        }

        if (result.data.length === 1000) {
          this.logger.warn('[GitHubService] Directory listing may be truncated (1000 entries)', {
            repo,
            path,
          });
        }

        return result.data.map(entry => ({
          name: entry.name,
          path: entry.path,
          type: entry.type as 'file' | 'dir' | 'symlink' | 'submodule',
          size: entry.size,
        }));
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          return [];
        }
        throw error;
      }
    });
  }

  /**
   * Search for code in a repository
   * Returns matching file paths and text fragments
   * Note: GitHub code search has a strict 10 req/min rate limit
   */
  async searchCode(repo: string, query: string): Promise<GitHubCodeSearchResult[]> {
    if (!this.isRepoAllowed(repo)) {
      // Security logging handled by isRepoAllowed
      return [];
    }

    const { owner, repo: repoName } = this.parseRepo(repo);
    const sanitizedQuery = this.sanitizeSearchQuery(query);

    return this.executeWithMetrics(async () => {
      try {
        const fullQuery = `repo:${owner}/${repoName} ${sanitizedQuery}`;
        const result = await this.octokit.search.code({
          q: fullQuery,
          per_page: 10,
          headers: {
            accept: 'application/vnd.github.text-match+json',
          },
        });

        return result.data.items.map(item => ({
          path: item.path,
          repository: item.repository.full_name,
          // Octokit types omit text_matches - only present with the text-match+json Accept header
          textMatches: ((item as unknown as { text_matches?: Array<{ fragment: string }> }).text_matches || []).map(
            m => m.fragment
          ),
        }));
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403 || status === 429) {
          this.logger.warn('[GitHubService] Code search rate limit reached', { repo, query: sanitizedQuery });
          throw new GitHubRateLimitError(`GitHub Code Search rate limited (HTTP ${status})`);
        }
        if (status === 422) {
          this.logger.warn('[GitHubService] Code search validation error', { repo, query: sanitizedQuery });
          return [];
        }
        throw error;
      }
    });
  }

  /**
   * Trigger a repository_dispatch event (for GitHub Actions workflows)
   */
  async createDispatchEvent(repo: string, eventType: string, clientPayload: Record<string, unknown>): Promise<void> {
    if (!this.isRepoAllowed(repo)) {
      throw new Error(`Repository ${repo} not in allowlist`);
    }

    const { owner, repo: repoName } = this.parseRepo(repo);

    await this.executeWithMetrics(async () => {
      await this.octokit.repos.createDispatchEvent({
        owner,
        repo: repoName,
        event_type: eventType,
        client_payload: clientPayload,
      });

      this.logger.info('[GitHubService] Created dispatch event', {
        repo,
        eventType,
      });
    });
  }

  // ============================================
  // Utility / Health
  // ============================================

  /**
   * Test the connection and return status
   */
  async testConnection(): Promise<ITestConnectionResult> {
    const startTime = Date.now();

    try {
      if (this.connectionType === 'github_app') {
        // For GitHub App, get the authenticated app
        const result = await this.octokit.apps.getAuthenticated();
        const latencyMs = Date.now() - startTime;

        await this.updateHealthMetrics(latencyMs);

        const appData = result.data;
        return {
          success: true,
          type: 'app',
          appName: appData?.name || 'Unknown App',
          login: appData?.slug || appData?.name || 'unknown',
          latencyMs,
        };
      } else {
        // For PAT, get the authenticated user
        const result = await this.octokit.users.getAuthenticated();
        const latencyMs = Date.now() - startTime;

        await this.updateHealthMetrics(latencyMs);

        return {
          success: true,
          type: 'user',
          login: result.data?.login || 'unknown',
          latencyMs,
        };
      }
    } catch (error) {
      const latencyMs = Date.now() - startTime;
      const userFriendlyError = this.formatGitHubError(error);

      await this.updateHealthMetrics(latencyMs, userFriendlyError);

      return {
        success: false,
        error: userFriendlyError,
        latencyMs,
      };
    }
  }

  /**
   * Format GitHub API errors into user-friendly messages
   */
  private formatGitHubError(error: unknown): string {
    const status = (error as { status?: number }).status;
    const message = error instanceof Error ? error.message : String(error);

    // Map common HTTP status codes to user-friendly messages
    switch (status) {
      case 401:
        if (this.connectionType === 'github_app') {
          return 'Authentication failed. The private key may be invalid or the GitHub App may have been deleted.';
        }
        return 'Authentication failed. The Personal Access Token is invalid or has been revoked.';

      case 403:
        if (message.toLowerCase().includes('rate limit')) {
          return 'GitHub API rate limit exceeded. Please wait before making more requests.';
        }
        if (message.toLowerCase().includes('suspended')) {
          return 'The GitHub App installation has been suspended. Please check your GitHub App settings.';
        }
        return 'Access denied. The token may lack required permissions or the resource may be restricted.';

      case 404:
        if (this.connectionType === 'github_app') {
          return 'GitHub App or installation not found. The app may have been uninstalled or the installation ID is incorrect.';
        }
        return 'Resource not found. The token may not have access to the requested resource.';

      case 422:
        return `GitHub validation error: ${message}`;

      default:
        // For other errors, include the status code if available
        if (status) {
          return `GitHub API error (${status}): ${message}`;
        }
        return message || 'An unexpected error occurred while connecting to GitHub.';
    }
  }

  /**
   * Get the authenticated entity (user or app)
   */
  async getAuthenticatedEntity(): Promise<{ type: 'user' | 'app'; login: string; id: number } | null> {
    try {
      if (this.connectionType === 'github_app') {
        const result = await this.octokit.apps.getAuthenticated();
        const appData = result.data;
        if (!appData) {
          return null;
        }
        return {
          type: 'app',
          login: appData.slug || appData.name,
          id: appData.id,
        };
      } else {
        const result = await this.octokit.users.getAuthenticated();
        const userData = result.data;
        if (!userData) {
          return null;
        }
        return {
          type: 'user',
          login: userData.login,
          id: userData.id,
        };
      }
    } catch (error) {
      this.logger.error('[GitHubService] Error getting authenticated entity', { error });
      return null;
    }
  }

  /**
   * Check the current rate limit status
   */
  async checkRateLimit(): Promise<RateLimitInfo> {
    const result = await this.octokit.rateLimit.get();
    const core = result.data.resources.core;

    return {
      limit: core.limit,
      remaining: core.remaining,
      resetAt: new Date(core.reset * 1000),
      retryAfterMs: null,
      usagePercent: Math.round(((core.limit - core.remaining) / core.limit) * 100),
    };
  }
}
