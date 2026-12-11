import { expect, type Locator, type Response } from '@playwright/test';
import { TIMEOUTS } from '../constants';
import { BasePage } from './BasePage';
import { scopeWafBypass } from '../helpers/waf-bypass';

/** Must stay in sync with STUDIO_MODALITIES in app/components/Studio/studioModality.ts (tab order). */
export const STUDIO_MODALITIES = ['video', 'music', 'speech', 'sound-effects'] as const;
export type StudioModality = (typeof STUDIO_MODALITIES)[number];

export type AudioMode = 'speech' | 'sound-effects';

/** POST /api/ai/tts or /api/ai/sound-effects (useGenerateAudio.ts). */
const AUDIO_ENDPOINT: Record<AudioMode, RegExp> = {
  speech: /\/api\/ai\/tts(?:\?|$)/,
  'sound-effects': /\/api\/ai\/sound-effects(?:\?|$)/,
};

/** Ledger type each job settles with (services audioJobs/speechJobHandler.ts, soundEffectJobHandler.ts). */
export const AUDIO_USAGE_TRANSACTION_TYPE: Record<AudioMode, string> = {
  speech: 'text_to_speech_usage',
  'sound-effects': 'sound_effects_usage',
};

/** The number in an audio form's "~N credits estimated" line. */
export const parseAudioEstimate = (text: string | null): number => {
  const match = /~([\d,]+) credits? estimated/.exec(text ?? '');
  if (!match) throw new Error(`no credit estimate in "${text}"`);
  return Number(match[1].replace(/,/g, ''));
};

export type MediaJobKind = 'video' | 'music';

/** The fields of GET /api/v1/{video,music}-generations/{id} the specs read (b4m-core/common schemas). */
export type MediaJob = {
  id: string;
  state: 'pending' | 'running' | 'storing' | 'succeeded' | 'failed' | 'blocked' | 'cancelled';
  error: { code: string; message: string } | null;
  output: { availability: string; file_id: string | null } | null;
  credits: { reserved: number | null; settled: number | null };
};

export const TERMINAL_MEDIA_JOB_STATES: readonly MediaJob['state'][] = ['succeeded', 'failed', 'blocked', 'cancelled'];

/** Ledger type each kind settles with (services videoJobs/videoJobHandler.ts, musicJobs/musicJobHandler.ts). */
export const MEDIA_USAGE_TRANSACTION_TYPE: Record<MediaJobKind, string> = {
  video: 'video_generation_usage',
  music: 'music_generation_usage',
};

/** A usable model, from GET /api/v1/video-models or /music-models, reduced to what the specs pick by. */
export type CheapestMediaModel = {
  id: string;
  displayName: string;
  /** The shortest length the model takes, in seconds. */
  seconds: number;
  /** The cheapest resolution (video only). */
  resolution?: string;
  /** Credits for `seconds` at `resolution`, from the catalog price. */
  credits: number;
  /** The catalog's rough render time (music only). */
  renderSeconds?: number;
};

type VideoModelEntry = {
  id: string;
  display_name: string;
  modes: string[];
  duration: { kind: 'range'; min: number } | { kind: 'discrete'; values: number[] };
  resolutions: string[];
  credits_per_second: Record<string, number> | null;
};

type MusicModelEntry = {
  id: string;
  display_name: string;
  duration: { control: 'exact' | 'approximate'; min: number } | { control: 'fixed'; seconds: number };
  pricing: { unit: 'per_song' | 'per_second'; credits: number };
  typical_render_seconds: number;
};

const cheapestOf = (models: CheapestMediaModel[]): CheapestMediaModel | null =>
  models
    .filter(model => Number.isFinite(model.credits))
    .sort((a, b) => a.credits - b.credits || a.seconds - b.seconds)[0] ?? null;

