import { expect, type Locator, type Response } from '@playwright/test';
import { TIMEOUTS } from '../constants';
import { BasePage } from './BasePage';
import { readArtifactDocumentText } from '../helpers/artifact-text';
import { scopeWafBypass } from '../helpers/waf-bypass';
import {
  describeStall,
  hasFirstAnswerText,
  isStreamComplete,
  parseCompletionResponse,
  StreamingTimeoutError,
  TurnTimer,
  type CompletionRecorder,
  type QuestProvenance,
  type StreamSnapshot,
} from '../ai-latency-budget';

/** Items of a message's More options menu (MessageContent.tsx) that ChatPage drives. */
type MessageMenuItem =
  | 'message-menu-edit'
  | 'message-menu-try-again'
  | 'message-menu-reprompt'
  | 'message-menu-delete';

export class ChatPage extends BasePage {
  readonly chatInput = this.page.getByTestId('lexical-chat-input-container');
  readonly sendButton = this.page.getByTestId('send-message-btn');
  readonly aiResponseRoot = this.page.getByTestId('ai-response-root-container');

  /**
   * One wrapper per AI message (MessageContent's root, `message-<id>`), holding both the reply
   * container and the footer that carries the credits chip. The `has` filter is what makes the
   * prefix match precise: `message-actions-menu-btn` and friends also start with `message-`.
   */
  private readonly aiMessage = this.page
    .locator('[data-testid^="message-"]')
    .filter({ has: this.page.getByTestId('ai-response-root-container') });

  /**
   * Text of the newest mounted reply, or '' when none is mounted.
   *
   * Reads the reply body (`ai-response-body`), falling back to the whole root container when no
   * body is mounted (syntax-highlight and image-only views). The body test id is what keeps
   * reasoning text and the banner/accessory rows around it out of the returned text: the root
   * wraps those too, and callers assert keywords against this string. The prompt-enhancement
   * banner is the exception - it renders inside the body, so an enhanced prompt's banner text is
   * included. Reading only `ai-response`, the id on the markdown <p> renderer, missed list-only
   * replies entirely and stalled the completion wait until its budget ran out.
   *
   * The count() guards are load-bearing: the config sets no `actionTimeout`, so a bare
   * `.innerText()` on an absent element auto-waits with NO timeout and blocks until the test
   * times out. count() never waits; the bounded innerText then covers Virtuoso unmounting the
   * reply between the two calls.
   */
  private async newestResponseText(): Promise<string> {
    if ((await this.aiResponseRoot.count()) === 0) return '';
    const root = this.aiResponseRoot.last();
    const body = root.getByTestId('ai-response-body');
    const target = (await body.count()) > 0 ? body.first() : root;
    return target.innerText({ timeout: TIMEOUTS.ELEMENT_STATE }).catch(() => '');
  }

  /** Text of the newest reply's markdown answer, or '' before its first answer token. Same count() guards as above. */
  private async newestAnswerText(): Promise<string> {
    if ((await this.aiResponseRoot.count()) === 0) return '';
    const answer = this.aiResponseRoot.last().getByTestId('ai-response-markdown');
    if ((await answer.count()) === 0) return '';
    return answer
      .first()
      .innerText({ timeout: TIMEOUTS.ELEMENT_STATE })
      .catch(() => '');
  }

