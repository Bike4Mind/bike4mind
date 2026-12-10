/**
 * @vitest-environment node
 *
 * No IAM statement in infra/ or sst.config.ts may grant every action: `'*'` / `'*:*'` in an
 * action list, `NotAction` on an Allow, or the AdministratorAccess / PowerUserAccess managed
 * policies. An action or managed-policy value it cannot resolve to literals fails too. Deny
 * statements, service-scoped wildcards (`kms:*`, `s3:GetObject*`) and `resources: ['*']` are out
 * of scope. Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 * infra/premium-generated/ is scanned as checked in here; the overlay repo guards its own source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface Hit {
  file: string;
  line: number;
  reason: string;
}

const ACTION_KEY = /\b(actions|notActions|Action|NotAction)["']?\s*:\s*/g;
const ACTION_SHORTHAND = /[{,]\s*(actions|notActions|Action|NotAction)\s*(?=[,}])/g;
const MANAGED_POLICY_KEY = /\b(managedPolicyArns|policyArns?)["']?\s*:\s*/g;
const BROAD_MANAGED_POLICY = /\b(AdministratorAccess|PowerUserAccess)\b/g;
const DENY = /\b[Ee]ffect["']?\s*:\s*(['"`])[Dd]eny\1/;
const TYPE_ANNOTATION = /^(?:readonly\s+)?(?:string|(?:Readonly)?Array<\s*string\s*>)(?:\[\])?$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const WILDCARD = /^\*(?::\*)?$/;

const OPEN = '([{';
const CLOSE = ')]}';

/** Index of the quote closing the string literal that opens at `start`. */
function stringEnd(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length && source[i] !== source[start]) i += source[i] === '\\' ? 2 : 1;
  return i;
}

/**
 * Index of the `,` `;` or unmatched closing bracket that ends the expression starting at `index`;
 * with `untilClose`, of the bracket closing the one at `index` instead.
 */
function expressionEnd(source: string, index: number, untilClose = false): number {
  let depth = 0;
  for (let i = index; i < source.length; i++) {
    const c = source[i];
    if (c === "'" || c === '"' || c === '`') i = stringEnd(source, i);
    else if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      depth--;
      if (depth < 0 || (untilClose && depth === 0)) return i;
    } else if ((c === ',' || c === ';') && depth === 0 && !untilClose) return i;
  }
  return source.length;
}

const expressionAt = (source: string, index: number) => source.slice(index, expressionEnd(source, index)).trim();

function elementsOf(arrayLiteral: string): string[] {
  const elements: string[] = [];
  for (let i = 1; i < arrayLiteral.length - 1;) {
    const end = expressionEnd(arrayLiteral, i);
    const element = arrayLiteral.slice(i, end).trim();
    if (element) elements.push(element);
    i = end + 1;
  }
  return elements;
}

type Resolved = { values: string[] } | { objects: true } | { unresolved: string };

/**
 * The string literals an action expression evaluates to. Anything this cannot read statically
 * (a parameter, a call, a ternary, an interpolated template) is `unresolved`, which the guard
 * reports: a value it cannot read is not a value it has checked.
 */
function resolveExpression(expression: string, own: string, corpus: string[], depth = 0): Resolved {
  const text = expression.replace(/\s+as\s+const$/, '');
  if (depth > 4) return { unresolved: `${text} nests too deep to resolve` };
  const quote = text[0];
  if ((quote === "'" || quote === '"' || quote === '`') && text.indexOf(quote, 1) === text.length - 1) {
    return quote === '`' && text.includes('${')
      ? { unresolved: `${text} interpolates` }
      : { values: [text.slice(1, -1)] };
  }
  if (text.startsWith('[') && expressionEnd(text, 0, true) === text.length - 1) {
    const parts = elementsOf(text).map(element =>
      element.startsWith('{')
        ? ({ objects: true } as const)
        : resolveExpression(element.replace(/^\.\.\.\s*/, ''), own, corpus, depth + 1)
    );
    if (parts.length > 0 && parts.every(part => 'objects' in part)) return { objects: true };
    const unresolved = parts.find(part => !('values' in part));
    if (unresolved)
      return 'unresolved' in unresolved ? unresolved : { unresolved: `${text} mixes objects and actions` };
    return { values: parts.flatMap(part => ('values' in part ? part.values : [])) };
  }
  if (IDENTIFIER.test(text)) {
    const bound = declarationOf(text, own, corpus);
    return bound === null
      ? { unresolved: `${text} has no single const binding in the corpus` }
      : resolveExpression(bound, own, corpus, depth + 1);
  }
  return { unresolved: `${text.split('\n')[0]} is not a literal` };
}

