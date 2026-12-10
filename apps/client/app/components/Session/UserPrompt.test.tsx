// @vitest-environment jsdom
import { it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';
import UserPrompt from './UserPrompt';

vi.mock('./ImageContainer', () => ({
  default: ({
    src,
    alt,
    imageAlts,
    onSendMessage,
  }: {
    src: string;
    alt?: string;
    imageAlts?: string[];
    onSendMessage?: (...args: unknown[]) => unknown;
  }) => (
    <img
      data-testid="loaded-image"
      data-image-alts={JSON.stringify(imageAlts)}
      src={src}
      alt={alt}
      onClick={() => onSendMessage?.('hi')}
    />
  ),
}));
vi.mock('@client/app/components/common/HighlightedCode', () => ({
  default: ({ code, search }: { code: string; search?: string }) => (
    <pre data-testid="highlighted-code" data-search={search}>
      {code}
    </pre>
  ),
}));
vi.mock('@client/app/hooks/useContentTruncation', () => ({
  useContentTruncation: ({ content }: { content: string }) => ({
    needsTruncation: false,
    isExpanded: false,
    toggleExpanded: vi.fn(),
    displayContent: content,
  }),
}));
vi.mock('./CodeBlockHeader', () => ({
  default: ({ children, code }: { children: React.ReactNode; code: string }) => (
    <div data-testid="code-block-header" data-code={code}>
      {children}
    </div>
  ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const ui = (prompt: string, onEdit = vi.fn(), onSendMessage = vi.fn(), search?: string) => (
  <CssVarsProvider theme={appTheme}>
    <UserPrompt prompt={prompt} messageFiles={[]} search={search} onEdit={onEdit} onSendMessage={onSendMessage} />
  </CssVarsProvider>
);

const IMAGE_PROMPT = 'look ![t](https://evil.example/a.png) here';

it('does not load a prompt image until the viewer approves it', () => {
  const { container } = render(ui(IMAGE_PROMPT));
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByTestId('reply-image-load-btn')).toHaveTextContent('evil.example');
});

it('keeps an approved image mounted when the parent re-renders with new callbacks', () => {
  const { rerender } = render(ui(IMAGE_PROMPT));
  fireEvent.click(screen.getByTestId('reply-image-load-btn'));
  const img = screen.getByTestId('loaded-image');
  rerender(ui(IMAGE_PROMPT, vi.fn(), vi.fn()));
  expect(screen.getByTestId('loaded-image')).toBe(img);
  expect(screen.queryByTestId('reply-image-load-btn')).toBeNull();
});

it('sends through the latest onSendMessage after a re-render', () => {
  const first = vi.fn();
  const latest = vi.fn();
  const { rerender } = render(ui(IMAGE_PROMPT, vi.fn(), first));
  fireEvent.click(screen.getByTestId('reply-image-load-btn'));
  rerender(ui(IMAGE_PROMPT, vi.fn(), latest));
  fireEvent.click(screen.getByTestId('loaded-image'));
  expect(latest).toHaveBeenCalledWith('hi');
  expect(first).not.toHaveBeenCalled();
});

it('highlights the search term in the prompt text', () => {
  const { container } = render(ui('a Rainbow over a rainbow', vi.fn(), vi.fn(), 'rainbow'));
  const marks = Array.from(container.querySelectorAll('mark')).map(mark => mark.textContent);
  expect(marks).toEqual(['Rainbow', 'rainbow']);
});

it.each([
  ['a heading', '# zebra crossing', 'h1 mark'],
  ['a list item', '- zebra crossing', 'li mark'],
  ['bold text', 'a **zebra** here', 'strong mark'],
  ['italic text', 'an *zebra* here', 'em mark'],
  ['link text', 'a [zebra](https://example.com) here', 'a mark'],
  ['inline code', 'a `zebra` here', 'code mark'],
])('highlights the search term in %s', (_, prompt, selector) => {
  const { container } = render(ui(prompt, vi.fn(), vi.fn(), 'zebra'));
  expect(container.querySelector(selector)).toHaveTextContent('zebra');
});

it('passes the search term to a prompt rendered as code', () => {
  render(ui('const zebra = 1;\nconst b = 2;\nconsole.log(zebra);', vi.fn(), vi.fn(), 'zebra'));
  expect(screen.getByTestId('highlighted-code')).toHaveAttribute('data-search', 'zebra');
});

it('marks nothing without a search term', () => {
  const { container } = render(ui('a rainbow'));
  expect(container.querySelector('mark')).toBeNull();
});

it('keeps an approved image mounted when the search term changes', () => {
  const { rerender, container } = render(ui(IMAGE_PROMPT));
  fireEvent.click(screen.getByTestId('reply-image-load-btn'));
  const img = screen.getByTestId('loaded-image');
  rerender(ui(IMAGE_PROMPT, vi.fn(), vi.fn(), 'look'));
  expect(screen.getByTestId('loaded-image')).toBe(img);
  expect(container.querySelector('mark')).toHaveTextContent('look');
});

it('still renders text and fenced code', () => {
  render(ui('hello world\n\n```ts\nconst a = 1;\n```'));
  expect(screen.getByText('hello world')).toBeInTheDocument();
  expect(screen.getByTestId('highlighted-code')).toHaveTextContent('const a = 1;');
  expect(screen.getByTestId('code-block-header')).toHaveAttribute('data-code', 'const a = 1;\n');
});

it('draws empty fences as empty code blocks, not the word undefined', () => {
  const { container } = render(ui('```\n```\n\n```ts\n```'));
  const blocks = screen.getAllByTestId('highlighted-code');
  expect(blocks).toHaveLength(2);
  blocks.forEach(block => expect(block).toBeEmptyDOMElement());
  screen.getAllByTestId('code-block-header').forEach(header => expect(header).toHaveAttribute('data-code', ''));
  expect(container.textContent).not.toContain('undefined');
});

it('labels an uploaded image thumbnail with its file name', () => {
  const files = [
    { id: 'f1', fileName: 'qa-red-square.png', mimeType: 'image/png', fileUrl: 'https://cdn.example/a.png' },
  ] as unknown as IFabFileDocument[];
  render(
    <CssVarsProvider theme={appTheme}>
      <UserPrompt prompt="see attached" messageFiles={files} onSendMessage={vi.fn()} />
    </CssVarsProvider>
  );
  expect(screen.getByTestId('loaded-image')).toHaveAttribute('alt', 'qa-red-square.png');
});

it('keeps the per-image labels aligned with the images when documents are attached too', () => {
  const files = [
    { id: 'f1', fileName: 'a.png', mimeType: 'image/png', fileUrl: 'https://cdn.example/a.png' },
    { id: 'f2', fileName: 'qa-note.txt', mimeType: 'text/plain', fileUrl: 'https://cdn.example/qa-note.txt' },
    { id: 'f3', fileName: 'b.png', mimeType: 'image/png', fileUrl: 'https://cdn.example/b.png' },
  ] as unknown as IFabFileDocument[];
  render(
    <CssVarsProvider theme={appTheme}>
      <UserPrompt prompt="see attached" messageFiles={files} onSendMessage={vi.fn()} />
    </CssVarsProvider>
  );
  const thumbnails = screen.getAllByTestId('loaded-image');
  expect(thumbnails.map(img => img.getAttribute('alt'))).toEqual(['a.png', 'b.png']);
  thumbnails.forEach(img => expect(img).toHaveAttribute('data-image-alts', JSON.stringify(['a.png', 'b.png'])));
});