  /**
   * Feeds `recorder` every `POST /api/ai/llm` this page answers until the returned function is
   * awaited, which also waits for bodies still being read. Scoped to this page, so other cells
   * cannot reach it. Capture never throws: an unreadable body is just not recorded.
   */
  private captureCompletions(recorder?: CompletionRecorder): () => Promise<void> {
    if (!recorder) return async () => undefined;
    const pending: Promise<void>[] = [];
    const onResponse = (response: Response) => {
      const request = response.request();
      if (request.method() !== 'POST' || !new URL(response.url()).pathname.endsWith('/api/ai/llm')) return;
      const receivedAt = new Date().toISOString();
      pending.push(
        response
          .json()
          .catch(() => null)
          .then(body =>
            recorder.record(
              parseCompletionResponse(body, response.headers(), receivedAt),
              request.headers()['authorization']
            )
          )
          .catch(() => undefined)
      );
    };
    this.page.on('response', onResponse);
    return async () => {
      this.page.off('response', onResponse);
      // Bounded: this runs inside the timed window's tail and must not stall a row.
      await Promise.race([Promise.allSettled(pending), new Promise(resolve => setTimeout(resolve, 2_000))]);
    };
  }

  /**
   * Reads the quest's fallback with the bearer the page itself sent. Never throws: any failure
   * yields 'unknown', since correlation must not fail a latency cell. A timeout of 0 or less skips
   * the read.
   */
  async readQuestProvenance(recorder: CompletionRecorder, timeoutMs = 10_000): Promise<QuestProvenance> {
    const unknown: QuestProvenance = { fallback: 'unknown' };
    const refs = recorder.snapshot();
    const authorization = recorder.authorization();
    if (refs.length !== 1 || !authorization || timeoutMs <= 0) return unknown;
    try {
      const response = await scopeWafBypass(this.page.request).get(
        `/api/quests/${encodeURIComponent(refs[0].questId)}`,
        {
          headers: { Authorization: authorization },
          timeout: timeoutMs,
        }
      );
      if (!response.ok()) return unknown;
      const body = (await response.json()) as { type?: string; fallbackInfo?: Record<string, unknown> | null };
      // The poll body drops fallbackInfo on an errored quest, so absence there does not mean none.
      if (body.type === 'error') return unknown;
      return { fallback: body.fallbackInfo ?? null };
    } catch {
      return unknown;
    }
  }

  async sendMessage(text: string) {
    await this.typeAndWaitForSendReady(text);
    await this.page.keyboard.press('Enter');
  }

