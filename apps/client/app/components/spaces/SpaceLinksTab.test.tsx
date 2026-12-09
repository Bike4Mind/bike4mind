import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ create: vi.fn(), revoke: vi.fn(), links: [] as unknown[] }));

vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpaceInviteLinks: () => ({ data: h.links, isError: false, hasNextPage: false }),
  useCreateSpaceInviteLink: () => ({ mutate: h.create, isPending: false }),
  useRevokeSpaceInviteLink: () => ({ mutateAsync: h.revoke }),
}));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => vi.fn() }));

import SpaceLinksTab, { linkExpiry, MAX_SPACE_LINK_DAYS, SPACE_LINK_EXPIRY_DAYS } from './SpaceLinksTab';

const appTheme = extendTheme({ ...getThemeConfig() });
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  h.links = [];
});

describe('Space link form expiry', () => {
  it('never offers more than 90 days', () => {
    expect(Math.max(...SPACE_LINK_EXPIRY_DAYS)).toBe(90);
  });

  it('caps the longest expiry inside 90 days of now', () => {
    const now = Date.now();
    expect(new Date(linkExpiry(500, now)).getTime() - now).toBeLessThanOrEqual(MAX_SPACE_LINK_DAYS * DAY_MS);
    expect(new Date(linkExpiry(90, now)).getTime() - now).toBeLessThan(MAX_SPACE_LINK_DAYS * DAY_MS);
  });

  it('sends the 90 day option as an expiry within the cap, with no permissions', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <SpaceLinksTab spaceId="s1" />
      </CssVarsProvider>
    );
    const before = Date.now();
    fireEvent.click(
      within(screen.getByTestId('space-link-expiry-select').parentElement as HTMLElement).getByRole('combobox')
    );
    fireEvent.click(screen.getByTestId('space-link-expiry-option-90'));
    fireEvent.click(screen.getByTestId('space-link-create-btn'));

    const body = h.create.mock.calls[0][0] as { expiresAt: string; permissions?: unknown };
    expect(body.permissions).toBeUndefined();
    const delta = new Date(body.expiresAt).getTime() - before;
    expect(delta).toBeLessThanOrEqual(MAX_SPACE_LINK_DAYS * DAY_MS);
    expect(delta).toBeGreaterThan(89 * DAY_MS);
  });

  it('passes the cap and parsed domains through', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <SpaceLinksTab spaceId="s1" />
      </CssVarsProvider>
    );
    fireEvent.change(screen.getByTestId('space-link-cap-input'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('space-link-domains-input'), { target: { value: '@Example.com, b.org' } });
    fireEvent.click(screen.getByTestId('space-link-create-btn'));
    expect(h.create.mock.calls[0][0]).toMatchObject({ available: 5, allowedDomains: ['example.com', 'b.org'] });
  });
});

describe('Space link create double-click guard', () => {
  const createTwice = () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <SpaceLinksTab spaceId="s1" />
      </CssVarsProvider>
    );
    const create = screen.getByTestId('space-link-create-btn');
    fireEvent.click(create);
    fireEvent.click(create);
    return create;
  };

  it('creates once when clicked again while the first request is pending', () => {
    createTwice();
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('creates again after the first request settles', () => {
    const create = createTwice();
    const options = h.create.mock.calls[0][1] as { onSettled: () => void };
    options.onSettled();
    fireEvent.click(create);
    expect(h.create).toHaveBeenCalledTimes(2);
  });
});

describe('Space link rows', () => {
  const linkRow = (overrides: Record<string, unknown>) => ({
    id: 'l1',
    link: 'https://app.test/share/t',
    createdAt: '2026-03-01T12:00:00.000Z',
    expiresAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
    remaining: 4,
    accepted: 1,
    allowedDomains: [],
    revokedAt: null,
    ...overrides,
  });
  const renderLinks = () =>
    render(
      <CssVarsProvider theme={appTheme}>
        <SpaceLinksTab spaceId="s1" />
      </CssVarsProvider>
    );

  it('shows the created date, expiry and joins left', () => {
    h.links = [linkRow({})];
    renderLinks();
    const text = screen.getByTestId('space-link-row-l1').textContent ?? '';
    expect(text).toContain(`Created ${new Date('2026-03-01T12:00:00.000Z').toLocaleDateString()}`);
    expect(text).toContain('1 joined, 4 left');
    expect(text).toContain('expires');
  });

  it('reads an uncapped link as no limit instead of the stored maximum', () => {
    h.links = [linkRow({ remaining: 999, accepted: 1 })];
    renderLinks();
    expect(screen.getByTestId('space-link-row-l1')).toHaveTextContent('1 joined, no limit');
    expect(screen.getByTestId('space-link-row-l1')).not.toHaveTextContent('999 left');
  });
});
