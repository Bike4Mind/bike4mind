import { expect, test } from './fixtures';
import { TIMEOUTS } from './constants';
import prompts from './fixtures/prompts.json';

test.describe('Prompts & AI Chat', () => {
  // Run in default mode (sequential, same worker) - tests share the same authenticated
  // user and parallel workers cause cross-contamination. Unlike 'serial', 'default'
  // doesn't skip remaining tests when one fails.
  test.describe.configure({ mode: 'default' });

  test.beforeEach(async ({ page, basePage }) => {
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await basePage.dismissModals();
  });

  test('should send prompt and receive AI response', async ({
    navigationPage,
    chatPage,
    modelSelector,
    verifyAnswers,
  }) => {
    test.slow();

    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel('GPT-4.1 Mini', { disableSmartTools: true });

    await chatPage.sendMessageAndWaitForResponse(prompts.capital.prompt);

    await verifyAnswers(prompts.capital.answer, { selector: '[data-testid="ai-response-body"]' });
  });

  test('should handle multiple sequential prompts', async ({
    navigationPage,
    chatPage,
    modelSelector,
    verifyAnswers,
  }) => {
    test.setTimeout(5 * TIMEOUTS.TEST);

    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel('GPT-4.1 Mini', { disableSmartTools: true });

    // First prompt - general knowledge
    await chatPage.sendMessageAndWaitForResponse(prompts.capital.prompt);
    await verifyAnswers(prompts.capital.answer, { selector: '[data-testid="ai-response-body"]' });

    // Second prompt - general knowledge
    await chatPage.sendMessageAndWaitForResponse(prompts.movie.prompt);
    await verifyAnswers(prompts.movie.answer, { selector: '[data-testid="ai-response-body"]' });
  });

  test('should upload text file and answer questions about it', async ({
    navigationPage,
    chatPage,
    modelSelector,
    fileUpload,
    verifyAnswers,
  }) => {
    test.setTimeout(5 * TIMEOUTS.TEST);

    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
    await fileUpload.uploadFile(prompts['txt-recipe'].filepath);

    const query = prompts['txt-recipe'].queries[0];
    await chatPage.sendMessageAndWaitForResponse(query.prompt);
    await verifyAnswers(query.answer, {
      logic: query.answerLogic as 'or',
      selector: '[data-testid="ai-response-body"]',
    });
  });

  test('should upload image and answer questions about it', async ({
    navigationPage,
    chatPage,
    modelSelector,
    fileUpload,
    verifyAnswers,
  }) => {
    test.setTimeout(5 * TIMEOUTS.TEST);

    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
    await fileUpload.uploadFile(prompts['image-cat'].filepath);

    const query = prompts['image-cat'].queries[0];
    await chatPage.sendMessageAndWaitForResponse(query.prompt);
    await verifyAnswers(query.answer, {
      logic: query.answerLogic as 'or',
      selector: '[data-testid="ai-response-body"]',
    });
  });

  test('should upload PDF and answer questions about it', async ({
    navigationPage,
    chatPage,
    modelSelector,
    fileUpload,
    verifyAnswers,
  }) => {
    test.setTimeout(5 * TIMEOUTS.TEST);

    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
    await fileUpload.uploadFile(prompts['pdf-lorem'].filepath);

    const query = prompts['pdf-lorem'].queries[0];
    await chatPage.sendMessageAndWaitForResponse(query.prompt, prompts['pdf-lorem'].timeout);
    await verifyAnswers(query.answer, {
      logic: query.answerLogic as 'or',
      selector: '[data-testid="ai-response-body"]',
    });
  });

  test.describe('Message actions', () => {
    // Try again, Re-prompt and a prompt edit each run a new AI turn, so these check that a reply
    // appears and finishes, not its wording. Each test sends one prompt and reuses that chat.

    test('should try again, re-prompt and delete a message', async ({ navigationPage, chatPage, modelSelector }) => {
      test.setTimeout(6 * TIMEOUTS.TEST);

      await navigationPage.navigateToNewChat();
      await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
      await chatPage.sendMessageAndWaitForResponse(prompts.capital.prompt);
      await expect(chatPage.aiMessages).toHaveCount(1);

      await test.step('Try again replaces the reply in the same message', async () => {
        const reply = await chatPage.rerunNewestMessage('message-menu-try-again');
        expect(reply.trim()).not.toBe('');
        await expect(chatPage.aiMessages).toHaveCount(1);
      });

      await test.step('Re-prompt adds a new message with its own reply', async () => {
        const reply = await chatPage.rerunNewestMessage('message-menu-reprompt');
        expect(reply.trim()).not.toBe('');
        await expect(chatPage.aiMessages).toHaveCount(2);
      });

      await test.step('Delete removes the message, also after a reload', async () => {
        // The older message: the one that streamed last stays on screen until a reload (see
        // ChatPage.deleteMessage).
        const message = chatPage.aiMessages.first();
        const deletedId = await message.getAttribute('data-testid');
        expect(deletedId).toMatch(/^message-/);
        await chatPage.deleteMessage(message);
        await expect(chatPage.aiMessages).toHaveCount(1);

        await chatPage.reloadChat();
        await expect(chatPage.aiMessages).toHaveCount(1);
        await expect(chatPage.page.getByTestId(deletedId!)).toHaveCount(0);
      });
    });

    test('should copy a reply and edit its prompt', async ({
      navigationPage,
      chatPage,
      modelSelector,
      context,
      browserName,
    }) => {
      test.setTimeout(5 * TIMEOUTS.TEST);

      await navigationPage.navigateToNewChat();
      await modelSelector.selectTextModel('Claude Haiku 4.5', { disableSmartTools: true });
      await chatPage.sendMessageAndWaitForResponse(prompts.capital.prompt);

      await test.step('Copy puts the reply on the clipboard', async () => {
        if (browserName !== 'chromium') {
          test.info().annotations.push({
            type: 'skipped-step',
            description: 'Clipboard read: clipboard-read permission can only be granted in Chromium',
          });
          return;
        }
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await chatPage.copyNewestReply();
        await expect
          .poll(() => chatPage.page.evaluate(() => navigator.clipboard.readText()), { timeout: TIMEOUTS.ELEMENT_STATE })
          .toContain(prompts.capital.answer);
      });

      await test.step('Edit sends the edited prompt, and it stays after a reload', async () => {
        const editedPrompt = prompts.movie.prompt;
        await chatPage.editNewestPromptAndWaitForResponse(editedPrompt);

        const message = chatPage.aiMessages.last();
        await expect(message.getByText(editedPrompt).first()).toBeVisible();
        await expect(message.getByText(prompts.capital.prompt)).toHaveCount(0);
        await expect(chatPage.aiMessages).toHaveCount(1);

        await chatPage.reloadChat();
        await expect(chatPage.aiMessages.last().getByText(editedPrompt).first()).toBeVisible();
        await expect(chatPage.page.getByText(prompts.capital.prompt)).toHaveCount(0);
      });
    });

    // The menu's Edit opens the reply editor only for a message with no prompt (MessageContent's
    // message-menu-edit); a normal chat turn always has one, so its reply cannot be edited from the UI.
    test.fixme('should edit an AI reply', async () => {});
  });
});
