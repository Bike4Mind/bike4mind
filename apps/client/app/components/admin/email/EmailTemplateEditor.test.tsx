import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { api } from '@client/app/contexts/ApiContext';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import EmailTemplateEditor from './EmailTemplateEditor';

// The editor syncs form state from `existingTemplate` in an effect, so the mocked hooks must return
// referentially stable values or every render re-fires it.
const m = vi.hoisted(() => ({
  template: {
    id: 't1',
    name: 'Welcome',
    slug: 'welcome',
    subject: 'Hi {{userName}}',
    htmlContent: '<p>Hello {{userName}}</p>',
    category: 'marketing',
    isActive: true,
    preheader: 'Saved teaser',
  },
  query: { data: undefined as unknown, isLoading: false },
  mutation: { mutateAsync: vi.fn(() => Promise.resolve()), isPending: false },
}));
m.query.data = m.template;

vi.mock('@client/app/hooks/data/emailMarketing', () => ({
  useEmailTemplate: () => m.query,
  useCreateEmailTemplate: () => m.mutation,
  useUpdateEmailTemplate: () => m.mutation,
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn(), get: vi.fn() } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderEditor = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <EmailTemplateEditor templateId="t1" existingSlugs={[]} onBack={() => {}} onSaved={() => {}} />
      </CssVarsProvider>
    </QueryClientProvider>
  );

// jsdom's getComputedStyle ignores @media rules, so read the declarations emitted for the element's
// classes inside the `min-width` query for a breakpoint (0px is the phone-first base, 900px is md).
const declared = (testId: string, minWidth: string) => {
  const classes = Array.from(screen.getByTestId(testId).classList);
  const found: Record<string, string> = {};
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      if (
        !(rule instanceof CSSMediaRule) ||
        !rule.conditionText.replace(/\s/g, '').includes(`(min-width:${minWidth})`)
      ) {
        continue;
      }
      for (const inner of Array.from(rule.cssRules)) {
        if (!(inner instanceof CSSStyleRule) || !classes.some(c => inner.selectorText === `.${c}`)) continue;
        for (const name of Array.from(inner.style)) found[name] = inner.style.getPropertyValue(name);
      }
    }
  }
  return found;
};

