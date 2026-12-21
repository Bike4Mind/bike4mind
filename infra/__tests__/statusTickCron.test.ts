/**
 * @vitest-environment node
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STATUS_PRODUCT_SECRET_PREFIX } from '../../packages/server-utils/src/status/productCredentials';

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(INFRA, file), 'utf8');
const SOURCE = read('statusPage.ts');
const ACCESS = read('statusSnapshotAccess.ts');
const PROBE_ACCESS = read('statusProbeAccess.ts');

describe('statusTick cron', () => {
  const guard = SOURCE.indexOf('if (statusTickDLQ) {');
  const block = SOURCE.slice(guard);

  it('creates the queue and the whole cron block only where scheduled jobs run', () => {
    expect(SOURCE).toMatch(
      /export const statusTickDLQ = runsScheduledJobs\s*\?\s*new sst\.aws\.Queue\('statusTickDLQ'/
    );
    expect(guard).toBeGreaterThan(-1);
    expect(SOURCE.slice(0, guard)).not.toContain('sst.aws.Cron');
    expect(block.match(/new sst\.aws\.Cron\(/g)).toHaveLength(1);
    expect(block.trimEnd().endsWith('}')).toBe(true);
    expect(block).toMatch(/deadLetter\.allowRules\(\[\$util\.output\(cron\)\]\);\n\}\s*$/);
  });

  it('runs the workers tick handler every minute in the VPC, once and without retries', () => {
    expect(block).toMatch(/schedule:\s*'rate\(1 minute\)'/);
    expect(block).toMatch(/handler:\s*'apps\/workers\/src\/cron\/statusTick\.handler'/);
    expect(block).toMatch(/vpc:\s*lambdaVpc/);
    expect(block).toMatch(/retries:\s*0/);
    expect(block).toMatch(/concurrency:\s*\{\s*reserved:\s*2\s*\}/);
    expect(block).toMatch(/memory:\s*'512 MB'/);
    expect(block).toMatch(/logging:\s*\{\s*retention:\s*'1 week'\s*\}/);
  });

  it('is enabled only by the deploy flag', () => {
    expect(block).toMatch(/enabled:\s*process\.env\.STATUS_PAGE_ENABLED === 'true'/);
  });

  it('times out before the next run starts', () => {
    const timeout = block.match(/timeout:\s*'(\d+) seconds'/);
    expect(timeout).not.toBeNull();
    expect(Number(timeout?.[1])).toBeLessThan(60);
  });

  it('dead-letters on both sides, drops a stale tick, and lets the rule deliver', () => {
    expect(block).toMatch(/createEventBusDeadLetter\('statusTickDLQ', statusTickDLQ\)/);
    expect(block).toMatch(
      /permissions:\s*\[\s*deadLetter\.sendPermission,\s*\.\.\.statusSnapshotAccess\.tick,\s*\.\.\.statusProbeAccess\.probeReads,\s*\.\.\.statusProbeAccess\.productTokenReads,?\s*\]/
    );
    expect(block).toMatch(
      /\.\.\.deadLetter\.functionTarget,\s*eventInvokeConfig:\s*\{\s*maximumEventAgeInSeconds:\s*60\s*\}/
    );
    expect(block).toMatch(/\.\.\.deadLetter\.ruleTarget\.target,\s*input:\s*undefined/);
    expect(block).toMatch(/deadLetter\.allowRules\(\[\$util\.output\(cron\)\]\)/);
  });

  it('gives the tick the app URL, the chat completion link and the status site env', () => {
    expect(block).toMatch(/link:\s*\[\.\.\.allSecrets,\s*chatCompletion\]/);
    expect(block).toMatch(/APP_URL:\s*appUrlForLambdaEnv\(\)/);
    expect(block).toMatch(/\.\.\.DEFAULT_LAMBDA_ENVIRONMENT/);
    expect(block).toMatch(/\.\.\.statusSnapshotAccess\.environment/);
    expect(block).toMatch(/\.\.\.statusProbeAccess\.environment/);
  });

  it('names the probe targets to the web function, and grants it the probe reads only where the tick is manual', () => {
    const web = read('web.ts');
    expect(web).toContain("import { statusProbeAccess } from './statusProbeAccess';");
    expect(web.split('...statusProbeAccess.environment,').length - 1).toBe(1);
    expect(web).toMatch(/import \{[^}]*\brunsScheduledJobs\b[^}]*\} from '\.\/constants';/);
    expect(web).not.toContain('statusProbeAccess.permissions');
    expect(web.split('statusProbeAccess.probeReads').length - 1).toBe(1);
    expect(web).toContain('...(runsScheduledJobs ? [] : statusProbeAccess.probeReads),');
    expect(web).not.toMatch(/\.\.\.statusProbeAccess\.probeReads/);
  });

  it('attaches the product token reads to the web server role as a managed policy, only where the tick is manual', () => {
    const web = read('web.ts');
    expect(web.split('statusProbeAccess.productTokenReads').length - 1).toBe(1);
    const guard = web.indexOf('if (web.nodes.server && !runsScheduledJobs) {');
    expect(guard).toBeGreaterThan(-1);
    const attach = web.slice(guard, web.indexOf('\n}\n', guard));
    expect(attach).toMatch(/getPolicyDocumentOutput\(\{ statements: statusProbeAccess\.productTokenReads \}\)\.json/);
    expect(attach).toMatch(
      /role:\s*web\.nodes\.server\.nodes\.role\.name,\s*policyArn:\s*statusProductTokenPolicy\.arn/
    );
  });

  it('grants the probes only reads, each scoped as narrowly as IAM allows', () => {
    const grants = PROBE_ACCESS.slice(PROBE_ACCESS.indexOf('export const statusProbeAccess'));
    expect(grants.match(/actions:/g)).toHaveLength(6);
    expect(PROBE_ACCESS).not.toMatch(/permissions:/);
    expect(grants).toMatch(/actions:\s*\['s3:ListBucket'\],\s*resources:\s*\[appFilesBucket\.arn\]/);
    expect(grants).toMatch(/variable:\s*'s3:prefix',\s*values:\s*\[FILES_PROBE_PREFIX\]/);
    expect(grants).toMatch(/actions:\s*\['sqs:GetQueueAttributes'\],\s*resources:\s*\[agentContinuationQueue\.arn\]/);
    expect(grants).toMatch(
      /actions:\s*\['cloudwatch:DescribeAlarms'\],\s*resources:\s*alarms\.map\(alarm => alarm\.arn\)/
    );
    expect(grants).toMatch(/actions:\s*\['bedrock:ListFoundationModels'\],\s*resources:\s*\['\*'\]/);
    expect(PROBE_ACCESS.split("'*'").length - 1).toBe(1);
    expect(PROBE_ACCESS).not.toMatch(/bedrock:(\*|Invoke)|s3:GetObject|s3:Put|s3:Delete|sqs:(Send|Receive|Delete)/);
  });

  it('scopes the product detail-token read to the fixed secret prefix, decrypted only via Secrets Manager', () => {
    expect(PROBE_ACCESS).toMatch(
      /actions:\s*\['secretsmanager:GetSecretValue'\],\s*resources:\s*\[\s*\$interpolate`arn:\$\{partition\}:secretsmanager:\$\{region\}:\$\{accountId\}:secret:\$\{STATUS_PRODUCT_SECRET_PREFIX\}\*`,?\s*\]/
    );
    expect(PROBE_ACCESS).toMatch(
      /actions:\s*\['kms:Decrypt'\],\s*resources:\s*\[\$interpolate`arn:\$\{partition\}:kms:\$\{region\}:\$\{accountId\}:key\/\*`\],\s*conditions:\s*\[\s*\{\s*test:\s*'StringEquals',\s*variable:\s*'kms:ViaService',\s*values:\s*\[\$interpolate`secretsmanager\.\$\{region\}\.amazonaws\.com`\]/
    );
    expect(PROBE_ACCESS).not.toMatch(/secretsmanager:(Put|Create|Delete|Update|List)|kms:(Encrypt|GenerateDataKey)/);
    expect(STATUS_PRODUCT_SECRET_PREFIX).toMatch(/^[a-z0-9-]+\/$/);
  });

  it('hands the tick the docs address and both site markers, empty when unset', () => {
    expect(block).toMatch(/DOCS_URL:\s*process\.env\.DOCS_URL \|\| ''/);
    expect(block).toMatch(/STATUS_WEBSITE_MARKER:\s*process\.env\.STATUS_WEBSITE_MARKER \|\| ''/);
    expect(block).toMatch(/STATUS_DOCS_MARKER:\s*process\.env\.STATUS_DOCS_MARKER \|\| ''/);
  });

  it('grants the tick metric publishing, snapshot writes and only break-glass reads', () => {
    const tick = ACCESS.slice(ACCESS.indexOf('tick: ['));
    expect(tick.match(/actions:/g)).toHaveLength(7);
    expect(tick).toMatch(/actions:\s*\['s3:PutObject', 's3:DeleteObject'\]/);
    expect(tick).toContain('/data/v1/*');
    expect(tick).toMatch(/actions:\s*\['cloudwatch:PutMetricData'\]/);
    expect(tick).toMatch(/resources:\s*\['\*'\]/);
    expect(tick).toMatch(/variable:\s*'cloudwatch:namespace',\s*values:\s*\[STATUS_PAGE_NAMESPACE\]/);
    expect(tick).toMatch(/effect: 'deny' as const,\s*actions:\s*\['s3:PutObject', 's3:DeleteObject'\]/);
    const reads = [...tick.matchAll(/actions:\s*\['s3:(?:Get|List)\w+'\],\s*resources:\s*\[([^\]]*)\]/g)];
    expect(reads).toHaveLength(3);
    for (const [, resources] of reads)
      expect(resources).toMatch(/breakglass\.json`|breakglass\/journal\/\*`|STATUS_PRIVATE_BUCKET\}`/);
  });

  it('loads the break-glass operator group from the cron module', () => {
    expect(read('cron.ts')).toContain("import './statusBreakGlassOperators';");
  });

  it('is loaded by the cron module and the admin DLQ logs policy, and registered with the DLQ surfaces', () => {
    expect(read('cron.ts')).toContain("import './statusPage';");
    expect(read('webDlqFunctionLogs.ts')).toContain("import './statusPage';");
    expect(read('dlqAlarms.ts')).toMatch(/label: 'status-tick'[\s\S]*queue: statusTickDLQ/);
    expect(read('web.ts')).toContain("...(statusTickDLQ && { 'status-tick': statusTickDLQ.url })");
  });
});

describe('integrationHealthCheck cron dead letter', () => {
  const cron = read('cron.ts');
  const at = cron.indexOf('const integrationHealthCheckCron');
  const block = cron.slice(at, cron.indexOf('// Present only when a package contributes', at));

  it('dead-letters on both sides and lets the rule deliver', () => {
    expect(block).toMatch(/integrationHealthCheckDeadLetter\.sendPermission/);
    expect(block).toMatch(/transform:\s*integrationHealthCheckDeadLetter\.functionTarget/);
    expect(block).toMatch(/\.\.\.integrationHealthCheckDeadLetter\.ruleTarget\.target,\s*input:\s*undefined/);
    expect(block).toMatch(
      /integrationHealthCheckDeadLetter\.allowRules\(\[\$util\.output\(integrationHealthCheckCron\)\]\)/
    );
  });

  it('is alarmed and listed like the other dead letters', () => {
    expect(read('dlqAlarms.ts')).toMatch(
      /label: 'integration-health-check'[\s\S]*integrationHealthCheckDeadLetter\.queue/
    );
    expect(read('web.ts')).toContain("'integration-health-check': integrationHealthCheckDeadLetter.queue.url");
  });
});