/**
 * Page object for Studio (`/studio/$modality`): the tab strip or Create v2 medium rail, each modality's form, and the
 * gallery of the user's generations with its media player.
 *
 * Test ids come from STUDIO_MODALITY_DEFINITIONS (`<testId>-page`), CapabilityForm (`video-form-*`,
 * `music-form-*`), AudioStudioWorkspace (`speech-studio-*`, `sound-effects-studio-*`),
 * StudioGallery (`<gallery>-empty`, ...), GeneratedAudioCard and MediaPlayer.
 */
export class StudioPage extends BasePage {
  /** The page root for a modality, e.g. `video-studio-page`. */
  pageRoot(modality: StudioModality): Locator {
    return this.page.getByTestId(`${modality}-studio-page`);
  }

  /** The Create v2 medium rail; absent on the legacy page. */
  mediumRail(): Locator {
    return this.page.getByTestId('studio-medium-rail');
  }

  /**
   * A modality's entry in whichever layout is showing: the legacy tab strip (`studio-tab-*`) or the Create v2
   * medium rail (`studio-rail-*`). EnableStudioCreateV2 picks the layout for every user, so a stage can serve
   * either and the spec accepts both.
   */
  tab(modality: StudioModality): Locator {
    return this.page.getByTestId(`studio-tab-${modality}`).or(this.page.getByTestId(`studio-rail-${modality}`));
  }

  /** Which Studio layout this stage serves, once one of them has rendered. */
  async layout(): Promise<'legacy' | 'createV2'> {
    const tabs = this.page.getByTestId('studio-tabs');
    await expect(tabs.or(this.mediumRail())).toBeVisible({ timeout: TIMEOUTS.ACTION });
    return (await this.mediumRail().isVisible()) ? 'createV2' : 'legacy';
  }

  async goto(modality: StudioModality) {
    await this.page.goto(`/studio/${modality}`);
    await this.page.waitForLoadState('domcontentloaded');
    await this.handleGearsDiscoveryModal();
    await this.dismissModals();
    await this.waitForModality(modality);
  }

  /** Waits for the modality's page and for its form to pass the models/providers gate. */
  async waitForModality(modality: StudioModality) {
    await expect(this.page).toHaveURL(new RegExp(`/studio/${modality}(?:[?#]|$)`), { timeout: TIMEOUTS.NAVIGATION });
    await expect(this.pageRoot(modality)).toBeVisible({ timeout: TIMEOUTS.ACTION });
    if ((await this.layout()) === 'createV2') {
      await expect(this.tab(modality)).toHaveAttribute('aria-current', 'page');
    } else {
      await expect(this.tab(modality)).toHaveAttribute('aria-selected', 'true');
    }
    await expect(this.form(modality)).toBeVisible({ timeout: TIMEOUTS.ACTION });
  }

  /**
   * The picked model's name for a capability form: the legacy Select (`<kind>-form-model-select`) or the Create v2
   * model row (`<kind>-form-model-row-name`, StudioModelPicker).
   */
  modelName(kind: 'video' | 'music'): Locator {
    return this.page.getByTestId(`${kind}-form-model-select`).or(this.page.getByTestId(`${kind}-form-model-row-name`));
  }

  form(modality: StudioModality): Locator {
    if (modality === 'video' || modality === 'music') return this.page.getByTestId(`${modality}-form`);
    return this.page.getByTestId(`${modality}-studio-form`);
  }

  // ---------------------------------------------------------------------------
  // Audio (speech, sound effects)
  // ---------------------------------------------------------------------------

  audioTextInput(mode: AudioMode): Locator {
    return this.page.getByTestId(`${mode}-studio-text-input`).locator('textarea').first();
  }

  audioSubmit(mode: AudioMode): Locator {
    return this.page.getByTestId(`${mode}-studio-submit-btn`);
  }

  audioEstimate(mode: AudioMode): Locator {
    return this.page.getByTestId(`${mode}-studio-credit-estimate`);
  }

