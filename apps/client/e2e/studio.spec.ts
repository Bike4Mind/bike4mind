import { stat } from 'fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { TIMEOUTS } from './constants';
import { getTestUsers } from './helpers/test-users';
import {
  AUDIO_USAGE_TRANSACTION_TYPE,
  MEDIA_USAGE_TRANSACTION_TYPE,
  STUDIO_MODALITIES,
  parseAudioEstimate,
  type AudioMode,
  type CheapestMediaModel,
  type MediaJobKind,
  type StudioPage,
} from './pages/StudioPage';

const parseCredits = (text: string | null): number => Number((text ?? '').replace(/[^0-9]/g, ''));

test.describe('Studio - navigation', () => {
  test('sidenav Studio entry opens Studio on the first usable tab', async ({ page, basePage, studioPage }) => {
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await studioPage.handleGearsDiscoveryModal();
    await basePage.dismissModals();

    // Studio is a direct row unless the user has enough rows to fold it into More (SidenavNav
    // MAX_NAV_ROWS), and it only appears once the model lists settle, so retry until either path works.
    const studioRow = page.getByTestId('sidenav-nav-studio');
    await expect(async () => {
      if (await studioRow.isVisible()) {
        await studioRow.click();
        return;
      }
      await page.getByTestId('sidenav-nav-more').click({ timeout: TIMEOUTS.POST_ACTION });
      try {
        await page.getByTestId('sidenav-more-studio').click({ timeout: TIMEOUTS.POST_ACTION });
      } catch (error) {
        await page.keyboard.press('Escape');
        throw error;
      }
    }).toPass({ timeout: TIMEOUTS.NAVIGATION });

    await expect(
      page,
      'Studio opens on the first usable modality; this assumes staging has a usable video model'
    ).toHaveURL(/\/studio\/video(?:[?#]|$)/, { timeout: TIMEOUTS.NAVIGATION });
    await studioPage.waitForModality('video');
    await expect(page).toHaveTitle(/Video Studio/);
  });

  test('each tab has its own URL and shows its gallery', async ({ page, studioPage }) => {
    await studioPage.goto('video');
    if ((await studioPage.layout()) === 'createV2') {
      // Create v2 renames two media and leads with Image when EnableStudioImage is on as well.
      const imageOpen = await page.getByTestId('studio-rail-image').isVisible();
      const legacyMedia = ['Video', 'Music', 'Voice', 'Sound FX'];
      await expect(studioPage.mediumRail().getByRole('link')).toHaveText(
        imageOpen ? ['Image', ...legacyMedia] : legacyMedia
      );
    } else {
      await expect(page.getByTestId('studio-tabs').getByRole('tab')).toHaveText([
        'Video',
        'Music',
        'Speech',
        'Sound effects',
      ]);
    }

    // Speech/sound effects may already be populated by the generation tests (fullyParallel), so
    // accept either the empty state or a populated gallery.
    for (const modality of STUDIO_MODALITIES) {
      await test.step(`switch to ${modality}`, async () => {
        await studioPage.tab(modality).click();
        await studioPage.waitForModality(modality);
        const gallery = `${modality}-gallery`;
        await expect(page.getByTestId(`${gallery}-empty`).or(page.getByTestId(gallery))).toBeVisible({
          timeout: TIMEOUTS.ACTION,
        });
        await expect(page.getByTestId(`${gallery}-error`)).toHaveCount(0);
      });
    }

    await test.step('browser back returns to the previous tab', async () => {
      await page.goBack();
      await studioPage.waitForModality('speech');
    });

    // A fresh load of the tab's URL, not page.reload(): a raw reload cold-boots on the shared refresh
    // cookie, which rotates it and revokes the session for the other tests (see e2e/README.md).
    await test.step('loading the tab URL directly opens that tab', async () => {
      await studioPage.goto('sound-effects');
    });
  });

  test('an unknown modality is a 404, not an empty page', async ({ page }) => {
    await page.goto('/studio/not-a-modality');
    await expect(page.getByTestId('notfound-page')).toBeVisible({ timeout: TIMEOUTS.ACTION });
    await expect(page.getByTestId('studio-tabs')).toHaveCount(0);
    await expect(page.getByTestId('studio-medium-rail')).toHaveCount(0);
  });
});

test.describe('Studio - video and music forms', () => {
  test('video form validates the prompt, mode and estimate without submitting', async ({ page, studioPage }) => {
    await studioPage.goto('video');
    const submit = page.getByTestId('video-form-submit-btn');
    const prompt = page.getByTestId('video-form-prompt-input');
    const estimate = page.getByTestId('video-form-estimate');

    await test.step('defaults: a model is picked, submit waits for a prompt', async () => {
      await expect(studioPage.modelName('video')).not.toHaveText('');
      await expect(page.getByTestId('video-form-payer-note')).toBeVisible();
      await expect(estimate).toHaveText(/(Estimated cost: )?[\d,]+ credits/);
      await expect(submit).toBeDisabled();
    });

    await test.step('whitespace is not a prompt; text enables submit', async () => {
      await prompt.fill('   ');
      await expect(submit).toBeDisabled();
      await prompt.fill('A paper boat drifting down a rainy street, close up');
      await expect(submit).toBeEnabled();
    });

    await test.step('image-to-video needs a picked image before it can submit', async step => {
      const imageMode = page.getByTestId('video-form-mode-image_to_video-btn');
      step.skip((await imageMode.count()) === 0, 'the default video model has no image-to-video mode');
      await imageMode.click();
      await expect(page.getByTestId('video-form-image-pick-btn')).toBeVisible();
      await expect(submit).toBeDisabled();
      await page.getByTestId('video-form-mode-text_to_video-btn').click();
      await expect(page.getByTestId('video-form-image-pick-btn')).toHaveCount(0);
      await expect(submit).toBeEnabled();
    });

    // The duration control is a slider for a range model and a segmented toggle for fixed values.
    await test.step('a longer duration raises the estimate', async step => {
      const slider = page.getByTestId('video-form-duration-slider');
      const toggle = page.getByTestId('video-form-duration-toggle');
      await expect(slider.or(toggle)).toBeVisible();
      let shortest: number;
      if ((await slider.count()) > 0) {
        await slider.focus();
        await slider.press('Home');
        shortest = parseCredits(await estimate.textContent());
        await slider.press('End');
      } else {
        // Legacy draws buttons; the Create v2 layout draws radios.
        const options = toggle.getByRole('button').or(toggle.getByRole('radio'));
        step.skip((await options.count()) < 2, 'the default video model has a single duration');
        await options.first().click();
        shortest = parseCredits(await estimate.textContent());
        await options.last().click();
      }
      await expect.poll(async () => parseCredits(await estimate.textContent())).toBeGreaterThan(shortest);
    });
  });

  test('music form validates the prompt and inserts lyric snippets without submitting', async ({
    page,
    studioPage,
  }) => {
    await studioPage.goto('music');
    const submit = page.getByTestId('music-form-submit-btn');

    await expect(studioPage.modelName('music')).not.toHaveText('');
    await expect(page.getByTestId('music-form-estimate')).toHaveText(/(Estimated cost: )?[\d,]+ credits/);
    await expect(page.getByTestId('music-form-payer-note')).toBeVisible();
    await expect(submit).toBeDisabled();

    await page.getByTestId('music-form-prompt-input').fill('Upbeat lo-fi beat for studying, soft piano');
    await expect(submit).toBeEnabled();

    await test.step('lyric snippet buttons insert section tags', async step => {
      // Snippets exist only for a model that takes user lyrics; otherwise the form shows a note or no lyrics.
      const verse = page.getByTestId('music-form-lyrics-verse-snippet-btn');
      const noLyrics = page.getByTestId('music-form-lyrics-note').or(page.getByTestId('music-form-instrumental-note'));
      await expect(verse.or(noLyrics)).toBeVisible();
      step.skip((await verse.count()) === 0, 'the default music model does not take user lyrics');
      const instrumental = page.getByTestId('music-form-instrumental-switch');
      if ((await instrumental.count()) > 0 && (await instrumental.isChecked())) await instrumental.click();
      await verse.click();
      await page.getByTestId('music-form-lyrics-chorus-snippet-btn').click();
      const lyrics = page.getByTestId('music-form-lyrics-input');
      await expect(lyrics).toHaveValue(/\[Verse\][\s\S]*\[Chorus\]/);
    });
  });
});

const studioAccessToken = (): string => getTestUsers().specUsers.studio.accessToken;

/**
 * Billing parity: the form's estimate is usdToCredits (ceil, floor 1) of the provider cost, and the
 * server settles usdToCreditsStochastic of the same cost (floor, plus 1 with the fractional chance).
 * So the charge is the estimate or one less, never more. Checked on the balance the user sees and on
 * the ledger row the endpoint writes.
 */
async function expectChargeMatchesEstimate(
  studioPage: StudioPage,
  mode: AudioMode,
  {
    balanceBefore,
    estimate,
    ledgerIdsBefore,
  }: { balanceBefore: number; estimate: number; ledgerIdsBefore: Set<string> }
) {
  const token = studioAccessToken();
  const type = AUDIO_USAGE_TRANSACTION_TYPE[mode];

  const newRows = async () =>
    (await studioPage.usageTransactions(token, type)).filter(row => !ledgerIdsBefore.has(String(row._id ?? row.id)));
  await expect
    .poll(async () => (await newRows()).length, {
      timeout: TIMEOUTS.ACTION,
      message: `no new ${type} ledger row after generating`,
    })
    .toBe(1);
  const rows = await newRows();
  expect(rows, `more than one new ${type} ledger row`).toHaveLength(1);
  const [row] = rows;

  const charged = await studioPage.creditBalance(token).then(after => balanceBefore - after);
  const context = `${mode}: charged ${charged} for an estimate of ${estimate}`;
  expect(charged, context).toBeLessThanOrEqual(estimate);
  expect(charged, context).toBeGreaterThanOrEqual(estimate - 1);
  // The ledger row is the charge itself (credits are negative on a deduction).
  expect(row.credits, `${context}; ledger row ${JSON.stringify(row)}`).toBe(-charged);
}

/** Balance, shown estimate and existing ledger rows, read right before Generate is clicked. */
async function billingSnapshot(studioPage: StudioPage, mode: AudioMode) {
  const token = studioAccessToken();
  const rows = await studioPage.usageTransactions(token, AUDIO_USAGE_TRANSACTION_TYPE[mode]);
  return {
    balanceBefore: await studioPage.creditBalance(token),
    estimate: parseAudioEstimate(await studioPage.audioEstimate(mode).textContent()),
    ledgerIdsBefore: new Set(rows.map(row => String(row._id ?? row.id))),
  };
}

const FULL_RENDER = process.env.E2E_STUDIO_FULL_RENDER === '1';
const FULL_RENDER_TAG = '@studio-full-render';
const FULL_RENDER_SKIP_REASON =
  'full renders run only with E2E_STUDIO_FULL_RENDER=1 (they take minutes and cost credits)';

// Real generations: cheap, short audio only. Each prompt carries a per-run marker so the card
// lookup never matches a clip from an earlier attempt.
test.describe('Studio - generated media', () => {
  // One at a time: both generations charge the same balance, and the parity check reads its drop.
  test.describe.configure({ mode: 'serial' });

  test('speech: generate a clip billed at its estimate, play it, reuse its settings, download it', async ({
    page,
    studioPage,
  }) => {
    test.setTimeout(TIMEOUTS.AUDIO_GENERATION + 3 * TIMEOUTS.TEST);
    // Long enough (about 300 characters) that the estimate is several credits, so the parity check is
    // not just the 1-credit minimum; still a fraction of a cent at provider prices.
    const prompt =
      `Studio check ${Date.now()}. ` +
      'This short clip confirms that speech generation works end to end. The text is read aloud once, saved ' +
      'to your files, listed in the gallery, and billed against the estimate shown before you pressed the ' +
      'generate button. Nothing else happens, and the clip can be deleted at any time.';

    await studioPage.goto('speech');

    await test.step('voice list and estimate render', async () => {
      await expect(page.getByTestId('audio-gen-provider-select')).toBeVisible();
      await expect(page.getByTestId('voice-sample-list')).toBeVisible({ timeout: TIMEOUTS.ACTION });
      await expect(studioPage.audioSubmit('speech')).toBeDisabled();
      await studioPage.audioTextInput('speech').fill(prompt);
      await expect(studioPage.audioEstimate('speech')).toHaveText(/~\d+ credits? estimated/);
    });

    await test.step('generate, and the charge matches the estimate', async () => {
      const snapshot = await billingSnapshot(studioPage, 'speech');
      expect(snapshot.estimate).toBeGreaterThan(0);
      const response = await studioPage.generateAudio('speech', prompt);
      expect(response.status(), `TTS answered ${response.status()}`).toBe(200);
      // The estimate prices the default provider; a fallback bills the vendor that did the work
      // (pages/api/ai/tts.ts), so name the swap instead of failing parity as a billing error.
      const fallbackFrom = response.headers()['x-b4m-tts-provider-fallback-from'];
      expect(
        fallbackFrom,
        `TTS fell back from ${fallbackFrom} to ${response.headers()['x-b4m-tts-provider']}`
      ).toBeUndefined();
      await expectChargeMatchesEstimate(studioPage, 'speech', snapshot);
    });

    const card = studioPage.audioCard(prompt);

    await test.step('the clip is saved and listed first in the gallery', async () => {
      await expect(card).toBeVisible({ timeout: TIMEOUTS.ACTION });
      const fileId = await card.getAttribute('data-file-id');
      expect(fileId, 'generated-audio-card has no data-file-id').toBeTruthy();
      await expect(page.getByTestId('generated-audio-card').first()).toHaveAttribute('data-file-id', fileId ?? '');
      await expect(card.getByTestId('generated-audio-card-settings')).not.toHaveText('');
    });

    await test.step('the media player loads playable audio', async () => {
      await studioPage.expectPlayableAudio(card);
    });

    await test.step('"Use these settings" puts the prompt back in the form', async () => {
      await studioPage.audioTextInput('speech').fill('');
      await card.getByTestId('generated-audio-card-reuse-btn').click();
      await expect(studioPage.audioTextInput('speech')).toHaveValue(prompt);
    });

    await test.step('download saves the clip', async () => {
      const downloadPromise = page.waitForEvent('download', { timeout: TIMEOUTS.ACTION });
      await card.getByTestId('media-player-download-btn').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toMatch(/\.(mp3|wav|ogg|opus|aac|flac|pcm)$/i);
      expect(await download.failure()).toBeNull();
      expect((await stat(await download.path())).size, 'downloaded clip is empty').toBeGreaterThan(0);
    });

    await test.step('the clip is still listed after a fresh load', async () => {
      await studioPage.goto('speech');
      await expect(card).toBeVisible({ timeout: TIMEOUTS.ACTION });
    });
  });

  test('sound effects: generate a clip billed at its estimate and play it from the gallery', async ({
    page,
    studioPage,
  }) => {
    test.setTimeout(TIMEOUTS.AUDIO_GENERATION + 2 * TIMEOUTS.TEST);
    const prompt = `A single soft door knock ${Date.now()}`;

    await studioPage.goto('sound-effects');
    await expect(page.getByTestId('audio-gen-duration-slider')).toBeVisible();
    await expect(studioPage.audioEstimate('sound-effects')).toHaveText(/~\d+ credits? estimated/);

    await test.step('generate, and the charge matches the estimate', async () => {
      await studioPage.audioTextInput('sound-effects').fill(prompt);
      const snapshot = await billingSnapshot(studioPage, 'sound-effects');
      expect(snapshot.estimate).toBeGreaterThan(0);
      const response = await studioPage.generateAudio('sound-effects', prompt);
      expect(response.status(), `sound effects answered ${response.status()}`).toBe(200);
      await expectChargeMatchesEstimate(studioPage, 'sound-effects', snapshot);
    });

    const card = studioPage.audioCard(prompt);
    await expect(card).toBeVisible({ timeout: TIMEOUTS.ACTION });
    await studioPage.expectPlayableAudio(card);

    await test.step('the clip is not listed under speech', async () => {
      await studioPage.tab('speech').click();
      await studioPage.waitForModality('speech');
      // Wait for the gallery query to settle (list or empty state); otherwise the count below could pass
      // before the list loads.
      await expect(page.getByTestId('speech-gallery').or(page.getByTestId('speech-gallery-empty'))).toBeVisible({
        timeout: TIMEOUTS.ACTION,
      });
      await expect(studioPage.audioCard(prompt)).toHaveCount(0);
    });
  });

  // Video and music are queued jobs: the POST holds the estimate, and the job's terminal handling settles the hold
  // (succeeded) or returns it whole (failed, cancelled). Kept inside this serial group because the checks read the
  // same balance as the audio generations above.
  test.describe('video and music jobs', () => {
    test('video: a queued job cancels from the gallery and its credit hold is returned', async ({
      page,
      studioPage,
    }) => {
      test.setTimeout(3 * TIMEOUTS.TEST);
      const model = await studioPage.cheapestVideoModel(studioAccessToken());
      test.skip(!model, 'no video model has a provider key on this stage (GET /api/v1/video-models is empty)');
      await submitAndCancel(page, studioPage, 'video', model as CheapestMediaModel);
    });

    test('music: a queued job cancels from the gallery and its credit hold is returned', async ({
      page,
      studioPage,
    }) => {
      // A lost cancel race renders the song, so allow for a full render.
      test.setTimeout(TIMEOUTS.MEDIA_JOB_RENDER + 2 * TIMEOUTS.TEST);
      const model = await studioPage.cheapestMusicModel(studioAccessToken());
      test.skip(!model, 'no music model has a provider key on this stage (GET /api/v1/music-models is empty)');
      await submitAndCancel(page, studioPage, 'music', model as CheapestMediaModel);
    });

    // Full renders take minutes and spend real provider money, so they run only when asked for (see e2e/README.md).
    test(
      'video: a full render succeeds, plays in the gallery and is billed at its estimate',
      { tag: FULL_RENDER_TAG },
      async ({ studioPage }) => {
        test.skip(!FULL_RENDER, FULL_RENDER_SKIP_REASON);
        test.setTimeout(TIMEOUTS.MEDIA_JOB_RENDER + 2 * TIMEOUTS.TEST);
        const model = await studioPage.cheapestVideoModel(studioAccessToken());
        test.skip(!model, 'no video model has a provider key on this stage (GET /api/v1/video-models is empty)');
        const card = await renderAndCheckBilling(studioPage, 'video', model as CheapestMediaModel);
        await studioPage.expectPlayableVideo(card);
      }
    );

    test(
      'music: a full render succeeds, plays in the gallery and is billed at its estimate',
      { tag: FULL_RENDER_TAG },
      async ({ studioPage }) => {
        test.skip(!FULL_RENDER, FULL_RENDER_SKIP_REASON);
        test.setTimeout(TIMEOUTS.MEDIA_JOB_RENDER + 2 * TIMEOUTS.TEST);
        const model = await studioPage.cheapestMusicModel(studioAccessToken());
        test.skip(!model, 'no music model has a provider key on this stage (GET /api/v1/music-models is empty)');
        const card = await renderAndCheckBilling(studioPage, 'music', model as CheapestMediaModel);
        const mediaPlayer = card.getByTestId('media-player-audio');
        if ((await mediaPlayer.count()) > 0) {
          await studioPage.expectPlayableAudio(card);
        } else {
          // A song stored outside Files plays from a bare <audio> on its signed URL (MusicJobCard).
          await expect(card.getByTestId('music-job-card-player')).toHaveAttribute('src', /^https?:\/\//);
        }
      }
    );
  });
});

/** Balance and the kind's existing ledger rows, read right before Generate is clicked. */
async function mediaBillingSnapshot(studioPage: StudioPage, kind: MediaJobKind) {
  const token = studioAccessToken();
  const rows = await studioPage.usageTransactions(token, MEDIA_USAGE_TRANSACTION_TYPE[kind]);
  return {
    balanceBefore: await studioPage.creditBalance(token),
    ledgerIdsBefore: new Set(rows.map(row => String(row._id ?? row.id))),
  };
}

async function newMediaLedgerRows(studioPage: StudioPage, kind: MediaJobKind, before: Set<string>) {
  const rows = await studioPage.usageTransactions(studioAccessToken(), MEDIA_USAGE_TRANSACTION_TYPE[kind]);
  return rows.filter(row => !before.has(String(row._id ?? row.id)));
}

/** Picks the cheapest model at its shortest length (and cheapest resolution) in the form. */
async function fillCheapestForm(studioPage: StudioPage, kind: MediaJobKind, model: CheapestMediaModel) {
  await studioPage.goto(kind);
  await studioPage.selectModel(kind, model);
  await studioPage.selectShortestDuration(kind, model.seconds);
  if (kind === 'video' && model.resolution) await studioPage.selectVideoResolution(model.resolution);
}

/**
 * Submits from the form, sees the job queued in the gallery, cancels it and checks it ends `cancelled` with the
 * hold back on the balance and no usage row.
 *
 * Video cancels from the card's Cancel button: the server takes a cancel in `pending` or `running` and cancels the
 * provider job best-effort. Music cancels only before its single blocking provider call starts (the provider bills
 * once it does), and on staging the worker starts it well under a second after the 202, too soon for a click.
 * So music cancels through the API right after the 202 and accepts either answer the server may give: 200 and a
 * cancelled, uncharged job; or 409 `not_cancellable`, when the card must offer no Cancel and the song is billed
 * within its hold like any finished one.
 */
async function submitAndCancel(page: Page, studioPage: StudioPage, kind: MediaJobKind, model: CheapestMediaModel) {
  const token = studioAccessToken();
  const prompt =
    kind === 'video'
      ? `Studio cancel check ${Date.now()}: a paper boat on a puddle, still camera`
      : `Studio cancel check ${Date.now()}: a short calm piano phrase`;
  await fillCheapestForm(studioPage, kind, model);
  const { balanceBefore, ledgerIdsBefore } = await mediaBillingSnapshot(studioPage, kind);

  const job = await studioPage.submitMediaJob(kind, prompt);
  const musicCancel = kind === 'music' ? studioPage.cancelMediaJob(token, kind, job.id) : null;
  const card = studioPage.jobCard(kind, job.id);
  const { reserved } = job.credits;

  await test.step('the job is queued in the gallery and its estimate is held', async () => {
    expect(['pending', 'running'], `the new job is already ${job.state}`).toContain(job.state);
    await expect(card).toBeVisible({ timeout: TIMEOUTS.ACTION });
    await expect(card.getByTestId(`${kind}-job-card-prompt`)).toHaveText(prompt);
    if (reserved !== null) expect(reserved).toBeGreaterThan(0);
  });

  if (musicCancel) {
    const response = await musicCancel;
    if (response.status() === 409) {
      const body = await response.text();
      expect(body, 'a refused cancel is not_cancellable').toContain('not_cancellable');
      test.info().annotations.push({
        type: 'cancel race',
        description: 'the worker started the music provider call before the cancel; checked the refusal and billing',
      });
      await test.step('a started song offers no Cancel and is billed within its hold', async () => {
        await expect(card.getByTestId('music-job-card-cancel-btn')).toHaveCount(0, { timeout: TIMEOUTS.ACTION });
        const finished = await studioPage.waitForTerminalJob(token, kind, job.id, TIMEOUTS.MEDIA_JOB_RENDER);
        expect(finished.state, `the music job ended ${finished.state}: ${JSON.stringify(finished.error)}`).toBe(
          'succeeded'
        );
        const charged = finished.credits.settled ?? 0;
        const context = `music: charged ${charged} for a hold of ${reserved}`;
        if (reserved !== null) {
          expect(charged, context).toBeLessThanOrEqual(reserved);
          expect(charged, context).toBeGreaterThanOrEqual(reserved - 1);
        }
        await expect
          .poll(() => studioPage.creditBalance(token), { timeout: TIMEOUTS.ACTION, message: context })
          .toBe(balanceBefore - charged);
        const rows = await newMediaLedgerRows(studioPage, kind, ledgerIdsBefore);
        expect(rows, `${context}; expected one new usage row`).toHaveLength(1);
        expect(rows[0].credits, context).toBe(-charged);
      });
      return;
    }
    expect(response.status(), `cancel answered ${response.status()}: ${await response.text()}`).toBe(200);
  } else {
    await test.step('cancel from the card', async () => {
      const cancelResponse = page.waitForResponse(
        r =>
          r.request().method() === 'POST' &&
          new URL(r.url()).pathname === `/api/v1/${kind}-generations/${job.id}/cancel`,
        { timeout: TIMEOUTS.ACTION }
      );
      await card.getByTestId(`${kind}-job-card-cancel-btn`).click({ timeout: TIMEOUTS.ACTION });
      const response = await cancelResponse;
      expect(response.status(), `cancel answered ${response.status()}: ${await response.text()}`).toBe(200);
    });
  }

  await test.step('the job ends cancelled, in the gallery and the API', async () => {
    await expect(card.getByTestId(`${kind}-job-card-status`)).toHaveText('Cancelled', { timeout: TIMEOUTS.ACTION });
    const finished = await studioPage.waitForTerminalJob(token, kind, job.id, TIMEOUTS.ACTION);
    expect(finished.state).toBe('cancelled');
    expect(finished.error?.code).toBe('cancelled');
    expect(finished.credits.settled ?? 0, 'a cancelled job was charged').toBe(0);
  });

  await test.step('the hold is returned and nothing is charged', async () => {
    await expect
      .poll(() => studioPage.creditBalance(token), { timeout: TIMEOUTS.ACTION, message: 'the hold was not returned' })
      .toBe(balanceBefore);
    expect(await newMediaLedgerRows(studioPage, kind, ledgerIdsBefore), 'a cancelled job wrote a usage row').toEqual(
      []
    );
  });
}

/**
 * Generates with the cheapest model at its shortest length, waits for `succeeded` and checks the settlement against
 * the estimate: the hold is the form's estimate (usdToCredits, rounded up) and the settlement draws
 * usdToCreditsStochastic of the same price, so the charge is the estimate or one less. Returns the job's card.
 */
async function renderAndCheckBilling(studioPage: StudioPage, kind: MediaJobKind, model: CheapestMediaModel) {
  const token = studioAccessToken();
  const prompt =
    kind === 'video'
      ? `Studio render check ${Date.now()}: a paper boat on a puddle, still camera`
      : `Studio render check ${Date.now()}: a short calm piano phrase, instrumental`;
  await fillCheapestForm(studioPage, kind, model);
  const estimate = await studioPage.formEstimate(kind);
  const { balanceBefore, ledgerIdsBefore } = await mediaBillingSnapshot(studioPage, kind);

  const job = await studioPage.submitMediaJob(kind, prompt);
  expect(job.credits.reserved, 'the hold is not the shown estimate').toBe(estimate);
  const card = studioPage.jobCard(kind, job.id);
  await expect(card).toBeVisible({ timeout: TIMEOUTS.ACTION });

  const finished = await studioPage.waitForTerminalJob(token, kind, job.id, TIMEOUTS.MEDIA_JOB_RENDER);
  expect(finished.state, `the ${kind} job ended ${finished.state}: ${JSON.stringify(finished.error)}`).toBe(
    'succeeded'
  );

  const charged = finished.credits.settled ?? 0;
  const context = `${kind} (${model.id}): charged ${charged} for an estimate of ${estimate}`;
  expect(charged, context).toBeLessThanOrEqual(estimate);
  expect(charged, context).toBeGreaterThanOrEqual(estimate - 1);
  await expect
    .poll(() => studioPage.creditBalance(token), { timeout: TIMEOUTS.ACTION, message: context })
    .toBe(balanceBefore - charged);
  const rows = await newMediaLedgerRows(studioPage, kind, ledgerIdsBefore);
  expect(rows, `${context}; expected one new usage row`).toHaveLength(1);
  expect(rows[0].credits, context).toBe(-charged);

  await expect(card.getByTestId(`${kind}-job-card-status`)).toHaveText('Ready', { timeout: TIMEOUTS.AUDIO_SRC });
  await expect(card.getByTestId(`${kind}-job-card-error`)).toHaveCount(0);
  return card;
}
