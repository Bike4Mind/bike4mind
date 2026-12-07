import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IProjectDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const updateProject = vi.hoisted(() => vi.fn());
vi.mock('@client/app/hooks/data/projects', () => ({
  useUpdateProject: () => ({ mutate: updateProject, isPending: false }),
}));

import ProjectEditModal from './EditModal';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const existing = { id: 'proj-1', name: 'Atlas', description: 'Notes' } as unknown as IProjectDocument;

const renameTo = (name: string) => {
  render(
    <TestWrapper>
      <ProjectEditModal open setOpen={vi.fn()} project={existing} />
    </TestWrapper>
  );
  fireEvent.change(within(screen.getByTestId('name-input')).getByRole('textbox'), { target: { value: name } });
  fireEvent.click(screen.getByTestId('update-project-btn'));
};

describe('ProjectEditModal name validation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects a whitespace-only name with the required message and does not update', async () => {
    renameTo('  ');
    expect(await screen.findByText('Project name is required.')).toBeInTheDocument();
    expect(updateProject).not.toHaveBeenCalled();
  });

  it('saves a valid rename', async () => {
    renameTo('Atlas 2');
    await waitFor(() => expect(updateProject).toHaveBeenCalledOnce());
    expect(updateProject.mock.calls[0][0]).toMatchObject({ id: 'proj-1', name: 'Atlas 2' });
  });
});

describe('ProjectEditModal dialog name', () => {
  it('exposes the dialog under its visible title', () => {
    render(
      <TestWrapper>
        <ProjectEditModal open setOpen={vi.fn()} project={existing} />
      </TestWrapper>
    );
    expect(screen.getByRole('dialog', { name: 'Edit Project' })).toBeInTheDocument();
  });
});

describe('ProjectEditModal long description layout', () => {
  it('scrolls only the form box, keeping Cancel and Save outside it', () => {
    render(
      <TestWrapper>
        <ProjectEditModal open setOpen={vi.fn()} project={existing} />
      </TestWrapper>
    );
    const form = screen.getByTestId('project-edit-modal-form');
    expect(getComputedStyle(form).overflowY).toBe('auto');
    expect(getComputedStyle(form.parentElement!).minHeight).toBe('0px');
    expect(form).toContainElement(screen.getByTestId('description-textarea'));
    expect(form).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }));
    expect(form).not.toContainElement(screen.getByTestId('update-project-btn'));
    expect(form).not.toContainElement(screen.getByRole('heading', { name: 'Edit Project' }));
  });
});
