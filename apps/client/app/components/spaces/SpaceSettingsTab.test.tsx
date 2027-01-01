import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SpaceDetail } from '@client/app/hooks/data/spaces';

const h = vi.hoisted(() => ({ update: vi.fn(), remove: vi.fn(), navigate: vi.fn() }));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => h.navigate }));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useUpdateSpace: () => ({ mutate: h.update, isPending: false }),
  useDeleteSpace: () => ({ mutateAsync: h.remove, isPending: false }),
}));

import SpaceSettingsTab from './SpaceSettingsTab';

const appTheme = extendTheme({ ...getThemeConfig() });

const space = (viewerRole: SpaceDetail['viewerRole']) =>
  ({ id: 's1', name: 'Platform Team', description: 'Hello', viewerRole }) as SpaceDetail;

const renderTab = (viewerRole: SpaceDetail['viewerRole'] = 'owner') =>
  render(
    <CssVarsProvider theme={appTheme}>
      <SpaceSettingsTab space={space(viewerRole)} />
    </CssVarsProvider>
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.remove.mockResolvedValue(undefined);
});

describe('SpaceSettingsTab', () => {
  it('labels the name and description fields', () => {
    renderTab();
    expect(screen.getByLabelText('Name')).toHaveValue('Platform Team');
    expect(screen.getByLabelText('Description')).toHaveValue('Hello');
  });

  it('saves the trimmed edits', () => {
    renderTab();
    fireEvent.change(screen.getByTestId('space-settings-name-input'), { target: { value: ' Renamed ' } });
    fireEvent.click(screen.getByTestId('space-settings-save-btn'));
    expect(h.update).toHaveBeenCalledWith({ name: 'Renamed', description: 'Hello' });
  });

  it('offers delete to the owner only', () => {
    renderTab('admin');
    expect(screen.queryByTestId('space-delete-btn')).toBeNull();
  });

  it('holds the owner delete until the space name is typed', async () => {
    renderTab();
    fireEvent.click(screen.getByTestId('space-delete-btn'));
    expect(screen.getByTestId('space-delete-dialog')).toHaveTextContent(
      'They lose anything shared with this space, including notebooks, agents and data lakes.'
    );
    const confirmBtn = await screen.findByTestId('space-delete-dialog-confirm-btn');
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(screen.getByTestId('space-delete-dialog-typed-input'), { target: { value: 'Platform' } });
    expect(confirmBtn).toBeDisabled();
    expect(h.remove).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('space-delete-dialog-typed-input'), { target: { value: 'Platform Team' } });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(h.remove).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/spaces' }));
  });
});
