/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from './helpers/infraSource';
import { restrictNatIngressToVpc } from '../natSecurityGroup';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const VPC_CIDR = '10.20.0.0/16';

// Mirrors the args SST builds for the NAT security group before the transform runs.
function sstNatSecurityGroupArgs(): aws.ec2.SecurityGroupArgs {
  const egress = [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }];
  return {
    vpcId: 'vpc-example',
    ingress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }],
    egress,
    tags: { 'sst:is-nat-sg': 'true' },
  };
}

describe('restrictNatIngressToVpc', () => {
  it('replaces the world-open ingress with one all-protocol rule from the VPC CIDR', () => {
    const args = sstNatSecurityGroupArgs();
    restrictNatIngressToVpc(args, VPC_CIDR);
    expect(args.ingress).toEqual([{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [VPC_CIDR] }]);
  });

  it('leaves no internet-wide or IPv6 ingress source', () => {
    const args = sstNatSecurityGroupArgs();
    restrictNatIngressToVpc(args, VPC_CIDR);
    const serialized = JSON.stringify(args.ingress);
    expect(serialized).not.toContain('0.0.0.0/0');
    expect(serialized).not.toContain('::/0');
    expect(serialized).not.toContain('ipv6CidrBlocks');
  });

  it('leaves egress, vpcId and tags untouched', () => {
    const args = sstNatSecurityGroupArgs();
    const { egress, vpcId, tags } = args;
    restrictNatIngressToVpc(args, VPC_CIDR);
    expect(args.egress).toBe(egress);
    expect(args.egress).toEqual([{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }]);
    expect(args.vpcId).toBe(vpcId);
    expect(args.tags).toBe(tags);
  });

  it.each([
    ['undefined', undefined],
    ['empty', []],
  ])('sets the VPC-only rule when the incoming ingress is %s', (_label, ingress) => {
    const args: aws.ec2.SecurityGroupArgs = { ingress };
    restrictNatIngressToVpc(args, VPC_CIDR);
    expect(args.ingress).toEqual([{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [VPC_CIDR] }]);
  });

  it('passes a non-string CIDR (a Pulumi Output) through as-is', () => {
    const output = { apply: () => undefined } as unknown as $util.Output<string>;
    const args: aws.ec2.SecurityGroupArgs = {};
    restrictNatIngressToVpc(args, output);
    expect((args.ingress as Array<{ cidrBlocks: unknown[] }>)[0].cidrBlocks[0]).toBe(output);
  });
});

describe('infra/vpc.ts NAT security group wiring', () => {
  const source = stripComments(read('infra/vpc.ts'));

  it('restricts the NAT security group to the CIDR read from the VPC itself', () => {
    expect(source).toMatch(/import \{ restrictNatIngressToVpc \} from '\.\/natSecurityGroup';/);
    expect(source).toMatch(
      /transform:\s*\{\s*natSecurityGroup:\s*args\s*=>\s*\{\s*restrictNatIngressToVpc\(\s*args,\s*aws\.ec2\.getVpcOutput\(\{\s*id:\s*args\.vpcId\s*\}\)\.cidrBlock\s*\);?\s*\},?\s*\}/
    );
  });

  it('does not hardcode a CIDR', () => {
    expect(source).not.toMatch(/\d+\.\d+\.\d+\.\d+\/\d+/);
  });
});
