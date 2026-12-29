import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { Typography } from '@mui/joy';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { DataTable, type DataColumn, type DataTableProps } from './DataTable';
import type { AdminSelection } from './BulkActionBar';

const theme = extendTheme({ ...getThemeConfig() });
type Row = { id: string; count: number };
const rows = Array.from({ length: 101 }, (_, index) => ({ id: String(index + 1), count: 101 - index }));
const columns: DataColumn<Row>[] = [
  { id: 'count', label: 'Count', render: row => row.count, sortValue: row => row.count, numeric: true },
];
const defaults = { rows, columns, getRowId: (row: Row) => row.id, label: 'Accounts', onRetry: vi.fn() };
const renderTable = (props: Partial<DataTableProps<Row>> = {}) =>
  render(
    <CssVarsProvider theme={theme}>
      <DataTable {...defaults} {...props} />
    </CssVarsProvider>
  );
const tableRows = () => within(screen.getByTestId('admin-data-table')).getAllByRole('row').slice(1);

function StatefulTable({ children }: { children?: ReactNode }) {
  const [selection, setSelection] = useState<AdminSelection>({ mode: 'explicit', ids: [] });
  return (
    <CssVarsProvider theme={theme}>
      <DataTable {...defaults} selection={selection} onSelectionChange={setSelection} />
      {children}
    </CssVarsProvider>
  );
}

