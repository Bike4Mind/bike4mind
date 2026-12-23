// Tasks and VPC Lambdas of a stage on a shared VPC run on their own group. No ingress: callers add
// rules for their own ports.
export function createAppSecurityGroup(vpcId: string) {
  return new aws.ec2.SecurityGroup('AppSecurityGroup', {
    vpcId,
    description: 'App tasks and VPC Lambdas',
    egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }],
  });
}

// The shared VPC's `default` group stays attached beside the app group while rules managed outside
// this stack still reference it. The only sanctioned lookup of it:
// infra/__tests__/noDefaultSecurityGroup.test.ts rejects any other.
export function transitionalDefaultSecurityGroupIds(vpcId: string) {
  return aws.ec2.getSecurityGroupsOutput({
    filters: [
      { name: 'vpc-id', values: [vpcId] },
      { name: 'group-name', values: ['default'] },
    ],
  }).ids;
}
