import { describe, it, expect, vi } from 'vitest';
import { ToolBuilder, type ToolBuilderConfig, type BuildToolsArgs } from './ToolBuilder';
import { PRODUCTION_TOOL_NAMES, b4mTools } from './index';
import { AUTO_ADDED_TOOL_NAMES, resolveEnabledTools } from '../ChatCompletionProcess';
import { createTokenizer } from '@bike4mind/utils';
import { MUSIC_MODEL_IDS, VIDEO_MODEL_IDS } from '@bike4mind/common';

/**
 * Tool schemas are serialized into every completion request whether or not the model calls one, so
 * a verbose description is a tax on each turn that offers it. Two guards live here, and they pull
 * in opposite directions on purpose:
 *
 *   1. CEILINGS on token cost - trimming stays green, re-inflating fails.
 *   2. CONTENT assertions on the rules a description must still carry - because every ceiling here
 *      gets GREENER as text is deleted, so cost alone would reward trimming away a real constraint.
 *      These strings are what the model reads to decide whether and how to call the tool.
 *
 * Counted exactly as ChatCompletionProcess does it (see its toolSchemaTokens block): the
 * `{name, description, input_schema}` proxy of the Anthropic wire form, same tokenizer. It is an
 * estimate, not the per-backend bytes each adapter's formatTools finally emits.
 */

/**
 * Worst case for the set the server can attach without the caller naming a tool - NOT a per-turn
 * floor. Every one of these is conditional: `navigate_view` needs a navigable view context
 * (shouldAutoEnableNavigateView is false on the main chat page), the blog trio needs an admin with
 * a blog integration and blog intent in the turn, the data-lake trio needs EnableDataLakes and
 * save-to-lake intent, the artifact pair needs a turn that mentions artifacts, and `skill` needs invocable skills. A default
 * non-admin turn on the main chat page pays none of it. `skipAutoOffers` suppresses all of them.
 */
const PER_TOOL_CEILINGS: Record<string, number> = {
  recharts: 800,
  excel_generation: 950,
  math_evaluate: 340,
  chess_engine: 440,
};

/** Any tool without its own line above must stay under this. Catches re-inflating an unlisted tool. */
const UNLISTED_TOOL_CEILING = 600;
// Auto-added tools (offered on every tool-capable turn, including current_model_details), alone and with the knowledge auto-offer.
// Raised by ~300 for the four Slack read tools, which join only while the user's Slack link is connected,
// and by ~300 for list_artifacts / get_artifact, which join only on a turn that asks about artifacts.
const AUTO_ADDED_CEILING = 2250;
const AUTO_ADDED_PLUS_KNOWLEDGE_CEILING = 3100;
/**
 * Headroom for a few new tools, so legitimate growth does not force a ceiling bump. Raised for
 * `decide`, whose nested question schema is structure rather than prose, and for the four
 * `production_*` tools, which are built only for a run with a production config (an admin with
 * Productions on, in agent mode), and for the four Slack read tools. The per-tool ceiling below is
 * what keeps a single description honest.
 */
const WHOLE_REGISTRY_CEILING = 13500;

/**
 * Derived, never hand-copied: the knowledge offer drags its companions along via addPairedTool
 * inside resolveEnabledTools, and a fifth companion added there must show up in this budget
 * rather than being silently missed by a stale literal.
 */
const KNOWLEDGE_AUTO_OFFER = resolveEnabledTools({ requestTools: [], hasAttachedKnowledge: true });

// The job tools build an inert tool without a config; measure the real schema for every catalog model.
const REPRESENTATIVE_VIDEO_CONFIG = {
  usableModels: VIDEO_MODEL_IDS,
  createJob: vi.fn(),
};
const REPRESENTATIVE_MUSIC_CONFIG = {
  usableModels: MUSIC_MODEL_IDS,
  createJob: vi.fn(),
};
// The audio tool is not offered without the host's job functions (see hasAudioToolJobs).
const REPRESENTATIVE_AUDIO_CONFIG = {
  jobs: {
    createSpeechJob: vi.fn(),
    createSoundEffectJob: vi.fn(),
    runInline: vi.fn(),
    readOutput: vi.fn(),
    cancel: vi.fn(),
  },
};

