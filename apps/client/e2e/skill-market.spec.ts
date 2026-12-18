import type { Locator, Page, Response } from '@playwright/test';
import { test, expect } from './fixtures';
import { SKILL_MARKET_IMPORTER_KEY, SKILL_MARKET_OWNER_KEY, TIMEOUTS } from './constants';
import { getTestUsers, type TestUser } from './helpers/test-users';
import { apiAddTeamMember, apiDeleteAllSkills, apiDeleteGrantedTeam, apiGrantTeam } from './helpers/api';
import { apiMintUserApiKeySecret } from './helpers/api-keys';
import {
  apiDeleteListing,
  apiV1CreateSkill,
  skillMd,
  skillsApi,
  skillsApiJson,
  type V1Listing,
  type V1Skill,
  type V1SubmitResult,
  type V1Version,
} from './helpers/skill-market';
import { newWafRequestContext } from './helpers/waf-bypass';

/**
 * Skill Market: publish with files, the inline safety scan, review, import and versions, across one
 * granted team. The project user authors as a plain member, the team owner reviews as an org admin,
 * a second member imports, and the core platform admin rejects. Setup and checks go through the API;
 * the Market's own pages drive publish, browse, import and approve.
 *
 * The scan's tier (server/skillMarket/scanRules.ts) decides the path: a `scripts/` file is always a
 * medium `script_present` finding, so it is held as `pending` whatever the AI classifier says. A skill
 * with only a `references/` prose file has no deterministic finding and goes live when the classifier
 * is confident it does what it says.
 *
 * Serial: later tests act on the listings earlier ones publish.
 */
test.describe.configure({ mode: 'serial' });

const RUN = Date.now().toString().slice(-6);
const TEAM = `E2E Skill Market ${RUN}`;
const CLEAN = `e2e-market-clean-${RUN}`;
const SCRIPTED = `e2e-market-script-${RUN}`;
const REJECTED = `e2e-market-reject-${RUN}`;

const CLEAN_FILE = 'references/checklist.md';
const CLEAN_FILE_CONTENT = `# Meeting notes checklist\n\n- Date and attendees\n- Decisions\n- Action items with owners\n\nRun ${RUN}.\n`;
const SCRIPT_FILE = 'scripts/word-count.sh';
const scriptContent = (rev: string) =>
  `#!/bin/sh\n# Counts the words in the notes file passed as $1 (${rev}).\nwc -w "$1"\n`;

// The scan is inline but calls the AI classifier, so a publish or resubmit can take a while.
const SCAN_TIMEOUT = TIMEOUTS.ACTION * 3;

let teamId = '';
let author: TestUser;
let owner: TestUser;
let importer: TestUser;
let adminToken: string;
let authorWriteKey: string;
let ownerReviewKey: string;
let importerReadKey: string;
let importerWriteKey: string;

let cleanSkill: V1Skill;
let cleanListingId = '';
let scriptedSkill: V1Skill;
let scriptedListingId = '';
let scriptedV1: V1Version;
let rejectedListingId = '';

const listingPath = (id: string) => `/api/v1/skills/market/listings/${id}`;

const scriptedMd = (rev: string) =>
  skillMd(
    SCRIPTED,
    'Count the words in a meeting notes file with a small shell script',
    `Run scripts/word-count.sh on the notes file the user names and report the word count (${rev}). Run ${RUN}.`
  );

/** Matches the SPA review route for one version, the call the review page's buttons make. */
const isReviewCall = (versionId: string) => (r: Response) =>
  r.request().method() === 'POST' && r.url().includes(`/api/skills/market/versions/${versionId}/review`);

/** Ticks whichever acknowledgements the classifier's verdict made the approve button wait for. */
async function tickAcks(item: Locator) {
  for (const id of ['market-ack-high-risk', 'market-ack-mismatch']) {
    const box = item.getByTestId(id);
    if (await box.isVisible()) await box.check();
  }
}

