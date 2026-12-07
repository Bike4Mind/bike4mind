import { statusSnapshotAccess } from './statusSnapshotAccess';

// IAM policy variable, resolved per request to the caller's user name. Built by concatenation so it is never read as
// a template placeholder.
const AWS_USERNAME = '$' + '{aws:username}';

const MFA_PRESENT = { test: 'Bool', variable: 'aws:MultiFactorAuthPresent', values: ['true'] };
const MFA_ABSENT = { test: 'BoolIfExists', variable: 'aws:MultiFactorAuthPresent', values: ['false'] };

/**
 * Statements for operators of the break-glass CLI (packages/scripts/src/status-breakglass.ts): write the public
 * breakglass.json and their own journal prefix, read summary.json, and only with MFA. Empty without a status site.
 */
export function breakGlassOperatorStatements() {
  const { STATUS_SNAPSHOT_BUCKET: snapshot, STATUS_PRIVATE_BUCKET: privateBucket } = statusSnapshotAccess.environment;
  if (!snapshot || !privateBucket) return [];
  const partition = aws.getPartitionOutput().partition;
  // Key literals must stay in sync with BREAKGLASS_KEY, SUMMARY_KEY and JOURNAL_PREFIX in
  // packages/server-utils/src/status/breakglass/entryHash.ts.
  const breakglassJson = $interpolate`arn:${partition}:s3:::${snapshot}/data/v1/breakglass.json`;
  const summaryJson = $interpolate`arn:${partition}:s3:::${snapshot}/data/v1/summary.json`;
  const ownJournal = $interpolate`arn:${partition}:s3:::${privateBucket}/breakglass/journal/${AWS_USERNAME}/*`;
  const privateBucketArn = $interpolate`arn:${partition}:s3:::${privateBucket}`;
  const ownJournalPrefix = {
    test: 'StringLike',
    variable: 's3:prefix',
    values: [`breakglass/journal/${AWS_USERNAME}/*`],
  };

  return [
    { actions: ['s3:GetObject', 's3:PutObject'], resources: [breakglassJson], conditions: [MFA_PRESENT] },
    { actions: ['s3:GetObject'], resources: [summaryJson], conditions: [MFA_PRESENT] },
    { actions: ['s3:GetObject', 's3:PutObject'], resources: [ownJournal], conditions: [MFA_PRESENT] },
    { actions: ['s3:ListBucket'], resources: [privateBucketArn], conditions: [MFA_PRESENT, ownJournalPrefix] },
    {
      effect: 'Deny',
      actions: ['s3:GetObject', 's3:PutObject', 's3:ListBucket'],
      resources: [breakglassJson, summaryJson, ownJournal, privateBucketArn],
      conditions: [MFA_ABSENT],
    },
  ];
}

// Membership is managed outside this repo; the group only carries the policy.
const statements = breakGlassOperatorStatements();
if (statements.length > 0) {
  const group = new aws.iam.Group('StatusBreakGlassOperators', {
    name: `${$app.name}-${$app.stage}-status-breakglass-operators`,
  });
  new aws.iam.GroupPolicy('StatusBreakGlassOperatorsPolicy', {
    group: group.name,
    policy: aws.iam.getPolicyDocumentOutput({ statements }).json,
  });
}
