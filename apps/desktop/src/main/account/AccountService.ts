import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import {
  FEEDBACK_CONTENT_MAX_CHARS,
  FeedbackBugReasonSchema,
  feedbackDeliveryFailed,
  FeedbackType,
  hasBugReportDetail,
  type FeedbackBugReason,
  type FeedbackDiagnosticEntry,
} from '@bike4mind/common';
import type { AccountCredits, AccountPlan, AccountProfile, AccountTier, CreditExpiry } from '@shared/account';
import type { DesktopUser } from '@shared/auth';
import type { DesktopFeedbackType, FeedbackSubmitResult } from '@shared/feedback';

/**
 * Built for exactly this: the route exempts its reads from the daily rate limit so a client
 * can ask its own balance between calls, and it answers `Cache-Control: private, no-store`.
 */
const ME_PATH = '/api/v1/me';

const TIERS: readonly AccountTier[] = ['free', 'basic', 'pro', 'other'];

type FeedbackReport = {
  content: string;
  type: DesktopFeedbackType;
  bugReason?: FeedbackBugReason;
  includeDiagnostics: boolean;
  clipped: boolean;
};

/** Narrow the renderer's submission, or null when there is nothing in it to send. */
function parseSubmission(input: unknown): FeedbackReport | null {
  if (!input || typeof input !== 'object') return null;
  const { content, type, bugReason, includeDiagnostics } = input as Record<string, unknown>;
  if (typeof content !== 'string' || (type !== FeedbackType.BUG && type !== FeedbackType.FEEDBACK)) return null;
  const isBug = type === FeedbackType.BUG;
  const reason = isBug ? FeedbackBugReasonSchema.safeParse(bugReason).data : undefined;
  if (isBug ? !hasBugReportDetail({ reason, content }) : !content.trim()) return null;
  return {
    content: content.trim() ? content.slice(0, FEEDBACK_CONTENT_MAX_CHARS) : '',
    type,
    ...(reason ? { bugReason: reason } : {}),
    includeDiagnostics: includeDiagnostics === true,
    clipped: content.length > FEEDBACK_CONTENT_MAX_CHARS,
  };
}

/** The fields of `MeResponse` this client reads. Everything else on the wire is ignored. */
interface WireMe {
  credits?: { balance?: unknown; monthly_allowance?: unknown; expiring?: unknown };
  tier?: unknown;
  subscription?: {
    plan_name?: unknown;
    interval?: unknown;
    current_period_ends_at?: unknown;
  } | null;
}

export interface AccountServiceLogger {
  warn(message: string): void;
}

export interface AccountServiceDeps {
  logger: AccountServiceLogger;
  /** Null when signed out; the balance is an authenticated read, so there is nothing to fetch. */
  getApiClient(): AuthenticatedApiClient | null;
}

/**
 * The signed-in account's commercial state, read on demand.
 *
 * Deliberately NOT cached with a TTL, unlike ModelCatalog. The caller asks at the one moment
 * the number can have changed - a turn just finished spending - so a TTL would serve the stale
 * figure at exactly the point it is wrong. Genuinely concurrent asks share one request, which
 * collapses a burst without ever holding an answer past the ask that wanted it.
 *
 * Balance and plan come off the same endpoint and therefore the same read: the profile screen
 * asks for both at once, and two calls would be two round-trips describing one account at two
 * instants.
 */
export class AccountService {
  private inFlight: Promise<AccountProfile> | null = null;

  constructor(private readonly deps: AccountServiceDeps) {}

