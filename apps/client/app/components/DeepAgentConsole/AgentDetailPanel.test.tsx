import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { CharterSchema, type Handoff } from '@bike4mind/agents';
import { getThemeConfig } from '@client/app/utils/themes';
import AgentDetailPanel from './AgentDetailPanel';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

const theme = extendTheme(getThemeConfig());
const timestamp = '2026-06-10T18:39:47.000Z';
const charter = CharterSchema.parse({
  identity: {
    agentId: 'mission-1',
    ownerUserId: 'owner-1',
    name: 'Test mission',
    role: 'default',
    instantiatedAt: timestamp,
    schemaVersion: 1,
  },
  goal: { description: 'Review the project', successCriteria: [], deadlineKind: 'none' },
  drives: { curiosity: 0.5, progress: 0.5, social: 0.5, novelty: 0.5, caution: 0.5, aesthetic: 0.5 },
  blockers: ['Initial blocker'],
  updatedAt: timestamp,
});

describe('AgentDetailPanel', () => {
  it('renders the current pause reason from the handoff', () => {
    const reason = 'The owner can no longer use the billing organization.';
    const handoff: Handoff = {
      agentId: 'mission-1',
      wakeCount: 2,
      lastWakeAt: timestamp,
      lastActionSummary: 'Reviewed the outline',
      nextIntendedAction: '',
      openBlockers: [reason],
      updatedAt: timestamp,
    };

    render(
      <CssVarsProvider theme={theme}>
        <AgentDetailPanel
          detail={{ charter, handoff, episodes: [] }}
          onWake={vi.fn()}
          wakePending={false}
          wakeError={null}
        />
      </CssVarsProvider>
    );

    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.queryByText('Initial blocker')).toBeNull();
    expect(screen.queryByText('NEXT INTENDED ACTION')).toBeNull();
  });
});
