/**
 * Names the callers behind a refused-request burst alarm (infra/refusedRequestAlarms.ts): the top
 * client IPs from the Contributor Insights rule the alarm reads, the top IP's paths from its
 * per-(IP, path) sibling rule, and the ids of accounts that signed up from that IP. Every part
 * degrades to a one-line note, so a failed lookup never stops a post.
 *
 * Also decides whether to post at all: each source at or over the alarm's threshold posts once a
 * day (refusedRequestPostLimit.ts), and the message leads with the source it is posted for.
 */
import { CloudWatchClient, GetInsightRuleReportCommand } from '@aws-sdk/client-cloudwatch';
import { userRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';

import { escapeMrkdwn, parseStateChangeTime } from './alarmSlackMessage';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import {
  claimPost,
  settlePost,
  type PostClaim,
  type PostVerdict,
  type RefusedRequestSource,
} from './refusedRequestPostLimit';
import { connectRelayDb } from './relayDb';
import { adminUserUrl } from './youngAccountSpendDetail';

/** Set by infra/dlqAlarms.ts on the relay; names from infra/refusedRequestRules.ts. */
export const REFUSED_REQUEST_IP_RULE_ENV = 'REFUSED_REQUEST_IP_RULE';
export const REFUSED_REQUEST_IP_PATH_RULE_ENV = 'REFUSED_REQUEST_IP_PATH_RULE';

/** Must match REFUSED_REQUEST_WINDOW_SECONDS in infra/refusedRequestRules.ts. */
export const REFUSED_REQUEST_WINDOW_SECONDS = 900;
/**
 * Two alarm windows back from the state change: the alarm evaluates aligned periods a few minutes
 * late, so one window from the state change can cut the breaching period in half.
 */
const LOOKBACK_MS = 2 * REFUSED_REQUEST_WINDOW_SECONDS * 1000;
const REPORT_PERIOD_SECONDS = 60;
export const TOP_IP_LIMIT = 5;
export const TOP_PATH_LIMIT = 5;
/** IPs fetched, to find every source over the threshold and not only the ones shown. The API's maximum. */
const IPS_FETCHED = 100;
/** (IP, path) pairs fetched; the top IP's are picked client-side, since a report cannot filter by key. */
const PATH_PAIRS_FETCHED = 100;
export const ACCOUNT_LIMIT = 5;
const REQUEST_TIMEOUT_MS = 5_000;
const DB_TIMEOUT_MS = 2_000;
/** Slack caps a section's text at 3000 characters. */
const SECTION_TEXT_MAX = 2_900;
const VALUE_MAX = 120;

export const SECTION_TITLE = '*Top refused signed-out callers*';

export type InsightReportClient = Pick<CloudWatchClient, 'send'>;

export interface Contributor {
  keys: string[];
  count: number;
  /** Highest count in any REFUSED_REQUEST_WINDOW_SECONDS of the report. */
  peak: number;
  /** Highest count in any one REPORT_PERIOD_SECONDS of the report. */
  busiestMinute: number;
}

export interface ReportWindow {
  start: Date;
  end: Date;
}

export interface RefusedRequestBurstOptions {
  appUrl?: string;
  ipRule?: string;
  ipPathRule?: string;
  client?: InsightReportClient;
  findSignupAccountIds?: (ip: string, limit: number) => Promise<string[]>;
  claim?: (source: RefusedRequestSource) => Promise<PostVerdict>;
  /**
   * Set by the scheduled recheck of an alarm that is already active: a report naming no source over
   * the threshold is then nothing to post, where a new alarm posts anyway.
   */
  recheck?: boolean;
}

export type RefusedRequestBurstNotice =
  /** `alreadyAnnounced` when a source was posted after the alarm changed state, so by another invocation. */
  | { post: false; alreadyAnnounced: boolean }
  /** Call `settle` once the message was delivered or failed. */
  | { post: true; section: string; settle: (delivered: boolean) => Promise<void> };

let defaultClient: CloudWatchClient | undefined;

export function reportWindow(alarm: CloudWatchAlarmPayload): ReportWindow | undefined {
  const end = parseStateChangeTime(alarm.StateChangeTime);
  return end ? { start: new Date(end.getTime() - LOOKBACK_MS), end } : undefined;
}

/**
 * The most requests in any one alarm window. The alarm's own windows are among these, so a source
 * that breached always reaches the threshold here. Unlike the total over the longer report, it does
 * not grow just because the source kept going.
 */
export function peakCount(datapoints: { at: number; count: number }[]): number {
  const windowMs = REFUSED_REQUEST_WINDOW_SECONDS * 1000;
  return Math.max(
    0,
    ...datapoints.map(({ at: start }) =>
      datapoints.reduce((sum, { at, count }) => (at >= start && at < start + windowMs ? sum + count : sum), 0)
    )
  );
}

/** A rule's top contributors over the window, highest count first. */
export async function fetchTopContributors(
  client: InsightReportClient,
  ruleName: string,
  window: ReportWindow,
  maxContributors: number
): Promise<Contributor[]> {
  const report = await client.send(
    new GetInsightRuleReportCommand({
      RuleName: ruleName,
      StartTime: window.start,
      EndTime: window.end,
      Period: REPORT_PERIOD_SECONDS,
      MaxContributorCount: maxContributors,
      OrderBy: 'Sum',
    }),
    { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  return (report.Contributors ?? [])
    .map(contributor => {
      const count = Math.round(contributor.ApproximateAggregateValue ?? 0);
      const datapoints = (contributor.Datapoints ?? []).flatMap(({ Timestamp, ApproximateValue }) =>
        Timestamp ? [{ at: Timestamp.getTime(), count: ApproximateValue ?? 0 }] : []
      );
      return {
        keys: contributor.Keys ?? [],
        count,
        peak: datapoints.length > 0 ? Math.round(peakCount(datapoints)) : count,
        busiestMinute: datapoints.length > 0 ? Math.round(Math.max(...datapoints.map(point => point.count))) : count,
      };
    })
    .filter(contributor => contributor.keys.length > 0)
    .sort((a, b) => b.count - a.count);
}

async function findSignupAccountIdsInDb(ip: string, limit: number): Promise<string[]> {
  await connectRelayDb(DB_TIMEOUT_MS);
  return userRepository.findIdsBySignupIp(ip, undefined, limit);
}

/** A caller-supplied value as inline code: escaped, without backticks, and bounded. */
export function inlineCode(value: string): string {
  const clean = value.replace(/`/g, "'");
  const bounded = clean.length > VALUE_MAX ? `${clean.slice(0, VALUE_MAX)}...` : clean;
  return `\`${escapeMrkdwn(bounded)}\``;
}

const errorReason = (error: unknown) => (error instanceof Error ? error.message : String(error));

const ALREADY_POSTED = 'already posted in the last 24 hours';
const REPEAT_LOG = 'refused-request-warning-not-posted';
const LIMIT_NOTE = `Each IP is posted once in 24 hours unless its traffic changes a lot. Repeats are in the relay's log as \`${REPEAT_LOG}\`.`;

const VERDICT_NOTE: Record<PostVerdict['reason'], string | undefined> = {
  new: undefined,
  volume: 'changed',
  paths: 'changed',
  'store-unavailable': undefined,
  repeat: ALREADY_POSTED,
  'claimed-elsewhere': ALREADY_POSTED,
};

export function formatTopIps(
  ips: Pick<Contributor, 'keys' | 'count'>[],
  verdicts: ReadonlyMap<string, PostVerdict> = new Map()
): string[] {
  if (ips.length === 0) return ['No contributor in the window yet; the rule report can lag the alarm by a minute.'];
  return ips.map(ip => {
    const verdict = verdicts.get(ip.keys[0] ?? '');
    const note = verdict && VERDICT_NOTE[verdict.reason];
    return `- ${inlineCode(ip.keys[0] ?? '')}: ${ip.count} refused${note ? ` (${note})` : ''}`;
  });
}

export function formatTopPaths(ip: string, pairs: Pick<Contributor, 'keys' | 'count'>[]): string[] {
  const paths = pairs.filter(pair => pair.keys[0] === ip && pair.keys[1]).slice(0, TOP_PATH_LIMIT);
  if (paths.length === 0) return [`Paths from ${inlineCode(ip)}: none in the fetched report.`];
  return [`Paths from ${inlineCode(ip)}:`, ...paths.map(pair => `- ${inlineCode(pair.keys[1] ?? '')}: ${pair.count}`)];
}

export function formatSignupAccounts(ip: string, ids: string[], appUrl: string | undefined): string {
  if (ids.length === 0) return `Accounts that signed up from ${inlineCode(ip)}: none.`;
  const shown = ids
    .slice(0, ACCOUNT_LIMIT)
    .map(id => (appUrl ? `<${adminUserUrl(appUrl, id)}|${id}>` : inlineCode(id)));
  const more = ids.length > ACCOUNT_LIMIT ? ' (and more)' : '';
  return `Accounts that signed up from ${inlineCode(ip)}: ${shown.join(', ')}${more}.`;
}

function section(lines: string[]): string {
  const text = [SECTION_TITLE, ...lines].join('\n');
  if (text.length <= SECTION_TEXT_MAX) return text;
  // Cut at a line boundary so an escaped entity is never left half written.
  const kept = text.slice(0, SECTION_TEXT_MAX);
  return `${kept.slice(0, Math.max(kept.lastIndexOf('\n'), 0))}\n...`;
}

function pathsOf(ip: string, pairs: Contributor[] | undefined): ReadonlyMap<string, number> | undefined {
  if (!pairs) return undefined;
  return new Map(pairs.flatMap(({ keys, count }) => (keys[0] === ip && keys[1] ? [[keys[1], count] as const] : [])));
}

/**
 * Claims the sources over the threshold until the message has as many as it can show. The rest stay
 * unclaimed, so the next recheck posts them.
 */
async function claimSources(
  sources: RefusedRequestSource[],
  claim: (source: RefusedRequestSource) => Promise<PostVerdict>
): Promise<Map<string, PostVerdict>> {
  const verdicts = new Map<string, PostVerdict>();
  let posting = 0;
  for (const source of sources) {
    if (posting >= TOP_IP_LIMIT) {
      Logger.warn('refused-request-warning-sources-deferred', {
        clientIps: sources.slice(verdicts.size).map(({ ip }) => ip),
      });
      break;
    }
    const verdict = await claim(source);
    verdicts.set(source.ip, verdict);
    if (verdict.post) {
      posting++;
      continue;
    }
    // The record of a repeat: it is not in Slack, so this line is where to find it.
    Logger.info(REPEAT_LOG, {
      clientIp: source.ip,
      reason: verdict.reason,
      peak: source.peak,
      paths: source.paths?.size,
    });
  }
  return verdicts;
}

const NOTHING_TO_POST: RefusedRequestBurstNotice = { post: false, alreadyAnnounced: false };

const unlimitedNotice = (lines: string[]): RefusedRequestBurstNotice => ({
  post: true,
  section: section(lines),
  settle: async () => {},
});

/**
 * Whether to post the alarm, and its section: the callers, or a note saying why part of it is
 * missing. Never throws. When the callers cannot be told, a new alarm posts without a daily limit.
 */
export async function refusedRequestBurstNotice(
  alarm: CloudWatchAlarmPayload,
  options: RefusedRequestBurstOptions = {}
): Promise<RefusedRequestBurstNotice> {
  const ipRule = options.ipRule ?? process.env[REFUSED_REQUEST_IP_RULE_ENV];
  const ipPathRule = options.ipPathRule ?? process.env[REFUSED_REQUEST_IP_PATH_RULE_ENV];
  const unknownCallers = (lines: string[]): RefusedRequestBurstNotice =>
    options.recheck ? NOTHING_TO_POST : unlimitedNotice(lines);
  if (!ipRule) return unknownCallers(['Not available: the alarm relay has no refused-request rule configured.']);
  const window = reportWindow(alarm);
  if (!window) return unknownCallers(['Not available: the alarm did not say when it changed state.']);
  const client = options.client ?? (defaultClient ??= new CloudWatchClient({ maxAttempts: 1 }));

  const [ipReport, pathReport] = await Promise.allSettled([
    fetchTopContributors(client, ipRule, window, IPS_FETCHED),
    ipPathRule ? fetchTopContributors(client, ipPathRule, window, PATH_PAIRS_FETCHED) : Promise.resolve(undefined),
  ]);
  if (ipReport.status === 'rejected') {
    const reason = errorReason(ipReport.reason);
    Logger.warn(`[refusedRequestBurstDetail] top IPs unavailable for ${alarm.AlarmName}: ${reason}`);
    return unknownCallers([
      `Could not be loaded (${reason}). Open the ${inlineCode(ipRule)} rule in Contributor Insights.`,
    ]);
  }
  const ips = ipReport.value;
  const pairs = pathReport.status === 'fulfilled' ? pathReport.value : undefined;

  const threshold = alarm.Trigger?.Threshold;
  const breaching = ips.filter(ip => threshold !== undefined && ip.peak >= threshold);
  if (breaching.length === 0 && options.recheck) return NOTHING_TO_POST;
  // The report can lag the alarm. The alarm then posts whatever the limit says, and the top IP is
  // claimed so that a recheck does not post it again once the report has caught up.
  const isLagging = breaching.length === 0;
  const sources = (isLagging ? ips.slice(0, 1) : breaching).map(({ keys: [ip], peak, busiestMinute }) => ({
    ip,
    peak: Math.max(peak, threshold ?? 0),
    busiestMinute,
    paths: pathsOf(ip, pairs),
  }));
  const verdicts = await claimSources(sources, options.claim ?? claimPost);
  const posting = [...verdicts].filter(([, verdict]) => verdict.post).map(([ip]) => ip);
  if (!isLagging && posting.length === 0) {
    const alreadyAnnounced = [...verdicts.values()].some(
      verdict => !verdict.post && verdict.postedAt >= window.end.getTime()
    );
    return { post: false, alreadyAnnounced };
  }

  const isPosting = (ip: Contributor) => posting.includes(ip.keys[0]);
  const shown = [...ips.filter(isPosting), ...ips.filter(ip => !isPosting(ip))].slice(0, TOP_IP_LIMIT);
  const lines = ['Last 30 minutes:', ...formatTopIps(shown, verdicts)];
  for (const ip of posting) {
    const verdict = verdicts.get(ip);
    if (verdict && 'change' in verdict) lines.push(`${inlineCode(ip)} is posted again: ${verdict.change}.`);
  }

  const leadIp = shown[0]?.keys[0];
  if (leadIp) {
    lines.push(await signupAccountsLine(leadIp, options));
    if (pathReport.status === 'rejected') {
      const reason = errorReason(pathReport.reason);
      Logger.warn(`[refusedRequestBurstDetail] top paths unavailable: ${reason}`);
      lines.push(`Paths from ${inlineCode(leadIp)}: could not be loaded (${reason}).`);
    } else if (pairs) {
      lines.push(...formatTopPaths(leadIp, pairs));
    }
  }

  lines.push(LIMIT_NOTE);

  const claims = [...verdicts.values()].flatMap((verdict): PostClaim[] =>
    verdict.post && verdict.claim ? [verdict.claim] : []
  );
  return {
    post: true,
    section: section(lines),
    settle: async delivered => {
      await Promise.all(claims.map(claim => settlePost(claim, delivered)));
    },
  };
}

async function signupAccountsLine(ip: string, options: RefusedRequestBurstOptions): Promise<string> {
  try {
    const ids = await (options.findSignupAccountIds ?? findSignupAccountIdsInDb)(ip, ACCOUNT_LIMIT + 1);
    return formatSignupAccounts(ip, ids, options.appUrl);
  } catch (error) {
    Logger.warn(`[refusedRequestBurstDetail] signup accounts unavailable: ${errorReason(error)}`);
    return `Accounts that signed up from ${inlineCode(ip)}: could not be checked (${errorReason(error)}).`;
  }
}
