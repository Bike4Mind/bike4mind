import { useState } from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import type { ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import type { WebProject, WebProjectsState } from '@shared/webProjects';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { ProjectBreadcrumb } from '../chat/ProjectsSidebar';
import { SessionList, type SidebarWebProjects } from '../chat/SessionList';
import type { Story, StoryDefault } from './ladleTypes';

export default { title: 'Chat projects' } satisfies StoryDefault;

/*
 * The Chat sidebar's Projects block and the header breadcrumb, drawn by the real SessionList over
 * a stubbed host bridge, so every state can be seen without a signed-in, synced account. Add,
 * remove and create resolve against the stub after a short wait.
 */

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

const chat = (id: string, title: string, hours: number, notebookId?: string, extra: Partial<ChatSessionSummary> = {}) =>
  ({
    id,
    title,
    mode: 'chat',
    model: 'claude-sonnet',
    approvalMode: 'ask',
    reasoningEffort: 'default',
    messageCount: 4,
    createdAt: ago(hours),
    updatedAt: ago(hours),
    ...(notebookId && {
      importOrigin: { kind: 'b4m-web', sourceId: notebookId, importedAt: ago(hours), sourceUpdatedAt: ago(hours) },
    }),
    ...extra,
  }) as ChatSessionSummary;

const SESSIONS: ChatSessionSummary[] = [
  chat('pinned', 'Weekly status template', 30, 'nb-pinned', { pinned: true }),
  chat('pricing', 'Pricing page copy', 1, 'nb-pricing'),
  chat('email', 'Launch email draft', 3, 'nb-email'),
  chat('competitors', 'Competitor notes', 6, 'nb-competitors'),
  chat('faq', 'Launch FAQ', 7, 'nb-faq'),
  chat('press', 'Press kit outline', 8, 'nb-press'),
  chat('survey', 'Survey questions', 9, 'nb-survey'),
  chat('research', 'Interview themes', 50, 'nb-research'),
  chat('trip', 'Trip ideas for March', 2, 'nb-trip'),
  chat('recipes', 'Recipe swaps', 4),
  chat('landlord', 'Draft reply to landlord', 26, 'nb-landlord'),
];

const PROJECTS: WebProject[] = [
  {
    id: 'p-launch',
    name: 'Q3 launch plan',
    sessionIds: ['nb-pricing', 'nb-email', 'nb-competitors', 'nb-faq', 'nb-press', 'nb-survey'],
  },
  { id: 'p-research', name: 'Research', sessionIds: ['nb-research'] },
  { id: 'p-onboarding', name: 'Onboarding docs', sessionIds: [] },
];

function stubBridge() {
  const current = (window as unknown as { b4m?: Record<string, unknown> }).b4m ?? {};
  if (!current.host) {
    Object.assign(window, {
      b4m: { ...current, host: chatBackedHostBridge(), chat: { inspectWorktreeRemoval: async () => null } },
    });
  }
}

const wait = () => new Promise(resolve => setTimeout(resolve, 600));

function ProjectsFrame({
  state,
  activeId = 'pricing',
}: {
  state: Exclude<WebProjectsState, { status: 'off' }>;
  activeId?: string;
}) {
  useState(stubBridge);
  const [projects, setProjects] = useState(state.status === 'ready' ? state.projects : []);
  const [reveal, setReveal] = useState<{ sessionId: string; at: number }>();
  const notebookOf = (sessionId: string) =>
    SESSIONS.find(session => session.id === sessionId)?.importOrigin?.sourceId ?? '';
  const webProjects: SidebarWebProjects = {
    state: state.status === 'ready' ? { status: 'ready', projects } : state,
    onRetry: () => {},
    onCreate: async (name, sessionId) => {
      await wait();
      const id = `p-${projects.length + 1}`;
      setProjects(list => [...list, { id, name, sessionIds: sessionId ? [notebookOf(sessionId)] : [] }]);
      return id;
    },
    onAdd: async (sessionId, projectId) => {
      await wait();
      const notebookId = notebookOf(sessionId);
      setProjects(list =>
        list.map(project =>
          project.id === projectId ? { ...project, sessionIds: [...project.sessionIds, notebookId] } : project
        )
      );
      return true;
    },
    onRemove: async (sessionId, projectId) => {
      const notebookId = notebookOf(sessionId);
      setProjects(list =>
        list.map(project =>
          project.id === projectId
            ? { ...project, sessionIds: project.sessionIds.filter(id => id !== notebookId) }
            : project
        )
      );
      return true;
    },
    onNewChat: () => {},
    onOpenOnWeb: () => {},
  };
  const active = SESSIONS.find(session => session.id === activeId);
  const activeProject = projects.find(project => project.sessionIds.includes(active?.importOrigin?.sourceId ?? '-'));

  return (
    <Box sx={{ display: 'flex', position: 'fixed', inset: 0, bgcolor: 'background.body' }}>
      <SessionList
        sessions={SESSIONS}
        mode="chat"
        loading={false}
        activeId={activeId}
        statuses={new Map()}
        prSummaries={new Map()}
        collapsed={false}
        onToggleCollapsed={() => {}}
        onSelect={() => {}}
        onCreate={() => {}}
        onOpenMissionControl={() => {}}
        onCreateInProject={() => {}}
        onCreateInSection={() => {}}
        onDelete={() => {}}
        onTogglePin={() => {}}
        onToggleArchived={() => {}}
        onSetOrchestratorLabel={() => {}}
        onRename={() => {}}
        onExport={() => {}}
        userSections={EMPTY_SIDEBAR_SECTIONS}
        sectionActions={{
          create: () => {},
          rename: () => {},
          remove: () => {},
          move: () => {},
          moveMany: async () => [],
          createWith: async () => [],
        }}
        signedIn
        webProjects={webProjects}
        revealRequest={reveal}
      />
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <Box
          sx={{
            borderBottom: '1px solid',
            borderColor: 'divider',
            px: 2,
            py: 1.25,
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            minWidth: 0,
          }}
        >
          {activeProject && active && (
            <ProjectBreadcrumb
              name={activeProject.name}
              onReveal={() => setReveal({ sessionId: active.id, at: Date.now() })}
            />
          )}
          <Typography level="title-sm" noWrap sx={{ minWidth: 0 }}>
            {active?.title}
          </Typography>
        </Box>
        <Box sx={{ flex: 1, p: 3, maxWidth: 760, mx: 'auto', width: '100%' }}>
          <Typography level="body-sm" textColor="text.tertiary">
            Conversation
          </Typography>
        </Box>
      </Box>
    </Box>
  );
}

export const Ready: Story = () => <ProjectsFrame state={{ status: 'ready', projects: PROJECTS }} />;
export const NotInAProject: Story = () => (
  <ProjectsFrame state={{ status: 'ready', projects: PROJECTS }} activeId="trip" />
);
export const Loading: Story = () => <ProjectsFrame state={{ status: 'loading' }} activeId="trip" />;
export const Failed: Story = () => <ProjectsFrame state={{ status: 'error' }} activeId="trip" />;
