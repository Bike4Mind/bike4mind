import { exec } from 'node:child_process';
import { lookup as dnsLookupCallback } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv4, type LookupFunction } from 'node:net';
import type { PrMergeMethod, PrRef, PrSnapshot } from '@shared/pullRequest';
import {
  DEFAULT_HOLD_LABELS,
  type LoopMergePolicy,
  type LoopSmokeCheck,
  type LoopStageGuards,
} from '@shared/loopRunner';
import { SET_SESSION_PULL_REQUEST_TOOL_NAME } from '../chat/tools/pullRequestTool';
import { desktopMergeReadiness } from '../pr/autoMerge';
import { SHELL_TOOLS, shellGuardViolation } from '../pr/autoFix';
import type { GhRunner } from '../pr/gh';

export const LOOP_MERGE_TOOL_NAME = 'loop_merge_pr';

/**
 * Why a tool call is refused in a loop runner session, or null. Like auto-fix's guard, minus the
 * ban on session_spawn: a spawned child inherits the runner marking (and this guard) in ChatService.
 * session_send stays banned: the session it reaches has none of these guards nor the run's budget.
 */
export function loopRunnerToolRefusal(
  name: string,
  input: Record<string, unknown>,
  head: readonly string[] | null = null
): string | null {
  if (name === 'session_send')
    return 'A loop runner turn may not message another conversation; do the work here or with session_spawn.';
  if (name === SET_SESSION_PULL_REQUEST_TOOL_NAME)
    return 'A loop runner turn may not change which PR this session follows.';
  if (!SHELL_TOOLS.has(name)) return null;
  const violation = shellGuardViolation(typeof input.command === 'string' ? input.command : '', head);
  if (violation === 'force-push') return 'A loop runner turn may not force-push. Push a new commit on top instead.';
  if (violation === 'merge') return `A loop runner turn may not merge from the shell; call ${LOOP_MERGE_TOOL_NAME}.`;
  if (violation === 'default-branch-push') return 'A loop runner turn may not push to the default branch.';
  return null;
}

/**
 * A claim's guards, never looser than this Mac's policy: hold labels add to the defaults and the policy's,
 * and a deploy or smoke check the claim leaves out is kept from the policy.
 */
export function stricterGuards(
  claimed: LoopStageGuards | undefined,
  local: LoopStageGuards | undefined
): LoopStageGuards {
  const holdLabels = [
    ...new Set([...DEFAULT_HOLD_LABELS, ...(local?.holdLabels ?? []), ...(claimed?.holdLabels ?? [])]),
  ];
  const deployWorkflow = claimed?.deployWorkflow ?? local?.deployWorkflow;
  const smoke = claimed?.smoke ?? local?.smoke;
  return { holdLabels, ...(deployWorkflow ? { deployWorkflow } : {}), ...(smoke ? { smoke } : {}) };
}

const PRIVATE_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  // Unspecified, loopback and every IPv4-compatible ::a.b.c.d address.
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
] as const)
  PRIVATE_ADDRESSES.addSubnet(network, prefix, 'ipv6');

/** Loopback, private, link-local, CGNAT, benchmark, multicast, reserved or unspecified, IPv4 or IPv6 (IPv4-mapped included). */
export function isPrivateAddress(address: string): boolean {
  if (isIPv4(address)) return PRIVATE_ADDRESSES.check(address, 'ipv4');
  // An IPv4 address in IPv6 form (any ::ffff:0:0/96 spelling) is judged as that IPv4 address.
  const mapped = /^::ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(address);
  if (mapped?.[3]) return PRIVATE_ADDRESSES.check(mapped[3], 'ipv4');
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return PRIVATE_ADDRESSES.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, 'ipv4');
  }
  return PRIVATE_ADDRESSES.check(address, 'ipv6');
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal)$/;

/** Why a web-set smoke URL is not fetched from this Mac, or null: http(s) to a public address only. */
export async function webSmokeUrlRefusal(
  url: string,
  lookup?: (host: string) => Promise<string[]>
): Promise<string | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'it is not a valid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'it is not an http(s) URL';
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) return isPrivateAddress(host) ? 'it points at a private address' : null;
  if (LOCAL_NAME.test(host)) return 'it points at a local name';
  // A failed lookup is left to the fetch, which then fails too.
  const addresses = lookup ? await lookup(host).catch(() => []) : [];
  return addresses.some(isPrivateAddress) ? 'it resolves to a private address' : null;
}

/**
 * A web loop's guards with any smoke this Mac's own policy does not name taken out when it is unsafe to run here: a
 * command always (runSmoke exec()s it outside the approval mode), a URL when webSmokeUrlRefusal refuses it. A claim's
 * stage guards stay editable on the web after the user approved the loop here.
 */
