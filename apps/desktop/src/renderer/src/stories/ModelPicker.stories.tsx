import type { Story, StoryDefault } from './ladleTypes';
import Box from '@mui/joy/Box';
import Chip from '@mui/joy/Chip';
import Typography from '@mui/joy/Typography';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
  type AnyRouter,
} from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import type { ChatMessage, ChatModelOption } from '@shared/chat';
import { MessageThread } from '../chat/MessageThread';
import { ModelPicker } from '../chat/ModelPicker';
import { BUILT_IN_MODEL_SOURCES, modelSwitches, type ModelSource } from '../chat/modelSources';
import { SparkIcon } from '../chat/icons';
import type { ModelCatalogController } from '../chat/useChat';

/*
 * The composer model picker, drawn from model sources (chat/modelSources.tsx), and the divider the
 * thread draws where a conversation changed model. Click the chip to open the menu.
 */

const gpu = { id: 'abc123', name: 'gpu box' };

const MODELS: ChatModelOption[] = [
  { id: 'local:ollama:qwen3:8b', name: 'qwen3:8b', backend: 'local-ollama' },
  { id: 'local:srv-abc123:llama3.3:70b', name: 'llama3.3:70b', server: gpu },
  { id: 'claude-opus', name: 'Claude Opus 5.5', backend: 'anthropic', releaseDate: '2026-11-01' },
  { id: 'gpt-5.5', name: 'GPT-5.5', backend: 'openai', releaseDate: '2026-10-01' },
  { id: 'gemini-3-pro', name: 'Gemini 3 Pro', backend: 'gemini', releaseDate: '2026-09-01' },
  { id: 'grok-5', name: 'Grok 5', backend: 'xai', releaseDate: '2026-08-01' },
];

const catalog: ModelCatalogController = { models: MODELS, loading: false, error: null, reload: async () => {} };

function Composer({
  sources,
  initial,
  locked,
}: {
  sources?: readonly ModelSource[];
  initial: string;
  locked?: ChatModelOption[];
}) {
  const [modelId, setModelId] = useState(initial);
  return (
    <Box sx={{ p: 2, pt: 52, maxWidth: 520 }}>
      <ModelPicker
        catalog={{ ...catalog, locked }}
        modelId={modelId}
        onSelect={setModelId}
        servers={[gpu]}
        sessionId="story"
        {...(sources ? { sources } : {})}
      />
    </Box>
  );
}

export const BuiltInSources: Story = () => <Composer initial="claude-opus" />;

/** A free account: some hosted models stay in web chat only. */
const LOCKED: ChatModelOption[] = [
  { id: 'claude-fable', name: 'Claude Fable 5.2', backend: 'anthropic', unavailable: 'Web chat only' },
  { id: 'gpt-astra', name: 'GPT-6.2 Astra', backend: 'openai', unavailable: 'Web chat only' },
];

export const LockedModels: Story = () => <Composer initial="claude-opus" locked={LOCKED} />;

/** A chat saved on a model that is now locked. */
export const LockedCurrentModel: Story = () => <Composer initial="claude-fable" locked={LOCKED} />;

/** A source a build adds through modelSourceExtensions.ts: heading slot, aside, footer and its own select. */
function exampleSource(onPick: (model: ChatModelOption) => void, picked: string | null): ModelSource {
  const rows: ChatModelOption[] = [
    { id: 'example-large', name: 'Example Large', engine: 'example' },
    { id: 'example-small', name: 'Example Small', engine: 'example', unavailable: 'Sign in to use' },
  ];
  return {
    id: 'example',
    filter: { key: 'example', label: 'Example' },
    useGroups: () => [
      {
        key: 'example',
        label: 'Example engine',
        order: 50,
        location: 'example',
        rows,
        ...(picked ? { current: picked, chip: { suffix: 'Team', aria: ' on Example engine, Team' } } : {}),
        headingSlot: (
          <Chip size="sm" variant="soft">
            Team
          </Chip>
        ),
        headingAside: 'Team plan',
        footer: (
          <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1.5, pb: 0.5 }}>
            Billed to your plan.
          </Typography>
        ),
        mark: () => ({ icon: <SparkIcon />, label: 'Runs through the example engine' }),
        select: onPick,
      },
    ],
  };
}

function WithExample() {
  const [picked, setPicked] = useState<string | null>(null);
  // Built once: a picker's sources must not change while it is mounted.
  const [sources] = useState(() => [exampleSource(model => setPicked(model.id), null), ...BUILT_IN_MODEL_SOURCES]);
  return (
    <>
      <Composer initial="claude-opus" sources={sources} />
      <Typography level="body-xs" sx={{ px: 2 }}>
        Last pick through the example source: {picked ?? 'none'}
      </Typography>
    </>
  );
}

export const ExtraSource: Story = () => <WithExample />;

const AT = '2026-12-01T12:00:00.000Z';
const say = (id: string, role: 'user' | 'assistant', content: string, model?: string): ChatMessage => ({
  id,
  role,
  content,
  createdAt: AT,
  ...(model ? { model } : {}),
});

const THREAD: ChatMessage[] = [
  say('u1', 'user', 'Summarise the failing test.'),
  say('a1', 'assistant', 'The snapshot drifted after the date format change.', 'local:ollama:qwen3:8b'),
  say('u2', 'user', 'Now write the fix.'),
  say('a2', 'assistant', 'Updated the formatter to keep the ISO date.', 'claude-opus'),
];

function WithRouter({ children }: { children: ReactNode }) {
  const router: AnyRouter = createRouter({
    routeTree: createRootRoute({ component: () => <>{children}</> }),
    history: createMemoryHistory(),
  });
  return <RouterProvider router={router} />;
}

export const SwitchDividers: Story = () => (
  <WithRouter>
    <Box sx={{ maxWidth: 760, p: 2 }}>
      <MessageThread
        messages={THREAD}
        sessionId="story"
        streaming={false}
        onRespond={() => undefined}
        modelSwitches={modelSwitches(THREAD, { model: 'local:srv-abc123:llama3.3:70b' }, BUILT_IN_MODEL_SOURCES, {
          models: MODELS,
          servers: [gpu],
        })}
      />
    </Box>
  </WithRouter>
);

export default { title: 'Chat / Model picker' } satisfies StoryDefault;
