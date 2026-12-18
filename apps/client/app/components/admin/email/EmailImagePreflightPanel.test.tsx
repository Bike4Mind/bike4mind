import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EmailImagePreflightPanel from './EmailImagePreflightPanel';

const m = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: m.post } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const ui = (html: string) => (
  <CssVarsProvider theme={appTheme}>
    <EmailImagePreflightPanel html={html} />
  </CssVarsProvider>
);

const GOOD = 'https://cdn.example.com/email-assets/newsletters/2026-12/a.png';
const BAD = 'https://example.com/missing.png';

describe('EmailImagePreflightPanel', () => {
  beforeEach(() => {
    m.post.mockReset();
  });

  it('lists each failing image with its reason', async () => {
    m.post.mockResolvedValue({
      data: {
        ok: false,
        results: [
          { src: GOOD, ok: true, status: 200, contentType: 'image/png' },
          { src: BAD, ok: false, reason: 'host-not-allowed' },
        ],
      },
    });
    const html = `<img src="${GOOD}"><img src="${BAD}">`;
    render(ui(html));
    fireEvent.click(screen.getByTestId('email-image-preflight-btn'));
    expect(await screen.findByTestId('email-image-preflight-summary')).toHaveTextContent('1 problem found');
    expect(m.post).toHaveBeenCalledWith('/api/admin/email/image-preflight', { html });
    expect(screen.getByTestId('email-image-preflight-result-0')).toHaveTextContent('OK');
    expect(screen.getByTestId('email-image-preflight-result-1')).toHaveTextContent(BAD);
    expect(screen.getByTestId('email-image-preflight-result-1')).toHaveTextContent(
      "Not hosted on this site's CDN or app host"
    );
  });

  it('shows an all-good summary', async () => {
    m.post.mockResolvedValue({ data: { ok: true, results: [{ src: GOOD, ok: true }] } });
    render(ui(`<img src="${GOOD}">`));
    fireEvent.click(screen.getByTestId('email-image-preflight-btn'));
    expect(await screen.findByTestId('email-image-preflight-summary')).toHaveTextContent('All 1 images OK.');
  });

  it('clears a stale result when the html changes', async () => {
    m.post.mockResolvedValue({ data: { ok: true, results: [{ src: GOOD, ok: true }] } });
    const { rerender } = render(ui(`<img src="${GOOD}">`));
    fireEvent.click(screen.getByTestId('email-image-preflight-btn'));
    await screen.findByTestId('email-image-preflight-summary');
    rerender(ui(`<img src="${BAD}">`));
    expect(screen.queryByTestId('email-image-preflight-summary')).toBeNull();
  });

  it('shows a request error', async () => {
    m.post.mockRejectedValue(new Error('Request failed'));
    render(ui('<p>x</p>'));
    fireEvent.click(screen.getByTestId('email-image-preflight-btn'));
    expect(await screen.findByTestId('email-image-preflight-error')).toHaveTextContent('Request failed');
  });
});