export async function localSmokeOnly(
  claimed: LoopStageGuards | undefined,
  local: LoopStageGuards | undefined,
  lookup?: (host: string) => Promise<string[]>
): Promise<{
  guards: LoopStageGuards | undefined;
  /** The kept smoke URL was set on the web (see smokeUrl). */
  smokeFromWeb?: true;
  webSmokeCommand?: string;
  webSmokeUrl?: { url: string; refusal: string };
}> {
  const smoke = claimed?.smoke;
  if (!claimed || !smoke) return { guards: claimed };
  const localSmoke = local?.smoke;
  const { smoke: _web, ...rest } = claimed;
  if ('url' in smoke) {
    if (localSmoke && 'url' in localSmoke && localSmoke.url === smoke.url) return { guards: claimed };
    const refusal = await webSmokeUrlRefusal(smoke.url, lookup);
    return refusal
      ? { guards: rest, webSmokeUrl: { url: smoke.url, refusal } }
      : { guards: claimed, smokeFromWeb: true };
  }
  if (localSmoke && 'command' in localSmoke && localSmoke.command === smoke.command) return { guards: claimed };
  return { guards: rest, webSmokeCommand: smoke.command };
}

/** `owner/name` from an origin URL (https or ssh), lower-cased, or null. */
export function repoSlug(remote: string): string | null {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

export type MergeDecision =
  | { merge: true; via: 'queue' }
  | { merge: true; via: 'merge'; method: PrMergeMethod }
  | { merge: false; reason: string };

/**
 * Whether loop_merge_pr may merge this PR under the stage's policy. Hold labels and every CI,
 * draft and mergeability check apply in every mode; only 'review' also needs an approval.
 */
export function mergeDecision(
  snapshot: PrSnapshot,
  labels: readonly string[],
  policy: LoopMergePolicy,
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS
): MergeDecision {
  if (policy === 'never') return { merge: false, reason: 'awaiting human merge' };
  const holds = new Set(holdLabels.map(label => label.toLowerCase()));
  const held = labels.find(label => holds.has(label.toLowerCase()));
  if (held) return { merge: false, reason: `The pull request has the "${held}" label.` };
  const readiness = desktopMergeReadiness(snapshot, { requireReview: policy === 'review' });
  if (!readiness.ready) return { merge: false, reason: readiness.reason };
  const { ready: _ready, ...how } = readiness;
  return { merge: true, ...how };
}

/** The labels on a PR, through the user's own gh. */
export async function readLabels(gh: GhRunner, ref: PrRef): Promise<string[]> {
  const stdout = await gh(['pr', 'view', ref.url, '--json', 'labels']);
  const parsed = JSON.parse(stdout) as { labels?: { name?: unknown }[] };
  return (parsed.labels ?? []).map(label => (typeof label.name === 'string' ? label.name : '')).filter(Boolean);
}

export interface WaitDeps {
  sleep(ms: number): Promise<void>;
  now(): number;
  signal?: AbortSignal;
}

export type CheckResult = { ok: true } | { ok: false; reason: string };

const DEPLOY_POLL_MS = 30_000;
export const DEPLOY_TIMEOUT_MS = 60 * 60_000;

/**
 * Wait for the PR's merge commit (a merge queue lands it later), then for `workflow`'s run on it
 * to conclude. Anything but success, or no conclusion within `timeoutMs`, fails. With no
 * `workflow`, passes as soon as the PR has merged.
 */
export async function runDeployCheck(
  gh: GhRunner,
  target: { pr: PrRef; mergeSha?: string; workflow?: string; cwd: string },
  deps: WaitDeps,
  timeoutMs = DEPLOY_TIMEOUT_MS
): Promise<CheckResult> {
  const deadline = deps.now() + timeoutMs;
  let sha = target.mergeSha;
  while (deps.now() < deadline && !deps.signal?.aborted) {
    if (!sha) {
      const view = JSON.parse(await gh(['pr', 'view', target.pr.url, '--json', 'state,mergeCommit'])) as {
        state?: string;
        mergeCommit?: { oid?: string } | null;
      };
      if (view.state === 'CLOSED')
        return {
          ok: false,
          reason: `${target.workflow ? 'deploy did not reach prod: ' : ''}the PR was closed unmerged`,
        };
      if (view.state === 'MERGED' && view.mergeCommit?.oid) sha = view.mergeCommit.oid;
    }
    if (sha) {
      if (!target.workflow) return { ok: true };
      const runs = JSON.parse(
        await gh(
          [
            'run',
            'list',
            '--commit',
            sha,
            '--workflow',
            target.workflow,
            '--json',
            'status,conclusion,url',
            '--limit',
            '1',
          ],
          { cwd: target.cwd }
        )
      ) as { status?: string; conclusion?: string; url?: string }[];
      const run = runs[0];
      if (run?.status === 'completed') {
        return run.conclusion === 'success'
          ? { ok: true }
          : {
              ok: false,
              reason: `deploy did not reach prod: ${target.workflow} ${run.conclusion ?? 'failed'} (${run.url ?? ''})`,
            };
      }
    }
    await deps.sleep(DEPLOY_POLL_MS);
  }
  const minutes = timeoutMs / 60_000;
  return {
    ok: false,
    reason: target.workflow
      ? `deploy did not reach prod: ${target.workflow} did not finish within ${minutes} min`
      : `the PR did not merge from the merge queue within ${minutes} min`,
  };
}

const SMOKE_TIMEOUT_MS = 5 * 60_000;

export interface SmokeDeps {
  /** With `publicOnly`, refuses to connect to a host that resolves to a private address. */
  fetch(
    url: string,
    init: { signal: AbortSignal; redirect: 'manual'; publicOnly: boolean }
  ): Promise<{ status: number; headers?: { get(name: string): string | null } }>;
  run(command: string, cwd: string, timeoutMs: number): Promise<void>;
  /** Every address `host` resolves to; without it a web smoke URL's host is checked only as written. */
  lookup?(host: string): Promise<string[]>;
}

/** A DNS lookup for a socket that fails when any answer is private, so the address checked is the one connected to. */
export const publicOnlyLookup =
  (resolve: typeof dnsLookupCallback = dnsLookupCallback): LookupFunction =>
  (host, options, callback) =>
    resolve(host, { ...options, all: true }, (err, addresses) => {
      const failure =
        err ??
        (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))
          ? new Error(`${host} does not resolve to a public address`)
          : null);
      if (failure) callback(failure, []);
      else if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });

