/**
 * @vitest-environment node
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(path.join(INFRA, 'statusSite.ts'), 'utf8');
const PUBLISHER = readFileSync(path.join(INFRA, '../packages/server-utils/src/status/publish/s3Publisher.ts'), 'utf8');

describe('status site infra', () => {
  it('exists only with a full, validated status site setup', () => {
    expect(SOURCE).toMatch(
      /siteUrl && snapshotBucket && snapshotRegion \? createStatusSite\(siteUrl, snapshotBucket, snapshotRegion\) : undefined/
    );
    expect(SOURCE).toContain('statusSnapshotAccess.environment');
  });

  it('serves the same data prefix the publisher writes', () => {
    expect(PUBLISHER).toContain("SNAPSHOT_KEY_PREFIX = 'data/v1/'");
    expect(SOURCE).toContain("STATUS_DATA_PATH = 'data/v1'");
  });

  it('grants CloudFront only reads, scoped to this distribution', () => {
    const actions = [...SOURCE.matchAll(/actions:\s*\[([^\]]*)\]/g)].map(match => match[1].trim());
    expect(actions).toEqual(["'s3:GetObject'", "'s3:ListBucket'"]);
    expect(SOURCE).toContain('/${STATUS_DATA_PATH}/*');
    expect(SOURCE.match(/conditions: onlyThisSite/g)).toHaveLength(2);
    expect(SOURCE).toMatch(/variable: 'AWS:SourceArn', values: \[distributionArn\]/);
    expect(SOURCE).not.toMatch(/s3:(Put|Delete)/);
  });

  it('secures the site assets bucket like every other bucket', () => {
    expect(SOURCE).toMatch(/publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS, policy: scopeCloudfrontRead/);
    expect(SOURCE).toMatch(/encryptBucketAtRest\('StatusSiteAssets', assets\)/);
  });

  it('runs the badge edge function on badge responses, ahead of the general data behavior', () => {
    const badges = SOURCE.indexOf('pathPattern: `/${STATUS_DATA_PATH}/ecosystem/badges/*`');
    const data = SOURCE.indexOf('pathPattern: `/${STATUS_DATA_PATH}/*`');
    expect(badges).toBeGreaterThan(-1);
    expect(data).toBeGreaterThan(badges);
    expect(SOURCE).toContain("functionAssociations: [{ eventType: 'viewer-response', functionArn: badgeEdge.arn }]");
    expect(SOURCE).toContain("runtime: 'cloudfront-js-2.0'");
    expect(SOURCE).toContain('badgeEdgeResponse.toString()');
    expect(SOURCE.match(/functionAssociations/g)).toHaveLength(2);
  });

  it('locks unfurl stubs down with the same function, ahead of the general data behavior', () => {
    const unfurl = SOURCE.indexOf('pathPattern: `/${STATUS_DATA_PATH}/ecosystem/unfurl/*`');
    expect(unfurl).toBeGreaterThan(-1);
    expect(SOURCE.indexOf('pathPattern: `/${STATUS_DATA_PATH}/*`')).toBeGreaterThan(unfurl);
  });

  it('sends chat unfurlers of a product page to its stub in the data bucket, signed, before SST routing', () => {
    expect(SOURCE).toContain('edge: { viewerRequest: { injection: unfurlInjection } }');
    expect(SOURCE).toContain('const productUnfurlTarget = ${productUnfurlTarget.toString()};');
    expect(SOURCE).toContain('cf.updateRequestOrigin({');
    expect(SOURCE).toContain("domainName: '${dataDomain}'");
    expect(SOURCE).toContain(
      "originAccessControlConfig: { enabled: true, signingBehavior: 'always', signingProtocol: 'sigv4', originType: 's3' }"
    );
    expect(SOURCE).toMatch(/event\.request\.uri = unfurlUri;[\s\S]*return event\.request;/);
  });

  it('rewrites only on the site host, so the raw cloudfront.net host still reaches SST block', () => {
    expect(SOURCE).toContain("if (unfurlUri && unfurlHost && unfurlHost.value.toLowerCase() === '${siteHost}') {");
    expect(SOURCE).toContain('domain: siteHost,');
  });

  it('caches data reads without the query string and allows only read methods', () => {
    expect(SOURCE).toContain('cachePolicyId: CACHING_OPTIMIZED');
    expect(SOURCE).toContain("const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6'");
    expect(SOURCE).toMatch(/allowedMethods: \['GET', 'HEAD', 'OPTIONS'\]/);
    expect(SOURCE).toMatch(/viewerProtocolPolicy: 'redirect-to-https'/);
  });
});
