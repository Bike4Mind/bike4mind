// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

/**
 * Invariant: outbound and abuse-prone routes reject untrusted and moderated accounts.
 *
 * Gated methods start with `outboundActionGate()` (only a rate limiter may precede it); the agent helpers call
 * `assertOutboundActionAllowed` inline. Read from outside pages/ for the reason given in
 * aiRoutesGateModeratedUsers.test.ts.
 */
const ROUTES_DIR = path.join(__dirname, '..', '..', 'pages', 'api');

const MIDDLEWARE_GATED: Array<[route: string, method: 'post']> = [
  ['email/send.ts', 'post'],
  ['projects/[id]/invites.ts', 'post'],
  ['[type]/[id]/invites/index.ts', 'post'],
  ['reg-invites/refer.ts', 'post'],
  ['reg-invites/create.ts', 'post'],
  ['organizations/[id]/members/index.ts', 'post'],
  ['friends/index.ts', 'post'],
  ['tools/weather.ts', 'post'],
  ['tools/web-fetch.ts', 'post'],
  ['tools/web-search.ts', 'post'],
  ['v1/tools/weather.ts', 'post'],
  ['v1/tools/web-fetch.ts', 'post'],
  ['v1/tools/web-search.ts', 'post'],
  ['publish/artifact/upload-url.ts', 'post'],
  ['publish/artifact/finalize.ts', 'post'],
  ['publish/[publicId]/share-token.ts', 'post'],
  ['publish/[publicId]/revise.ts', 'post'],
  ['publish/[publicId]/restore.ts', 'post'],
  ['publish/[publicId]/make-official.ts', 'post'],
  ['publish/reply.ts', 'post'],
  ['publish/fabfile.ts', 'post'],
];

const INLINE_GATED = [
  'agents/[id]/generate-description.ts',
  'agents/[id]/generate-avatar.ts',
  'agents/[id]/generate-system-prompt.ts',
  'agents/[id]/enhance-field.ts',
  'agents/create-from-context.ts',
  'v1/agents/[id]/generate-description.ts',
  'v1/agents/[id]/generate-avatar.ts',
  'v1/agents/[id]/generate-system-prompt.ts',
  'v1/agents/[id]/enhance-field.ts',
  'v1/agents/from-context.ts',
  'v1/projects/[id]/invites.ts',
];

const source = (route: string) => readFileSync(path.join(ROUTES_DIR, route), 'utf8').replace(/^\s*\/\/[^\n]*/gm, '');

describe('outbound routes gate untrusted and moderated accounts', () => {
  it.each(MIDDLEWARE_GATED)('%s runs outboundActionGate() before the handler on .%s', (route, method) => {
    expect(source(route)).toMatch(
      new RegExp(`\\.${method}\\(\\s*(?:rateLimit\\([^)]*\\),\\s*)?outboundActionGate\\(\\)`)
    );
  });

  it.each(INLINE_GATED)('%s calls assertOutboundActionAllowed', route => {
    expect(source(route)).toMatch(/\bawait assertOutboundActionAllowed\(req\.user, req\)/);
  });

  // The PATCH gate lives in the shared service, so the legacy and v1 routes cannot drift apart.
  it('the shared publish PATCH service calls assertOutboundActionAllowed', () => {
    const service = readFileSync(path.join(__dirname, '..', 'services', 'publish', 'managePublishedPages.ts'), 'utf8');
    expect(service).toMatch(/await assertAllowed\(user, request\)/);
  });
});
