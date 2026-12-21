import { expect, test } from './fixtures';
import { TIMEOUTS } from './constants';
import { getTestUsers } from './helpers/test-users';

/**
 * Checks that the chat tools actually run: each prompt must list its tool in the reply's tools-used
 * tooltip. Replies come from live data, so the answer text is never asserted.
 *
 * Web, weather and Wolfram ride Smart mode's own picks (the prompt recommender in
 * app/utils/toolRecommender.ts, plus the web tools Smart offers on every send). Financial Data has no
 * recommender pattern, so its test turns the tool on by hand.
 */

const MODEL = 'Claude Haiku 4.5';

// Display names from TOOL_MAPPING in app/utils/toolMapping.ts; the tooltip lists these, not the ids.
const DISPLAY = {
  web_search: 'Web Search',
  web_fetch: 'Web Fetch',
  weather_info: 'Weather Info',
  wolfram_alpha: 'Wolfram Alpha',
  fmp_financial_data: 'Financial Data',
} as const;

type GatedTool = keyof typeof DISPLAY;

/**
 * Key-gated tool availability for the spec user (`toolAvailability` from GET /api/settings/serverConfig,
 * resolved by b4m-core/services/src/llm/toolAvailability.ts). A tool absent from the map is ungated.
 */
let availability: Partial<Record<GatedTool, boolean>> = {};

function skipUnlessKeyed(tool: GatedTool) {
  test.skip(availability[tool] === false, `${tool} has no API key on this stage (serverConfig toolAvailability)`);
}

test.describe('Chat tools', () => {
  // Default mode: one user, run in order, and one failure does not skip the rest.
  test.describe.configure({ mode: 'default' });

  test.beforeAll(async ({ request }) => {
    const { accessToken } = getTestUsers().specUsers.chatTools;
    const apiUrl = process.env.API_URL || 'http://localhost:3000';
    const response = await request.get(`${apiUrl}/api/settings/serverConfig`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(response.ok(), `GET /api/settings/serverConfig failed: ${response.status()}`).toBeTruthy();
    availability = (await response.json()).toolAvailability ?? {};
  });

  test.beforeEach(async ({ page, basePage, navigationPage, modelSelector }) => {
    test.setTimeout(3 * TIMEOUTS.TEST);
    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
    await basePage.dismissModals();
    await navigationPage.navigateToNewChat();
    await modelSelector.selectTextModel(MODEL);
  });

  test('web search runs for a current-news prompt', async ({ chatPage, modelSelector }) => {
    skipUnlessKeyed('web_search');
    await modelSelector.configureTools('smart');

    await chatPage.sendMessageAndWaitForResponse(
      'Search the web for the top story on reuters.com right now and summarize it in two sentences.'
    );

    // Smart offers both web tools on every send; either one reaching the page is a web lookup.
    const tools = await chatPage.readNewestToolsUsed();
    expect(tools, 'tools-used should list a web tool').toMatch(
      new RegExp(`${DISPLAY.web_search}|${DISPLAY.web_fetch}`)
    );
  });

  test('weather runs for a weather prompt', async ({ chatPage, modelSelector }) => {
    skipUnlessKeyed('weather_info');
    await modelSelector.configureTools('smart');

    await chatPage.sendMessageAndWaitForResponse("What's the weather in Tokyo today?");

    expect(await chatPage.readNewestToolsUsed()).toContain(DISPLAY.weather_info);
  });

  test('Wolfram Alpha runs when the prompt asks for it', async ({ chatPage, modelSelector }) => {
    skipUnlessKeyed('wolfram_alpha');
    await modelSelector.configureTools('smart');

    await chatPage.sendMessageAndWaitForResponse('Use Wolfram Alpha to find the population of Japan.');

    expect(await chatPage.readNewestToolsUsed()).toContain(DISPLAY.wolfram_alpha);
  });

  test('Financial Data runs for a live stock price', async ({ chatPage, modelSelector }) => {
    skipUnlessKeyed('fmp_financial_data');
    test.skip(
      !(await modelSelector.hasToolRow('fmp_financial_data')),
      'Financial Data is turned off on this stage (admin setting EnableFmpFinancialData)'
    );
    await modelSelector.configureTools('smart', ['fmp_financial_data']);

    await chatPage.sendMessageAndWaitForResponse(
      'Use the Financial Data tool to get the current stock price quote for AAPL.'
    );

    expect(await chatPage.readNewestToolsUsed()).toContain(DISPLAY.fmp_financial_data);
  });

  test('Fast mode runs no tool for the same weather prompt', async ({ chatPage, modelSelector }) => {
    await modelSelector.configureTools('fast');

    await chatPage.sendMessageAndWaitForResponse("What's the weather in Tokyo today?");

    // ToolsUsed renders nothing when the reply has no function calls. Reloading reads the stored
    // message, whose content and promptMeta load together, so an empty footer is not a race.
    await chatPage.reloadChat();
    await expect(chatPage.newestToolsUsedChip()).toHaveCount(0);
  });
});