describe('DataTable', () => {
  it('renders a server page without slicing or locally sorting it', () => {
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();
    renderTable({
      rows: rows.slice(25, 50),
      selection: { mode: 'allMatching' },
      onSelectionChange: vi.fn(),
      pagination: { page: 2, pageSize: 25, total: 101, onPageChange, onPageSizeChange },
    });
    expect(tableRows()).toHaveLength(25);
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-26');
    expect(screen.getByTestId('admin-table-range')).toHaveTextContent('26 to 50 of 101');
    expect(screen.queryByTestId('admin-table-sort-count-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(onPageChange).toHaveBeenLastCalledWith(3);
    fireEvent.click(screen.getByTestId('admin-table-previous-btn'));
    expect(onPageChange).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByTestId('admin-table-page-size'));
    fireEvent.click(screen.getByTestId('admin-table-page-size-50'));
    expect(onPageSizeChange).toHaveBeenCalledWith(50);
  });

  it('drops its own border when it is the body of a card', () => {
    const { unmount } = renderTable();
    const framed = getComputedStyle(screen.getByTestId('admin-data-table-frame'));
    expect(framed.borderWidth).toBe('1px');
    unmount();
    renderTable({ framed: false });
    const frame = screen.getByTestId('admin-data-table-frame');
    expect(frame).toHaveAttribute('data-framed', 'false');
    expect(getComputedStyle(frame).borderWidth).toBe('0px');
  });

  it('stripes alternate rows only when asked', () => {
    // jsdom does not resolve the stripe's CSS variable, so look for Joy's stripe rule under this table's
    // own Emotion class. Injected <style> tags outlive unmount, so a global scan would see an earlier render.
    const hasStripeRule = () => {
      const css = Array.from(document.querySelectorAll('style'), style => style.textContent ?? '').join('');
      return Array.from(screen.getByTestId('admin-data-table').classList)
        .filter(cls => cls.startsWith('css-'))
        .some(cls => new RegExp(`\\.${cls}(?![\\w-])[^{}]*\\{[^}]*--TableRow-stripeBackground`).test(css));
    };
    const { unmount } = renderTable({ stripe: 'odd' });
    expect(hasStripeRule()).toBe(true);
    unmount();
    renderTable();
    expect(hasStripeRule()).toBe(false);
  });

  it('offers a way back from an empty server page past the end', () => {
    const onPageChange = vi.fn();
    renderTable({
      rows: [],
      pagination: { page: 3, pageSize: 25, total: 40, onPageChange, onPageSizeChange: vi.fn() },
    });
    expect(screen.getByTestId('admin-empty-state')).toHaveTextContent('No records on this page');
    fireEvent.click(screen.getByTestId('admin-table-first-page-btn'));
    expect(onPageChange).toHaveBeenCalledWith(1);
  });

  it('toggles the focused row with x, not inputs or modified keys', () => {
    render(<StatefulTable />);
    const row = screen.getByTestId('admin-table-row-1');
    expect(row).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(row, { key: 'x', ctrlKey: true });
    expect(row).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(row, { key: 'x' });
    expect(row).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox'), { key: 'x' });
    expect(row).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(row, { key: 'x' });
    expect(row).toHaveAttribute('aria-selected', 'false');
  });

  it('marks the active row independently of bulk selection', () => {
    renderTable({
      rows: rows.slice(0, 2),
      activeRowId: '1',
      selection: { mode: 'explicit', ids: ['2'] },
      onSelectionChange: vi.fn(),
    });
    expect(screen.getByTestId('admin-table-row-1')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('admin-table-row-1')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('admin-table-row-2')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('admin-table-row-2')).toHaveAttribute('aria-selected', 'true');
  });

  it('runs a row shortcut on the focused row only for a plain, fresh key press', () => {
    const accept = vi.fn();
    const override = vi.fn();
    renderTable({
      rows: rows.slice(0, 2),
      rowShortcuts: row => (row.id === '1' ? { a: accept, o: override } : {}),
    });
    const row = screen.getByTestId('admin-table-row-1');
    expect(row).toHaveAttribute('tabindex', '0');
    expect(row).toHaveAttribute('aria-keyshortcuts', 'a o');
    expect(screen.getByTestId('admin-table-row-2')).not.toHaveAttribute('aria-keyshortcuts');
    fireEvent.keyDown(row, { key: 'a', metaKey: true });
    fireEvent.keyDown(row, { key: 'a', ctrlKey: true });
    fireEvent.keyDown(row, { key: 'a', altKey: true });
    fireEvent.keyDown(row, { key: 'a', repeat: true });
    fireEvent.keyDown(row, { key: 'a', isComposing: true });
    fireEvent.keyDown(row, { key: 'A', shiftKey: true });
    expect(accept).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: 'A' });
    expect(accept).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(row, { key: 'o' });
    expect(override).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByTestId('admin-table-row-2'), { key: 'a' });
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it('ignores a row shortcut typed into an input inside the row', () => {
    const accept = vi.fn();
    renderTable({
      rows: rows.slice(0, 1),
      columns: [{ id: 'note', label: 'Note', render: () => <input data-testid="row-input" /> }],
      rowShortcuts: () => ({ a: accept }),
    });
    fireEvent.keyDown(screen.getByTestId('row-input'), { key: 'a' });
    expect(accept).not.toHaveBeenCalled();
  });

  it('leaves rows unfocusable and keys inert without rowShortcuts', () => {
    renderTable({ rows: rows.slice(0, 1) });
    const row = screen.getByTestId('admin-table-row-1');
    expect(row).not.toHaveAttribute('tabindex');
    expect(row).not.toHaveAttribute('aria-keyshortcuts');
  });

  it('ignores x and disables every checkbox while selection is disabled', () => {
    const onSelectionChange = vi.fn();
    renderTable({ selection: { mode: 'explicit', ids: [] }, onSelectionChange, selectionDisabled: true });
    const row = screen.getByTestId('admin-table-row-1');

    fireEvent.keyDown(row, { key: 'x' });
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox')).toBeDisabled();
    expect(within(screen.getByTestId('admin-table-select-page')).getByRole('checkbox')).toBeDisabled();
  });

  it('renders every supplied row without local pagination when the caller owns paging', () => {
    renderTable({ pagination: false });
    expect(tableRows()).toHaveLength(101);
    expect(screen.queryByTestId('admin-table-page-size')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-table-previous-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-table-next-btn')).not.toBeInTheDocument();
  });

  it('paginates the complete result at 25, 50 and 100 rows', () => {
    renderTable();
    expect(tableRows()).toHaveLength(25);
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-26');
    fireEvent.click(screen.getByTestId('admin-table-page-size'));
    fireEvent.click(screen.getByTestId('admin-table-page-size-50'));
    expect(tableRows()).toHaveLength(50);
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-1');
    fireEvent.click(screen.getByTestId('admin-table-page-size'));
    fireEvent.click(screen.getByTestId('admin-table-page-size-100'));
    expect(tableRows()).toHaveLength(100);
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(tableRows()).toHaveLength(1);
    expect(screen.getByTestId('admin-table-next-btn')).toBeDisabled();
  });

  it('sorts the whole result numerically and resets the page', () => {
    renderTable();
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    fireEvent.click(screen.getByTestId('admin-table-sort-count-btn'));
    expect(tableRows()[0]).toHaveTextContent('1');
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-101');
    expect(screen.getByTestId('admin-table-sort-count-btn').closest('th')).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(screen.getByTestId('admin-table-sort-count-btn'));
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-1');
    expect(screen.getByTestId('admin-table-sort-count-btn').closest('th')).toHaveAttribute('aria-sort', 'descending');
  });

  it('preserves selections across pages and toggles only visible rows', () => {
    render(<StatefulTable />);
    fireEvent.click(within(screen.getByTestId('admin-table-select-page')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(within(screen.getByTestId('admin-table-select-26')).getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(within(screen.getByTestId('admin-table-select-26')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('admin-table-previous-btn'));
    expect(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox')).toBeChecked();
    fireEvent.click(within(screen.getByTestId('admin-table-select-page')).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(within(screen.getByTestId('admin-table-select-26')).getByRole('checkbox')).toBeChecked();
  });

  it('deselects one row from all matching without dropping other pages', () => {
    const change = vi.fn();
    renderTable({ selection: { mode: 'allMatching' }, onSelectionChange: change });
    fireEvent.click(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox'));
    expect(change).toHaveBeenCalledWith({ mode: 'explicit', ids: rows.slice(1).map(row => row.id) });
  });

  it('never activates the row from a click in the selection cell, enabled or disabled', () => {
    const activate = vi.fn();
    const onSelectionChange = vi.fn();
    const props = { selection: { mode: 'explicit' as const, ids: [] }, onSelectionChange, onRowActivate: activate };
    const rendered = renderTable({ ...props, selectionDisabled: true });
    fireEvent.click(screen.getByTestId('admin-table-select-1'));
    fireEvent.click(screen.getByTestId('admin-table-select-1').closest('td') as HTMLElement);
    expect(activate).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId('admin-table-row-1')).getByText('101'));
    expect(activate).toHaveBeenCalledOnce();

    activate.mockClear();
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} {...props} />
      </CssVarsProvider>
    );
    fireEvent.click(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox'));
    expect(onSelectionChange).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
  });

  it('advertises the x shortcut only while selection is enabled', () => {
    const selection = { mode: 'explicit' as const, ids: [] };
    const rendered = renderTable({ selection, onSelectionChange: vi.fn(), selectionDisabled: true });
    expect(screen.getByTestId('admin-table-row-1')).not.toHaveAttribute('aria-keyshortcuts');
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} selection={selection} onSelectionChange={vi.fn()} />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('admin-table-row-1')).toHaveAttribute('aria-keyshortcuts', 'x');
  });

  it('activates rows with click and keyboard while isolating cell controls', () => {
    const activate = vi.fn();
    const cellClick = vi.fn();
    renderTable({
      onRowActivate: activate,
      columns: [
        {
          id: 'action',
          label: 'Action',
          render: row => (
            <button data-testid={`action-${row.id}`} onClick={cellClick}>
              Open
            </button>
          ),
        },
      ],
    });
    fireEvent.click(screen.getByTestId('admin-table-row-1'));
    fireEvent.keyDown(screen.getByTestId('admin-table-row-2'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('admin-table-row-3'), { key: ' ' });
    fireEvent.click(screen.getByTestId('action-1'));
    expect(activate.mock.calls.map(call => call[0].id)).toEqual(['1', '2', '3']);
    expect(cellClick).toHaveBeenCalledOnce();
  });

  it('does not activate a row when the click ends a text selection inside it', () => {
    const activate = vi.fn();
    renderTable({ onRowActivate: activate });
    const row = document.querySelector<HTMLElement>('tr[data-row-id="1"]');
    if (!row) throw new Error('row 1 not rendered');

    const range = document.createRange();
    range.selectNodeContents(row);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.click(row);
    expect(activate).not.toHaveBeenCalled();

    selection?.removeAllRanges();
    fireEvent.click(row);
    expect(activate).toHaveBeenCalledOnce();
  });

  it('ignores clicks from portalled cell content such as a row menu', () => {
    const activate = vi.fn();
    renderTable({
      onRowActivate: activate,
      columns: [
        {
          id: 'menu',
          label: 'Menu',
          render: row =>
            row.id === '1' &&
            createPortal(
              <>
                <div role="menuitem" data-testid="portal-item">
                  Approve
                </div>
                {/* Matches no CELL_CONTROLS selector, so only the contains() check stops it. */}
                <div data-testid="portal-popover">Details</div>
              </>,
              document.body
            ),
        },
      ],
    });
    fireEvent.click(screen.getByTestId('portal-item'));
    fireEvent.click(screen.getByTestId('portal-popover'));
    expect(activate).not.toHaveBeenCalled();
  });

  it('shows skeletons, actionable empty and actionable error states', () => {
    const retry = vi.fn();
    const rendered = renderTable({ loading: true, onRetry: retry });
    expect(screen.getAllByTestId('admin-table-skeleton-row')).toHaveLength(5);
    expect(screen.getByTestId('admin-table-next-btn')).toBeDisabled();
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} rows={[]} onRetry={retry} />
      </CssVarsProvider>
    );
    fireEvent.click(screen.getByTestId('admin-table-refresh-btn'));
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} error="Request failed" onRetry={retry} />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('admin-error-state')).toHaveTextContent('Request failed');
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('offers a way back to page 1 from the error state only past page 1', () => {
    const onPageChange = vi.fn();
    const pagination = (page: number) => ({ page, pageSize: 25, total: 0, onPageChange, onPageSizeChange: vi.fn() });
    const rendered = renderTable({ error: 'Could not load', pagination: pagination(2) });
    fireEvent.click(screen.getByTestId('admin-error-first-page-btn'));
    expect(onPageChange).toHaveBeenCalledWith(1);
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} error="Could not load" pagination={pagination(1)} />
      </CssVarsProvider>
    );
    expect(screen.queryByTestId('admin-error-first-page-btn')).toBeNull();
  });

  it('clamps pagination when a filter shrinks the result', () => {
    const rendered = renderTable();
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} rows={rows.slice(0, 2)} />
      </CssVarsProvider>
    );
    expect(tableRows()).toHaveLength(2);
    expect(screen.getByTestId('admin-table-previous-btn')).toBeDisabled();
  });

  it('returns to the first page when the reset key changes', () => {
    const rendered = renderTable({ pageResetKey: 'all' });
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-51');
    rendered.rerender(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} rows={rows.slice(0, 60)} pageResetKey="filtered" />
      </CssVarsProvider>
    );
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-1');
    expect(screen.getByTestId('admin-table-previous-btn')).toBeDisabled();
  });

  it('selects a range with Shift-click and toggles the focused row with x', () => {
    render(<StatefulTable />);
    fireEvent.click(within(screen.getByTestId('admin-table-select-2')).getByRole('checkbox'));
    fireEvent.click(within(screen.getByTestId('admin-table-select-5')).getByRole('checkbox'), { shiftKey: true });
    for (const id of ['2', '3', '4', '5']) {
      expect(within(screen.getByTestId(`admin-table-select-${id}`)).getByRole('checkbox')).toBeChecked();
    }
    expect(within(screen.getByTestId('admin-table-select-1')).getByRole('checkbox')).not.toBeChecked();
    expect(within(screen.getByTestId('admin-table-select-6')).getByRole('checkbox')).not.toBeChecked();

    fireEvent.keyDown(screen.getByTestId('admin-table-row-9'), { key: 'x' });
    expect(within(screen.getByTestId('admin-table-select-9')).getByRole('checkbox')).toBeChecked();
    fireEvent.keyDown(screen.getByTestId('admin-table-row-9'), { key: 'x' });
    expect(within(screen.getByTestId('admin-table-select-9')).getByRole('checkbox')).not.toBeChecked();
  });

  it('moves focus between rows with the arrow keys', () => {
    renderTable({ onRowActivate: vi.fn() });
    screen.getByTestId('admin-table-row-1').focus();
    fireEvent.keyDown(screen.getByTestId('admin-table-row-1'), { key: 'ArrowDown' });
    expect(screen.getByTestId('admin-table-row-2')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('admin-table-row-2'), { key: 'ArrowUp' });
    expect(screen.getByTestId('admin-table-row-1')).toHaveFocus();
  });

  it('caps the footer range at the total while the previous page is still on screen', () => {
    // keepPreviousData keeps 25 old rows mounted while page 2 of 38 loads.
    renderTable({
      rows: rows.slice(0, 25),
      pagination: { page: 2, pageSize: 25, total: 38, onPageChange: vi.fn(), onPageSizeChange: vi.fn() },
    });
    expect(screen.getByTestId('admin-table-range')).toHaveTextContent('26 to 38 of 38');
  });

  it('delegates paging and sorting to the server when controlled', () => {
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();
    const onSortChange = vi.fn();
    renderTable({
      rows: rows.slice(25, 50),
      columns: [{ id: 'count', label: 'Count', render: row => row.count, sortable: true, numeric: true }],
      sort: { columnId: 'count', direction: 'asc' },
      onSortChange,
      pagination: { page: 2, pageSize: 25, total: 1204, onPageChange, onPageSizeChange },
    });
    expect(tableRows()).toHaveLength(25);
    expect(tableRows()[0]).toHaveAttribute('data-testid', 'admin-table-row-26');
    expect(screen.getByTestId('admin-table-range')).toHaveTextContent('26 to 50 of 1,204');
    expect(screen.getByTestId('admin-table-sort-count-btn').closest('th')).toHaveAttribute('aria-sort', 'ascending');

    fireEvent.click(screen.getByTestId('admin-table-next-btn'));
    expect(onPageChange).toHaveBeenLastCalledWith(3);
    fireEvent.click(screen.getByTestId('admin-table-sort-count-btn'));
    expect(onSortChange).toHaveBeenCalledWith({ columnId: 'count', direction: 'desc' });
    expect(onPageChange).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByTestId('admin-table-page-size'));
    fireEvent.click(screen.getByTestId('admin-table-page-size-100'));
    expect(onPageSizeChange).toHaveBeenCalledWith(100);
  });

  it('renders group headers with their rows first, in page order, and the rest after', () => {
    renderTable({
      rows: rows.slice(0, 5),
      groups: [{ id: 'bots', header: <span>bots.example</span>, rowIds: ['4', '2'] }],
    });
    expect(screen.getByTestId('admin-table-group-bots')).toHaveTextContent('bots.example');
    const order = within(screen.getByTestId('admin-data-table'))
      .getAllByRole('row')
      .slice(1)
      .map(row => row.getAttribute('data-testid'));
    expect(order).toEqual([
      'admin-table-group-bots',
      'admin-table-row-2',
      'admin-table-row-4',
      'admin-table-row-1',
      'admin-table-row-3',
      'admin-table-row-5',
    ]);
  });

  describe('groups that fold', () => {
    const order = () => tableRows().map(row => row.getAttribute('data-testid')?.replace('admin-table-', ''));
    const group = (id: string, rowIds: string[], shownRows: number, footer?: ReactNode) => ({
      id,
      header: <span>{id}</span>,
      rowIds,
      shownRows,
      footer,
    });

    it('shows only the first shownRows rows, then the footer', () => {
      renderTable({
        rows: rows.slice(0, 6),
        groups: [group('folded', ['1', '2'], 0), group('open', ['3', '4', '5'], 2, <span>Show 1 more</span>)],
      });
      expect(order()).toEqual(['group-folded', 'group-open', 'row-3', 'row-4', 'group-footer-open', 'row-6']);
      expect(screen.getByTestId('admin-table-group-footer-open')).toHaveTextContent('Show 1 more');
    });

    it('selects only the rows it shows with Select page', () => {
      const onSelectionChange = vi.fn();
      renderTable({
        rows: rows.slice(0, 4),
        groups: [group('folded', ['1', '2'], 0)],
        selection: { mode: 'explicit', ids: [] },
        onSelectionChange,
      });
      fireEvent.click(within(screen.getByTestId('admin-table-select-page')).getByRole('checkbox'));
      expect(onSelectionChange).toHaveBeenCalledWith({ mode: 'explicit', ids: ['3', '4'] });
    });

    it('keeps a group whole on one page, as one entry, and counts its rows in the range', () => {
      const ids = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, index) => String(from + index));
      renderTable({ groups: [group('big', ids(1, 40), 40), group('folded', ids(41, 60), 0)] });
      // 2 groups and 23 of the 41 rows in no group.
      expect(order()).toEqual([
        'group-big',
        ...ids(1, 40).map(id => `row-${id}`),
        'group-folded',
        ...ids(61, 83).map(id => `row-${id}`),
      ]);
      expect(screen.getByTestId('admin-table-range')).toHaveTextContent('1 to 83 of 101');
      fireEvent.click(screen.getByTestId('admin-table-next-btn'));
      expect(order()).toEqual(ids(84, 101).map(id => `row-${id}`));
      expect(screen.getByTestId('admin-table-range')).toHaveTextContent('84 to 101 of 101');
      expect(screen.getByTestId('admin-table-next-btn')).toBeDisabled();
    });

    it('still splits groups across pages when none folds', () => {
      renderTable({ groups: [{ id: 'long', header: 'Long', rowIds: rows.slice(0, 30).map(row => row.id) }] });
      expect(order()).toHaveLength(26);
      expect(screen.getByTestId('admin-table-range')).toHaveTextContent('1 to 25 of 101');
    });
  });

  it('lines a group row up with the columns and activates it from anywhere but a control', () => {
    const activate = vi.fn();
    const action = vi.fn();
    renderTable({
      rows: rows.slice(0, 2),
      rowActions: () => null,
      groups: [
        {
          id: 'case',
          rowIds: ['1'],
          shownRows: 0,
          groupRow: {
            testId: 'case-row',
            cells: { count: <span>7 in all</span> },
            actions: <button onClick={action}>Review</button>,
            onActivate: activate,
          },
        },
      ],
    });
    const row = screen.getByTestId('case-row');
    const columnCount = within(screen.getByTestId('admin-data-table')).getAllByRole('columnheader').length;
    expect(within(row).getAllByRole('cell')).toHaveLength(columnCount);
    fireEvent.click(within(row).getByRole('button', { name: 'Review' }));
    expect(action).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByText('7 in all'));
    expect(activate).toHaveBeenCalledOnce();
  });

  it('names each cell for the phone layout, on rows and group rows', () => {
    renderTable({
      rows: rows.slice(0, 2),
      selection: { mode: 'explicit', ids: [] },
      onSelectionChange: vi.fn(),
      columns: [...columns, { id: 'when', label: 'When', render: () => 'today' }],
      rowActions: () => <button>Open</button>,
      phoneLayout: {
        areas: '"select count actions"',
        columns: 'auto 1fr auto',
        labels: { count: 'Count' },
        hidden: ['when'],
      },
      groups: [{ id: 'case', rowIds: ['1'], groupRow: { testId: 'case-row', cells: { count: 7, when: 'today' } } }],
    });
    for (const row of [screen.getByTestId('case-row'), screen.getByTestId('admin-table-row-1')]) {
      const cells = within(row).getAllByRole('cell');
      expect(cells.map(cell => cell.style.gridArea.split(' ')[0])).toEqual(['select', 'count', 'when', 'actions']);
      expect(cells.map(cell => cell.dataset.phoneLabel)).toEqual([undefined, 'Count', undefined, undefined]);
      expect(cells.map(cell => cell.dataset.phoneHidden)).toEqual([undefined, undefined, '', undefined]);
    }
  });

  it('shows row details in a full-width row under the rows that have them', () => {
    renderTable({ rows: rows.slice(0, 2), rowDetails: row => (row.id === '1' ? <p>More on one</p> : null) });
    const details = screen.getByTestId('admin-table-row-details-1');
    expect(details).toHaveTextContent('More on one');
    expect(details.previousElementSibling).toBe(screen.getByTestId('admin-table-row-1'));
    expect(screen.queryByTestId('admin-table-row-details-2')).toBeNull();
  });

  it('renders row actions without activating the row', () => {
    const activate = vi.fn();
    const action = vi.fn();
    renderTable({
      rows: rows.slice(0, 2),
      onRowActivate: activate,
      rowActions: row => (
        <button data-testid={`row-menu-${row.id}`} onClick={action}>
          More
        </button>
      ),
    });
    fireEvent.click(screen.getByTestId('row-menu-1'));
    expect(action).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
  });
});