const REPRESENTATIVE_PRODUCTION_CONFIG = {
  compositions: { get: vi.fn(), update: vi.fn() },
  image: {},
  imageModels: [],
  video: REPRESENTATIVE_VIDEO_CONFIG,
  music: REPRESENTATIVE_MUSIC_CONFIG,
  audio: REPRESENTATIVE_AUDIO_CONFIG,
  findJobs: vi.fn(),
  referenceImages: vi.fn(),
};

function buildSchemas(enabledTools: string[]) {
  const builder = new ToolBuilder({
    user: { id: 'budget-probe' },
    // list_artifacts / get_artifact are built only on a host that wired the artifact repositories.
    db: { artifacts: {}, artifactContents: {}, artifactVersions: {} },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() },
    storage: {},
    imageGenerateStorage: {},
    toolCreditsMap: new Map(),
    subagentTelemetryData: [],
    sendStatusUpdate: vi.fn(),
    // buildSharedTools drops `decide` for a host that injects no seam; the budget measures schemas.
    decide: vi.fn(),
    // The Slack read tools are built only for a session turn with a Slack backend.
    authOrigin: 'session',
    slackAssistant: {},
  } as unknown as ToolBuilderConfig);

  return (
    builder.buildTools({
      enabledTools,
      quest: {} as never,
      saveQuest: vi.fn() as never,
      llm: {} as never,
      config: {
        video_generation: REPRESENTATIVE_VIDEO_CONFIG,
        music_generation: REPRESENTATIVE_MUSIC_CONFIG,
        audio_generation: REPRESENTATIVE_AUDIO_CONFIG,
        ...Object.fromEntries(PRODUCTION_TOOL_NAMES.map(name => [name, REPRESENTATIVE_PRODUCTION_CONFIG])),
      },
    } as unknown as BuildToolsArgs) ?? []
  );
}

const tokenizer = createTokenizer({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
});

function descriptionOf(tool: string): string {
  const built = buildSchemas([tool]);
  expect(built).toHaveLength(1);
  return String(built[0].toolSchema.description);
}

async function countSchemaTokens(enabledTools: string[]): Promise<number> {
  const built = buildSchemas(enabledTools);
  // Without this a broken builder returns nothing, every ceiling below passes on 0 tokens, and the
  // budget silently stops being enforced. The count is the assertion that makes the rest mean something.
  expect(built.map(tool => tool.toolSchema.name).sort()).toEqual([...enabledTools].sort());

  const serialized = built
    .map(tool =>
      JSON.stringify({
        name: tool.toolSchema.name,
        description: tool.toolSchema.description,
        input_schema: tool.toolSchema.parameters,
      })
    )
    .join('');
  return tokenizer.countTokens(serialized);
}