describe('EmailTemplateEditor', () => {
  it('loads the saved preheader and sends an edited one, with its variables, in the save payload', async () => {
    renderEditor();
    const input = screen.getByTestId('email-template-preheader-input') as HTMLInputElement;
    expect(input.value).toBe('Saved teaser');
    expect(input.maxLength).toBe(255);

    fireEvent.change(input, { target: { value: 'Ends {{offerEndsAt}}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(m.mutation.mutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 't1',
          preheader: 'Ends {{offerEndsAt}}',
          variables: expect.arrayContaining(['offerEndsAt']),
        })
      )
    );
  });

  it('stacks the form and preview columns on a narrow window and splits them 50/50 from md up', () => {
    renderEditor();

    expect(declared('email-template-editor-columns', '0px')['flex-direction']).toBe('column');
    expect(declared('email-template-editor-form-column', '0px')).toMatchObject({ width: '100%' });
    expect(declared('email-template-editor-preview-column', '0px')).toMatchObject({ width: '100%' });

    expect(declared('email-template-editor-columns', '900px')['flex-direction']).toBe('row');
    expect(declared('email-template-editor-form-column', '900px')).toMatchObject({ width: '50%' });
    expect(declared('email-template-editor-preview-column', '900px')).toMatchObject({ width: '50%' });
  });

  it('hides the drag divider while stacked and shows it from md up', () => {
    renderEditor();

    expect(declared('email-template-editor-divider', '0px')['display']).toBe('none');
    expect(declared('email-template-editor-divider', '900px')['display']).toBe('flex');
  });

  it('lets the header and preview header wrap so their buttons cannot force a sideways scroll', () => {
    renderEditor();

    expect(getComputedStyle(screen.getByTestId('email-template-editor-header')).flexWrap).toBe('wrap');
    expect(getComputedStyle(screen.getByTestId('email-template-editor-preview-header')).flexWrap).toBe('wrap');
  });

  it('scrolls the stacked columns as one and lets the columns shrink below their content width', () => {
    renderEditor();

    expect(declared('email-template-editor-columns', '0px')['overflow-y']).toBe('auto');
    expect(declared('email-template-editor-columns', '900px')['overflow-y']).toBe('hidden');
    expect(getComputedStyle(screen.getByTestId('email-template-editor-form-column')).minWidth).toBe('0px');
    expect(getComputedStyle(screen.getByTestId('email-template-editor-preview-column')).minWidth).toBe('0px');
  });

  it('inserts an uploaded image into the HTML content and the preview', async () => {
    const url = 'https://cdn.example.com/email-assets/newsletters/2026-12/a.png';
    vi.mocked(api.post).mockResolvedValueOnce({ data: { key: 'k', url } });
    renderEditor();
    const file = new File([new Uint8Array([1])], 'logo.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('email-image-upload-input'), { target: { files: [file] } });
    const tag = `<img src="${url}" alt="" style="display:block;max-width:100%;height:auto;border:0;" />`;
    const textarea = screen.getByPlaceholderText('<html><body>Your email content here...</body></html>');
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toContain(tag));
    expect((textarea as HTMLTextAreaElement).value).toContain('<p>Hello {{userName}}</p>');
    expect(screen.getByTestId('email-image-preflight-btn')).toBeInTheDocument();
  });

  it('keeps edits made while an upload is in flight', async () => {
    const url = 'https://cdn.example.com/email-assets/newsletters/2026-12/b.png';
    let finishUpload: (value: { data: { key: string; url: string } }) => void = () => undefined;
    vi.mocked(api.post).mockReturnValueOnce(
      new Promise(resolve => {
        finishUpload = resolve;
      }) as ReturnType<typeof api.post>
    );
    renderEditor();
    const file = new File([new Uint8Array([1])], 'logo.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('email-image-upload-input'), { target: { files: [file] } });

    const subject = screen.getByPlaceholderText("What's New at {{appName}} - {{date}}") as HTMLInputElement;
    const textarea = screen.getByPlaceholderText(
      '<html><body>Your email content here...</body></html>'
    ) as HTMLTextAreaElement;
    fireEvent.change(subject, { target: { value: 'Edited subject' } });
    fireEvent.change(textarea, { target: { value: '<p>Edited body</p>' } });

    finishUpload({ data: { key: 'k', url } });
    const tag = `<img src="${url}" alt="" style="display:block;max-width:100%;height:auto;border:0;" />`;
    await waitFor(() => expect(textarea.value).toContain(tag));
    expect(textarea.value).toContain('<p>Edited body</p>');
    expect(subject.value).toBe('Edited subject');
  });

  it('inserts a library image with its escaped alt text and display width at the caret', async () => {
    const url = 'https://cdn.example.com/email-assets/newsletters/2026-12/c.png';
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        items: [
          {
            id: 'a1',
            key: 'email-assets/newsletters/2026-12/c.png',
            url,
            contentType: 'image/png',
            bytes: 2048,
            width: 1200,
            height: 600,
            products: [],
            originalName: 'hero.png',
            createdAt: '2026-12-01T00:00:00.000Z',
            large: false,
          },
        ],
        nextCursor: null,
        products: [],
      },
    });
    renderEditor();
    const textarea = screen.getByPlaceholderText(
      '<html><body>Your email content here...</body></html>'
    ) as HTMLTextAreaElement;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(screen.getByTestId('email-image-library-open-btn'));
    fireEvent.click(await screen.findByTestId('email-image-library-card'));
    fireEvent.change(screen.getByTestId('email-image-library-alt-input'), { target: { value: 'Our "new" logo' } });
    fireEvent.click(screen.getByTestId('email-image-library-insert-btn'));
    await waitFor(() =>
      expect(textarea.value).toBe(
        `<img src="${url}" alt="Our &quot;new&quot; logo" width="600" style="display:block;max-width:100%;height:auto;border:0;" />` +
          '<p>Hello {{userName}}</p>'
      )
    );
  });
});
