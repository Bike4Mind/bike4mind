import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ContentPreviewModal from './ContentPreviewModal';

const { mutate } = vi.hoisted(() => ({ mutate: vi.fn() }));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@client/app/hooks/data/blog', () => ({ usePublishBlog: () => ({ mutate, isPending: false }) }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: null }) }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn() } }));
vi.mock('@client/app/hooks/useBlogContentEnhancement', () => ({ useBlogContentEnhancement: () => ({}) }));
vi.mock('@client/app/hooks/useBlogImageGeneration', () => ({ useBlogImageGeneration: () => ({}) }));
vi.mock('@client/app/hooks/agent/useImageBrowser', () => ({ useImageBrowser: () => ({}) }));
vi.mock('../Agent/ImageBrowserModal', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
// The modal resets its form whenever initialTags is a new array, so keep one reference.
const TAGS: string[] = [];

const renderModal = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ContentPreviewModal
        open
        onClose={vi.fn()}
        initialTitle="Title"
        initialContent="Content"
        initialTags={TAGS}
        initialEditing
      />
    </CssVarsProvider>
  );

const dateInput = () => screen.getByTestId('preview-publish-date-input').querySelector('input') as HTMLInputElement;
const pick = (value: string) => fireEvent.change(dateInput(), { target: { value } });

// CI runs in UTC, where local time and UTC look the same, so each case runs ahead of and behind UTC.
describe.each([
  ['Asia/Singapore', '2026-12-24T02:00:00.000Z'],
  ['America/New_York', '2026-12-24T15:00:00.000Z'],
])('ContentPreviewModal publish date in %s', (timeZone, expectedInstant) => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = timeZone;
    mutate.mockClear();
  });

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('shows the time that was picked', () => {
    renderModal();
    pick('2026-12-23T10:00');
    expect(dateInput().value).toBe('2026-12-23T10:00');
  });

  it('keeps the time when only the date changes, and publishes that instant', () => {
    renderModal();
    pick('2026-12-23T10:00');
    pick(`2026-12-24T${dateInput().value.slice(-5)}`);
    expect(dateInput().value).toBe('2026-12-24T10:00');

    fireEvent.click(screen.getByTestId('publish-btn'));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(new Date(mutate.mock.calls[0][0].publishedAt).toISOString()).toBe(expectedInstant);
  });

  it('does not rewrite a half-typed year', () => {
    renderModal();
    pick('0002-12-23T10:00');
    expect(dateInput().value).toBe('0002-12-23T10:00');
  });

  it('stays empty and sends no date when none is picked', () => {
    renderModal();
    expect(dateInput().value).toBe('');

    fireEvent.click(screen.getByTestId('publish-btn'));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0].publishedAt).toBeUndefined();
  });
});