  /** The generated card whose prompt is exactly `prompt` (prompts carry a per-run marker). */
  audioCard(prompt: string): Locator {
    return this.page
      .getByTestId('generated-audio-card')
      .filter({ has: this.page.getByTestId('generated-audio-card-prompt').getByText(prompt, { exact: true }) });
  }

  /**
   * Types `prompt`, clicks Generate and waits for the endpoint to answer. Returns the response so a
   * failure reports the server's status rather than a missing gallery card.
   */
  async generateAudio(mode: AudioMode, prompt: string): Promise<Response> {
    await this.audioTextInput(mode).fill(prompt);
    await expect(this.audioSubmit(mode)).toBeEnabled();
    const responsePromise = this.page.waitForResponse(
      r => r.request().method() === 'POST' && AUDIO_ENDPOINT[mode].test(new URL(r.url()).pathname),
      { timeout: TIMEOUTS.AUDIO_GENERATION }
    );
    await this.audioSubmit(mode).click();
    return responsePromise;
  }

  /** The user's personal balance, from the endpoint the credits chip reads. */
  async creditBalance(accessToken: string): Promise<number> {
    const response = await scopeWafBypass(this.page.request).get('/api/credits/balance', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(response.ok(), `GET /api/credits/balance answered ${response.status()}`).toBe(true);
    const body = (await response.json()) as { currentCredits: number };
    return body.currentCredits;
  }

  /** The user's deductions of `type` from the last day, newest first, as the credits page lists them. */
  async usageTransactions(accessToken: string, type: string): Promise<Record<string, unknown>[]> {
    const response = await scopeWafBypass(this.page.request).get('/api/credits/transactions?days=1&type=deducted', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(response.ok(), `GET /api/credits/transactions answered ${response.status()}`).toBe(true);
    const rows = (await response.json()) as Record<string, unknown>[];
    return rows.filter(row => row.type === type);
  }

  /**
   * Waits for the card's audio element to load real media: MediaPlayer withholds `src` until the
   * file's moderation scan clears (up to 30 s), then the element must report a finite duration.
   */
  async expectPlayableAudio(card: Locator) {
    const audio = card.getByTestId('media-player-audio');
    await expect(audio).toBeVisible({ timeout: TIMEOUTS.ACTION });
    await expect(audio).toHaveAttribute('src', /^https?:\/\//, { timeout: TIMEOUTS.AUDIO_SRC });
    await expect(card.getByTestId('media-player-error')).toHaveCount(0);
    await expect
      .poll(
        () =>
          audio.evaluate(async (el: HTMLAudioElement, metadataTimeout: number) => {
            if (el.readyState < 1) {
              el.preload = 'metadata';
              el.load();
              await new Promise<void>(resolve => {
                const done = () => resolve();
                el.addEventListener('loadedmetadata', done, { once: true });
                el.addEventListener('error', done, { once: true });
                setTimeout(done, metadataTimeout);
              });
            }
            return Number.isFinite(el.duration) ? el.duration : 0;
          }, TIMEOUTS.AUDIO_METADATA),
        { timeout: TIMEOUTS.ACTION, message: 'generated audio never reported a duration' }
      )
      .toBeGreaterThan(0);
  }

  // ---------------------------------------------------------------------------
  // Queued jobs (video, music)
  // ---------------------------------------------------------------------------

  private async getJson<T>(accessToken: string, path: string): Promise<T> {
    const response = await scopeWafBypass(this.page.request).get(path, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(response.ok(), `GET ${path} answered ${response.status()}`).toBe(true);
    return (await response.json()) as T;
  }

  /**
   * The cheapest text-to-video model this user can run, at its shortest duration and cheapest resolution; null
   * when the stage has no video model with a provider key (the endpoint lists only those).
   */
  async cheapestVideoModel(accessToken: string): Promise<CheapestMediaModel | null> {
    const { models } = await this.getJson<{ models: VideoModelEntry[] }>(accessToken, '/api/v1/video-models');
    return cheapestOf(
      models
        .filter(model => model.modes.includes('text_to_video'))
        .map(model => {
          const seconds = model.duration.kind === 'range' ? model.duration.min : Math.min(...model.duration.values);
          const prices = model.resolutions
            .map(resolution => ({ resolution, perSecond: model.credits_per_second?.[resolution] }))
            .filter((price): price is { resolution: string; perSecond: number } => price.perSecond !== undefined)
            .sort((a, b) => a.perSecond - b.perSecond);
          const [price] = prices;
          return {
            id: model.id,
            displayName: model.display_name,
            seconds,
            resolution: price?.resolution,
            // A per-clip priced model has no per-second price; it is picked only after every priced one.
            credits: price ? price.perSecond * seconds : Number.MAX_SAFE_INTEGER,
          };
        })
    );
  }

  /** The cheapest music model this user can run, at its shortest length; null when none has a provider key. */
  async cheapestMusicModel(accessToken: string): Promise<CheapestMediaModel | null> {
    const { models } = await this.getJson<{ models: MusicModelEntry[] }>(accessToken, '/api/v1/music-models');
    return cheapestOf(
      models.map(model => {
        const seconds = model.duration.control === 'fixed' ? model.duration.seconds : model.duration.min;
        return {
          id: model.id,
          displayName: model.display_name,
          seconds,
          credits: model.pricing.unit === 'per_song' ? model.pricing.credits : model.pricing.credits * seconds,
          renderSeconds: model.typical_render_seconds,
        };
      })
    );
  }

  /**
   * Picks `model` in the form: the legacy model Select, or the Create v2 model row's drawer (which may list a
   * shortlist first, so it opens the full list when the model is not on it).
   */
  async selectModel(kind: MediaJobKind, model: Pick<CheapestMediaModel, 'id' | 'displayName'>) {
    const legacySelect = this.page.getByTestId(`${kind}-form-model-select`);
    if (await legacySelect.isVisible()) {
      await legacySelect.click();
      await this.page.getByRole('option', { name: model.displayName, exact: true }).click();
    } else {
      await this.page.getByTestId(`${kind}-form-model-change-btn`).click();
      const option = this.page.getByTestId(`${kind}-form-model-option-${model.id}`);
      const showAll = this.page.getByTestId(`${kind}-form-model-show-all-btn`);
      await expect(option.or(showAll).first()).toBeVisible();
      if (!(await option.isVisible())) await showAll.click();
      // Clicking the already-selected radio changes nothing, so the drawer stays open; close it instead.
      if ((await option.getAttribute('data-selected')) === 'true') {
        await this.page.getByTestId(`${kind}-form-model-panel-close-btn`).click();
      } else {
        await option.click();
      }
      await expect(this.page.getByTestId(`${kind}-form-model-panel`)).toBeHidden();
    }
    await expect(this.modelName(kind)).toHaveText(model.displayName);
  }

  /** Sets the form's duration control to `seconds`: a slider (moved to its minimum) or a segmented toggle. */
  async selectShortestDuration(kind: MediaJobKind, seconds: number) {
    const slider = this.page.getByTestId(`${kind}-form-duration-slider`);
    const button = this.page.getByTestId(`${kind}-form-duration-${seconds}-btn`);
    const note = this.page.getByTestId(`${kind}-form-duration-note`);
    await expect(slider.or(button).or(note).first()).toBeVisible();
    if (await slider.isVisible()) {
      await slider.focus();
      await slider.press('Home');
    } else if (await button.isVisible()) {
      await button.click();
    }
  }

  /** Sets the video resolution through its toggle (Create v2) or Select (legacy), when the form offers one. */
  async selectVideoResolution(resolution: string) {
    const button = this.page.getByTestId(`video-form-resolution-${resolution}-btn`);
    const select = this.page.getByTestId('video-form-resolution-select');
    if (await button.isVisible()) {
      await button.click();
    } else if (await select.isVisible()) {
      await select.click();
      await this.page.getByRole('option', { name: resolution, exact: true }).click();
    }
  }

  /** The form's "Estimated cost" number. */
  async formEstimate(kind: MediaJobKind): Promise<number> {
    const text = await this.page.getByTestId(`${kind}-form-estimate`).textContent();
    const match = /([\d,]+) credits/.exec(text ?? '');
    if (!match) throw new Error(`no credit estimate in "${text}"`);
    return Number(match[1].replace(/,/g, ''));
  }

  /**
   * Fills the prompt, clicks Generate and returns the created job from the form's own POST (202), so the spec
   * holds the job id without guessing which gallery card is new.
   */
  async submitMediaJob(kind: MediaJobKind, prompt: string): Promise<MediaJob> {
    await this.page.getByTestId(`${kind}-form-prompt-input`).fill(prompt);
    const submit = this.page.getByTestId(`${kind}-form-submit-btn`);
    await expect(submit).toBeEnabled();
    const path = `/api/v1/${kind}-generations`;
    const responsePromise = this.page.waitForResponse(
      r => r.request().method() === 'POST' && new URL(r.url()).pathname === path,
      { timeout: TIMEOUTS.ACTION }
    );
    await submit.click();
    const response = await responsePromise;
    expect(response.status(), `POST ${path} answered ${response.status()}: ${await response.text()}`).toBe(202);
    return (await response.json()) as MediaJob;
  }

  /** The gallery card of one job (VideoJobCard, MusicJobCard). */
  jobCard(kind: MediaJobKind, jobId: string): Locator {
    return this.page.locator(`[data-testid="${kind}-job-card"][data-job-id="${jobId}"]`);
  }

  /** POST /api/v1/{kind}-generations/{id}/cancel; the caller reads the status (409 `not_cancellable` is valid). */
  async cancelMediaJob(accessToken: string, kind: MediaJobKind, jobId: string) {
    return scopeWafBypass(this.page.request).post(`/api/v1/${kind}-generations/${jobId}/cancel`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }

  async mediaJob(accessToken: string, kind: MediaJobKind, jobId: string): Promise<MediaJob> {
    return this.getJson<MediaJob>(accessToken, `/api/v1/${kind}-generations/${jobId}`);
  }

  /** Polls the job until it reaches a terminal state and returns it. */
  async waitForTerminalJob(accessToken: string, kind: MediaJobKind, jobId: string, timeout: number) {
    let job: MediaJob | undefined;
    await expect
      .poll(
        async () => {
          job = await this.mediaJob(accessToken, kind, jobId);
          return TERMINAL_MEDIA_JOB_STATES.includes(job.state);
        },
        { timeout, intervals: [2_000, 5_000, 10_000], message: `${kind} job ${jobId} never finished` }
      )
      .toBe(true);
    return job as MediaJob;
  }

  /** Waits for the card's video element to load real media: a signed src and a finite duration. */
  async expectPlayableVideo(card: Locator) {
    const video = card.getByTestId('video-job-card-player');
    await expect(video).toBeVisible({ timeout: TIMEOUTS.AUDIO_SRC });
    await expect(video).toHaveAttribute('src', /^https?:\/\//);
    await expect
      .poll(
        () =>
          video.evaluate(async (el: HTMLVideoElement, metadataTimeout: number) => {
            if (el.readyState < 1) {
              el.load();
              await new Promise<void>(resolve => {
                const done = () => resolve();
                el.addEventListener('loadedmetadata', done, { once: true });
                el.addEventListener('error', done, { once: true });
                setTimeout(done, metadataTimeout);
              });
            }
            return Number.isFinite(el.duration) ? el.duration : 0;
          }, TIMEOUTS.AUDIO_METADATA),
        { timeout: TIMEOUTS.ACTION, message: 'generated video never reported a duration' }
      )
      .toBeGreaterThan(0);
  }
}
