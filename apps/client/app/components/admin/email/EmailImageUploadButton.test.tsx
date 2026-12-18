import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EmailImageUploadButton from './EmailImageUploadButton';

const m = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: m.post } }));

const appTheme = extendTheme({ ...getThemeConfig() });

const setup = () => {
  const onUploaded = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <EmailImageUploadButton onUploaded={onUploaded} />
    </CssVarsProvider>
  );
  const choose = (file: File) =>
    fireEvent.change(screen.getByTestId('email-image-upload-input'), { target: { files: [file] } });
  return { onUploaded, choose };
};

describe('EmailImageUploadButton', () => {
  beforeEach(() => {
    m.post.mockReset();
  });

  it('uploads the raw file with its type and reports the returned URL', async () => {
    const url = 'https://cdn.example.com/email-assets/newsletters/2026-12/a.png';
    m.post.mockResolvedValue({ data: { key: 'k', url } });
    const { onUploaded, choose } = setup();
    const file = new File([new Uint8Array([1, 2, 3])], 'logo.png', { type: 'image/png' });
    choose(file);
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(url));
    expect(m.post).toHaveBeenCalledWith('/api/admin/email/assets', file, { headers: { 'Content-Type': 'image/png' } });
    expect(screen.queryByTestId('email-image-upload-error')).toBeNull();
  });

  it('rejects an SVG without calling the server', () => {
    const { onUploaded, choose } = setup();
    choose(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
    expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(/PNG, JPEG, GIF or WebP/);
    expect(m.post).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('rejects a file over 1 MB without calling the server', () => {
    const { choose } = setup();
    choose(new File([new Uint8Array(2 * 1024 * 1024)], 'big.jpg', { type: 'image/jpeg' }));
    expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(/larger than 1 MB/);
    expect(m.post).not.toHaveBeenCalled();
  });

  it('shows the server error when the upload is refused', async () => {
    m.post.mockRejectedValue(new Error('File contents do not match a PNG, JPEG, GIF or WebP image'));
    const { onUploaded, choose } = setup();
    choose(new File(['not really'], 'fake.png', { type: 'image/png' }));
    await waitFor(() =>
      expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(/File contents do not match/)
    );
    expect(onUploaded).not.toHaveBeenCalled();
  });
});
