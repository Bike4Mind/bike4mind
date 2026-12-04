import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import {
  CHUNK_STALL_NOTICES,
  EXTRACTION_REFUSAL_NOTICES,
  NO_EXTRACTABLE_TEXT_NOTICE,
  type IFabFileDocument,
} from '@bike4mind/common';
import DataLakeViewer from './DataLakeViewer';

const useDataLakeFiles = vi.fn();
const useGetFabFileContent = vi.fn();

const mutationStub = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
vi.mock('@client/app/hooks/data/dataLakes', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/data/dataLakes')>()),
  useDataLakeFiles: (...args: unknown[]) => useDataLakeFiles(...args),
  useGetDataLakeArticles: () => ({ data: undefined, isLoading: false }),
  useReprocessFabFile: () => mutationStub(),
  useRemoveFileFromDataLake: () => mutationStub(),
}));

vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useGetFabFileContent: (...args: unknown[]) => useGetFabFileContent(...args),
}));

vi.mock('@client/app/components/Knowledge/MarkdownViewer', () => ({
  default: ({ content, stripFrontmatter }: { content?: string; stripFrontmatter?: boolean }) => (
    <div data-testid="mock-markdown" data-strip-frontmatter={String(Boolean(stripFrontmatter))}>
      {content}
    </div>
  ),
  UnmarkedCitedPassage: ({ passage }: { passage: string }) => (
    <div data-testid="markdown-cited-passage-fallback">{passage}</div>
  ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// No prefix-matching tag, so the file lands in the tree's "Uncategorized" bucket and is one click away.
const fabFile = (overrides: Partial<IFabFileDocument> = {}) =>
  ({
    id: 'ff1',
    fileName: 'quarterly.pdf',
    tags: [],
    ...overrides,
  }) as unknown as IFabFileDocument;

const openFile = async (file: IFabFileDocument) => {
  useDataLakeFiles.mockReturnValue({ data: { data: [file] }, isLoading: false, isError: false });
  render(
    <TestWrapper>
      <DataLakeViewer dataLakeId="lk1" dataLakeName="Sales" tagPrefix="sales:" />
    </TestWrapper>
  );
  await userEvent.click(screen.getByTestId('datalake-node-uncategorized'));
  await userEvent.click(screen.getByTestId(`datalake-file-${file.id}`));
};

describe('DataLakeViewer pipeline notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGetFabFileContent.mockReturnValue({ data: 'body', isLoading: false });
  });

  it('renders the stall notice and the owner note as two separate lines', async () => {
    await openFile(fabFile({ chunkStallReason: 'vectorizePaused', notes: 'Ask legal before sharing' }));

    const notice = screen.getByText(CHUNK_STALL_NOTICES.vectorizePaused, { exact: false });
    const ownerNote = screen.getByText('Ask legal before sharing');
    expect(notice).not.toBe(ownerNote);
    expect(notice.compareDocumentPosition(ownerNote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders the zero-chunk notice from noExtractableTextAt', async () => {
    await openFile(fabFile({ noExtractableTextAt: new Date('2026-08-01T00:00:00Z') }));

    expect(screen.getByText(NO_EXTRACTABLE_TEXT_NOTICE, { exact: false })).toBeTruthy();
  });

  it.each(['decompressedSizeExceeded', 'unopenableContainer'] as const)(
    'renders the refusal notice instead of the zero-chunk notice (%s)',
    async reason => {
      await openFile(
        fabFile({ noExtractableTextAt: new Date('2026-08-01T00:00:00Z'), extractionRefusalReason: reason })
      );

      expect(screen.getByText(EXTRACTION_REFUSAL_NOTICES[reason], { exact: false })).toBeTruthy();
      expect(screen.queryByText(NO_EXTRACTABLE_TEXT_NOTICE, { exact: false })).toBeNull();
    }
  );

  it('renders the owner note alone when the pipeline has nothing to say', async () => {
    await openFile(fabFile({ notes: 'Ask legal before sharing' }));

    expect(screen.getByText('Ask legal before sharing')).toBeTruthy();
    expect(screen.queryByText(CHUNK_STALL_NOTICES.vectorizePaused, { exact: false })).toBeNull();
    expect(screen.queryByText(NO_EXTRACTABLE_TEXT_NOTICE, { exact: false })).toBeNull();
  });
});

describe('DataLakeViewer tree counts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('counts a branch over multi-tagged files once per file', () => {
    const leaves = ['sales:legal:a', 'sales:legal:b', 'sales:legal:c', 'sales:legal:d'];
    const files = ['f1', 'f2', 'f3'].map(id =>
      fabFile({ id, fileName: `${id}.md`, tags: leaves.map(name => ({ name })) } as Partial<IFabFileDocument>)
    );
    useDataLakeFiles.mockReturnValue({ data: { data: files }, isLoading: false, isError: false });

    render(
      <TestWrapper>
        <DataLakeViewer dataLakeId="lk1" dataLakeName="Sales" tagPrefix="sales:" />
      </TestWrapper>
    );

    // Summing the four leaves read 12.
    expect(screen.getByTestId('datalake-node-sales')).toHaveTextContent(/^Sales3$/);
  });

  it('labels the prefix root with the lake name, not the humanized internal prefix', async () => {
    const files = [
      fabFile({ id: 'f1', fileName: 'a.md', tags: [{ name: 'gh-abc123:docs' }] } as Partial<IFabFileDocument>),
    ];
    useDataLakeFiles.mockReturnValue({ data: { data: files }, isLoading: false, isError: false });

    render(
      <TestWrapper>
        <DataLakeViewer dataLakeId="lk1" dataLakeName="acme/docs" tagPrefix="gh-abc123:" origin="connector-fed" />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-node-gh-abc123')).toHaveTextContent(/^acme\/docs1$/);
    await userEvent.click(screen.getByTestId('datalake-node-gh-abc123'));
    expect(screen.getByTestId('datalake-node-docs')).toHaveTextContent(/^Docs1$/);
    expect(screen.queryByText(/gh abc123/i)).toBeNull();
  });

  it('keeps the humanized root of a curated multi-segment prefix', () => {
    const files = [
      fabFile({ id: 'f1', fileName: 'a.md', tags: [{ name: 'acme:legal:nda' }] } as Partial<IFabFileDocument>),
    ];
    useDataLakeFiles.mockReturnValue({ data: { data: files }, isLoading: false, isError: false });

    render(
      <TestWrapper>
        <DataLakeViewer dataLakeId="lk1" dataLakeName="Legal Contracts" tagPrefix="acme:legal:" />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-node-acme')).toHaveTextContent(/^Acme1$/);
  });
});

describe('DataLakeViewer header', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDataLakeFiles.mockReturnValue({ data: { data: [] }, isLoading: false, isError: false });
  });

  it('titles the lake by default', () => {
    render(
      <TestWrapper>
        <DataLakeViewer dataLakeId="lk1" dataLakeName="Sales" tagPrefix="sales:" />
      </TestWrapper>
    );
    expect(screen.getByTestId('datalake-viewer-header')).toHaveTextContent('Sales');
  });

  it('drops its own title when the host already shows one', () => {
    render(
      <TestWrapper>
        <DataLakeViewer dataLakeId="lk1" dataLakeName="Sales" tagPrefix="sales:" showHeader={false} />
      </TestWrapper>
    );
    expect(screen.queryByTestId('datalake-viewer-header')).toBeNull();
    expect(screen.getByTestId('datalake-viewer')).toBeTruthy();
  });
});

describe('DataLakeViewer file content', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGetFabFileContent.mockReturnValue({ data: 'body', isLoading: false });
  });

  it('asks MarkdownViewer to strip frontmatter from the stored file', async () => {
    await openFile(fabFile());

    expect(screen.getByTestId('mock-markdown')).toHaveAttribute('data-strip-frontmatter', 'true');
  });
});
