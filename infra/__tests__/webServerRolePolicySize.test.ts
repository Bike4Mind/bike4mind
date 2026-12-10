// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { balanced, soleMatch, stripComments } from './helpers/infraSource';

// IAM caps the sum of a role's inline policies at 10,240 bytes (whitespace excluded), and SST writes every
// `permissions` entry and every link's grant of the frontend server into one inline policy. Each resource ARN in
// it carries the stage name, so the same code is larger on a longer stage name: a preview at 10,190 bytes went to
// 10,425 under a 12-character overlay stage name and the role could not be created. After moving
// webServerOpsPermissions to a managed policy the inline policy measured about 7.2 KB on a preview and the managed
// one about 3.1 KB of its 6,144-character cap. These guards make growth on either side a deliberate decision.

// The entries SST may inline. A new grant goes into webServerOpsPermissions; adding one here means re-measuring the
// inline policy on a preview with a long stage name (aws iam get-role-policy on the frontendServer role).
const INLINE_PERMISSION_ENTRIES = [
  'mailBodyPutPermission',
  'bedrock:*',
  'events:PutEvents',
  'cloudwatch:PutMetricData',
  'sqs:ReceiveMessage',
  '...providerFederation.permissions',
  '...callableFunctionDataForWeb.permissions',
  '...previewSleepForWeb.permissions',
  '...statusOpsSignalsForWeb.permissions',
  '...callableFunctionSourceFetchForWeb.permissions',
  '...callableFunctionRuntimeForCallers.permissions',
  '...(runsScheduledJobs ? [] : statusProbeAccess.probeReads)',
];

// About 20 statements of ~160 bytes each leaves the managed policy near half of its cap.
const MAX_OPS_POLICY_STATEMENTS = 20;

// wafReadPermissions is spread into the managed policy; its statement count is read from infra/waf.ts.
const WAF_SPREAD = '...wafReadPermissions';

const source = stripComments(readFileSync(new URL('../web.ts', import.meta.url), 'utf8'));
const wafSource = stripComments(readFileSync(new URL('../waf.ts', import.meta.url), 'utf8'));

/** Top-level entries of an array literal, split on depth-0 commas (no brackets inside string literals here). */
function topLevelEntries(arrayLiteral: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of arrayLiteral.slice(1, -1)) {
    if ('([{'.includes(char)) depth++;
    if (')]}'.includes(char)) depth--;
    if (char === ',' && depth === 0) {
      entries.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) entries.push(current.trim());
  return entries;
}

/** A spread or call reads as its expression or callee; a statement object reads as its first action. */
function entryKey(entry: string): string {
  if (entry.startsWith('...')) return entry.replace(/\s+/g, ' ');
  if (entry.startsWith('{')) {
    const action = /actions:\s*\[\s*'([^']+)'/.exec(entry);
    if (!action) throw new Error(`Statement without a literal first action: ${entry}`);
    return action[1];
  }
  return entry.slice(0, entry.indexOf('('));
}

const nextjsBlock = () => {
  const anchor = soleMatch(source, /export const web = new sst\.aws\.Nextjs\(/g, 'frontend Nextjs component');
  return balanced(source, anchor.index, '(', ')');
};

describe('frontend server role policy size', () => {
  it('inlines only the pinned permission entries', () => {
    const block = nextjsBlock();
    const permissions = balanced(block, soleMatch(block, /\bpermissions:\s*\[/g, 'permissions array').index, '[', ']');

    expect(topLevelEntries(permissions).map(entryKey)).toEqual(INLINE_PERMISSION_ENTRIES);
  });

  it('keeps the ops grants out of the inline policy and attaches them as a managed policy', () => {
    const block = nextjsBlock();

    expect(block).not.toMatch(/webServerOpsPermissions/);
    expect(source).toMatch(
      /new aws\.iam\.Policy\('WebServerOpsPolicy',\s*\{\s*policy: aws\.iam\.getPolicyDocumentOutput\(\{ statements: webServerOpsPermissions \}\)\.json/
    );
    expect(source).toMatch(
      /new aws\.iam\.RolePolicyAttachment\('WebServerOpsPolicyAttachment',\s*\{\s*role: web\.nodes\.server\.nodes\.role\.name,\s*policyArn: webServerOpsPolicy\.arn/
    );
  });

  it('keeps the managed ops policy within its statement budget', () => {
    const declaration = soleMatch(source, /const webServerOpsPermissions = \[/g, 'webServerOpsPermissions');
    const entries = topLevelEntries(balanced(source, declaration.index, '[', ']'));
    const wafDeclaration = soleMatch(wafSource, /export const wafReadPermissions = \[/g, 'wafReadPermissions');
    const wafStatements = topLevelEntries(balanced(wafSource, wafDeclaration.index, '[', ']')).length;
    const spreads = entries.filter(entry => entry === WAF_SPREAD).length;

    expect(entries.length - spreads + spreads * wafStatements).toBeLessThanOrEqual(MAX_OPS_POLICY_STATEMENTS);
  });
});
