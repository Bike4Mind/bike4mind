import { premiumRoutes } from '@client/app/premium-generated/premiumRoutes.generated';

export const ISSUE_FILING_PAGE_PATH = '/admin/ext/issue-filing';

/** Whether an installed package registers the Issue filing page; the Scans view shows filing status only then. */
export const hasIssueFilingPage = (): boolean => premiumRoutes.some(route => route.path === ISSUE_FILING_PAGE_PATH);
