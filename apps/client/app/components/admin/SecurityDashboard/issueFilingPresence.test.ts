import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ routes: [] as { path: string }[] }));
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: mocks.routes }));

import { hasIssueFilingPage, ISSUE_FILING_PAGE_PATH } from './issueFilingPresence';

describe('hasIssueFilingPage', () => {
  beforeEach(() => mocks.routes.splice(0, mocks.routes.length));

  it('is true when an installed package registers the Issue filing page', () => {
    mocks.routes.push({ path: '/meetings' }, { path: ISSUE_FILING_PAGE_PATH });
    expect(hasIssueFilingPage()).toBe(true);
  });

  it.each([[[]], [[{ path: '/admin/ext/other' }]], [[{ path: `${ISSUE_FILING_PAGE_PATH}/extra` }]]])(
    'is false for %j',
    routes => {
      mocks.routes.push(...routes);
      expect(hasIssueFilingPage()).toBe(false);
    }
  );
});
