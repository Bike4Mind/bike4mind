// Disposable preview test target: a marker log group, new on every deploy, and a fixed-name table that waits on it.
const marker = new aws.cloudwatch.LogGroup(`PreviewProbeMarker${Date.now()}`, { retentionInDays: 1 });

export const previewProbeTable = new aws.dynamodb.Table(
  'PreviewProbeTable',
  {
    name: `${$app.name}-${$app.stage}-preview-probe`,
    billingMode: 'PAY_PER_REQUEST',
    hashKey: 'id',
    attributes: [{ name: 'id', type: 'S' }],
  },
  { dependsOn: [marker] }
);
