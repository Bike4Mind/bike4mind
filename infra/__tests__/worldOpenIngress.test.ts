/**
 * @vitest-environment node
 *
 * No security group in infra/ or sst.config.ts may admit every port from the whole internet:
 * a `0.0.0.0/0` / `::/0` ingress with protocol `-1` (or a value this cannot read) or the full
 * 0-65535 (or 1-65535) range. Egress, and world ingress on a narrow port (tcp 443), are out of
 * scope. SST components that create such a group by default must carry a transform that replaces
 * it; one whose arguments this cannot read, or that has no such transform, is flagged.
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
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

const WORLD_CIDR = /(['"`])\s*(0\.0\.0\.0\/0|::\/0)\s*\1/g;
const BINDING = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]*)?=\s*\[?\s*$/;
const DIRECTION_KEY = /\b(egress|ingress)["']?\s*:\s*$/;
const DIRECTION_TYPE = /\btype["']?\s*:\s*(['"`])(egress|ingress)\1/;
const DIRECTION_RULE = /\bnew\s+aws\.vpc\.SecurityGroup(Egress|Ingress)Rule\s*$/;
const PROTOCOL = /\b(?:protocol|ipProtocol)["']?\s*:\s*([^,}\n]*)/;
const PORT = (key: string) => new RegExp(`\\b${key}["']?\\s*:\\s*([^,}\\n]*)`);
// SST's Vpc NAT group, Service load-balancer group, public Task group and Alb group all default to
// protocol -1 from 0.0.0.0/0 (.sst/platform/src/components/aws/{vpc,service,task,alb}.ts), as do the
// .v1 Vpc and Cluster-v1 services (vpc-v1.ts, service-v1.ts). Cluster#addService/addTask build the
// same Service/Task (cluster.ts).
const SST_COMPONENT = /\bnew\s+sst\.aws\.(Vpc|Service|Task|Alb|Cluster)(\.v1)?\s*\(|\.add(Service|Task)\s*\(/g;

const OPEN = '([{';
const CLOSE = ')]}';

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;

/** Index of the `,` `;` or unmatched closing bracket that ends the expression starting at `index`. */
function expressionEnd(source: string, index: number): number {
  let depth = 0;
  for (let i = index; i < source.length; i++) {
    const c = source[i];
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c) && --depth < 0) return i;
    else if ((c === ',' || c === ';') && depth === 0) return i;
  }
  return source.length;
}

/** The unmatched opening brackets around `index`, innermost first. */
function openersAround(source: string, index: number): number[] {
  const openers: number[] = [];
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (CLOSE.includes(source[i])) depth++;
    else if (OPEN.includes(source[i])) {
      if (depth === 0) openers.push(i);
      else depth--;
    }
  }
  return openers;
}

/** Top-level text of the object literal opening at `start`, nested objects removed. */
function objectBody(source: string, start: number): string {
  let body = balanced(source, start, '{', '}').slice(1, -1);
  while (/\{[^{}]*\}/.test(body)) body = body.replace(/\{[^{}]*\}/g, '');
  return body;
}

/** 'egress' or 'ingress' from the nearest enclosing marker that names a direction, else null. */
function directionOf(source: string, openers: number[]): string | null {
  for (const at of openers) {
    const before = source.slice(Math.max(0, at - 60), at);
    const marker =
      source[at] === '['
        ? DIRECTION_KEY.exec(before)?.[1]
        : source[at] === '{'
          ? DIRECTION_TYPE.exec(objectBody(source, at))?.[2]
          : DIRECTION_RULE.exec(before)?.[1]?.toLowerCase();
    if (marker) return marker;
  }
  return null;
}

