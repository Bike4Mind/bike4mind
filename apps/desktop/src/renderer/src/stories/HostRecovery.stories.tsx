import type { Story, StoryDefault } from './ladleTypes';
import Box from '@mui/joy/Box';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
  type AnyRouter,
} from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { HOST_STOPPED_STOP, type ChatMessage } from '@shared/chat';
import { MessageThread } from '../chat/MessageThread';

/*
 * What a conversation shows after the host stopped under it and the startup sweep settled it
 * (host/recovery/startupSweep). The messages are exactly what the sweep stores.
 */

const AT = '2026-11-30T12:00:00.000Z';

const prompt: ChatMessage = {
  id: 'p1',
  role: 'user',
  content: 'Clean the build folder and rerun the tests.',
  createdAt: AT,
};

const approvalNotice = (id: string, tool: string): ChatMessage => ({
  id: `host-stopped-approval-${id}`,
  role: 'user',
  system: true,
  hostStopped: true,
  content: `[The host stopped while \`${tool}\` was waiting for the user's approval. It did not run.]`,
  display: `The host stopped while \`${tool}\` was waiting for your approval, so it did not run.`,
  createdAt: AT,
});

const interruptedReply: ChatMessage = {
  id: 'host-stopped-p1',
  role: 'assistant',
  content: '',
  stopReason: HOST_STOPPED_STOP,
  createdAt: AT,
};

const replyWithFailedTool: ChatMessage = {
  id: 'r1',
  role: 'assistant',
  content: 'Removing the old build output first.',
  createdAt: AT,
  stopReason: HOST_STOPPED_STOP,
  toolCalls: [
    { id: 'c1', name: 'bash_execute', input: { command: 'rm -rf build' }, status: 'done' },
    {
      id: 'c2',
      name: 'bash_execute',
      input: { command: 'pnpm test' },
      status: 'error',
      error: 'The host stopped before this finished.',
    },
  ],
};

const parentPrompt: ChatMessage = {
  id: 'pp1',
  role: 'user',
  content: 'Split the migration across two helpers.',
  createdAt: AT,
};

const parentReply: ChatMessage = {
  id: 'pr1',
  role: 'assistant',
  content: 'Started a helper for the schema change.',
  createdAt: AT,
};

/** The report a parent gets for a child task the sweep blocked, as ChatService.reportRecoveredAgents stores it. */
const stoppedChildReport: ChatMessage = {
  id: 'report-1',
  role: 'user',
  system: true,
  content: 'The session you started, "Migrate the schema" (child-1), has finished. It was stopped before it finished.',
  display: 'The session "Migrate the schema" was stopped before it finished.',
  createdAt: AT,
  childReport: { sessionId: 'child-1', title: 'Migrate the schema', outcome: 'aborted' },
  reportedChildId: 'child-1',
};

function WithRouter({ children }: { children: ReactNode }) {
  const router: AnyRouter = createRouter({
    routeTree: createRootRoute({ component: () => <>{children}</> }),
    history: createMemoryHistory(),
  });
  return <RouterProvider router={router} />;
}

function Thread({ messages }: { messages: ChatMessage[] }) {
  return (
    <WithRouter>
      <Box sx={{ maxWidth: 760, p: 2 }}>
        <MessageThread
          messages={messages}
          sessionId="story"
          streaming={false}
          onRespond={() => undefined}
          onContinue={() => undefined}
        />
      </Box>
    </WithRouter>
  );
}

export const InterruptedTurn: Story = () => <Thread messages={[prompt, interruptedReply]} />;

export const InterruptedTool: Story = () => <Thread messages={[prompt, replyWithFailedTool]} />;

export const LostApproval: Story = () => (
  <Thread messages={[prompt, approvalNotice('a1', 'bash_execute'), interruptedReply]} />
);

export const ParentOfStoppedTask: Story = () => <Thread messages={[parentPrompt, parentReply, stoppedChildReport]} />;

export default { title: 'Chat / Host recovery' } satisfies StoryDefault;