/** `fetch` cannot be given a lookup, so a web smoke URL is requested through node:http(s). Redirects are not followed. */
const publicFetch = (url: string, signal: AbortSignal): ReturnType<SmokeDeps['fetch']> =>
  new Promise((resolve, reject) => {
    const request = new URL(url).protocol === 'https:' ? httpsRequest : httpRequest;
    request(
      url,
      { signal, lookup: publicOnlyLookup(), agent: false, headers: { accept: '*/*', 'user-agent': 'node' } },
      response => {
        response.on('error', () => undefined);
        response.destroy();
        const { location } = response.headers;
        resolve({
          status: response.statusCode ?? 0,
          headers: { get: name => (name === 'location' ? (location ?? null) : null) },
        });
      }
    )
      .on('error', reject)
      .end();
  });

export const realSmokeDeps: SmokeDeps = {
  fetch: (url, init) => (init.publicOnly ? publicFetch(url, init.signal) : fetch(url, init)),
  lookup: async host => (await dnsLookup(host, { all: true })).map(entry => entry.address),
  run: (command, cwd, timeoutMs) =>
    new Promise((resolve, reject) => {
      exec(command, { cwd, timeout: timeoutMs }, error => (error ? reject(error) : resolve()));
    }),
};

const MAX_SMOKE_REDIRECTS = 5;

/**
 * Follows redirects itself so every hop is judged by webSmokeUrlRefusal. A URL set on this Mac is judged only when
 * it starts at a public address; one set on the web (`fromWeb`) always is, whatever its host resolves to by now.
 */
async function smokeUrl(url: string, fromWeb: boolean, deps: SmokeDeps): Promise<CheckResult> {
  const publicOnly = fromWeb || (await webSmokeUrlRefusal(url, deps.lookup?.bind(deps))) === null;
  const signal = AbortSignal.timeout(60_000);
  let current = url;
  for (let hop = 0; hop <= MAX_SMOKE_REDIRECTS; hop++) {
    const refusal = publicOnly ? await webSmokeUrlRefusal(current, deps.lookup?.bind(deps)) : null;
    if (refusal)
      return {
        ok: false,
        reason:
          hop === 0
            ? `smoke check failed: ${url} is not fetched from this Mac (${refusal})`
            : `smoke check failed: ${url} redirected to an address this Mac does not fetch`,
      };
    const response = await deps.fetch(current, { signal, redirect: 'manual', publicOnly });
    if (response.status >= 200 && response.status < 300) return { ok: true };
    const location = response.status >= 300 && response.status < 400 ? response.headers?.get('location') : null;
    if (!location) return { ok: false, reason: `smoke check failed: ${current} answered ${response.status}` };
    current = new URL(location, current).toString();
  }
  return { ok: false, reason: `smoke check failed: ${url} redirected more than ${MAX_SMOKE_REDIRECTS} times` };
}

export async function runSmoke(
  smoke: LoopSmokeCheck,
  cwd: string,
  fromWeb: boolean,
  deps: SmokeDeps = realSmokeDeps
): Promise<CheckResult> {
  try {
    if ('url' in smoke) return await smokeUrl(smoke.url, fromWeb, deps);
    await deps.run(smoke.command, cwd, SMOKE_TIMEOUT_MS);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `smoke check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
