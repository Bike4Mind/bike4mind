/**
 * @vitest-environment node
 *
 * No IAM statement in infra/ or sst.config.ts may grant every action: `'*'` / `'*:*'` in an
 * action list, `NotAction` on an Allow, or the AdministratorAccess / PowerUserAccess managed
 * policies. Service-scoped wildcards (`kms:*`, `s3:GetObject*`) and `resources: ['*']` are out of
 * scope. Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { balanced, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface Hit {
  file: string;
  line: number;
  reason: string;
}

const ACTION_KEY = /\b(actions|Action|NotAction)["']?\s*:\s*/g;
const MANAGED_POLICY_KEY = /\b(managedPolicyArns|policyArn)["']?\s*:\s*/g;
const BROAD_MANAGED_POLICY = /\b(AdministratorAccess|PowerUserAccess)\b/;
const STRING_LITERAL = /(['"`])([^'"`]*)\1/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/;

/** Source of the value starting at `index`: an array or string literal, else a (dotted) identifier. */
function valueAt(source: string, index: number): { text: string; identifier?: string } | null {
  const first = source[index];
  if (first === '[') return { text: balanced(source, index, '[', ']') };
  if (first === "'" || first === '"' || first === '`') {
    const end = source.indexOf(first, index + 1);
    return end === -1 ? null : { text: source.slice(index, end + 1) };
  }
  const identifier = IDENTIFIER.exec(source.slice(index))?.[0];
  return identifier ? { text: identifier, identifier } : null;
}

/**
 * The array or string literal a `const <name> =` binds, looked up in `own` first and then across
 * the corpus. Null when it binds anything else (an array of objects is still returned and read).
 */
function resolveConst(name: string, own: string, corpus: string[], depth = 0): string | null {
  if (depth > 3 || name.includes('.')) return null;
  const declaration = new RegExp(`\\b(?:const|let)\\s+${name.replace(/\$/g, '\\$')}\\b\\s*(?::[^=]*)?=\\s*`);
  for (const source of [own, ...corpus]) {
    const match = declaration.exec(source);
    if (!match) continue;
    const value = valueAt(source, match.index + match[0].length);
    if (!value || value.identifier) return null;
    return withSpreads(value.text, source, corpus, depth + 1);
  }
  return null;
}

/** Appends the resolved text of each `...NAME` spread in an array literal. */
function withSpreads(text: string, own: string, corpus: string[], depth: number): string {
  const spreads = [...text.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)/g)].map(match => match[1]);
  return [text, ...spreads.map(name => resolveConst(name, own, corpus, depth) ?? '')].join(' ');
}

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;

/** The object literal enclosing `index`, or '' when it sits at top level. */
function enclosingObject(source: string, index: number): string {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (source[i] === '}') depth++;
    else if (source[i] === '{' && depth-- === 0) return balanced(source, i, '{', '}');
  }
  return '';
}

function scanSource(raw: string, file: string, corpus: string[] = []): Hit[] {
  const source = stripComments(raw, { keepLines: true });
  const hits: Hit[] = [];

  for (const match of source.matchAll(ACTION_KEY)) {
    const line = lineOf(source, match.index);
    if (match[1] === 'NotAction') {
      if (!/\b[Ee]ffect["']?\s*:\s*['"`]Deny['"`]/.test(enclosingObject(source, match.index))) {
        hits.push({ file, line, reason: 'NotAction on an Allow statement' });
      }
      continue;
    }
    const value = valueAt(source, match.index + match[0].length);
    if (!value) continue;
    const text = value.identifier
      ? resolveConst(value.identifier, source, corpus)
      : withSpreads(value.text, source, corpus, 0);
    if (text === null) continue;
    const wildcard = [...text.matchAll(STRING_LITERAL)].find(literal => /^\*(?::\*)?$/.test(literal[2].trim()));
    if (wildcard) hits.push({ file, line, reason: `${match[1]} grants ${wildcard[0]}` });
  }

  for (const match of source.matchAll(MANAGED_POLICY_KEY)) {
    const value = valueAt(source, match.index + match[0].length);
    if (!value) continue;
    const resolved = value.identifier ? resolveConst(value.identifier, source, corpus) : null;
    const broad = BROAD_MANAGED_POLICY.exec(`${value.text} ${resolved ?? ''}`);
    if (broad) hits.push({ file, line: lineOf(source, match.index), reason: `${match[1]} attaches ${broad[1]}` });
  }
  return hits;
}