const PARAMETER_LIST =
  /\bfunction\b[^(]*\(([^()]*)\)|\(([^()]*)\)\s*(?::[^=;{}]*)?=>|([A-Za-z_$][\w$]*)\s*=>|(?<![\w$.])(?!(?:if|for|while|switch|with)\b)[A-Za-z_$][\w$]*\s*\(([^()]*)\)\s*(?::[^=;{}()]*)?\{/g;

/** How many parameters across `source` are named `name`; scope is ignored, so any one counts. */
function parameterCount(name: string, source: string): number {
  const id = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  return [...source.matchAll(PARAMETER_LIST)].filter(match => id.test(match[1] ?? match[2] ?? match[3] ?? match[4]))
    .length;
}

/**
 * The initializer of the one `const|let <name> =` in `own`, else of the one `export const|let <name> =`
 * across the corpus. Matching is text-only and scope-blind, so a name with more than one binding (a
 * parameter, a shadowing const, two exporters) is ambiguous and returns null rather than a guess.
 */
function declarationOf(name: string, own: string, corpus: string[]): string | null {
  const binding = `(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b\\s*(?::[^=]*)?=\\s*`;
  const local = [...own.matchAll(new RegExp(`\\b${binding}`, 'g'))];
  const params = parameterCount(name, own);
  if (params > 0 || local.length > 1) return null;
  if (local.length === 1) return expressionAt(own, local[0].index + local[0][0].length);
  const exported = new RegExp(`\\bexport\\s+${binding}`, 'g');
  const exporters = corpus.flatMap(source => [...source.matchAll(exported)].map(match => ({ source, match })));
  if (exporters.length !== 1) return null;
  const [{ source, match }] = exporters;
  return expressionAt(source, match.index + match[0].length);
}

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;

/** Top-level text of the object literal enclosing `index` (nested objects removed), or ''. */
function enclosingObject(source: string, index: number): string {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (source[i] === '}') depth++;
    else if (source[i] === '{' && depth-- === 0) {
      let body = source.slice(i + 1, expressionEnd(source, i, true));
      while (/\{[^{}]*\}/.test(body)) body = body.replace(/\{[^{}]*\}/g, '');
      return body;
    }
  }
  return '';
}

function scanSource(raw: string, file: string, corpus: string[] = []): Hit[] {
  const source = stripComments(raw, { keepLines: true });
  const hits: Hit[] = [];
  const keys = [
    ...[...source.matchAll(ACTION_KEY)].map(match => ({
      key: match[1],
      at: match.index,
      value: match.index + match[0].length,
    })),
    ...[...source.matchAll(ACTION_SHORTHAND)].map(match => ({
      key: match[1],
      at: match.index + match[0].length,
      value: -1,
    })),
  ];

  for (const { key, at, value: valueIndex } of keys) {
    const line = lineOf(source, at);
    if (DENY.test(enclosingObject(source, at))) continue;
    if (/^not/i.test(key)) {
      hits.push({ file, line, reason: `${key} on an Allow statement` });
      continue;
    }
    const value = valueIndex === -1 ? key : expressionAt(source, valueIndex);
    if (TYPE_ANNOTATION.test(value)) continue;
    const resolved = resolveExpression(value, source, corpus);
    if ('unresolved' in resolved) hits.push({ file, line, reason: `${key} is unresolvable: ${resolved.unresolved}` });
    else if ('values' in resolved) {
      const wildcard = resolved.values.find(action => WILDCARD.test(action.trim()));
      if (wildcard !== undefined) hits.push({ file, line, reason: `${key} grants '${wildcard}'` });
    }
  }

  for (const match of source.matchAll(MANAGED_POLICY_KEY)) {
    const value = expressionAt(source, match.index + match[0].length);
    if (TYPE_ANNOTATION.test(value)) continue;
    const elements = value.startsWith('[') ? elementsOf(value) : [value];
    const unreadable = elements.find(
      element =>
        !authoredPolicyArn(element, source, corpus) && !('values' in resolveExpression(element, source, corpus))
    );
    if (unreadable !== undefined) {
      hits.push({ file, line: lineOf(source, match.index), reason: `${match[1]} is unresolvable: ${unreadable}` });
    }
  }

  for (const match of source.matchAll(BROAD_MANAGED_POLICY)) {
    hits.push({ file, line: lineOf(source, match.index), reason: `names the ${match[1]} managed policy` });
  }
  return hits;
}

/** `<name>.arn` of an `aws.iam.Policy` declared in the corpus, whose own statements are scanned here. */
function authoredPolicyArn(element: string, own: string, corpus: string[]): boolean {
  const name = /^([A-Za-z_$][\w$]*)\.arn$/.exec(element)?.[1];
  return name !== undefined && /^new\s+aws\.iam\.Policy\s*\(/.test(declarationOf(name, own, corpus) ?? '');
}

const isCorpusFile = (rel: string) => /\.[cm]?[jt]s$/.test(rel) && !rel.split(path.sep).includes('__tests__');

function corpusFiles(): string[] {
  const infra = readdirSync(path.join(REPO_ROOT, 'infra'), { recursive: true, encoding: 'utf8' })
    .filter(isCorpusFile)
    .map(rel => path.join('infra', rel));
  return ['sst.config.ts', ...infra].sort();
}

// The IAM policy compactor rebuilds statements from a policy it is handed, so its `Action` value is
// computed, not a literal the scanner can resolve. It only re-emits actions already present in its input,
// and throws if its output ever carries one that was not (pinned in compactIamPolicy.test.ts).
const COMPACTOR_FILE = path.join('infra', 'compactIamPolicy.ts');

describe('infra IAM grants no wildcard action', () => {
  it('finds no `*` action, NotAction Allow or admin managed policy in sst.config.ts or infra/', () => {
    const files = corpusFiles();
    expect(files).toEqual(expect.arrayContaining(['sst.config.ts', path.join('infra', 'subscriberFanout.ts')]));
    const sources = files.map(file => readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    const stripped = sources.map(source => stripComments(source));

    const hits = files.flatMap((file, i) => (file === COMPACTOR_FILE ? [] : scanSource(sources[i], file, stripped)));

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
    ["aws.iam.getPolicyDocumentOutput({ statements: [{ notActions: ['iam:*'], resources: ['*'] }] })"],
    ["const ALL = ['*'];\nexport const p = { actions: ALL, resources: ['arn'] };"],
    ["const ALL = ['*'];\nexport const p = { actions: ['s3:GetObject', ...ALL], resources: ['arn'] };"],
    ["const ALL = '*';\nexport const p = { actions: [ALL], resources: ['arn'] };"],
    ["export const ALL = ['*'] as const;\nconst p = { actions: ALL };"],
    ["managedPolicyArns: ['arn:partition:iam::aws:policy/AdministratorAccess']"],
    ["policyArns: ['arn:partition:iam::aws:policy/PowerUserAccess']"],
    ['policyArn: aws.iam.ManagedPolicy.PowerUserAccess'],
    [
      "const admin = aws.iam.getPolicyOutput({ name: 'AdministratorAccess' });\nnew aws.iam.RolePolicyAttachment('A', { policyArn: admin.arn });",
    ],
    ['policyArn: lookedUp.arn'],
    ['managedPolicyArns: [opts.policy]'],
    ['policyArns: [lookedUp.arn]'],
  ])('flags %s', source => {
    expect(flagged(source)).not.toEqual([]);
  });

  it.each([
    ['function grant(opts) { return { actions: opts.actions, resources: [] }; }'],
    ['function grant(list) { return { actions: list, resources: [] }; }'],
    ['function grant(actions) { return { actions, resources: [] }; }'],
    ["permissions: [{ actions: buildActions('s3'), resources: [] }]"],
    ["permissions: [{ actions: admin ? ['*'] : ['s3:GetObject'], resources: [] }]"],
    ["permissions: [{ actions: ['s3:GetObject'].concat(extra), resources: [] }]"],
    ["permissions: [{ actions: (['*']), resources: [] }]"],
    ['permissions: [{ actions: [`${service}:*`], resources: [] }]'],
    ["const READ = ['s3:GetObject'];\npermissions: [{ actions: READ\n  .concat(['*']), resources: [] }]"],
    ["permissions: [{ actions: [{ type: 'forward' }, 's3:GetObject'], resources: [] }]"],
  ])('fails closed on the unresolvable %s', source => {
    expect(scanSource(source, 'fixture.ts').map(hit => hit.reason)).toEqual([expect.stringMatching(/unresolvable/)]);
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
    ["const list = ['s3:GetObject'];\nfunction grant(list) { return { actions: list, resources: [] }; }"],
    ["const list = ['s3:GetObject'];\nconst grant = (list) => ({ actions: list, resources: [] });"],
    ["const list = ['s3:GetObject'];\nconst grant = list => ({ actions: list, resources: [] });"],
    ["const list = ['s3:GetObject'];\nclass Grant { constructor(list: string[]) { this.p = { actions: list }; } }"],
    ["const list = ['s3:GetObject'];\nconst grants = { make(list) { return { actions: list, resources: [] }; } };"],
    [
      "function a() { const ACTIONS = ['s3:GetObject']; }\nfunction b() { const ACTIONS = ['*']; return { actions: ACTIONS }; }",
    ],
  ])('fails closed on a name with more than one binding in the file: %s', source => {
    expect(scanSource(source, 'fixture.ts').map(hit => hit.reason)).toEqual([expect.stringMatching(/unresolvable/)]);
  });

  it('fails closed on a name exported by more than one corpus file', () => {
    const source = 'export const p = { actions: SHARED_ACTIONS, resources: [] };';
    const corpus = ["export const SHARED_ACTIONS = ['s3:GetObject'];", "export const SHARED_ACTIONS = ['*'];"];
    expect(scanSource(source, 'fixture.ts', corpus).map(hit => hit.reason)).toEqual([
      expect.stringMatching(/unresolvable/),
    ]);
  });

  it('does not resolve a name through a non-exported binding in another corpus file', () => {
    const source = 'function grant(list) { return { actions: list, resources: [] }; }';
    expect(flagged(source, ["const list = ['s3:GetObject'];"])).toEqual([1]);
  });

  it.each([
    ['sst.ts', true],
    [path.join('premium-generated', 'x.mts'), true],
    ['x.cjs', true],
    ['x.js', true],
    ['x.json', false],
    [path.join('__tests__', 'x.ts'), false],
  ])('treats infra/%s as corpus: %s', (rel, expected) => {
    expect(isCorpusFile(rel)).toBe(expected);
  });

  it('reads `/` after a postfix increment as division, not a regex that flips string parity', () => {
    const source = "n = i++ / 2; const u = 'https://a.com'; const v = 'https://b.com'; const p = { actions: ['*'] };";
    expect(flagged(source)).toEqual([1]);
  });

  it('does not let a quote inside a regex literal hide a later grant', () => {
    const source = "const re = /[\"']x[\"']/g;\nconst u = 'https://example.com'; const p = { actions: ['*'] };";
    expect(flagged(source)).toEqual([2]);
  });

  it.each([
    ["permissions: [{ actions: ['bedrock:*'], resources: ['*'] }]"],
    ["Statement: [{ Effect: 'Allow', Principal: '*', Action: 'kms:*', Resource: '*' }]"],
    ["permissions: [{ actions: ['s3:GetObject*'], resources: [`${bucket.arn}/*`] }]"],
    ["Statement: [{ Effect: 'Deny', Principal: '*', NotAction: ['s3:GetObject'], Resource: '*' }]"],
    ["Statement: [{ Effect: 'Deny', Principal: '*', Action: '*', Resource: '*' }]"],
    ["permissions: [{ effect: 'deny', actions: ['*'], resources: ['*'] }]"],
    ["aws.iam.getPolicyDocumentOutput({ statements: [{ effect: 'Deny', notActions: ['iam:*'], resources: ['*'] }] })"],
    ["Statement: [{ Effect: 'Deny', Action: buildActions(), Resource: '*' }]"],
    [
      "const forward = [{ type: 'forward', targetGroupArn: arn }];\nnew aws.lb.ListenerRule('R', { actions: forward });",
    ],
    ["new aws.lb.ListenerRule('R', { actions: [{ type: 'forward', targetGroupArn: arn }] });"],
    ['interface P { actions: string[]; resources: string[] }'],
    ['type P = { actions: readonly string[] }'],
    ["const S3 = 's3:GetObject';\npermissions: [{ actions: [S3, 's3:ListBucket'], resources: [] }]"],
    ["// actions: ['*']\npermissions: [{ actions: ['sqs:SendMessage'], resources: [queue.arn] }]"],
    ["/* Action: '*' */ Statement: [{ Effect: 'Allow', Action: 'sns:Publish', Resource: topic }]"],
    [
      "const logsPolicy = new aws.iam.Policy('L', { policy: doc });\nnew aws.iam.RolePolicyAttachment('A', { policyArn: logsPolicy.arn });",
    ],
    ["managedPolicyArns: ['arn:partition:iam::aws:policy/ReadOnlyAccess']"],
    ["const half = total / 2; const p = { actions: ['s3:GetObject'] };"],
  ])('passes %s', source => {
    expect(flagged(source)).toEqual([]);
  });
});
