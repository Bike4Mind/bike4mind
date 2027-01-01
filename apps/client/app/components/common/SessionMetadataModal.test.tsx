import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ISessionDocument } from '@bike4mind/common';

const h = vi.hoisted(() => ({ currentUser: { id: 'owner' } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: typeof h) => unknown) => selector(h),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ setSessionsMetaDataVersion: vi.fn() }),
}));
vi.mock('@client/app/utils/sessionsAPICalls', () => ({ updateSessionToServer: vi.fn() }));
vi.mock('@client/app/hooks/data/sessions', () => ({ useToggleFavoriteSession: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/data/favorites', () => ({ useCheckFavorite: () => ({ data: false }) }));

import SessionMetadataModal from './SessionMetadataModal';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderModal = (userId: string, users: Array<{ userId: string; permissions: string[] }> = []) => {
  h.currentUser = { id: userId };
  const session = { id: 's1', name: 'Notes', userId: 'owner', users, tags: [{ name: 'alpha', strength: 1 }] };
  render(
    <CssVarsProvider theme={appTheme}>
      <SessionMetadataModal session={session as unknown as ISessionDocument} onClose={vi.fn()} />
    </CssVarsProvider>
  );
};

describe('SessionMetadataModal write controls', () => {
  it('offers favorite and tag edits to someone who can update', () => {
    renderModal('owner');
    expect(screen.getByTestId('session-metadata-tag-add-btn')).toBeInTheDocument();
    expect(document.querySelector('.session-metadata-favorite-button')).not.toBeNull();
    expect(document.querySelector('.session-metadata-tag-remove-button')).not.toBeNull();
  });

  it('offers favorite, but no tag edits, to a direct read share', () => {
    renderModal('viewer', [{ userId: 'viewer', permissions: ['read'] }]);
    expect(document.querySelector('.session-metadata-favorite-button')).not.toBeNull();
    expect(screen.queryByTestId('session-metadata-tag-add-btn')).toBeNull();
    expect(document.querySelector('.session-metadata-tag-remove-button')).toBeNull();
  });

  it('hides them from a viewer, and keeps the tags readable', () => {
    renderModal('viewer');
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.queryByTestId('session-metadata-tag-add-btn')).toBeNull();
    expect(document.querySelector('.session-metadata-favorite-button')).toBeNull();
    expect(document.querySelector('.session-metadata-tag-remove-button')).toBeNull();
  });
});
