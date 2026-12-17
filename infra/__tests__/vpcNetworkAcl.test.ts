/**
 * @vitest-environment node
 *
 * Every VPC created in infra/ or sst.config.ts must manage its default network ACL (AWS creates it
 * allowing all traffic in), and no network ACL there may allow every port from the whole internet: a
 * `0.0.0.0/0` / `::/0` ingress allow on protocol `-1` (or a value this cannot read) or the full port
 * range. Text-matched like worldOpenIngress.test.ts, which also catches a world CIDR bound to a variable.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { balanced, infraCorpusFiles, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface Hit {
  file: string;
  line: number;
  reason: string;
}

const VPC = /\bnew\s+(aws\.ec2\.Vpc|sst\.aws\.Vpc(?:\.v1)?)\s*\(/g;
const DEFAULT_ACL = /\bnew\s+aws\.ec2\.DefaultNetworkAcl\s*\(/g;
const ACL = /\bnew\s+aws\.ec2\.(DefaultNetworkAcl|NetworkAcl|NetworkAclRule)\s*\(/g;
const BINDING = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*$/;
const WORLD = /^(['"`])\s*(0\.0\.0\.0\/0|::\/0)\s*\1$/;
const LITERAL = /^(['"`])([^'"`]*)\1$/;

/** VPCs exempt from the managed-NACL rule, each with the gate it must stay behind; their ACLs are still scanned. */
const EXEMPT_VPCS: Record<string, RegExp> = {
  // Self-host only: provisioned when VPC_ID is unset, and the hosted environments set it (see infra/vpc.ts).
  [path.join('infra', 'vpc.ts')]: /\bvpcId\s*\?\s*undefined\s*:\s*new\s+sst\.aws\.Vpc\s*\(/g,
};

const lineOf = (source: string, index: number) => source.slice(0, index).split('\n').length;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The trimmed text of `key`'s value in the flat object literal `rule`, or undefined. */
const field = (rule: string, key: string) => new RegExp(`\\b${key}["']?\\s*:\\s*([^,}\\n]*)`).exec(rule)?.[1].trim();

function scanVpcs(source: string, file: string): Hit[] {
  if (EXEMPT_VPCS[file]) return [];
  const acls = [...source.matchAll(DEFAULT_ACL)].map(match => balanced(source, match.index, '(', ')'));
  return [...source.matchAll(VPC)].flatMap(match => {
    const line = lineOf(source, match.index);
    const name = BINDING.exec(source.slice(Math.max(0, match.index - 120), match.index))?.[1];
    if (!name) return [{ file, line, reason: `${match[1]} is not bound to a name this guard can follow` }];
    const ref = match[1] === 'aws.ec2.Vpc' ? `${name}.defaultNetworkAclId` : `${name}.nodes.vpc.defaultNetworkAclId`;
    const managed = acls.some(acl => new RegExp(`\\bdefaultNetworkAclId:\\s*${escapeRegExp(ref)}\\b`).test(acl));
    return managed ? [] : [{ file, line, reason: `${match[1]} ${name} has no DefaultNetworkAcl on ${ref}` }];
  });
}

/** The object literals of the array literal `list`, or null when it holds anything else (a spread, a name). */
function ruleObjects(list: string): string[] | null {
  const rules: string[] = [];
  let residue = '';
  for (let i = 1; i < list.length - 1; i++) {
    if (list[i] === '{') {
      const rule = balanced(list, i, '{', '}');
      rules.push(rule);
      i += rule.length - 1;
    } else residue += list[i];
  }
  return /^[\s,]*$/.test(residue) ? rules : null;
}

/** Why the ingress rule may allow every port from the world (or cannot be read), or null. */
function worldAllPortsReason(rule: string): string | null {
  const action = LITERAL.exec(field(rule, 'action') ?? field(rule, 'ruleAction') ?? '')?.[2];
  if (action === 'deny') return null;
  const cidr = [field(rule, 'cidrBlock'), field(rule, 'ipv6CidrBlock')].find(value => value && WORLD.test(value));
  if (!cidr) return null;
  const protocol = field(rule, 'protocol');
  const literal = protocol && (LITERAL.exec(protocol)?.[2] ?? (/^-?\d+$/.test(protocol) ? protocol : undefined));
  if (!literal) return `world ingress ${cidr} with unreadable protocol ${protocol ?? '(none)'}`;
  if (literal === '-1' || literal.toLowerCase() === 'all') return `world ingress ${cidr} on protocol '${literal}'`;
  const [from, to] = ['fromPort', 'toPort'].map(key => field(rule, key));
  if (!from || !to || !/^\d+$/.test(from) || !/^\d+$/.test(to)) {
    return `world ingress ${cidr} with unreadable ports ${from ?? '(none)'}-${to ?? '(none)'}`;
  }
  return Number(from) <= 1 && Number(to) >= 65535 ? `world ingress ${cidr} on ports ${from}-${to}` : null;
}

function scanAcls(source: string, file: string): Hit[] {
  return [...source.matchAll(ACL)].flatMap(match => {
    const line = lineOf(source, match.index);
    const args = balanced(source, match.index, '(', ')');
    let rules: string[];
    if (match[1] === 'NetworkAclRule') {
      const options = balanced(args, 0, '{', '}');
      if (/\begress["']?\s*:\s*true\b/.test(options)) return [];
      rules = [options];
    } else {
      const at = args.search(/\bingress["']?\s*:/);
      if (at === -1) return [];
      if (!/^\bingress["']?\s*:\s*\[/.test(args.slice(at))) {
        return [{ file, line, reason: `${match[1]} ingress is not an array literal this guard can read` }];
      }
      const read = ruleObjects(balanced(args, at, '[', ']'));
      if (!read) return [{ file, line, reason: `${match[1]} ingress holds an entry this guard cannot read` }];
      rules = read;
    }
    return rules.flatMap(rule => {
      const reason = worldAllPortsReason(rule);
      return reason ? [{ file, line, reason: `${match[1]}: ${reason}` }] : [];
    });
  });
}

function scanSource(raw: string, file: string): Hit[] {
  const source = stripComments(raw, { keepLines: true });
  return [...scanVpcs(source, file), ...scanAcls(source, file)].sort((a, b) => a.line - b.line);
}

describe('infra VPCs manage their default NACL and no NACL admits world all-ports ingress', () => {
  const files = infraCorpusFiles();
  const raws = files.map(file => readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  const sources = raws.map(raw => stripComments(raw));
  const count = (pattern: RegExp) => sources.reduce((sum, source) => sum + [...source.matchAll(pattern)].length, 0);

  it('finds none in sst.config.ts or infra/', () => {
    const hits = files.flatMap((file, i) => scanSource(raws[i], file));
    expect(hits.map(hit => `${hit.file}:${hit.line} ${hit.reason}`)).toEqual([]);
  });

  it('sees at least one VPC and one managed default NACL', () => {
    expect(count(/\bnew\s+aws\.ec2\.Vpc\s*\(/g)).toBeGreaterThanOrEqual(1);
    expect(count(DEFAULT_ACL)).toBeGreaterThanOrEqual(1);
  });

  it.each(Object.keys(EXEMPT_VPCS))('still finds exactly one sst.aws.Vpc in exempt %s, behind its gate', file => {
    const source = sources[files.indexOf(file)];
    expect(source, `${file} is no longer in the corpus; drop its exemption`).toBeDefined();
    expect([...source.matchAll(/\bnew\s+sst\.aws\.Vpc\s*\(/g)]).toHaveLength(1);
    const gated = [...source.matchAll(EXEMPT_VPCS[file])];
    expect(gated, `${file} no longer gates its VPC; drop its exemption`).toHaveLength(1);
  });
});

describe('scanSource (vpcNetworkAcl)', () => {
  const flagged = (source: string) => scanSource(source, 'fixture.ts').map(hit => hit.line);
  const allow = (rule: string) => `{ ruleNo: 100, action: 'allow', ${rule} }`;
  const acl = (ingress: string) => `new aws.ec2.NetworkAcl('A', { vpcId, ingress: ${ingress} })`;

  it.each([
    ["const vpc = new aws.ec2.Vpc('V', { cidrBlock: '10.0.0.0/16' });"],
    ["new aws.ec2.Vpc('V', { cidrBlock: '10.0.0.0/16' });"],
    ["const vpc = new sst.aws.Vpc('V', { az: 2 });"],
    ["const vpc = new sst.aws.Vpc.v1('V', { az: 2 });"],
    [
      "const vpc = new sst.aws.Vpc('V', {});\nnew aws.ec2.DefaultNetworkAcl('A', { defaultNetworkAclId: vpc.defaultNetworkAclId });",
    ],
    [acl(`[${allow("protocol: '-1', fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: 'all', fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: -1, fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: 'tcp', fromPort: 0, toPort: 65535, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: '6', fromPort: 1, toPort: 65535, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: '-1', fromPort: 0, toPort: 0, ipv6CidrBlock: '::/0'")}]`)],
    [acl(`[${allow("protocol: proto, fromPort: 443, toPort: 443, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl(`[${allow("protocol: 'tcp', fromPort: low, toPort: 443, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl('rules')],
    [acl('[...rules]')],
    [
      "new aws.ec2.NetworkAclRule('R', { networkAclId, ruleNumber: 100, egress: false, protocol: '-1', ruleAction: 'allow', cidrBlock: '0.0.0.0/0' })",
    ],
    [
      "new aws.ec2.NetworkAclRule('R', { networkAclId, ruleNumber: 100, protocol: 'all', ruleAction: 'allow', cidrBlock: '0.0.0.0/0' })",
    ],
  ])('flags %s', source => {
    expect(flagged(source)).not.toEqual([]);
  });

  it('flags a VPC whose bound default NACL belongs to another VPC, on that VPC only', () => {
    const source =
      "const vpc = new aws.ec2.Vpc('V', {});\nconst other = new aws.ec2.Vpc('O', {});\nnew aws.ec2.DefaultNetworkAcl('A', { defaultNetworkAclId: other.defaultNetworkAclId });";
    expect(flagged(source)).toEqual([1]);
  });

  it.each([
    [
      [
        "const vpc = new aws.ec2.Vpc('V', { cidrBlock: VPC_CIDR });",
        "new aws.ec2.DefaultNetworkAcl('A', {",
        '  defaultNetworkAclId: vpc.defaultNetworkAclId,',
        '  subnetIds: subnets.map(subnet => subnet.id),',
        `  ingress: [${allow("protocol: '-1', fromPort: 0, toPort: 0, cidrBlock: VPC_CIDR")}, ${allow("protocol: 'tcp', fromPort: 1024, toPort: 65535, cidrBlock: '0.0.0.0/0'")}],`,
        `  egress: [${allow("protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlock: '0.0.0.0/0'")}],`,
        '});',
      ].join('\n'),
    ],
    [
      "const vpc = new sst.aws.Vpc('V', {});\nnew aws.ec2.DefaultNetworkAcl('A', { defaultNetworkAclId: vpc.nodes.vpc.defaultNetworkAclId });",
    ],
    [acl(`[${allow("protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlock: '0.0.0.0/0'")}]`)],
    [acl('[]')],
    [
      "new aws.ec2.NetworkAcl('A', { vpcId, egress: [{ ruleNo: 100, action: 'allow', protocol: '-1', fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0' }] })",
    ],
    [acl("[{ ruleNo: 100, action: 'deny', protocol: '-1', fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0' }]")],
    [
      "new aws.ec2.NetworkAclRule('R', { networkAclId, ruleNumber: 100, egress: true, protocol: '-1', ruleAction: 'allow', cidrBlock: '0.0.0.0/0' })",
    ],
    ["// const vpc = new aws.ec2.Vpc('V', {});\nconst x = 1;"],
  ])('passes %s', source => {
    expect(flagged(source)).toEqual([]);
  });

  it('skips the VPC requirement for an exempt file but still scans its ACLs', () => {
    const file = Object.keys(EXEMPT_VPCS)[0];
    expect(scanSource("export const vpc = VPC_ID ? undefined : new sst.aws.Vpc('VPC', {});", file)).toEqual([]);
    expect(
      scanSource(acl(`[${allow("protocol: '-1', fromPort: 0, toPort: 0, cidrBlock: '0.0.0.0/0'")}]`), file)
    ).not.toEqual([]);
  });
});
