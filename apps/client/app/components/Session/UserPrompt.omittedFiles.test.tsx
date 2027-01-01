import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IFabFileDocument } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import UserPrompt from './UserPrompt';

const imageContainer = vi.hoisted(() => vi.fn((_props: { id?: string; src: string }) => null));
vi.mock('./ImageContainer', () => ({ default: imageContainer }));

vi.mock('@client/app/hooks/useContentTruncation', () => ({
  useContentTruncation: ({ content }: { content: string }) => ({
    needsTruncation: false,
    isExpanded: false,
    toggleExpanded: vi.fn(),
    displayContent: content,
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const show = (omittedFileCount: number | undefined, messageFiles: IFabFileDocument[] = []) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <UserPrompt
        prompt="see attached"
        messageFiles={messageFiles}
        omittedFileCount={omittedFileCount}
        onSendMessage={vi.fn()}
      />
    </CssVarsProvider>
  );

const image = (fields: object) =>
  ({
    id: 'f1',
    fileName: 'a.png',
    mimeType: 'image/png',
    fileUrl: 'https://cdn.example/a.png',
    ...fields,
  }) as unknown as IFabFileDocument;

describe('UserPrompt omitted attachments', () => {
  it.each([
    [1, "1 attachment isn't shared with you"],
    [3, "3 attachments aren't shared with you"],
  ])('says how many are left out: %i', (count, text) => {
    show(count);

    expect(screen.getByTestId('user-prompt-omitted-files')).toHaveTextContent(text);
  });

  it.each([0, undefined])('shows nothing for a count of %s', count => {
    show(count);

    expect(screen.queryByTestId('user-prompt-omitted-files')).not.toBeInTheDocument();
  });

  it('does not hand an image edit the id of a listing-only file', () => {
    show(0, [image({ listingOnly: true })]);

    expect(imageContainer.mock.lastCall?.[0]).toMatchObject({ id: undefined, src: 'https://cdn.example/a.png' });
  });

  it('hands over the id of a file the viewer holds', () => {
    show(0, [image({ userId: 'u1' })]);

    expect(imageContainer.mock.lastCall?.[0]).toMatchObject({ id: 'f1' });
  });
});

describe('UserPrompt document chip', () => {
  const pdf = image({ fileName: 'plan.pdf', mimeType: 'application/pdf', listingOnly: true });

  it('opens the file in the chat viewer', () => {
    useSessionLayout.setState({ layout: 'hide', previewFile: null, selectedArtifactId: undefined });
    show(0, [pdf]);

    fireEvent.click(screen.getByRole('button', { name: 'Open plan.pdf' }));

    expect(useSessionLayout.getState()).toMatchObject({
      layout: 'vertical',
      previewFile: pdf,
      selectedArtifactId: 'f1',
    });
  });

  it.each(['dockRight', 'dockBottom'] as const)('is not a button when the chat is docked (%s)', layout => {
    useSessionLayout.setState({ layout });
    show(0, [pdf]);

    expect(screen.getByTestId('user-prompt-file-chip')).toHaveTextContent('plan.pdf');
    expect(screen.queryByRole('button', { name: 'Open plan.pdf' })).not.toBeInTheDocument();
  });
});
