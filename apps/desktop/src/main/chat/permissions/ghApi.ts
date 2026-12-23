/**
 * Reads a `gh api` call by method and path, so the floor (hardFloor.ts) holds the API form of an action it
 * already holds in CLI form. Where gh would settle a repeated or odd option one way, this takes the reading that
 * asks. An API merge is never covered by stated consent (statedConsent.ts).
 */

import { operands, VALUED_GH_OPTIONS } from './commandWords';

export type GhApiCall = {
  /** Every `-X`/`--method` value, upper-cased. */
  methods: string[];
  /** Operands other than `api`: the endpoint, plus anything a redirect or a loose word split left there. */
  operands: string[];
  /** The first operand stands before every option whose value a loose word split could spill. */
  endpointFirst: boolean;
  /** `-f`/`-F`/`--field`/`--raw-field` values. */
  fields: string[];
  /** `--input` sends a body this cannot read. */
  hasInput: boolean;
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

/**
 * The options and operands of a `gh api` command; null for any other command. Options are read wherever they
 * stand, before `api` as well as after it.
 */
export function parseGhApi(words: readonly string[]): GhApiCall | null {
  if (words[0] !== 'gh') return null;
  const call: GhApiCall = { methods: [], operands: [], endpointFirst: false, fields: [], hasInput: false };
  let spillable = false;
  const take = (name: string, value: string): void => {
    if (name === 'method') {
      call.methods.push(value.toUpperCase());
      return;
    }
    spillable = true;
    if (name === 'field' || name === 'raw-field') call.fields.push(value);
    else if (name === 'input') call.hasInput = true;
  };
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = word.slice(2, equals < 0 ? undefined : equals);
      if (equals >= 0) take(name, word.slice(equals + 1));
      else if (VALUED_LONG.has(name)) take(name, words[++index] ?? '');
    } else if (word.length > 1 && word.startsWith('-')) {
      // Short options cluster (`-iXPUT`), and a valued one takes the rest of the word, `=` dropped.
      for (let at = 1; at < word.length; at += 1) {
        const name = VALUED_SHORT[word[at]];
        if (!name) continue;
        const rest = word.slice(at + 1).replace(/^=/, '');
        take(name, at + 1 < word.length ? rest : (words[++index] ?? ''));
        break;
      }
    } else {
      if (call.operands.length === 1) call.endpointFirst = !spillable;
      call.operands.push(word);
    }
  }
  const isApi = call.operands[0] === 'api' || operands(words, VALUED_GH_OPTIONS)[0] === 'api';
  const api = call.operands.indexOf('api');
  if (!isApi || api < 0) return null;
  call.operands.splice(api, 1);
  return call;
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The method a `gh api` command names, a writing one over a reading one; null when it names none. */
export function ghApiMethod(words: readonly string[]): string | null {
  const methods = parseGhApi(words)?.methods ?? [];
  return methods.find(method => !READ_METHODS.has(method)) ?? methods.at(-1) ?? null;
}

/** The REST path an endpoint operand names: host, leading slash, query and letter case dropped. */
function apiPath(endpoint: string): string {
  let text = endpoint;
  try {
    text = decodeURIComponent(endpoint);
  } catch {
    // A stray `%` is matched as written.
  }
  const path = text
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/[?#].*$/, '')
    .toLowerCase();
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment !== '' && segment !== '.') segments.push(segment);
  }
  return segments.join('/').replace(/^api\/v3\//, '');
}

/** What gh reads as the endpoint, as far as its opening shows. */
const ENDPOINT_LIKE = /^(\/|https?:|(repos|repositories|graphql|api|orgs|user)(\/|$))/i;

export type GhApiAction =
  | { kind: 'pr-merge' }
  | { kind: 'remote-delete' }
  | { kind: 'publish' }
  /** `branch` is null when the call does not name the ref it forces. */
  | { kind: 'force-ref'; branch: string | null };

// Loose on the owner and repo segments: one shell variable may stand for both.
const PULL_MERGE = /(^|\/)pulls\/[^/]+\/merge$/;
const BRANCH_MERGE = /^(repos|repositories)\/.+\/merges$/;
const GIT_REF = /(^|\/)git\/refs\/(.+)$/;
const RELEASES = /(^|\/)releases(\/[^/]+\/assets)?$/;
const ONE_RELEASE = /(^|\/)releases\/[^/]+$/;
// On the name alone: GraphQL allows a comment or a comma before the `(`.
const MERGE_MUTATION = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/;
const DELETE_MUTATION = /\b(deleteRef|deleteRepository)\b/;
const UPDATE_REF_MUTATION = /\bupdateRefs?\b/;

/** The always-ask actions a `gh api` command performs; reads, the default with no body, perform none. */
export function ghApiActions(words: readonly string[]): GhApiAction[] {
  const call = parseGhApi(words);
  if (!call) return [];
  const implied = call.fields.length > 0 || call.hasInput ? 'POST' : 'GET';
  const writes = new Set(
    (call.methods.length > 0 ? call.methods : [implied]).filter(method => !READ_METHODS.has(method))
  );
  if (writes.size === 0) return [];
  const hasField = (key: string, matches: (value: string) => boolean): boolean =>
    call.fields.some(field => field.startsWith(`${key}=`) && matches(field.slice(key.length + 1)));
  const [endpoint] = call.operands;
  const certain = call.endpointFirst && ENDPOINT_LIKE.test(endpoint);
  const paths = (certain ? [endpoint] : call.operands).map(apiPath);
  const actions: GhApiAction[] = [];
  if (writes.has('DELETE')) actions.push({ kind: 'remote-delete' });
  if (paths.includes('graphql') || paths.includes('api/graphql')) {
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
    if (PULL_MERGE.test(path) || (writes.has('POST') && BRANCH_MERGE.test(path))) actions.push({ kind: 'pr-merge' });
    const ref = GIT_REF.exec(path);
    if (ref && writes.has('PATCH') && (call.hasInput || hasField('force', value => value !== 'false'))) {
      const branch = ref[2].replace(/^heads\//, '');
      // gh fills `{branch}` with whatever is checked out, so such a ref is unnamed.
      actions.push({ kind: 'force-ref', branch: branch.includes('{') ? null : branch });
    }
    const publishes =
      (writes.has('POST') && RELEASES.test(path)) ||
      (writes.has('PATCH') && ONE_RELEASE.test(path) && (call.hasInput || hasField('draft', v => v === 'false')));
    if (publishes) actions.push({ kind: 'publish' });
  }
  return actions;
}
