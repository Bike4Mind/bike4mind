/**
 * Permissions boundary for every IAM role this app creates.
 *
 * Off unless the deploy sets WORKLOAD_BOUNDARY_ENV to `true`: a deployer that does not run the account's
 * boundary policy (a self-hosted install, a fork) would otherwise fail every CreateRole. The policy itself
 * is created per account by the deployer's infrastructure; only its name is fixed here.
 */
export const WORKLOAD_BOUNDARY_ENV = 'B4M_WORKLOAD_BOUNDARY';
export const WORKLOAD_BOUNDARY_POLICY_NAME = 'bike4mind-sst-workload-boundary';

export const workloadBoundaryEnabled = (
  env: { B4M_WORKLOAD_BOUNDARY?: string } = { B4M_WORKLOAD_BOUNDARY: process.env.B4M_WORKLOAD_BOUNDARY }
): boolean => env.B4M_WORKLOAD_BOUNDARY === 'true';

export const workloadBoundaryArn = (partition: string, accountId: string): string =>
  `arn:${partition}:iam::${accountId}:policy/${WORKLOAD_BOUNDARY_POLICY_NAME}`;