  /**
   * Type text into the chat input and wait for the send button to become enabled.
   * The enabled send button is the readiness signal - it stays disabled until the
   * editor (and its underlying connection) is ready to submit. If it doesn't enable,
   * reload the page and retry.
   */
  private async typeAndWaitForSendReady(text: string) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // Bound the click: with no suite-level actionTimeout an unbounded click would hang on
        // the actionability/stability check (background refetch re-rendering the input) instead
        // of throwing, starving this retry loop. Keeping it inside the try also lets a real
        // click failure fall through to the reload-and-retry path.
        await this.chatInput.click({ timeout: TIMEOUTS.ELEMENT_STATE });
        await this.page.keyboard.insertText(text);
        await expect(this.sendButton).toBeEnabled({ timeout: TIMEOUTS.NAVIGATION });
        return;
      } catch {
        if (attempt === 3) throw new Error('Send button did not become enabled after retries');
        // Reload and retry - the editor may not have been ready yet
        await this.page.reload({ waitUntil: 'domcontentloaded' });
      }
    }
  }

  /**
   * `timer`, when given, is marked at Enter and at the first answer text (see TurnTimer for how
   * the resend below is timed).
   */
  async sendMessageAndWaitForResponse(
    text: string,
    timeout: number = TIMEOUTS.AI_RESPONSE,
    timer?: TurnTimer,
    recorder?: CompletionRecorder
  ) {
    // One listener around the whole resend loop, so a resend's second completion is recorded too.
    const stopCapture = this.captureCompletions(recorder);
    try {
      return await this.sendAndWait(text, timeout, timer);
    } finally {
      await stopCapture();
    }
  }

  private async sendAndWait(text: string, timeout: number, timer?: TurnTimer) {
    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Never anchor on a pre-send index. ChatHistory renders the reply list through
      // react-virtuoso, so only the replies near the viewport stay mounted (3 at 1280x720):
      // a new reply evicts the oldest instead of growing the count, and
      // `.nth(countBeforeSend)` waits forever on an index that can never mount. Anchor on
      // `.last()` (as waitForImageResponse does, for a different reason) and use the newest
      // reply's pre-send text as the baseline that proves what we read back is new.
      await this.typeAndWaitForSendReady(text);
      // Captured after typing, immediately before Enter: from here until the stop button shows,
      // the text-only completion path is live, so a prior reply that gains chrome while the turn
      // is still being prepared must already be in the baseline.
      const previousResponse = await this.newestResponseText();
      const previousAnswerText = await this.newestAnswerText();
      await this.page.keyboard.press('Enter');
      timer?.markSent();

      // Waits for the first container to mount in a fresh chat; in a resumed chat the prior
      // turn's container already satisfies it. Newness is proven by the streaming lifecycle
      // plus the text baseline, not by this gate.
      await expect(this.aiResponseRoot.last()).toBeVisible({ timeout });

      // Wait for streaming to complete by watching for "Stop Generation" button to disappear
      await this.waitForStreamingComplete(timeout, previousResponse, { timer, previousAnswerText });

      const responseText = await this.newestResponseText();

      // Retry once if the server timed out
      if (attempt < maxAttempts && responseText.includes('request timed out')) {
        continue;
      }

      return responseText;
    }
    return '';
  }

  /**
   * Polls until the turn just sent has finished (see isStreamComplete), or fails with a
   * StreamingTimeoutError once `timeout` runs out. `timeout` covers the whole turn, from send to the
   * stop button hiding; there is no separate allowance for the button to appear.
   *
   * `previousResponse` is the newest reply's text captured before sending. It proves a new reply
   * exists when the stop button flashed by between polls (a short reply can finish in one chunk);
   * chats are resumed across tests, so a prior turn's reply is normally already mounted.
   *
   * `firstText.timer` is marked on the first poll that sees new answer text, so time to first token
   * is resolved to the 250ms poll interval (plus the reads inside one poll).
   */
  private async waitForStreamingComplete(
    timeout: number = TIMEOUTS.AI_RESPONSE,
    previousResponse = '',
    firstText?: { timer?: TurnTimer; previousAnswerText: string }
  ) {
    const stopButton = this.page.getByTestId('stop-generation-btn');
    let sawStopButton = false;
    let snapshot: StreamSnapshot = { stopVisible: false, text: '' };

    try {
      await expect
        .poll(
          async () => {
            snapshot = {
              stopVisible: await stopButton.isVisible().catch(() => false),
              text: await this.newestResponseText(),
            };
            sawStopButton ||= snapshot.stopVisible;
            // Skip the extra read once it has fired: on a long reply it is a full innerText per poll,
            // which would delay seeing the stop button hide and inflate the timed stream.
            if (firstText?.timer && firstText.timer.firstTokenMs() === undefined) {
              if (hasFirstAnswerText(await this.newestAnswerText(), firstText.previousAnswerText)) {
                firstText.timer.markFirstText();
              }
            }
            return isStreamComplete(snapshot, previousResponse, sawStopButton);
          },
          { timeout, intervals: [250] }
        )
        .toBe(true);
    } catch {
      if (this.page.isClosed()) return;
      throw new StreamingTimeoutError(timeout, describeStall(snapshot));
    }
  }

  /** Every mounted AI message wrapper; the list is virtualized, so only near-viewport ones count. */
  get aiMessages() {
    return this.aiMessage;
  }

  /**
   * Opens the More options menu on `message` (the newest one by default) and clicks one of its
   * `message-menu-*` items. The action row is only rendered once the turn has finished streaming,
   * and only shown on hover.
   */
  /** The newest reply's tools-used chip (ToolsUsed.tsx); not rendered when the reply ran no tool. */
  newestToolsUsedChip(): Locator {
    return this.aiMessage.last().getByTestId('tools-used');
  }

  /**
   * Text of the newest reply's tools-used tooltip, which lists each tool by its display name
   * (TOOL_MAPPING in app/utils/toolMapping.ts). The chip itself shows only a count, so this hovers it.
   */
  async readNewestToolsUsed(): Promise<string> {
    const chip = this.newestToolsUsedChip();
    await expect(chip).toBeVisible({ timeout: TIMEOUTS.ACTION });
    await chip.hover({ timeout: TIMEOUTS.ACTION });
    const tooltip = this.page.getByRole('tooltip').filter({ hasText: 'Tools Used (' });
    await expect(tooltip).toBeVisible({ timeout: TIMEOUTS.ELEMENT_STATE });
    return tooltip.innerText({ timeout: TIMEOUTS.ELEMENT_STATE });
  }

  async clickMessageMenuItem(item: MessageMenuItem, message: Locator = this.aiMessage.last()) {
    await message.hover();
    await message.getByTestId('message-actions-menu-btn').click({ timeout: TIMEOUTS.VISIBLE });
    // The menu renders in a portal, outside the message wrapper.
    await this.page.getByTestId(item).click({ timeout: TIMEOUTS.ELEMENT_STATE });
  }

  /**
   * Runs Try again (same quest, reply replaced in place) or Re-prompt (a new message) on the newest
   * message and waits for the new reply to finish. Returns its text; the wording varies per run.
   */
  async rerunNewestMessage(
    item: 'message-menu-try-again' | 'message-menu-reprompt',
    timeout: number = TIMEOUTS.AI_RESPONSE
  ): Promise<string> {
    const previousResponse = await this.newestResponseText();
    await this.clickMessageMenuItem(item);
    await this.waitForStreamingComplete(timeout, previousResponse);
    return this.newestResponseText();
  }

  /**
   * Edits the newest message's prompt through the menu and sends it. Sending an edited prompt
   * re-runs the same quest with the new text (MessageContent's UserPrompt onEdit), so this waits
   * for the new reply too.
   */
  async editNewestPromptAndWaitForResponse(newPrompt: string, timeout: number = TIMEOUTS.AI_RESPONSE) {
    const message = this.aiMessage.last();
    const previousResponse = await this.newestResponseText();
    await this.clickMessageMenuItem('message-menu-edit');
    // getByRole skips the hidden, aria-hidden twin textarea Joy renders for autosizing.
    const editor = message.getByRole('textbox');
    await expect(editor).toBeVisible({ timeout: TIMEOUTS.ELEMENT_STATE });
    await editor.fill(newPrompt);
    await message.getByTestId('edit-mode-send-btn').click();
    await this.waitForStreamingComplete(timeout, previousResponse);
  }

  /**
   * Clicks the copy button on the newest reply. Found by the accessible name its Tooltip gives it
   * (Joy sets aria-label from a string title), not the `message-copy-btn` test id, until that id
   * has reached the stages CI runs against. `.last()`: a reasoning block above the action row can
   * carry its own copy button.
   */
  async copyNewestReply() {
    const message = this.aiMessage.last();
    await message.hover();
    await message
      .getByRole('button', { name: 'Copy to Clipboard', exact: true })
      .last()
      .click({ timeout: TIMEOUTS.VISIBLE });
  }

  /**
   * Deletes `message` through its menu and the "Delete Message?" confirmation.
   *
   * Don't pass the reply that streamed last: the chat keeps rendering it from the finished stream's
   * state (useStreamingMessageMerge falls back to chatCompletion.quest once the quest leaves the
   * cache), so it stays on screen until a reload even though the server deleted it.
   */
  async deleteMessage(message: Locator) {
    await this.clickMessageMenuItem('message-menu-delete', message);
    const dialog = this.page.getByRole('dialog').filter({ hasText: 'Delete Message?' });
    await expect(dialog).toBeVisible({ timeout: TIMEOUTS.MODAL });
    await dialog.getByTestId('confirm-modal-confirm-btn').click();
    await expect(dialog).toBeHidden({ timeout: TIMEOUTS.MODAL });
  }

  /**
   * Reloads the open chat. A goto, not page.reload(): only the fixture's wrapped goto re-seeds the
   * memory-only access token (fixtures.ts), so a raw reload lands on the login page. Waits for a
   * reply to mount, which is what makes a later "message is gone" count meaningful, so the chat
   * must still hold at least one message.
   */
  async reloadChat() {
    const { pathname, search } = new URL(this.page.url());
    await this.page.goto(`${pathname}${search}`, { waitUntil: 'domcontentloaded' });
    await this.dismissModals();
    await expect(this.aiResponseRoot.last()).toBeVisible({ timeout: TIMEOUTS.ACTION });
  }

  async sendAndVerify(
    prompt: string,
    answers: string | string[],
    options: {
      logic?: 'and' | 'or';
      timeout?: number;
      verifyAnswers: (answers: string | string[], options?: Record<string, unknown>) => Promise<void>;
    }
  ) {
    await this.sendMessageAndWaitForResponse(prompt, options.timeout);
    await options.verifyAnswers(answers, {
      logic: options.logic,
      selector: '[data-testid="ai-response-body"]',
    });
  }

  /**
   * Returns the numeric credit count for the newest AI reply's chip, or null if it never renders.
   *
   * Scoped to the newest message wrapper, NOT read off a global chip count. The chip renders in
   * MessageContent's footer once the server populates `messageData.creditsUsed`, which lags
   * behind streaming visually completing - so a bare `creditsUsed.last()` can return the PREVIOUS
   * message's already-rendered chip, a stale value that repeats across runs/models. The old guard
   * ("wait for one more chip than before sending") cannot work here: the chat list is virtualized,
   * so the mounted chip count saturates and a later turn never exceeds the pre-send count, leaving
   * a real measurement unread. Scoping to `aiMessage.last()` fixes both - it resolves to THIS
   * message's chip or to nothing, with no dependence on how many chips are mounted.
   */
  async getCreditsUsed(): Promise<number | null> {
    try {
      const chip = this.aiMessage.last().getByTestId('credits-used');
      await chip.waitFor({ state: 'visible', timeout: 15_000 });
      const text = await chip.innerText();
      // The chip reads "1,234 credits"; drop the grouping commas before parsing.
      const match = text.replace(/,/g, '').match(/\d+/);
      return match ? parseInt(match[0]) : null;
    } catch (err) {
      console.debug('[getCreditsUsed] credits chip not found:', (err as Error).message);
      return null;
    }
  }

  /**
   * Send a message, wait for the AI response, and return timing + credits.
   * Timer starts when the message is sent (Enter), not before typing.
   */
  async sendMessageAndMeasure(
    text: string,
    timeout: number = TIMEOUTS.AI_RESPONSE
  ): Promise<{ responseText: string; durationSecs: number; credits: number | null }> {
    const timer = new TurnTimer();
    const responseText = await this.sendMessageAndWaitForResponse(text, timeout, timer);
    const durationSecs = timer.elapsedSinceSendMs() / 1000;
    const credits = await this.getCreditsUsed();
    return { responseText, durationSecs, credits };
  }

  /**
   * Send an image-generation prompt and wait for streaming to complete.
   *
   * Intentionally diverges from {@link sendMessageAndWaitForResponse}: it does NOT
   * gate on `aiResponseRoot` becoming visible. For text, the response container mounts
   * the moment streaming starts (well within the streaming budget). For images, the
   * container is part of the long-pole render - it only mounts once the generated image
   * arrives (up to IMAGE_GENERATION), so an early toBeVisible gate bounded by the
   * streaming timeout would always time out. The new-response assertion is therefore
   * deferred to {@link waitForImageResponse}, which holds the full IMAGE_GENERATION budget.
   */
  async sendImageMessageAndWaitForResponse(
    text: string,
    timeout: number = TIMEOUTS.IMAGE_GENERATION,
    timer?: TurnTimer,
    recorder?: CompletionRecorder
  ) {
    // Baseline the newest reply before sending: when the stop button flashes by unseen,
    // waitForStreamingComplete accepts any reply that differs from this, so without it
    // a prior chat's leftover reply (navigateToNewChat does not await DOM clearing) could be
    // mistaken for this turn's response. Taken after typing so text the previous reply gains
    // during preparation is part of the baseline, not read as this turn's reply.
    await this.typeAndWaitForSendReady(text);
    const previousResponse = await this.newestResponseText();
    const previousAnswerText = await this.newestAnswerText();
    const stopCapture = this.captureCompletions(recorder);
    try {
      await this.page.keyboard.press('Enter');
      timer?.markSent();
      await this.waitForStreamingComplete(timeout, previousResponse, { timer, previousAnswerText });
    } finally {
      await stopCapture();
    }
  }

  /**
   * Asserts the generated image rendered. Call ONLY after
   * {@link sendImageMessageAndWaitForResponse}. This does NOT recover from WS drops on
   * its own; if invoked after a plain {@link sendMessage}, the resilience is lost.
   *
   * A generated image reaches the reply by one of two renderers, both inside the response
   * container: `ai-response-image` (ImageContainer, from messageData.images - an image model
   * answering directly) or `image-job-card-image` (ImageJobCard - the chat image_generation /
   * edit_image tools, which run as image jobs since #7694). An image job finishes after the
   * stream ends (the card shows its progress state meanwhile), so the visibility wait below is
   * what covers the render time, not the send.
   *
   * Anchors on `aiResponseRoot.last()`: the newest response container. We deliberately
   * do NOT anchor on a pre-send index - navigateToNewChat does not await the prior
   * chat's DOM clearing, so a count captured before sending is not reliably zero, and
   * `.nth(staleCount)` would wait on a container that never receives the image. `.last()`
   * always resolves to the current turn's container. The suite sends one image prompt
   * per fresh chat; revisit only if a multi-turn image test is ever added.
   */
  async waitForImageResponse(timeout: number = TIMEOUTS.IMAGE_GENERATION) {
    // The <img> lives inside the AI response container, so waiting on it
    // implicitly waits for the container too.
    const reply = this.aiResponseRoot.last();
    const img = reply.getByTestId('ai-response-image').or(reply.getByTestId('image-job-card-image')).first();

    await expect(img).toBeVisible({ timeout });

    // The job card's <img> is loading="lazy": once the reply text below it streams in, the card
    // can sit above the viewport and never fetch, leaving naturalWidth at 0. Bring it into view.
    await img.scrollIntoViewIfNeeded();

    // Wait for the image to fully load (naturalWidth > 0).
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout }).toBeGreaterThan(0);

    return img;
  }

  /**
   * Non-throwing {@link waitForImageResponse}: resolves true when an image renders within the
   * budget, false when none does. Lets a caller assert on a produced image but fall back to a
   * text check when the model has no image generation, instead of hard-failing the prompt.
   */
  async tryWaitForImageResponse(timeout: number = TIMEOUTS.IMAGE_GENERATION): Promise<boolean> {
    try {
      await this.waitForImageResponse(timeout);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the newest reply carries an artifact the model built instead of a chat answer: a
   * mounted html or react renderer, or either pending placeholder. Deliberately not "any
   * artifact-renderer-*": code fences are promoted into artifact cards after the stream (server
   * and client convertCodeBlocksToArtifacts), so an ordinary chat answer with a python, mermaid
   * or recharts snippet renders those cards too. Chat answers that still match: an html fence
   * (document or fragment) or a bare <html> document, a tsx/jsx fence, a js/ts fence that looks
   * like React, and any promoted card still showing artifact-loading while its ID resolves.
   * Model artifacts of other types (code, markdown, svg, ...) are missed once they resolve.
   *
   * One-shot: same caveat as waitForArtifactSettled - it only sees what the stream has delivered.
   */
  async hasArtifact(): Promise<boolean> {
    const root = this.aiResponseRoot.last();
    const artifact = root.locator(
      '[data-testid="artifact-renderer-html"], [data-testid="artifact-renderer-react"], ' +
        '[data-testid="generating-artifact-indicator"], [data-testid="artifact-loading"]'
    );
    return (await artifact.count()) > 0;
  }

  /**
   * Waits for the artifact placeholders to clear on the newest reply, so a text scrape reads
   * the resolved content instead of a spinner.
   *
   * Streaming completing (stop-generation-btn gone) does NOT mean the reply text is final. An
   * artifact reply passes through TWO sequential placeholders before its content mounts:
   *   1. "Generating artifact..." (PromptReplies, testid `generating-artifact-indicator`) while
   *      the artifact is being produced, then
   *   2. "Loading artifact..." (ArtifactRenderer, testid `artifact-loading`) while the renderer
   *      resolves and lazy-loads it.
   * ArtifactRenderer mounts already showing "Loading..." in the same commit that removes
   * "Generating...", so the COMBINED count never dips to 0 mid-handoff - polling the sum to 0
   * waits out the whole lifecycle without racing the transition. No-op (returns at once) when
   * neither placeholder is present, so it is safe on prompts that may not render an artifact.
   *
   * Caveat: this only guarantees no placeholder is currently pending, not that an artifact
   * rendered. waitForStreamingComplete can return before "<artifact" has streamed (the stop
   * button flashed by unseen and any new reply text counted as done); in that narrow window the
   * count is already 0 and this returns at once. Fine for these prompts, which do stream an
   * artifact - revisit if a prompt relies on this as proof one mounted.
   */
  async waitForArtifactSettled(timeout: number = TIMEOUTS.IMAGE_GENERATION) {
    const root = this.aiResponseRoot.last();
    const generating = root.getByTestId('generating-artifact-indicator');
    const loading = root.getByTestId('artifact-loading');
    await expect
      .poll(async () => (await generating.count()) + (await loading.count()), {
        timeout,
        message: 'Artifact placeholders ("Generating artifact..." / "Loading artifact...") never cleared',
      })
      .toBe(0);
  }

  /**
   * Text inside the newest reply's inline artifact previews, or '' when there is none.
   *
   * An html or react artifact renders in a sandboxed iframe (`inline-artifact-iframe`), which
   * innerText on the reply does not descend into: an artifact-only reply scrapes as just the
   * card chrome (type chip, title, buttons). Each frame's text includes its hidden elements, so
   * a paged artifact contributes every page, not just the one on screen (see
   * readArtifactDocumentText). The sandbox writes its document after a postMessage handshake, so
   * each frame is polled until it has text. `timeout` is shared by all frames. Best-effort: a
   * frame still empty when it runs out contributes nothing instead of throwing.
   */
  async readArtifactPreviewText(timeout: number = 15_000): Promise<string> {
    if (timeout <= 0 || (await this.aiResponseRoot.count()) === 0) return '';
    const deadline = Date.now() + timeout;
    const frames = this.aiResponseRoot.last().getByTestId('inline-artifact-iframe');
    const texts: string[] = [];
    const frameCount = await frames.count();
    for (let i = 0; i < frameCount; i++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const body = frames.nth(i).contentFrame().locator('body');
      let text = '';
      await expect
        .poll(
          async () => {
            text = await readArtifactDocumentText(body, Math.min(2_000, remaining)).catch(() => '');
            return text.length;
          },
          { timeout: remaining }
        )
        .toBeGreaterThan(0)
        .catch(() => undefined);
      if (text) texts.push(text);
    }
    return texts.join('\n');
  }
}