async function gotoMarketListing(page: Page, listingId: string) {
  await page.goto(`/skills/market/${listingId}`);
  await expect(page.getByTestId('market-listing-page')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
}

test.describe('Skill Market - publish, scan, review, import, versions', () => {
  test.beforeAll(async ({ playwright }) => {
    const { admin, specUsers } = getTestUsers();
    adminToken = admin.accessToken;
    author = specUsers.skillMarket;
    owner = specUsers[SKILL_MARKET_OWNER_KEY];
    importer = specUsers[SKILL_MARKET_IMPORTER_KEY];
    if (!author || !owner || !importer)
      throw new Error('Missing Skill Market users - skill-market.setup.ts must run first');

    const ctx = await newWafRequestContext(playwright.request);
    try {
      teamId = await apiGrantTeam(ctx, adminToken, { name: TEAM, ownerEmail: owner.email, seats: 4 });
      await apiAddTeamMember(ctx, adminToken, teamId, author.userId);
      await apiAddTeamMember(ctx, adminToken, teamId, importer.userId);

      const mint = (user: TestUser, scope: string) =>
        apiMintUserApiKeySecret(ctx, user.accessToken, { name: `E2E market ${scope}`, scopes: [scope] });
      authorWriteKey = await mint(author, 'skills:write');
      ownerReviewKey = await mint(owner, 'skills:review');
      importerReadKey = await mint(importer, 'skills:read');
      importerWriteKey = await mint(importer, 'skills:write');
    } finally {
      await ctx.dispose();
    }
  });

  test.afterAll(async ({ playwright }) => {
    const ctx = await newWafRequestContext(playwright.request);
    try {
      for (const id of [cleanListingId, scriptedListingId, rejectedListingId].filter(Boolean)) {
        await apiDeleteListing(ctx, author.accessToken, id);
      }
      await Promise.allSettled([
        author ? apiDeleteAllSkills(ctx, author.accessToken, author.userId) : Promise.resolve(),
        importer ? apiDeleteAllSkills(ctx, importer.accessToken, importer.userId) : Promise.resolve(),
        teamId ? apiDeleteGrantedTeam(ctx, adminToken, teamId) : Promise.resolve(),
      ]);
    } finally {
      await ctx.dispose();
    }
  });

  test('publish a clean skill with a file: auto-approved and in the Market', async ({
    page,
    skillsPage,
    request,
    loginAsUser,
  }) => {
    test.slow();

    await test.step('create the skill with a references file over the API', async () => {
      cleanSkill = await apiV1CreateSkill(request, authorWriteKey, {
        skill_md: skillMd(
          CLEAN,
          'Turn rough meeting notes into a short summary with decisions and action items',
          `Read the meeting notes the user provides and rewrite them as a short summary: the decisions made, then each action item with its owner. Use references/checklist.md to check nothing is missing. Run ${RUN}.`
        ),
        files: { [CLEAN_FILE]: CLEAN_FILE_CONTENT },
      });
      expect(cleanSkill.file_count).toBe(1);
    });

    let published: {
      listing: { id: string; status: string };
      version: { id: string; reviewStatus: string; scanStatus: string };
    };
    await test.step('publish to the team from the skill page', async () => {
      await skillsPage.gotoDetail(cleanSkill.id);
      await page.getByTestId('skill-detail-publish').click();
      const dialog = page.getByTestId('market-publish-dialog');
      await expect(dialog).toBeVisible({ timeout: TIMEOUTS.MODAL });
      await dialog.getByTestId('market-publish-visibility-organization').check();
      await dialog.getByTestId('market-publish-org-select').click();
      // getByRole kept: Joy renders the options in a portal outside the select.
      await page.getByRole('option', { name: TEAM }).click();

      const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/api/skills/market/publish'), {
          timeout: SCAN_TIMEOUT,
        }),
        dialog.getByTestId('market-publish-submit-btn').click(),
      ]);
      expect(response.status(), await response.text()).toBe(201);
      published = await response.json();
      cleanListingId = published.listing.id;
    });

    await test.step('the scan passes it straight to live', async () => {
      expect(published.version.scanStatus).toBe('passed');
      expect.soft(published.version.reviewStatus, 'a clean scan needs no reviewer').toBe('auto_approved');
      if (published.version.reviewStatus === 'pending') {
        // The classifier was unsure: approve with the owner's key so the import and feed tests still run.
        await skillsApiJson(
          request,
          ownerReviewKey,
          'POST',
          `/api/v1/skills/market/versions/${published.version.id}/review`,
          200,
          { action: 'approve', ack_high_risk: true, ack_mismatch: true }
        );
      } else {
        expect(published.listing.status).toBe('approved');
      }
      await expect(page.getByTestId('market-scan-passed')).toBeVisible({ timeout: TIMEOUTS.VISIBLE });
      await expect(page.getByTestId('market-publish-view-btn')).toBeVisible();
    });

    await test.step('another team member finds it in the Market', async () => {
      await loginAsUser(importer);
      await page.goto('/skills/market');
      await expect(page.getByTestId('market-page')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      await page.getByTestId('market-search-input').fill(CLEAN);
      await expect(page.getByTestId(`market-card-${CLEAN}`)).toBeVisible({ timeout: TIMEOUTS.ACTION });
    });
  });

  test("import a listing into another user's skills, with its files", async ({ page, request, loginAsUser }) => {
    expect(cleanListingId, 'the clean listing was published').toBeTruthy();
    await loginAsUser(importer);

    await test.step('the listing shows its supporting file', async () => {
      await gotoMarketListing(page, cleanListingId);
      await expect(page.getByTestId('market-listing-name')).toContainText(CLEAN);
      await expect(page.getByTestId('market-supporting-file')).toContainText(CLEAN_FILE);
    });

    let imported: { skill: { id: string; name: string } };
    await test.step('import it', async () => {
      const [response] = await Promise.all([
        page.waitForResponse(
          r => r.request().method() === 'POST' && r.url().includes(`/api/skills/market/${cleanListingId}/import`),
          { timeout: TIMEOUTS.ACTION }
        ),
        page.getByTestId('market-import-btn').click(),
      ]);
      expect(response.status(), await response.text()).toBe(201);
      imported = await response.json();
      expect(imported.skill.name).toBe(CLEAN);
    });

    await test.step("the copy is the importer's own, files included", async () => {
      const copy = await skillsApiJson<V1Skill>(
        request,
        importerWriteKey,
        'GET',
        `/api/v1/skills/${imported.skill.id}`,
        200
      );
      expect(copy.id).not.toBe(cleanSkill.id);
      expect(copy.files).toEqual([{ path: CLEAN_FILE, content: CLEAN_FILE_CONTENT }]);

      const detail = await skillsApiJson<{ my_import: { skill_id?: string } | null }>(
        request,
        importerReadKey,
        'GET',
        listingPath(cleanListingId),
        200
      );
      expect(detail.my_import).not.toBeNull();
    });
  });

  test('a skill with a script waits for review; the submitter cannot review it; an org admin approves', async ({
    page,
    request,
    loginAsUser,
  }) => {
    test.slow();

    await test.step('publish it with a scripts file: held as pending', async () => {
      scriptedSkill = await apiV1CreateSkill(request, authorWriteKey, {
        skill_md: scriptedMd('v1'),
        files: { [SCRIPT_FILE]: scriptContent('v1') },
      });
      const result = await skillsApiJson<V1SubmitResult>(
        request,
        authorWriteKey,
        'POST',
        '/api/v1/skills/market/listings',
        201,
        { skill_id: scriptedSkill.id, visibility: 'organization', organization_id: teamId }
      );
      scriptedListingId = result.listing.id;
      scriptedV1 = result.version;
      expect(result.version.scan_status).toBe('passed');
      expect(result.version.review_status).toBe('pending');
      expect(result.version.scan_findings?.map(f => f.rule)).toContain('script_present');
      expect(result.version.snapshot.files.map(f => f.path)).toEqual([SCRIPT_FILE]);
      expect(result.listing).toMatchObject({ status: 'in_review', current_version: null, pending_version: 1 });
    });

    await test.step('not visible to the team until it is approved', async () => {
      const hidden = await skillsApi(request, importerReadKey, 'GET', listingPath(scriptedListingId));
      expect(hidden.status()).toBe(404);
    });

    await test.step('the submitter cannot review their own version', async () => {
      const own = await skillsApi(
        request,
        author.accessToken,
        'POST',
        `/api/skills/market/versions/${scriptedV1.id}/review`,
        {
          action: 'approve',
          ackHighRisk: true,
          ackMismatch: true,
        }
      );
      expect(own.status(), await own.text()).toBe(403);
    });

    await test.step("the team owner's skills:review key sees it in the queue", async () => {
      const queue = await skillsApiJson<{ data: Array<{ version: { id: string }; can_decide: boolean }> }>(
        request,
        ownerReviewKey,
        'GET',
        '/api/v1/skills/market/review-queue?limit=50',
        200
      );
      const item = queue.data.find(i => i.version.id === scriptedV1.id);
      expect(item, 'the pending version is in the org admin queue').toBeTruthy();
      expect(item!.can_decide).toBe(true);
    });

    await test.step('the team owner approves it on the review page', async () => {
      await loginAsUser(owner);
      await page.goto('/skills/market/review');
      await expect(page.getByTestId('market-review-page')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      const item = page.getByTestId(`market-review-item-${SCRIPTED}`);
      await expect(item).toBeVisible({ timeout: TIMEOUTS.ACTION });
      await expect(item.getByTestId('market-supporting-file')).toContainText(SCRIPT_FILE);
      await tickAcks(item);
      const [response] = await Promise.all([
        page.waitForResponse(isReviewCall(scriptedV1.id), { timeout: TIMEOUTS.ACTION }),
        item.getByTestId('market-approve-btn').click(),
      ]);
      expect(response.status(), await response.text()).toBe(200);
      await expect(item).toBeHidden({ timeout: TIMEOUTS.VISIBLE });
    });

    await test.step('now live for the team', async () => {
      const detail = await skillsApiJson<{ listing: V1Listing; version: V1Version }>(
        request,
        importerReadKey,
        'GET',
        listingPath(scriptedListingId),
        200
      );
      expect(detail.listing).toMatchObject({ status: 'approved', current_version: 1 });
      expect(detail.version.id).toBe(scriptedV1.id);
    });
  });

  test('reject: a rejected version does not go live', async ({ request }) => {
    const skill = await apiV1CreateSkill(request, authorWriteKey, {
      skill_md: skillMd(
        REJECTED,
        'Print the line count of a log file with a shell script',
        `Run scripts/line-count.sh on the log file the user names and report the count. Run ${RUN}.`
      ),
      files: { 'scripts/line-count.sh': `#!/bin/sh\n# Counts lines (${RUN}).\nwc -l "$1"\n` },
    });
    const result = await skillsApiJson<V1SubmitResult>(
      request,
      authorWriteKey,
      'POST',
      '/api/v1/skills/market/listings',
      201,
      {
        skill_id: skill.id,
        visibility: 'organization',
        organization_id: teamId,
      }
    );
    rejectedListingId = result.listing.id;
    expect(result.version.review_status).toBe('pending');

    const note = `E2E reject ${RUN}: explain why the script is needed`;
    await test.step('the platform admin rejects it with a note', async () => {
      const decided = await skillsApiJson<{ version: { reviewStatus: string; reviewNote: string } }>(
        request,
        adminToken,
        'POST',
        `/api/skills/market/versions/${result.version.id}/review`,
        200,
        { action: 'reject', note }
      );
      expect(decided.version).toMatchObject({ reviewStatus: 'rejected', reviewNote: note });
    });

    await test.step('nothing went live, and the author sees the note', async () => {
      const authorView = await skillsApiJson<{ listing: V1Listing; version: V1Version | null }>(
        request,
        authorWriteKey,
        'GET',
        listingPath(rejectedListingId),
        200
      );
      expect(authorView.listing.current_version).toBeNull();
      expect(authorView.listing.pending_version ?? null).toBeNull();
      expect(authorView.listing.status).not.toBe('approved');
      expect(authorView.version).toBeNull();

      const hidden = await skillsApi(request, importerReadKey, 'GET', listingPath(rejectedListingId));
      expect(hidden.status()).toBe(404);
      const imported = await skillsApi(
        request,
        importerWriteKey,
        'POST',
        `${listingPath(rejectedListingId)}/import`,
        {}
      );
      expect(imported.status()).toBe(404);

      const mine = await skillsApiJson<{ data: Array<V1Listing & { versions: V1Version[] }> }>(
        request,
        authorWriteKey,
        'GET',
        `/api/v1/skills/market/listings/mine?source_skill_id=${skill.id}`,
        200
      );
      expect(mine.data[0].versions[0]).toMatchObject({ version: 1, review_status: 'rejected', review_note: note });
    });
  });

  test('a second version: both listed, and the live one moves on approval', async ({ page, request }) => {
    test.slow();
    expect(scriptedListingId, 'the scripted listing was approved').toBeTruthy();

    let v2: V1Version;
    await test.step('edit the source skill and submit it as a new version', async () => {
      await skillsApiJson(request, authorWriteKey, 'PUT', `/api/v1/skills/${scriptedSkill.id}`, 200, {
        skill_md: scriptedMd('v2'),
        files: { [SCRIPT_FILE]: scriptContent('v2') },
      });
      const result = await skillsApiJson<V1SubmitResult>(
        request,
        authorWriteKey,
        'POST',
        `${listingPath(scriptedListingId)}/versions`,
        201,
        {}
      );
      v2 = result.version;
      expect(v2.version).toBe(2);
      expect(v2.review_status).toBe('pending');
      expect(result.listing).toMatchObject({ current_version: 1, pending_version: 2 });
    });

    await test.step('importers keep getting v1 meanwhile', async () => {
      const detail = await skillsApiJson<{ listing: V1Listing; version: V1Version }>(
        request,
        importerReadKey,
        'GET',
        listingPath(scriptedListingId),
        200
      );
      expect(detail.listing.current_version).toBe(1);
      expect(detail.version.snapshot.body).toContain('(v1)');
    });

    await test.step('My listings shows both versions', async () => {
      const mine = await skillsApiJson<{ data: Array<V1Listing & { versions: V1Version[] }> }>(
        request,
        authorWriteKey,
        'GET',
        `/api/v1/skills/market/listings/mine?source_skill_id=${scriptedSkill.id}`,
        200
      );
      expect(mine.data[0].versions.map(v => [v.version, v.review_status])).toEqual([
        [2, 'pending'],
        [1, 'approved'],
      ]);

      // The fixture page is the author's.
      await page.goto('/skills/market/mine');
      await expect(page.getByTestId('market-mine-page')).toBeVisible({ timeout: TIMEOUTS.NAVIGATION });
      const card = page.getByTestId(`market-mine-${SCRIPTED}`);
      await expect(card).toBeVisible({ timeout: TIMEOUTS.VISIBLE });
      await expect(card.getByTestId('market-mine-version-2')).toBeVisible();
      await expect(card.getByTestId('market-mine-version-1')).toBeVisible();
    });

    await test.step("the team owner's skills:review key approves v2, and it goes live", async () => {
      const decided = await skillsApiJson<{ version: V1Version }>(
        request,
        ownerReviewKey,
        'POST',
        `/api/v1/skills/market/versions/${v2.id}/review`,
        200,
        { action: 'approve', ack_high_risk: true, ack_mismatch: true }
      );
      expect(decided.version.review_status).toBe('approved');

      const detail = await skillsApiJson<{ listing: V1Listing; version: V1Version }>(
        request,
        importerReadKey,
        'GET',
        listingPath(scriptedListingId),
        200
      );
      expect(detail.listing.current_version).toBe(2);
      expect(detail.version.id).toBe(v2.id);
      expect(detail.version.snapshot.files).toEqual([{ path: SCRIPT_FILE, content: scriptContent('v2') }]);
    });
  });

  test("the team's Claude Code marketplace feed works with a skills:read key", async ({ request }) => {
    expect(scriptedListingId, 'the scripted listing is live').toBeTruthy();
    const feed = await skillsApiJson<{ plugins: Array<{ name: string; version: string; source: { url: string } }> }>(
      request,
      importerReadKey,
      'GET',
      `/api/v1/skills/market/claude-marketplace.json?orgId=${teamId}`,
      200
    );
    const plugin = feed.plugins.find(p =>
      p.source.url.includes(`/api/v1/skills/market/${scriptedListingId}/claude-plugin.zip`)
    );
    expect(plugin, `feed plugins: ${feed.plugins.map(p => p.name).join(', ')}`).toBeTruthy();
    expect(plugin!.version).toBe('2');
    expect(feed.plugins.some(p => p.source.url.includes(`/${cleanListingId}/`))).toBe(true);

    const url = new URL(plugin!.source.url);
    const zip = await skillsApi(request, importerReadKey, 'GET', `${url.pathname}${url.search}`);
    expect(zip.status()).toBe(200);
    expect(zip.headers()['content-type']).toContain('application/zip');
    const bytes = await zip.body();
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');
    // Stored entry names are plain text in a zip's headers.
    expect(bytes.toString('latin1')).toContain(SCRIPT_FILE);
  });
});
