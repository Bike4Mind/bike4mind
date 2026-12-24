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
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(url, expect.objectContaining({ url })));
    expect(m.post).toHaveBeenCalledWith('/api/admin/email/assets', file, {
      headers: { 'Content-Type': 'image/png' },
      params: { name: file.name },
    });
    expect(screen.queryByTestId('email-image-upload-error')).toBeNull();
    expect(screen.queryByTestId('email-image-upload-warning')).toBeNull();
  });

  it('rejects a WebP without calling the server', () => {
    const { choose } = setup();
    choose(new File([new Uint8Array([1])], 'photo.webp', { type: 'image/webp' }));
    expect(screen.getByTestId('email-image-upload-error').textContent).toBe(
      'Choose a PNG, JPEG or GIF image. SVG and WebP are not supported in email.'
    );
    expect(m.post).not.toHaveBeenCalled();
  });

  it('warns about a large image after inserting it, and clears the warning on the next pick', async () => {
    m.post.mockResolvedValue({
      data: { key: 'k', url: 'https://cdn.example.com/a.png', bytes: 300 * 1024, sizeWarning: true },
    });
    const { onUploaded, choose } = setup();
    choose(new File([new Uint8Array([1])], 'big.png', { type: 'image/png' }));
    await waitFor(() =>
      expect(screen.getByTestId('email-image-upload-warning').textContent).toBe(
        'This image is 300 KB. Images over 200 KB load slowly in email. Compress it if you can.'
      )
    );
    expect(onUploaded).toHaveBeenCalled();

    choose(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
    expect(screen.queryByTestId('email-image-upload-warning')).toBeNull();
  });

  it('never states a size at or under the threshold it warns about', async () => {
    m.post.mockResolvedValue({
      data: { key: 'k', url: 'https://cdn.example.com/a.png', bytes: 200 * 1024 + 1, sizeWarning: true },
    });
    const { choose } = setup();
    choose(new File([new Uint8Array([1])], 'big.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByTestId('email-image-upload-warning').textContent).toMatch(/is 201 KB/));
  });

  it.each([
    [422, /blocked by content moderation/],
    [503, /^Images can't be checked right now\. Try again in a few minutes\.$/],
  ])('shows specific copy for a %s response', async (status, copy) => {
    m.post.mockRejectedValue(Object.assign(new Error('Request failed'), { response: { status, data: {} } }));
    const { onUploaded, choose } = setup();
    choose(new File([new Uint8Array([1])], 'logo.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(copy));
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it.each([
    ['You have reached your daily image scanning allowance. Try again tomorrow.'],
    ['Rate limit exceeded. Try again in 30 seconds.'],
  ])('shows the server message for a 429, which more than one limit can send: %s', async message => {
    m.post.mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 429, data: { error: message } },
      })
    );
    const { onUploaded, choose } = setup();
    choose(new File([new Uint8Array([1])], 'logo.png', { type: 'image/png' }));
    await waitFor(() => expect(screen.getByTestId('email-image-upload-error').textContent).toBe(message));
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('rejects an SVG without calling the server', () => {
    const { onUploaded, choose } = setup();
    choose(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
    expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(/PNG, JPEG or GIF/);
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
    m.post.mockRejectedValue(new Error('File contents do not match a PNG, JPEG or GIF image'));
    const { onUploaded, choose } = setup();
    choose(new File(['not really'], 'fake.png', { type: 'image/png' }));
    await waitFor(() =>
      expect(screen.getByTestId('email-image-upload-error').textContent).toMatch(/File contents do not match/)
    );
    expect(onUploaded).not.toHaveBeenCalled();
  });
});
