import { BLOCK_ALL_PUBLIC_ACCESS, encryptBucketAtRest, scopeCloudfrontRead } from './bucketSecurity';
import { statusSnapshotAccess } from './statusSnapshotAccess';
import { badgeEdgeResponse } from '../b4m-core/common/src/status/badgeEdge';
import { productUnfurlTarget } from '../b4m-core/common/src/status/productUnfurlEdge';

// Managed CloudFront policies. CachingOptimized drops the query string from the cache key, so a
// cache-busting query is still a hit; CORS-S3Origin forwards Origin so S3 answers preflights;
// SimpleCORS lets the app's own /status page and banner read the files cross-origin.
const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6';
const CORS_S3_ORIGIN = '88a5eaf4-2fd4-4709-b370-b4c650ea3fcf';
const SIMPLE_CORS = '60669652-455b-4ae9-85a4-c4c02393f86c';

// Must stay in sync with SNAPSHOT_KEY_PREFIX in packages/server-utils/src/status/publish/s3Publisher.ts.
export const STATUS_DATA_PATH = 'data/v1';
const DATA_ORIGIN_ID = 'statusData';

const {
  STATUS_PAGE_URL: siteUrl,
  STATUS_SNAPSHOT_BUCKET: snapshotBucket,
  STATUS_SNAPSHOT_REGION: snapshotRegion,
} = statusSnapshotAccess.environment;

function createStatusSite(url: string, bucket: string, region: string) {
  const dataAccess = new aws.cloudfront.OriginAccessControl('StatusSiteDataAccess', {
    name: `${$app.name}-${$app.stage}-status-data`,
    originAccessControlOriginType: 's3',
    signingBehavior: 'always',
    signingProtocol: 'sigv4',
  });

  // Badges are SVG: this pins each one (and each unfurl stub read by its data path) to an inert document, and
  // turns a badge past the hard-stale age into unknown. CloudFront picks the behavior by the viewer path, so a
  // stub served through the product page rewrite skips it and relies on its own CSP meta tag.
  const badgeEdge = new aws.cloudfront.Function('StatusSiteBadgeEdge', {
    name: `${$app.name}-${$app.stage}-status-badge`,
    runtime: 'cloudfront-js-2.0',
    publish: true,
    code: `const badgeEdgeResponse = ${badgeEdgeResponse.toString()};
function handler(event) { return badgeEdgeResponse(event, Date.now()); }`,
  });
  const dataBehavior = {
    targetOriginId: DATA_ORIGIN_ID,
    viewerProtocolPolicy: 'redirect-to-https',
    allowedMethods: ['GET', 'HEAD', 'OPTIONS'],
    cachedMethods: ['GET', 'HEAD'],
    compress: true,
    cachePolicyId: CACHING_OPTIMIZED,
    originRequestPolicyId: CORS_S3_ORIGIN,
    responseHeadersPolicyId: SIMPLE_CORS,
  };

  const dataDomain = `${bucket}.s3.${region}.amazonaws.com`;
  const siteHost = new URL(url).host;
  // Runs ahead of SST's routing in the site's viewer-request function (where `cf` is in scope): a chat
  // unfurler asking for a product page gets that product's published preview stub from the data bucket,
  // under the stub's own cache key, since the rewritten uri is what CloudFront caches by. It also runs ahead
  // of SST's raw *.cloudfront.net block, so it answers only on the site's own host.
  const unfurlInjection = `
const productUnfurlTarget = ${productUnfurlTarget.toString()};
const unfurlAgent = event.request.headers['user-agent'];
const unfurlHost = event.request.headers['host'];
const unfurlUri = productUnfurlTarget(event.request.uri, unfurlAgent ? unfurlAgent.value : '');
if (unfurlUri && unfurlHost && unfurlHost.value.toLowerCase() === '${siteHost}') {
  event.request.uri = unfurlUri;
  event.request.querystring = {};
  event.request.cookies = {};
  cf.updateRequestOrigin({
    domainName: '${dataDomain}',
    originAccessControlConfig: { enabled: true, signingBehavior: 'always', signingProtocol: 'sigv4', originType: 's3' },
  });
  return event.request;
}
`;

  const site = new sst.aws.StaticSite('StatusSite', {
    path: 'apps/status-site',
    build: { command: 'pnpm run build', output: 'dist' },
    dev: false,
    domain: siteHost,
    edge: { viewerRequest: { injection: unfurlInjection } },
    transform: {
      assets: { transform: { publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS, policy: scopeCloudfrontRead } },
      cdn: args => {
        args.origins = $output(args.origins).apply(origins => [
          ...origins,
          {
            originId: DATA_ORIGIN_ID,
            domainName: dataDomain,
            originAccessControlId: dataAccess.id,
            s3OriginConfig: { originAccessIdentity: '' },
          },
        ]);
        // No viewer-request function here: the site's routing function would rewrite these paths to index.html.
        // Ordered: the badge and unfurl behaviors must precede the general data behavior they narrow.
        args.orderedCacheBehaviors = [
          {
            ...dataBehavior,
            pathPattern: `/${STATUS_DATA_PATH}/ecosystem/badges/*`,
            functionAssociations: [{ eventType: 'viewer-response', functionArn: badgeEdge.arn }],
          },
          {
            ...dataBehavior,
            pathPattern: `/${STATUS_DATA_PATH}/ecosystem/unfurl/*`,
            functionAssociations: [{ eventType: 'viewer-response', functionArn: badgeEdge.arn }],
          },
          { ...dataBehavior, pathPattern: `/${STATUS_DATA_PATH}/*` },
        ];
      },
    },
  });

  const assets = site.nodes.assets;
  if (assets) encryptBucketAtRest('StatusSiteAssets', assets);

  const distributionArn = site.nodes.cdn!.nodes.distribution.apply(distribution => distribution.arn);
  const partition = aws.getPartitionOutput().partition;
  const onlyThisSite = [{ test: 'StringEquals', variable: 'AWS:SourceArn', values: [distributionArn] }];
  const cloudfront = [{ type: 'Service', identifiers: ['cloudfront.amazonaws.com'] }];
  // Read-only and limited to the data prefix. ListBucket makes a missing incident a 404 rather than a 403,
  // and the data behavior forwards only object paths under the prefix, so it cannot return a listing.
  new aws.s3.BucketPolicy('StatusSiteDataRead', {
    bucket,
    // The snapshot bucket can live outside the stack's own region.
    region,
    policy: aws.iam.getPolicyDocumentOutput({
      statements: [
        {
          actions: ['s3:GetObject'],
          principals: cloudfront,
          resources: [$interpolate`arn:${partition}:s3:::${bucket}/${STATUS_DATA_PATH}/*`],
          conditions: onlyThisSite,
        },
        {
          actions: ['s3:ListBucket'],
          principals: cloudfront,
          resources: [$interpolate`arn:${partition}:s3:::${bucket}`],
          conditions: onlyThisSite,
        },
      ],
    }).json,
  });

  return site;
}

/** The hosted status site, only where statusSnapshotAccess has validated a full status site setup. */
export const statusSite =
  siteUrl && snapshotBucket && snapshotRegion ? createStatusSite(siteUrl, snapshotBucket, snapshotRegion) : undefined;
