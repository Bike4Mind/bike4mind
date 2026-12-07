/**
 * Break-glass status CLI: posts an incident straight to the public snapshot bucket when the admin app
 * is down. The status tick reconciles each entry into StatusIncident through its private journal object.
 *
 *   pnpm --filter @bike4mind/scripts status:breakglass check [--profile p]
 *   pnpm --filter @bike4mind/scripts status:breakglass post --kind incident --status investigating \
 *     --impact major --component chat:major_outage --title "..." --body "..." [--started now] [--dry-run]
 *
 * Env: STATUS_SNAPSHOT_BUCKET, STATUS_PRIVATE_BUCKET, STATUS_SNAPSHOT_REGION. Credentials come from the
 * normal AWS chain and must be an IAM user's MFA session (operator permissions are MFA-gated), e.g. export the
 * result of `aws sts get-session-token --serial-number <mfa arn> --token-code <code>` as AWS_* variables.
 */
import { EXIT_FAILED } from './statusBreakglass/commands';
import { main } from './statusBreakglass/main';

main().then(
  code => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(EXIT_FAILED);
  }
);
