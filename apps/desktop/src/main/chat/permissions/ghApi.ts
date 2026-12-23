/**
 * Reads a `gh api` call by method and path, so the floor (hardFloor.ts) holds the API form of an action it
 * already holds in CLI form, and stated consent (statedConsent.ts) can bind an API merge to one pull request.
 */

export type GhApiCall = {
  /** The `-X`/`--method` value, upper-cased; the last one wins, as gh reads it. Null when none is given. */
  explicitMethod: string | null;
  /** Operands after `api`: the endpoint, plus anything a redirect or a loose word split left there. */
  operands: string[];
  /** `-f`/`-F`/`--field`/`--raw-field` values; `typed` is `-F`, whose `@file` value is read from disk. */
  fields: { typed: boolean; value: string }[];
  /** `--input` sends a body this cannot read. */
  hasInput: boolean;
  /** Every other option, by its long name. */
  options: string[];
};

const VALUED_SHORT: Readonly<Record<string, string>> = {
  X: 'method',
  F: 'field',
  f: 'raw-field',
  H: 'header',
  q: 'jq',
  t: 'template',
  p: 'preview',
  R: 'repo',
};
const VALUED_LONG: ReadonlySet<string> = new Set([...Object.values(VALUED_SHORT), 'input', 'hostname', 'cache']);

/** The options and operands of a `gh api` command, read as gh's flag parser does; null for any other command. */
export function parseGhApi(words: readonly string[]): GhApiCall | null {
  const api = words.indexOf('api');
  if (words[0] !== 'gh' || api < 0 || words.slice(1, api).some(word => !word.startsWith('-'))) return null;
  const call: GhApiCall = { explicitMethod: null, operands: [], fields: [], hasInput: false, options: [] };
  const take = (name: string, value: string): void => {
    if (name === 'method') call.explicitMethod = value.toUpperCase();
    else if (name === 'field' || name === 'raw-field') call.fields.push({ typed: name === 'field', value });
    else if (name === 'input') call.hasInput = true;
    else call.options.push(name);
  };
  for (let index = api + 1; index < words.length; index += 1) {
    const word = words[index];
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = word.slice(2, equals < 0 ? undefined : equals);
      if (equals >= 0) take(name, word.slice(equals + 1));
      else if (VALUED_LONG.has(name)) take(name, words[++index] ?? '');
      else call.options.push(name);
    } else if (word.length > 1 && word.startsWith('-')) {
      // Short options cluster (`-iXPUT`), and a valued one takes the rest of the word, `=` dropped.
      for (let at = 1; at < word.length; at += 1) {
        const name = VALUED_SHORT[word[at]];
        if (!name) {
          call.options.push(word[at] === 'i' ? 'include' : word[at]);
          continue;
        }
        const rest = word.slice(at + 1).replace(/^=/, '');
        take(name, at + 1 < word.length ? rest : (words[++index] ?? ''));
        break;
      }
    } else call.operands.push(word);
  }
  return call;
}

/** The method a `gh api` command names, or null: with none it is a GET, or a POST once it sends a body. */
export function ghApiMethod(words: readonly string[]): string | null {
  return parseGhApi(words)?.explicitMethod ?? null;
}

/** The REST path an endpoint operand names: host, leading slash, query and letter case dropped. */
function apiPath(endpoint: string): string {
  let text = endpoint;
  try {
    text = decodeURIComponent(endpoint);
  } catch {
    // A stray `%` is matched as written.
  }
  return text
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/|\/$/g, '')
    .replace(/^api\/v3\//i, '')
    .toLowerCase();
}