function corpusFiles(): string[] {
  const infra = readdirSync(path.join(REPO_ROOT, 'infra'), { recursive: true, encoding: 'utf8' })
    .filter(rel => rel.endsWith('.ts') && !rel.split(path.sep).includes('__tests__'))
    .map(rel => path.join('infra', rel));
  return ['sst.config.ts', ...infra].sort();
}

describe('infra IAM grants no wildcard action', () => {
  it('finds no `*` action, NotAction Allow or admin managed policy in sst.config.ts or infra/', () => {
    const files = corpusFiles();
    expect(files).toEqual(expect.arrayContaining(['sst.config.ts', path.join('infra', 'subscriberFanout.ts')]));
    const sources = files.map(file => readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    const stripped = sources.map(source => stripComments(source));

    const hits = files.flatMap((file, i) => scanSource(sources[i], file, stripped));

    expect(hits.map(hit => `${hit.file}:${hit.line} ${hit.reason}`)).toEqual([]);
  });
});

describe('scanSource', () => {
  const flagged = (source: string, corpus: string[] = []) =>
    scanSource(source, 'fixture.ts', corpus).map(hit => hit.line);

  it.each([
    ["permissions: [{ actions: ['*'], resources: ['*'] }]"],
    ['permissions: [{ actions: ["*"], resources: ["*"] }]'],
    ["permissions: [{ actions: ['*:*'], resources: ['arn'] }]"],
    ['permissions: [{ actions: [`*`], resources: [`arn`] }]'],
    ["Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }]"],
    ["Statement: [{ Effect: 'Allow', 'Action': ['*'], Resource: '*' }]"],
    ['Statement: [{ "Effect": "Allow", "Action": " * ", "Resource": "*" }]'],
    ["Statement: [{ Effect: 'Allow', NotAction: ['iam:*'], Resource: '*' }]"],
    ["const ALL = ['*'];\nexport const p = { actions: ALL, resources: ['arn'] };"],
    ["const ALL = ['*'];\nexport const p = { actions: ['s3:GetObject', ...ALL], resources: ['arn'] };"],
    ["managedPolicyArns: ['arn:partition:iam::aws:policy/AdministratorAccess']"],
    ['policyArn: aws.iam.ManagedPolicy.PowerUserAccess'],
  ])('flags %s', source => {
    expect(flagged(source)).toHaveLength(1);
  });

  it('flags a wildcard in a multiline array, reporting the key line past a block comment', () => {
    const source = "/*\n * two-line\n */\nconst p = {\n  actions: [\n    's3:GetObject',\n    '*',\n  ],\n};";
    expect(flagged(source)).toEqual([5]);
  });

  it('resolves an action list exported from another corpus file', () => {
    expect(
      flagged('export const p = { actions: SHARED_ACTIONS, resources: [] };', ["export const SHARED_ACTIONS = ['*'];"])
    ).toEqual([1]);
  });

  it.each([
    ["permissions: [{ actions: ['bedrock:*'], resources: ['*'] }]"],
    ["Statement: [{ Effect: 'Allow', Principal: '*', Action: 'kms:*', Resource: '*' }]"],
    ["permissions: [{ actions: ['s3:GetObject*'], resources: [`${bucket.arn}/*`] }]"],
    ["Statement: [{ Effect: 'Deny', Principal: '*', NotAction: ['s3:GetObject'], Resource: '*' }]"],
    [
      "const forward = [{ type: 'forward', targetGroupArn: arn }];\nnew aws.lb.ListenerRule('R', { actions: forward });",
    ],
    ['interface P { actions: string[]; resources: string[] }'],
    ["// actions: ['*']\npermissions: [{ actions: ['sqs:SendMessage'], resources: [queue.arn] }]"],
    ["/* Action: '*' */ Statement: [{ Effect: 'Allow', Action: 'sns:Publish', Resource: topic }]"],
    ['policyArn: dlqConsumerLogsPolicy.arn'],
  ])('passes %s', source => {
    expect(flagged(source)).toEqual([]);
  });
});
