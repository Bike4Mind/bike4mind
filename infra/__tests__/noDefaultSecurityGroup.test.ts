/**
 * @vitest-environment node
 *
 * Infra may look up the shared VPC's `default` security group in one place only,
 * transitionalDefaultSecurityGroupIds in infra/appSecurityGroup.ts, and attach it only beside the
 * stage's own group. Text-matched, not executed: infra/ is an SST program and does not load
 * outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { infraCorpusFiles, soleMatch, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SANCTIONED_FILE = 'infra/appSecurityGroup.ts';
const read = (rel: string) => stripComments(readFileSync(path.join(REPO_ROOT, rel), 'utf8'), { keepLines: true });

const GROUP_NAME_FILTER =
  /\bname["']?\s*:\s*(['"`])(group-name|groupName)\1\s*,\s*values["']?\s*:\s*\[[^\]]*(['"`])default\3/;
const FORBIDDEN: Array<[RegExp, string]> = [
  [GROUP_NAME_FILTER, 'looks up a security group by the name `default`'],
  [/\baws\.ec2\.(DefaultSecurityGroup|getSecurityGroup)\b/, 'uses the default security group API or a by-name lookup'],
  [/\bgetSecurityGroupsOutput\b[^;]*['"`]default['"`]/, 'filters security groups for `default`'],
];

describe('default security group', () => {
  const findHits = () => {
    const hits: string[] = [];
    for (const file of infraCorpusFiles()) {
      const source = read(file);
      for (const [pattern, reason] of FORBIDDEN) {
        const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
        for (const match of source.matchAll(new RegExp(pattern.source, flags))) {
          hits.push(`${file}:${source.slice(0, match.index).split('\n').length} ${reason}`);
        }
      }
    }
    return hits;
  };

  it('is looked up or managed nowhere but the sanctioned helper', () => {
    const hits = findHits();
    expect(hits.filter(hit => !hit.startsWith(`${SANCTIONED_FILE}:`))).toEqual([]);
    expect(hits.length).toBeGreaterThan(0);
  });

  it('is looked up exactly once in the sanctioned helper', () => {
    const source = read(SANCTIONED_FILE);
    soleMatch(source, /\bgetSecurityGroupsOutput\(/g, 'security group lookup');
    soleMatch(source, /export function transitionalDefaultSecurityGroupIds\(/g, 'default group helper');
  });

  it('attaches beside the app group on both the cluster and the VPC Lambdas', () => {
    const vpc = read('infra/vpc.ts');
    soleMatch(
      vpc,
      /const stageSecurityGroups = vpcId\s*\?\s*\$resolve\(\[appSecurityGroup!\.id, transitionalDefaultSecurityGroupIds\(vpcId\)\]\)/g,
      'stage security groups'
    );
    expect([...vpc.matchAll(/\bsecurityGroups:\s*([^,\n]+),/g)].map(([, value]) => value)).toEqual([
      'stageSecurityGroups!',
      'stageSecurityGroups!',
    ]);
  });

  it('catches the lookups it targets', () => {
    const lookup = `aws.ec2.getSecurityGroupsOutput({ filters: [{ name: 'group-name', values: ['default'] }] })`;
    expect(FORBIDDEN.some(([pattern]) => pattern.test(lookup))).toBe(true);
    expect(FORBIDDEN.some(([pattern]) => pattern.test('new aws.ec2.DefaultSecurityGroup("x", {})'))).toBe(true);
    expect(FORBIDDEN.some(([pattern]) => pattern.test(`{ name: 'group-name', values: [appName] }`))).toBe(false);
  });
});