  profile(): Promise<AccountProfile> {
    this.inFlight ??= this.read().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  credits(): Promise<AccountCredits> {
    return this.profile().then(profile => profile.credits);
  }

  /**
   * `input` is the renderer's FeedbackSubmission, untrusted. `collectDiagnostics` gets it to find the
   * entries it asked to include; without them the report still goes out.
   */
  async sendFeedback(
    input: unknown,
    user?: DesktopUser,
    collectDiagnostics?: (request: unknown) => Promise<readonly FeedbackDiagnosticEntry[]>
  ): Promise<FeedbackSubmitResult> {
    const api = this.deps.getApiClient();
    if (!api || !user) return { ok: false, error: 'Sign in to send feedback.' };
    const report = parseSubmission(input);
    if (!report) return { ok: false, error: 'Write a message before sending feedback.' };
    const { content, type, bugReason, includeDiagnostics, clipped } = report;
    const diagnostics = includeDiagnostics ? await collectDiagnostics?.(input).catch(() => undefined) : undefined;

    try {
      const response = await api.post<{
        contentStored?: boolean;
        contentTruncated?: boolean;
        delivery?: { channels?: { slack?: { outcome?: string }; email?: { outcome?: string } } };
      }>('/api/feedback', {
        userId: user.id,
        username: user.username ?? 'Unknown',
        userEmail: user.email ?? 'Unknown',
        tags: ['feedback', 'cs'],
        type,
        ...(bugReason ? { bugReason } : {}),
        content,
        ...(diagnostics?.length ? { diagnostics } : {}),
      });
      const deliveryFailed = feedbackDeliveryFailed(response.delivery);
      const trimmed = clipped || response.contentTruncated;
      // A report with only a reason has no text to store, which the server also answers with false.
      if (content && response.contentStored === false) {
        return {
          ok: false,
          error: 'Your feedback was received, but we could not save the message text - please try again.',
        };
      }
      if (trimmed && deliveryFailed) {
        return {
          ok: true,
          warning:
            'Your feedback was saved (trimmed a bit), but we could not notify the team - please contact support if it is urgent.',
        };
      }
      if (trimmed) {
        return {
          ok: true,
          warning: 'Your feedback was saved, but it was long enough that we had to trim it a bit.',
        };
      }
      if (deliveryFailed) {
        return {
          ok: true,
          warning: 'Saved your feedback, but we could not notify the team - please contact support if it is urgent.',
        };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'Could not submit your feedback. Please try again.' };
    }
  }

  private async read(): Promise<AccountProfile> {
    const api = this.deps.getApiClient();
    if (!api) {
      return {
        credits: { balance: null, monthlyAllowance: null, error: 'Sign in to see your balance.' },
        plan: null,
        tier: null,
      };
    }

    try {
      const response = await api.get<WireMe>(ME_PATH);
      const balance = readBalance(response);
      if (balance === null) {
        this.deps.logger.warn('ACCOUNT: /api/v1/me answered without a credit balance');
        return {
          credits: {
            balance: null,
            monthlyAllowance: readMonthlyAllowance(response),
            error: 'This server did not report a balance.',
          },
          plan: readPlan(response),
          tier: readTier(response),
        };
      }
      const expiring = readExpiring(response);
      return {
        credits: {
          balance,
          monthlyAllowance: readMonthlyAllowance(response),
          ...(expiring === null ? {} : { expiring }),
        },
        plan: readPlan(response),
        tier: readTier(response),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn(`ACCOUNT: balance lookup failed: ${message}`);
      return {
        credits: {
          balance: null,
          monthlyAllowance: null,
          error: 'Could not read your balance from this server.',
        },
        plan: null,
        tier: null,
      };
    }
  }
}

/**
 * The balance out of a `/api/v1/me` body, or null when the server did not state one.
 *
 * A non-finite number is treated as not stated rather than passed through: NaN formats as
 * "NaN credits", which reads like a figure the account really has.
 */
export function readBalance(wire: unknown): number | null {
  if (!wire || typeof wire !== 'object') return null;
  const balance = (wire as WireMe).credits?.balance;
  return typeof balance === 'number' && Number.isFinite(balance) ? balance : null;
}

export function readMonthlyAllowance(wire: unknown): number | null {
  if (!wire || typeof wire !== 'object') return null;
  const allowance = (wire as WireMe).credits?.monthly_allowance;
  return typeof allowance === 'number' && Number.isFinite(allowance) && allowance >= 0 ? allowance : null;
}

/**
 * The expiry schedule out of a `/api/v1/me` body, or null when the server did not state one.
 *
 * All or nothing: dropping one malformed entry would understate what expires and so overstate
 * the runway projected from it, which is worse than projecting without a schedule at all.
 */
export function readExpiring(wire: unknown): CreditExpiry[] | null {
  if (!wire || typeof wire !== 'object') return null;
  const expiring = (wire as WireMe).credits?.expiring;
  if (!Array.isArray(expiring)) return null;
  const schedule: CreditExpiry[] = [];
  for (const entry of expiring as unknown[]) {
    if (!entry || typeof entry !== 'object') return null;
    const { amount, expires_at: expiresAtIso } = entry as { amount?: unknown; expires_at?: unknown };
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
    const expiresAt = typeof expiresAtIso === 'string' ? Date.parse(expiresAtIso) : Number.NaN;
    if (!Number.isFinite(expiresAt)) return null;
    schedule.push({ amount, expiresAt });
  }
  return schedule.sort((a, b) => a.expiresAt - b.expiresAt);
}

/**
 * The active subscription out of a `/api/v1/me` body, or null when there is none to name.
 *
 * Every field is required for the plan to be worth drawing - a row reading "ends Invalid Date"
 * is worse than no row - so a partial subscription object comes back as no plan at all.
 */
export function readPlan(wire: unknown): AccountPlan | null {
  if (!wire || typeof wire !== 'object') return null;
  const subscription = (wire as WireMe).subscription;
  if (!subscription || typeof subscription !== 'object') return null;

  const { plan_name: name, interval, current_period_ends_at: endsAt } = subscription;
  if (typeof name !== 'string' || !name) return null;
  if (interval !== 'monthly' && interval !== 'yearly') return null;
  if (typeof endsAt !== 'string' || Number.isNaN(new Date(endsAt).getTime())) return null;

  return { name, interval, currentPeriodEndsAt: endsAt };
}

export function readTier(wire: unknown): AccountTier | null {
  if (!wire || typeof wire !== 'object') return null;
  const tier = (wire as WireMe).tier;
  return TIERS.includes(tier as AccountTier) ? (tier as AccountTier) : null;
}
