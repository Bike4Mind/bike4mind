/**
 * @vitest-environment node
 *
 * Nothing in infra/ or sst.config.ts may look up or manage a security group named `default`: the
 * shared VPC's default group is emptied outside this stack, so tasks and Lambdas run on the
 * stage's own group. Text-matched, not executed: infra/ is an SST program and does not load
 * outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { infraCorpusFiles, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const GROUP_NAME_FILTER =
  /\bname["']?\s*:\s*(['"`])(group-name|groupName)\1\s*,\s*values["']?\s*:\s*\[[^\]]*(['"`])default\3/;
const FORBIDDEN: Array<[RegExp, string]> = [
  [GROUP_NAME_FILTER, 'looks up a security group by the name `default`'],
  [/\baws\.ec2\.(DefaultSecurityGroup|getSecurityGroup)\b/, 'uses the default security group API or a by-name lookup'],
  [/\bgetSecurityGroupsOutput\b[^;]*['"`]default['"`]/, 'filters security groups for `default`'],
];

describe('default security group', () => {
  it('is never looked up or managed by infra source', () => {
    const hits: string[] = [];
    for (const file of infraCorpusFiles()) {
      const source = stripComments(readFileSync(path.join(REPO_ROOT, file), 'utf8'), { keepLines: true });
      for (const [pattern, reason] of FORBIDDEN) {
        const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
        for (const match of source.matchAll(new RegExp(pattern.source, flags))) {
          hits.push(`${file}:${source.slice(0, match.index).split('\n').length} ${reason}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('catches the lookups it targets', () => {
    const lookup = `aws.ec2.getSecurityGroupsOutput({ filters: [{ name: 'group-name', values: ['default'] }] })`;
    expect(FORBIDDEN.some(([pattern]) => pattern.test(lookup))).toBe(true);
    expect(FORBIDDEN.some(([pattern]) => pattern.test('new aws.ec2.DefaultSecurityGroup("x", {})'))).toBe(true);
    expect(FORBIDDEN.some(([pattern]) => pattern.test(`{ name: 'group-name', values: [appName] }`))).toBe(false);
  });
});