/** Why the rule object around a world CIDR may open every port (or cannot be read), or null when it is narrow. */
function allPortsReason(rule: string): string | null {
  const protocol = PROTOCOL.exec(rule)?.[1].trim();
  if (protocol === undefined) return 'world ingress with no protocol';
  const literal = /^(['"`])([^'"`]*)\1$/.exec(protocol)?.[2];
  if (literal === undefined) return `world ingress with unreadable protocol ${protocol}`;
  if (literal === '-1' || literal.toLowerCase() === 'all') return `world ingress on protocol '${literal}'`;
  const [from, to] = ['fromPort', 'toPort'].map(key => PORT(key).exec(rule)?.[1].trim());
  if (!from || !to || !/^-?\d+$/.test(from) || !/^-?\d+$/.test(to)) {
    return `world ingress with unreadable ports ${from ?? '(none)'}-${to ?? '(none)'}`;
  }
  const [low, high] = [Number(from), Number(to)];
  if ((low <= 1 && high >= 65535) || (low === 0 && high === 0)) return `world ingress on ports ${low}-${high}`;
  return null;
}

function worldCidrHits(source: string, file: string): Hit[] {
  const hits: Hit[] = [];
  for (const match of source.matchAll(WORLD_CIDR)) {
    const line = lineOf(source, match.index);
    const openers = openersAround(source, match.index);
    if (directionOf(source, openers) === 'egress') continue;
    if (BINDING.test(source.slice(Math.max(0, match.index - 120), match.index))) {
      hits.push({ file, line, reason: `binds ${match[2]} outside an egress rule` });
      continue;
    }
    const rule = openers.find(at => source[at] === '{');
    const reason = rule === undefined ? `${match[2]} outside a rule object` : allPortsReason(objectBody(source, rule));
    if (reason) hits.push({ file, line, reason });
  }
  return hits;
}

interface SstComponent {
  kind: string;
  line: number;
  /** The options object literal, null when the call passes none, undefined when it is not a readable literal. */
  options: string | null | undefined;
}

/** Top-level comma-separated items of the bracketed text `list`. */
function topLevelItems(list: string): string[] {
  const items: string[] = [];
  let from = 1;
  while (from < list.length - 1) {
    const end = Math.min(expressionEnd(list, from), list.length - 1);
    if (list.slice(from, end).trim()) items.push(list.slice(from, end).trim());
    from = end + 1;
  }
  return items;
}

function optionsOf(args: string): string | null | undefined {
  const options = topLevelItems(args)[1];
  if (options === undefined) return null;
  if (!options.startsWith('{') || topLevelItems(options).some(item => item.startsWith('...'))) return undefined;
  return options;
}

function sstComponents(source: string): SstComponent[] {
  return [...source.matchAll(SST_COMPONENT)].map(match => ({
    kind: match[3] ?? match[1] + (match[2] ?? ''),
    line: lineOf(source, match.index),
    options: optionsOf(balanced(source, match.index, '(', ')')),
  }));
}

/** The text of `key`'s value among the top-level properties of object literal `object`, or null when absent. */
function valueOf(object: string | null | undefined, key: string): string | null {
  for (const item of object ? topLevelItems(object) : []) {
    const match = new RegExp(`^["']?${key}["']?\\s*(:|$)`).exec(item);
    if (match) return match[1] === ':' ? item.slice(match[0].length).trim() : item;
  }
  return null;
}

const hasNat = (component: SstComponent) => component.kind === 'Vpc' && valueOf(component.options, 'nat') !== null;
// `public` is SST's deprecated alias for `loadBalancer` (service.ts normalizeLoadBalancer).
const hasLoadBalancer = (component: SstComponent) =>
  component.kind === 'Service' &&
  (valueOf(component.options, 'loadBalancer') ?? valueOf(component.options, 'public')) !== null;
const transformOf = (component: SstComponent, key: string) =>
  valueOf(valueOf(component.options, 'transform'), key) ?? '';

function sstDefaultReason(component: SstComponent): string | null {
  const { kind, options } = component;
  if (kind === 'Cluster') return null;
  if (kind.endsWith('.v1')) return `sst.aws.${kind}: default SG is world-open and this guard does not read it`;
  if (kind === 'Alb') return 'sst.aws.Alb: default SG is world-open; add a transform and extend this guard';
  if (options === undefined) return `sst.aws.${kind}: options are not an object literal this guard can read`;
  if (kind === 'Task') {
    const isPublic = valueOf(options, 'public');
    return isPublic !== null && isPublic !== 'false'
      ? 'sst.aws.Task public: its SG admits every port from the world and has no transform hook'
      : null;
  }
  if (hasNat(component) && !/\brestrictNatIngressToVpc\s*\(/.test(transformOf(component, 'natSecurityGroup'))) {
    return 'sst.aws.Vpc nat without a natSecurityGroup transform calling restrictNatIngressToVpc';
  }
  if (hasLoadBalancer(component) && !/\.ingress\s*=/.test(transformOf(component, 'loadBalancerSecurityGroup'))) {
    return 'sst.aws.Service loadBalancer without a loadBalancerSecurityGroup transform setting ingress';
  }
  return null;
}

function sstDefaultHits(source: string, file: string): Hit[] {
  return sstComponents(source).flatMap(component => {
    const reason = sstDefaultReason(component);
    return reason ? [{ file, line: component.line, reason }] : [];
  });
}

function scanSource(raw: string, file: string): Hit[] {
  const source = stripComments(raw, { keepLines: true });
  return [...worldCidrHits(source, file), ...sstDefaultHits(source, file)].sort((a, b) => a.line - b.line);
}

const isCorpusFile = (rel: string) => /\.[cm]?[jt]s$/.test(rel) && !rel.split(path.sep).includes('__tests__');

function corpusFiles(): string[] {
  const infra = readdirSync(path.join(REPO_ROOT, 'infra'), { recursive: true, encoding: 'utf8' })
    .filter(isCorpusFile)
    .map(rel => path.join('infra', rel));
  return ['sst.config.ts', ...infra].sort();
}

describe('infra security groups admit no world-open all-ports ingress', () => {
  it('finds none in sst.config.ts or infra/, and sees the SST components it must check', () => {
    const files = corpusFiles();
    const sources = files.map(file => readFileSync(path.join(REPO_ROOT, file), 'utf8'));

    const hits = files.flatMap((file, i) => scanSource(sources[i], file));
    expect(hits.map(hit => `${hit.file}:${hit.line} ${hit.reason}`)).toEqual([]);

    const components = sources.flatMap(source => sstComponents(stripComments(source)));
    expect(components.filter(hasNat)).toHaveLength(1);
    expect(components.filter(hasLoadBalancer).length).toBeGreaterThanOrEqual(1);
  });
});

describe('scanSource', () => {
  const flagged = (source: string) => scanSource(source, 'fixture.ts').map(hit => hit.line);

  it.each([
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: 'all', fromPort: 0, toPort: 0, cidrBlocks: [\"0.0.0.0/0\"] }] })",
    ],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: '-1', fromPort: 0, toPort: 0, ipv6CidrBlocks: ['::/0'] }] })",
    ],
    ["new aws.ec2.SecurityGroup('S', { ingress: [{ fromPort: 443, toPort: 443, cidrBlocks: ['0.0.0.0/0'] }] })"],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: proto, fromPort: 443, toPort: 443, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: 'tcp', fromPort: low, toPort: 443, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
    [
      "new aws.ec2.SecurityGroupRule('R', { type: 'ingress', protocol: 'tcp', fromPort: 0, toPort: 65535, cidrBlocks: ['0.0.0.0/0'] })",
    ],
    ["new aws.vpc.SecurityGroupIngressRule('R', { securityGroupId: sg.id, cidrIpv4: '0.0.0.0/0', ipProtocol: '-1' })"],
    ["new aws.vpc.SecurityGroupIngressRule('R', { securityGroupId: sg.id, cidrIpv6: '::/0', ipProtocol: '-1' })"],
    [
      "const WORLD = '0.0.0.0/0';\nnew aws.ec2.SecurityGroup('S', { ingress: [{ protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlocks: [WORLD] }] })",
    ],
    ["const WORLD = ['::/0'];"],
    ["new sst.aws.Vpc('V', { nat: { type: 'ec2' } })"],
    ["new sst.aws.Vpc('V', { nat: { type: 'ec2' }, transform: { natSecurityGroup: args => { args.tags = {}; } } })"],
    ["new sst.aws.Service('S', { cluster, loadBalancer: { public: true } })"],
    [
      "new sst.aws.Service('S', { loadBalancer: { public: true }, transform: { loadBalancerSecurityGroup: a => { a.tags = {}; } } })",
    ],
    ["new sst.aws.Task('T', { cluster, public: true })"],
    ["cluster.addTask('T', { public: true })"],
    ["cluster.addService('S', { loadBalancer: { public: true } })"],
    ["new sst.aws.Service('S', { cluster, public: { ports: [{ listen: '80/http' }] } })"],
    ["new sst.aws.Alb('A', { vpc })"],
    ["new sst.aws.Vpc.v1('V', { az: 1 })"],
    ["new sst.aws.Cluster.v1('C', { vpc })"],
    ["new sst.aws.Vpc('V', vpcArgs)"],
    ["new sst.aws.Service('S', { ...serviceArgs, cluster })"],
    ["new sst.aws.Task('T', taskArgs)"],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: 'tcp', fromPort: 1, toPort: 65535, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
  ])('flags %s', source => {
    expect(flagged(source)).not.toEqual([]);
  });

  it.each([
    [
      "new aws.ec2.SecurityGroup('S', { egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
    [
      "new aws.ec2.SecurityGroupRule('R', { type: 'egress', protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] })",
    ],
    ["new aws.vpc.SecurityGroupEgressRule('R', { securityGroupId: sg.id, cidrIpv4: '0.0.0.0/0', ipProtocol: '-1' })"],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlocks: ['0.0.0.0/0'] }] })",
    ],
    [
      "new aws.ec2.SecurityGroup('S', { ingress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [vpcCidr] }] })",
    ],
    ["// SST's default group admits '0.0.0.0/0' on every port\nconst x = 1;"],
    ["/* ingress: [{ protocol: '-1', cidrBlocks: ['0.0.0.0/0'] }] */ const x = 1;"],
    ["new sst.aws.Vpc('V', { az: 1 })"],
    [
      "new sst.aws.Vpc('V', { nat: { type: 'ec2' }, transform: { natSecurityGroup: args => { restrictNatIngressToVpc(args, cidr); } } })",
    ],
    ["new sst.aws.Service('S', { cluster, image })"],
    [
      "new sst.aws.Service('S', { loadBalancer: { public: true }, transform: { loadBalancerSecurityGroup: a => { a.ingress = []; } } })",
    ],
    ["new sst.aws.Cluster('C', { vpc })"],
    ["new sst.aws.Cluster('C', { vpc, ...(preview ? { forceUpgrade: 'v2' } : {}) })"],
    ["new sst.aws.Task('T', { cluster })"],
    ["new sst.aws.Task('T', { cluster, public: false })"],
    ["cluster.addService('S', { image })"],
    ["new sst.aws.Service('S', { cluster, environment: { ...env }, transform: { loadBalancer: a => {} } })"],
  ])('passes %s', source => {
    expect(flagged(source)).toEqual([]);
  });

  it('reads loadBalancer only as a top-level Service option, not a transform key', () => {
    const components = sstComponents("new sst.aws.Service('S', { cluster, transform: { loadBalancer: a => {} } })");
    expect(components.filter(hasLoadBalancer)).toEqual([]);
  });

  it('reports the line of a world CIDR in a multiline ingress rule', () => {
    const source =
      "// note\nnew aws.ec2.SecurityGroup('S', {\n  ingress: [\n    {\n      protocol: '-1',\n      cidrBlocks: ['0.0.0.0/0'],\n    },\n  ],\n});";
    expect(flagged(source)).toEqual([6]);
  });

  it.each([
    ['sst.ts', true],
    [path.join('premium-generated', 'x.mts'), true],
    ['x.cjs', true],
    ['x.json', false],
    [path.join('__tests__', 'x.ts'), false],
  ])('treats infra/%s as corpus: %s', (rel, expected) => {
    expect(isCorpusFile(rel)).toBe(expected);
  });
});
