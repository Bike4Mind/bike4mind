// SST's EC2 NAT security group (sst.aws.Vpc, nat.type 'ec2') admits all traffic from 0.0.0.0/0.
// The NAT only forwards for private subnets, so ingress narrows to the VPC's own CIDR; egress
// stays open for the forwarded traffic. Pure so infra/__tests__ can exercise it without SST globals.
export function restrictNatIngressToVpc<C>(args: { ingress?: unknown }, vpcCidr: C): void {
  args.ingress = [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [vpcCidr] }];
}