export type GhApiAction =
  | { kind: 'pr-merge' }
  | { kind: 'remote-delete' }
  | { kind: 'publish' }
  /** `branch` is null when the call does not name the ref it forces. */
  | { kind: 'force-ref'; branch: string | null };

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
// Loose on the owner and repo segments: one shell variable may stand for both.
const PULL_MERGE = /(^|\/)pulls\/[^/]+\/merge$/;
const BRANCH_MERGE = /^(repos|repositories)\/.+\/merges$/;
const GIT_REF = /(^|\/)git\/refs\/(.+)$/;
const RELEASES = /(^|\/)releases(\/[^/]+\/assets)?$/;
const ONE_RELEASE = /(^|\/)releases\/[^/]+$/;
const MERGE_MUTATION = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\s*\(/;
const DELETE_MUTATION = /\b(deleteRef|deleteRepository)\s*\(/;
const UPDATE_REF_MUTATION = /\bupdateRefs?\s*\(/;

/** The always-ask actions a `gh api` command performs; reads, the default with no body, perform none. */
export function ghApiActions(words: readonly string[]): GhApiAction[] {
  const call = parseGhApi(words);
  if (!call || call.options.includes('help')) return [];
  const method = call.explicitMethod ?? (call.fields.length > 0 || call.hasInput ? 'POST' : 'GET');
  if (READ_METHODS.has(method)) return [];
  const fieldValue = (key: string): string | undefined =>
    call.fields.find(field => field.value.startsWith(`${key}=`))?.value.slice(key.length + 1);
  const paths = call.operands.map(apiPath);
  const actions: GhApiAction[] = [];
  if (method === 'DELETE') actions.push({ kind: 'remote-delete' });
  if (paths.includes('graphql')) {
    // A query read from a file or `--input` is not visible here.
    const query = words.join(' ');
    if (MERGE_MUTATION.test(query)) actions.push({ kind: 'pr-merge' });
    if (DELETE_MUTATION.test(query)) actions.push({ kind: 'remote-delete' });
    if (UPDATE_REF_MUTATION.test(query) && /\bforce\s*:\s*(true|\$)/.test(query)) {
      actions.push({ kind: 'force-ref', branch: null });
    }
    return actions;
  }
  for (const path of paths) {
    if (PULL_MERGE.test(path) || (method === 'POST' && BRANCH_MERGE.test(path))) actions.push({ kind: 'pr-merge' });
    const ref = GIT_REF.exec(path);
    const force = fieldValue('force');
    if (ref && method === 'PATCH' && (call.hasInput || (force !== undefined && force !== 'false'))) {
      const branch = ref[2].replace(/^heads\//, '');
      // gh fills `{branch}` with whatever is checked out, so such a ref is unnamed.
      actions.push({ kind: 'force-ref', branch: branch.includes('{') ? null : branch });
    }
    const publishes =
      (method === 'POST' && RELEASES.test(path)) ||
      (method === 'PATCH' && ONE_RELEASE.test(path) && fieldValue('draft') === 'false');
    if (publishes) actions.push({ kind: 'publish' });
  }
  return actions;
}

const BOUND_MERGE_PATH = /^\/?repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)\/merge$/i;
const BOUND_MERGE_FIELDS = /^(merge_method|commit_title|commit_message|sha)=/;
/** Options that change only what gh prints. */
const OUTPUT_OPTIONS: ReadonlySet<string> = new Set(['include', 'silent', 'verbose', 'jq', 'template']);

/**
 * The one pull request an API merge names, only when nothing about it is open to reading: an explicit PUT, one
 * literal `repos/OWNER/REPO/pulls/N/merge` path, and only the merge endpoint's own fields.
 */
export function boundApiMerge(words: readonly string[]): { repo: string; number: string } | null {
  const call = words[1] === 'api' ? parseGhApi(words) : null;
  if (!call || call.explicitMethod !== 'PUT' || call.hasInput || call.operands.length !== 1) return null;
  if (!call.options.every(option => OUTPUT_OPTIONS.has(option))) return null;
  const fieldsKnown = call.fields.every(
    field => BOUND_MERGE_FIELDS.test(field.value) && !(field.typed && field.value.includes('=@'))
  );
  const match = BOUND_MERGE_PATH.exec(call.operands[0]);
  return fieldsKnown && match ? { repo: match[1].toLowerCase(), number: match[2] } : null;
}