describe('DataTable cell overflow', () => {
  type Person = { id: string; email: string; note: string };
  const people: Person[] = [{ id: 'p1', email: 'a-very-long-unbroken-address@example.com', note: 'A long note' }];
  const personColumns: DataColumn<Person>[] = [
    { id: 'email', label: 'Email', render: row => row.email },
    { id: 'note', label: 'Note', render: row => row.note, wrap: true },
  ];
  const renderPeople = (props: Partial<DataTableProps<Person>> = {}) =>
    render(
      <CssVarsProvider theme={theme}>
        <DataTable
          rows={people}
          columns={personColumns}
          getRowId={row => row.id}
          label="People"
          onRetry={vi.fn()}
          {...props}
        />
      </CssVarsProvider>
    );
  const cell = (index: number) => within(screen.getByTestId('admin-table-row-p1')).getAllByRole('cell')[index];

  it('keeps a body cell on one line with an ellipsis by default', () => {
    renderPeople();
    const style = getComputedStyle(cell(0));
    expect(cell(0)).toHaveAttribute('data-cell-truncate');
    expect(style.whiteSpace).toBe('nowrap');
    expect(style.textOverflow).toBe('ellipsis');
    expect(style.overflow).toBe('hidden');
  });

  it('lets a column opt out of truncation and wrap, breaking long words inside the cell', () => {
    renderPeople();
    const style = getComputedStyle(cell(1));
    expect(cell(1)).not.toHaveAttribute('data-cell-truncate');
    expect(style.whiteSpace).toBe('normal');
    expect(style.overflowWrap).toBe('anywhere');
  });

  it('leaves a line-clamped Typography in a wrap column to clamp itself', () => {
    const clamp = {
      display: '-webkit-box',
      WebkitLineClamp: 2,
      WebkitBoxOrient: 'vertical',
      overflow: 'hidden',
    } as const;
    renderPeople({
      columns: [
        {
          id: 'note',
          label: 'Note',
          wrap: true,
          render: row => (
            <Typography level="body-sm" sx={clamp} data-testid="clamped-note">
              {row.note}
            </Typography>
          ),
        },
      ],
    });
    const style = getComputedStyle(screen.getByTestId('clamped-note'));
    expect(style.display).toBe('-webkit-box');
    expect(style.whiteSpace).not.toBe('nowrap');
    expect(style.textOverflow).not.toBe('ellipsis');
  });

  it('titles a clipped cell with its full text on hover, and leaves a cell that fits alone', () => {
    renderPeople();
    const email = cell(0);
    const width = (scroll: number) => {
      Object.defineProperty(email, 'scrollWidth', { configurable: true, value: scroll });
      Object.defineProperty(email, 'clientWidth', { configurable: true, value: 100 });
    };
    width(100);
    fireEvent.mouseEnter(email);
    expect(email).not.toHaveAttribute('title');
    width(240);
    fireEvent.mouseEnter(email);
    expect(email).toHaveAttribute('title', people[0].email);
  });

  it('never truncates a numeric cell', () => {
    render(
      <CssVarsProvider theme={theme}>
        <DataTable {...defaults} rows={rows.slice(0, 1)} />
      </CssVarsProvider>
    );
    const amount = within(screen.getByTestId('admin-table-row-1')).getByRole('cell');
    expect(amount).toHaveAttribute('data-cell-numeric');
    expect(amount).not.toHaveAttribute('data-cell-truncate');
    expect(getComputedStyle(amount).textOverflow).not.toBe('ellipsis');
  });

  it('sizes the row-action column for one icon button unless told otherwise', () => {
    const rowActions = () => <button type="button">Open</button>;
    const { unmount } = renderPeople({ rowActions });
    const header = () =>
      within(screen.getByTestId('admin-data-table')).getByRole('columnheader', { name: 'Row actions' });
    expect(header().style.width).toBe('3.5rem');
    expect(getComputedStyle(screen.getByTestId('admin-table-row-actions')).whiteSpace).toBe('nowrap');
    unmount();

    renderPeople({ rowActions, actionsWidth: '5.75rem' });
    expect(header().style.width).toBe('5.75rem');
  });

  it('hides row actions until hover or focus unless told to keep them visible', () => {
    const rowActions = () => <button type="button">Open</button>;
    const opacity = () =>
      getComputedStyle(screen.getByTestId('admin-table-row-actions').querySelector('[data-row-actions]')!).opacity;
    const { unmount } = renderPeople({ rowActions });
    expect(opacity()).toBe('0');
    unmount();

    renderPeople({ rowActions, alwaysShowRowActions: true });
    expect(opacity()).toBe('1');
  });
});
