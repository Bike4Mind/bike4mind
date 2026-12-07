// SST's EC2 NAT security group (sst.aws.Vpc, nat.type 'ec2') admits all traffic from 0.0.0.0/0.
// The NAT only forwards for private subnets, so ingress narrows to the VPC's own CIDR; egress
// stays open for the forwarded traffic. The SST globals appear only in types, so infra/__tests__ can run it.
export function restrictNatIngressToVpc(args: aws.ec2.SecurityGroupArgs, vpcCidr: $util.Input<string>): void {
  args.ingress = [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [vpcCidr] }];
}
