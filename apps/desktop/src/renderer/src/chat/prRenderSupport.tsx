import { CssVarsProvider } from '@mui/joy/styles';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
import type { PrBarSnapshot, PrBarState, PrDisplayState, PrState, PrSummary } from '@shared/pullRequest';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { PrStatusBar } from './PrStatusBar';
import { SessionList } from './SessionList';

/** Test-only: the bar and a one-row sidebar rendered to markup, for the PR colour tests. */

export const STATES: { display: PrDisplayState; state: PrState; isDraft: boolean; queued?: boolean }[] = [
  { display: 'open', state: 'OPEN', isDraft: false },
  { display: 'draft', state: 'OPEN', isDraft: true },
  { display: 'queued', state: 'OPEN', isDraft: false, queued: true },
  { display: 'merged', state: 'MERGED', isDraft: false },
  { display: 'closed', state: 'CLOSED', isDraft: false },
];

const URL = 'https://github.com/example-org/widgets/pull/611';

function barState(state: PrState, isDraft: boolean, queued: boolean, overrides: Partial<PrBarSnapshot>): PrBarState {
  return {
    sessionId: 'session-1',
    binding: { owner: 'example-org', repo: 'widgets', number: 611, url: URL, source: 'shell', boundAt: '' },
    snapshot: {
      owner: 'example-org',
      repo: 'widgets',
      number: 611,
      url: URL,
      title: 'feat: ladder',
      author: 'octo-dev',
      state,
      isDraft,
      headRefName: 'feat/widget-ladder',
      headSha: 'sha-1',
      baseRefName: 'main',
      baseSha: 'base-1',
      additions: 1,
      deletions: 0,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      autoMergeArmed: false,
      checks: [],
      repoSettings: { autoMergeAllowed: false, allowedMethods: ['squash'] },
      viewer: 'octo-dev',
      fetchedAt: 0,
      ...overrides,
    },
    gh: 'ok',
    refreshing: false,
    autoMerge: queued ? { mode: null, queued: { position: 1 } } : { mode: null },
    autoFix: { status: 'off', attempts: 0, max: 5 },
    autoReview: { status: 'off', attempts: 0, max: 5 },
  };
}

// The fields the sidebar reads; the rest of a summary is irrelevant to a row's marker.
const SESSION = { id: 'session-1', title: 'Ladder', mode: 'code', messageCount: 1 } as ChatSessionSummary;

export function renderBar(
  mode: 'light' | 'dark',
  state: PrState,
  isDraft: boolean,
  queued = false,
  overrides: Partial<PrBarSnapshot> = {}
): string {
  return renderToStaticMarkup(
    <CssVarsProvider defaultMode={mode}>
      <PrStatusBar
        state={barState(state, isDraft, queued, overrides)}
        onDismiss={async () => ({ ok: true })}
        onRefresh={() => {}}
        onSetOption={async () => ({ ok: true })}
      />
    </CssVarsProvider>
  );
}

export function renderSidebar(
  pr: PrSummary | undefined,
  status: ChatSessionStatus = 'done',
  mode: 'light' | 'dark' = 'light'
): string {
  return renderToStaticMarkup(
    <CssVarsProvider defaultMode={mode}>
      <SessionList
        sessions={[SESSION]}
        mode="code"
        loading={false}
        activeId={null}
        statuses={new Map(status === 'done' ? [] : [[SESSION.id, status]])}
        prSummaries={new Map(pr ? [[SESSION.id, pr]] : [])}
        collapsed={false}
        onToggleCollapsed={() => {}}
        onSelect={() => {}}
        onCreate={() => {}}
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
      />
    </CssVarsProvider>
  );
}
