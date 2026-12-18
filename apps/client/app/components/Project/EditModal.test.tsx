import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IProjectDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const updateProject = vi.hoisted(() => vi.fn());
const updateOptions = vi.hoisted(() => ({ onSuccess: undefined as ((project: unknown) => void) | undefined }));
vi.mock('@client/app/hooks/data/projects', () => ({
  useUpdateProject: (options: { onSuccess?: (project: unknown) => void }) => {
    updateOptions.onSuccess = options.onSuccess;
    return { mutate: updateProject, isPending: false };
  },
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

describe('ProjectEditModal reopen after close', () => {
  const nameValue = () => (within(screen.getByTestId('name-input')).getByRole('textbox') as HTMLInputElement).value;
  const descriptionValue = () => (screen.getByTestId('description-textarea').querySelector('textarea') as HTMLTextAreaElement).value;

  // Mirrors Card: the modal stays mounted, the parent flips open, and the project prop only updates after onSuccess.
  const Harness = () => {
    const [open, setOpen] = React.useState(true);
    const [project, setProject] = React.useState(existing);
    return (
      <TestWrapper>
        <button data-testid="reopen-btn" onClick={() => setOpen(true)} />
        <ProjectEditModal
          open={open}
          setOpen={setOpen}
          project={project}
          onSuccess={saved => {
            setProject(saved);
            setOpen(false);
          }}
        />
      </TestWrapper>
    );
  };

  it('shows the saved name and description when reopened right after a save', async () => {
    render(<Harness />);
    fireEvent.change(within(screen.getByTestId('name-input')).getByRole('textbox'), { target: { value: 'Atlas 2' } });
    fireEvent.change(within(screen.getByTestId('description-textarea')).getByRole('textbox'), {
      target: { value: 'New notes' },
    });

    act(() => updateOptions.onSuccess?.({ ...existing, name: 'Atlas 2', description: 'New notes' }));
    await waitFor(() => expect(screen.queryByTestId('name-input')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('reopen-btn'));
    expect(nameValue()).toBe('Atlas 2');
    expect(descriptionValue()).toBe('New notes');
  });

  it('discards unsaved edits on Cancel and shows the project values on reopen', async () => {
    render(<Harness />);
    fireEvent.change(within(screen.getByTestId('name-input')).getByRole('textbox'), { target: { value: 'Typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('name-input')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('reopen-btn'));
    expect(nameValue()).toBe('Atlas');
    expect(descriptionValue()).toBe('Notes');
  });
});
