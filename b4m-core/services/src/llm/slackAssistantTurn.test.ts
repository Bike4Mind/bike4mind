import { describe, expect, it } from 'vitest';
import { SLACK_ASSISTANT_READ_TOOL_NAMES, type SlackAssistantBackend } from '@bike4mind/common';
import { resolveTurnSlackTools } from './slackAssistantTurn';

const backend = {} as SlackAssistantBackend;
const base = { backend, skipAutoOffers: false, userIntegrationsDisabled: false, deniedTools: undefined };

describe('resolveTurnSlackTools', () => {
  it('offers all four with the backend on an eligible turn', () => {
    expect(resolveTurnSlackTools(base)).toEqual({ backend, offer: [...SLACK_ASSISTANT_READ_TOOL_NAMES] });
  });

  it('gives nothing without a backend', () => {
    expect(resolveTurnSlackTools({ ...base, backend: null })).toEqual({ backend: undefined, offer: [] });
  });

  it('withholds the backend too when user integrations are off, so a named tool cannot reach Slack', () => {
    expect(resolveTurnSlackTools({ ...base, userIntegrationsDisabled: true })).toEqual({
      backend: undefined,
      offer: [],
    });
  });

  it('adds nothing on its own when auto-offers are suppressed, but keeps the backend for a caller that names them', () => {
    expect(resolveTurnSlackTools({ ...base, skipAutoOffers: true })).toEqual({ backend, offer: [] });
  });

  it('leaves out a tool the session denies', () => {
    expect(resolveTurnSlackTools({ ...base, deniedTools: ['read_thread'] }).offer).not.toContain('read_thread');
  });
});