describe('tool schema token budget', () => {
  it.each(Object.entries(PER_TOOL_CEILINGS))('keeps %s under its schema budget', async (tool, ceiling) => {
    expect(await countSchemaTokens([tool])).toBeLessThanOrEqual(ceiling);
  });

  it('keeps every unlisted tool under the generic per-tool cap', async () => {
    const unlisted = Object.keys(b4mTools).filter(name => !(name in PER_TOOL_CEILINGS));
    const overBudget: string[] = [];
    for (const tool of unlisted) {
      if ((await countSchemaTokens([tool])) > UNLISTED_TOOL_CEILING) overBudget.push(tool);
    }
    expect(overBudget).toEqual([]);
  });

  it('keeps the auto-added tools the server can attach uninvited under budget', async () => {
    expect(await countSchemaTokens([...AUTO_ADDED_TOOL_NAMES])).toBeLessThanOrEqual(AUTO_ADDED_CEILING);
  });

  it('keeps the auto-added set plus the knowledge auto-offer under budget', async () => {
    expect(await countSchemaTokens([...AUTO_ADDED_TOOL_NAMES, ...KNOWLEDGE_AUTO_OFFER])).toBeLessThanOrEqual(
      AUTO_ADDED_PLUS_KNOWLEDGE_CEILING
    );
  });

  it('keeps the whole registry under budget for tool-heavy sessions', async () => {
    expect(await countSchemaTokens(Object.keys(b4mTools))).toBeLessThanOrEqual(WHOLE_REGISTRY_CEILING);
  });

  it('pins the auto-added list the budget above is measured against', () => {
    expect([...AUTO_ADDED_TOOL_NAMES].sort()).toEqual(
      [
        'blog_draft',
        'blog_edit',
        'blog_publish',
        'create_data_lake',
        'current_model_details',
        'find_user',
        'get_artifact',
        'list_artifacts',
        'list_my_data_lakes',
        'navigate_view',
        'read_message',
        'read_thread',
        'save_content_to_data_lake',
        'search_messages',
        'skill',
      ].sort()
    );
  });

  it('derives the knowledge companions rather than hard-coding them', () => {
    expect(KNOWLEDGE_AUTO_OFFER).toContain('search_knowledge_base');
    expect(KNOWLEDGE_AUTO_OFFER.length).toBeGreaterThanOrEqual(4);
  });

  /**
   * A ceiling can only ever be satisfied by deleting text, so these pin the constraints that must
   * survive the next trim. Each one exists because the tool has no runtime validation behind it:
   * nothing checks that chart data is numeric, and nothing re-renders a chart the model drew itself.
   */
  describe('descriptions keep the rules a ceiling would happily delete', () => {
    it('save_content_to_data_lake still forbids guessing a lake id and only saves on request', () => {
      const desc = descriptionOf('save_content_to_data_lake');
      expect(desc).toMatch(/never guess/i);
      expect(desc).toMatch(/only when asked/i);
      expect(desc).toMatch(/list_my_data_lakes/);
    });

    it('create_data_lake still says a new lake starts as an unsearchable draft', () => {
      expect(descriptionOf('create_data_lake')).toMatch(/draft/i);
    });

    it('recharts still forbids images and hand-rolled components, and demands real numeric data', () => {
      const desc = descriptionOf('recharts');
      expect(desc).toMatch(/never emit an image/i);
      expect(desc).toMatch(/react component/i);
      expect(desc).toMatch(/numeric/i);
      expect(desc).toMatch(/artifact/i);
    });

    it('recharts still states the axis contract, including the Pie/Funnel case', () => {
      const desc = descriptionOf('recharts');
      expect(desc).toMatch(/yAxis/);
      expect(desc).toMatch(/xAxis/);
      expect(desc).toMatch(/PieChart\/FunnelChart|PieChart and FunnelChart/);
    });

    it('math_evaluate still steers inline LaTeX to a backslash command', () => {
      // apps/client/app/utils/remarkPlugins.ts only promotes a `$...$` span to math when it holds a
      // `\command`, and every render surface sets singleDollarTextMath:false - so a bare `$x^2=9$`
      // reaches the user as literal dollar text. Losing this line is a visible rendering bug.
      const desc = descriptionOf('math_evaluate');
      expect(desc).toMatch(/backslash command/i);
      expect(desc).toContain('\\int');
    });

    it('chess_engine top-level description stands alone for tool-listing surfaces', () => {
      // ReActAgent and the CLI tool registry render the top-level description WITHOUT parameters,
      // so a bare "see the action parameter" cross-reference would be dangling there.
      const desc = descriptionOf('chess_engine');
      expect(desc).toMatch(/play_turn/);
      expect(desc).toMatch(/FEN/);
      expect(desc).toMatch(/SAN/);
    });
  });
});
