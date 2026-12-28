import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import NotionPagePicker, { type AllowedPage } from './NotionPagePicker';

const pages: AllowedPage[] = [
  { id: 'page-one', title: 'Roadmap', type: 'page', access: 'read' },
  { id: 'db-two', title: 'Bug tracker', type: 'database', access: 'readwrite' },
];

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn(async () => ({ data: { pages: pages.map(page => ({ ...page, hasChildren: false })) } })) },
}));

const theme = extendTheme({ ...getThemeConfig() });

describe('NotionPagePicker access level selects', () => {
  it('names each select after its page', async () => {
    render(
      <CssVarsProvider theme={theme}>
        <NotionPagePicker allowedPages={pages} excludedPageIds={[]} onSave={vi.fn()} saving={false} />
      </CssVarsProvider>
    );

    for (const page of pages) {
      const select = await screen.findByTestId(`notion-page-access-${page.id}`);
      expect(screen.getByRole('combobox', { name: `Access level for ${page.title}` })).toBe(
        within(select).getByRole('combobox')
      );
    }
  });
});
