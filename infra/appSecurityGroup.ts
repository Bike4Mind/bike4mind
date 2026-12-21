// Tasks and VPC Lambdas of a stage on a shared VPC use their own group, never the VPC's `default`
// group, which is emptied outside this stack. No ingress: callers add rules for their own ports.
export function createAppSecurityGroup(vpcId: string) {
  return new aws.ec2.SecurityGroup('AppSecurityGroup', {
    vpcId,
    description: 'App tasks and VPC Lambdas',
    egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] }],
  });
}
