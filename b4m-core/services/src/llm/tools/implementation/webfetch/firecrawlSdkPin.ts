import type { Document } from '@mendable/firecrawl-js';
import type { FirecrawlScrapeResult } from './firecrawlApp';

type SdkStatusCode = NonNullable<Document['metadata']>['statusCode'];
type WrapperStatusCode = NonNullable<FirecrawlScrapeResult['metadata']>['statusCode'];

// Compile-time pin, never imported at runtime. The wrapper types `metadata.statusCode` locally so the
// published .d.ts never references firecrawl-js, and the SDK's metadata has an index signature, so a
// renamed or retyped property would still type-check there and web_fetch would silently stop seeing
// the target page's status. This fails the build instead.
type StatusCodeMatchesSdk = [SdkStatusCode] extends [WrapperStatusCode]
  ? [WrapperStatusCode] extends [SdkStatusCode]
    ? true
    : never
  : never;

export const firecrawlStatusCodePin: StatusCodeMatchesSdk = true;
