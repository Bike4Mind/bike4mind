import { expect, test } from './fixtures';
import {
  apiAssignInviterPackage,
  apiCreateInviterPackage,
  apiCreateTestUser,
  apiDeactivateGrantPackage,
  apiGetOtcCode,
  apiRevokeInviterAssignment,
} from './helpers/api';
import { watchMfaSetup } from './helpers/mfa';
import { getE2ETestId, getTestRunId, getTestUsers } from './helpers/test-users';

// Delegated invites: an admin assigns a package, the user sends an invite, the invitee registers by
// email code, and the user's list shows the invite as redeemed.
const apiUrl = () => process.env.API_URL || 'http://localhost:3000';

type SendResponse = { results: Array<{ email: string; outcome: string; code?: string }> };
type MineResponse = { data: Array<{ id: string; email: string; state: string }> };

test.describe('Delegated invites', () => {
  test('an assigned user invites by email and sees the invite redeemed', async ({
    basePage,
    signupPage,
    page,
    request,
  }) => {
    const e2eId = getE2ETestId();
    const idSuffix = e2eId ? `${e2eId}-${getTestRunId()}` : getTestRunId();
    const stamp = Date.now();
    const adminToken = getTestUsers().admin.accessToken;
    const inviteeEmail = `delinvitee${stamp}-${idSuffix}-e2e@test.com`;

    const inviter = await apiCreateTestUser(request, {
      username: `delinviter${stamp}-${idSuffix}`,
      email: `delinviter${stamp}-${idSuffix}-e2e@test.com`,
      name: 'E2E Delegated Inviter',
      password: `E2eDelegate${stamp}Pass!`,
      emailVerified: true,
      apiKeyTrustApproved: true,
    });
    const inviterId = (inviter.user.id || inviter.user._id) as string;
    const inviterAuth = { Authorization: `Bearer ${inviter.accessToken}` };

    const pkg = await apiCreateInviterPackage(request, adminToken, `Partner prospect ${stamp}-${idSuffix}`);
    let assignmentId: string | null = null;
    try {
      assignmentId = (await apiAssignInviterPackage(request, adminToken, inviterId, pkg.id)).id;

      const assignments = await request.get(`${apiUrl()}/api/reg-invites/delegated/assignments`, {
        headers: inviterAuth,
      });
      expect(assignments.ok()).toBe(true);
      expect(JSON.stringify(await assignments.json())).toContain(pkg.id);

      const sendRes = await request.post(`${apiUrl()}/api/reg-invites/delegated/send`, {
        headers: inviterAuth,
        data: { grantPackageId: pkg.id, emails: [inviteeEmail] },
      });
      expect(sendRes.ok()).toBe(true);
      const [sent] = ((await sendRes.json()) as SendResponse).results;
      expect(sent).toMatchObject({ email: inviteeEmail, outcome: 'sent' });
      expect(sent.code).toBeTruthy();

      const listOpen = await request.get(`${apiUrl()}/api/reg-invites/delegated/mine`, { headers: inviterAuth });
      const openRow = ((await listOpen.json()) as MineResponse).data.find(row => row.email === inviteeEmail);
      expect(openRow?.state).toBe('open');

      await basePage.clearAllStorage();
      await signupPage.goto();
      await signupPage.fillUsername(`delinvitee${stamp}-${idSuffix}`);
      await signupPage.fillEmail(inviteeEmail);
      await signupPage.fillInviteCode(sent.code as string);
      await signupPage.acceptPolicies();
      await signupPage.submit();
      await signupPage.expectOtcStep();
      await signupPage.fillOtc(await apiGetOtcCode(request, inviteeEmail));
      const verified = page.waitForResponse(
        r => r.url().includes('/api/otc/verify') && r.request().method() === 'POST'
      );
      const mfaSetup = watchMfaSetup(page);
      await signupPage.verify();
      const verifyRes = await verified;
      expect(verifyRes.ok()).toBe(true);
      await mfaSetup.enrollIfAsked((await verifyRes.json()) as { userId?: string; mfaSetupRequired?: boolean });
      await basePage.dismissModals();
      await expect(page).not.toHaveURL(/.*(login|register).*/);

      await expect
        .poll(async () => {
          const res = await request.get(`${apiUrl()}/api/reg-invites/delegated/mine`, { headers: inviterAuth });
          const rows = ((await res.json()) as MineResponse).data;
          return rows.find(row => row.email === inviteeEmail)?.state;
        })
        .toBe('redeemed');
    } finally {
      if (assignmentId) {
        await apiRevokeInviterAssignment(request, adminToken, assignmentId).catch(err => {
          console.warn(`Failed to revoke assignment ${assignmentId}:`, err);
        });
      }
      await apiDeactivateGrantPackage(request, adminToken, pkg.id).catch(err => {
        console.warn(`Failed to deactivate package ${pkg.id}:`, err);
      });
    }
  });
});
