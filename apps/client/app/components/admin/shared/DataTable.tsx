import { Fragment, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Box, Button, Checkbox, IconButton, Option, Select, Skeleton, Stack, Table, Typography } from '@mui/joy';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import {
  ADMIN_PAGE_SIZES,
  adminFocus,
  adminFocusScope,
  adminScrollGutter,
  adminScrollbarVisible,
  adminSurface,
} from './adminStyles';
import type { AdminSelection } from './BulkActionBar';

export type DataColumn<Row> = {
  id: string;
  label: string;
  /** A help control after the header label, such as the definition of the term. */
  help?: ReactNode;
  render: (row: Row) => ReactNode;
  /** Sorts the loaded rows locally. Ignored when the table's sort is controlled. */
  sortValue?: (row: Row) => string | number;
  /** With a controlled sort: the server can order by this column. */
  sortable?: boolean;
  numeric?: boolean;
  /** CSS width of the column, e.g. '8rem'. */
  width?: string;
  /**
   * Body cells are one line and end in an ellipsis by default, so a long value never runs into the
   * next column. `true` lets this column wrap instead (summaries, stacked lines); long unbroken
   * strings still break inside the cell. `numeric` columns never truncate; give them a `width`.
   */
  wrap?: boolean;
  /** Lets the header label wrap onto a second line instead of ending in an ellipsis. */
  wrapHeader?: boolean;
};
export type DataTableSort = { columnId: string; direction: 'asc' | 'desc' };
/** Server pagination: `rows` is already the current page. `page` is 1-based. */
export type DataTablePagination = {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
};
/** A group's own row, with its cells under the table's columns. It is not a record, so it has no checkbox. */
export type DataTableGroupRow = {
  /** Cell content by column id. */
  cells: Readonly<Record<string, ReactNode>>;
  actions?: ReactNode;
  /** A click on the row outside its controls. Give the same action a button in a cell for keyboard users. */
  onActivate?: () => void;
  testId?: string;
};
/** A group row, a full-width header, or both, followed by its rows. Rows in no group render last, without a header. */
export type DataTableGroup = {
  id: string;
  groupRow?: DataTableGroupRow;
  header?: ReactNode | ((visibleCount: number) => ReactNode);
  rowIds: readonly string[];
  /**
   * How many of its rows to show, 0 for the header alone; the rest are left out of the table until this
   * grows. When any group sets it, every group stays whole on one page and counts as one entry of the page
   * size, so folding a group never moves the others. A full-width header then follows the visible width,
   * not the scrolled table's: size it with `100cqw`.
   */
  shownRows?: number;
  /** A full-width row after the group's shown rows, such as a control that shows the rest. */
  footer?: ReactNode;
};
/** One card-like block per row on a phone, instead of a table that scrolls sideways. */
export type DataTablePhoneLayout = {
  /** `grid-template-areas` naming column ids, plus `select` for the checkbox and `actions` for the row actions. */
  areas: string;
  /** `grid-template-columns` for those areas. */
  columns: string;
  /** By column id: text before a cell whose value is unclear without its header, which phones do not show. */
  labels?: Readonly<Record<string, string>>;
  /** Column ids left out on phones, for a value another cell shows there. Leave them out of `areas` too. */
  hidden?: readonly string[];
};
export type DataTableProps<Row> = {
  rows: readonly Row[];
  columns: readonly DataColumn<Row>[];
  getRowId: (row: Row) => string;
  label: string;
  loading?: boolean;
  error?: string;
  onRetry: () => void;
  empty?: ReactNode;
  selection?: AdminSelection;
  onSelectionChange?: (selection: AdminSelection) => void;
  /** Keeps the current selection but stops changes to it, for rows that are not yet the ones the filters match. */
  selectionDisabled?: boolean;
  /** Rows that cannot be selected get a disabled checkbox and are left out of "Select page". */
  isRowSelectable?: (row: Row) => boolean;
  onRowActivate?: (row: Row) => void;
  /** Single-key commands on a focused row (A accept, O override); same modifier and IME guards as X. */
  rowShortcuts?: (row: Row) => Partial<Record<DataTableRowShortcut, () => void>>;
  activeRowId?: string;
  testId?: string;
  rowTestId?: (row: Row) => string;
  /** Changing this (e.g. the serialized filter state) returns the table to its first page. */
  pageResetKey?: string;
  /** Controlled sort; with it, rows are shown in the order given. */
  sort?: DataTableSort;
  onSortChange?: (sort: DataTableSort) => void;
  /** `false` shows every row with no footer, for callers that page with their own controls. */
  pagination?: DataTablePagination | false;
  groups?: readonly DataTableGroup[];
  /** Ghost controls in a trailing cell, shown while the row is hovered or holds focus. */
  rowActions?: (row: Row) => ReactNode;
  /** Keeps the row actions visible, for a row whose main step is one of them. */
  alwaysShowRowActions?: boolean;
  /** Full-width content under a row, as wide as the visible table; nothing for a closed row. */
  rowDetails?: (row: Row) => ReactNode;
  /** Renders the row in muted ink, for a row kept for the record that no longer needs attention. */
  isRowMuted?: (row: Row) => boolean;
  /**
   * Width of the row-action column. The default fits one `sm` icon button or one "..." menu, which is
   * all a row should carry (DESIGN_GUIDE.md, Tables). Count it in `minWidth`. Wider content is clipped.
   */
  actionsWidth?: string;
  /** Below this width the table scrolls sideways instead of squeezing columns. */
  minWidth?: string;
  /** Without it, a phone scrolls the table sideways, which is the default for admin lists (DESIGN_GUIDE.md, Narrow screens). */
  phoneLayout?: DataTablePhoneLayout;
  /** Cap with an inner scroll; `none` lets the page scroll instead. */
  maxHeight?: string;
  /** Show the scrollbar thumb all the time instead of only on hover. */
  alwaysShowScrollbar?: boolean;
  /**
   * `false` drops the table's own border and radius, for a table that is the body of a `SectionCard`
   * (`body="custom"`): the card is then the one surface (DESIGN_GUIDE.md, Cards).
   */
  framed?: boolean;
  /** Shades alternate body rows, for long uniform logs. */
  stripe?: 'odd' | 'even';
};
/** One `sm` icon button (32 px) plus the cell's 12 px padding on each side. */
export const ROW_ACTIONS_WIDTH = '3.5rem';
/** Sized for an en-US `toLocaleString()` value at its longest character count (`12/28/2026, 12:58:58 PM`) plus the cell's 12 px padding on each side; locales with a longer rendering still ellipsize. */
export const DATETIME_COLUMN_WIDTH = '13.5rem';
const CELL_CONTROLS = 'button, input, a, [role="checkbox"], [role="menu"], [role="menuitem"]';

/** Joy's `sm`, the width where `AdminPageHeader` also stacks. */
const PHONE = '@media (max-width: 599.95px)';

const phoneRows = ({ areas, columns }: DataTablePhoneLayout) => ({
  [PHONE]: {
    '&&&, &&& tbody, &&& tbody tr, &&& tbody td': { display: 'block' },
    '&&& thead': { display: 'none' },
    '&&& tbody tr': { borderBottom: '1px solid var(--joy-palette-admin-border)' },
    '&&& tbody tr:last-of-type': { borderBottom: 0 },
    // Joy sets a fixed cell height, which a table treats as a minimum but a block does not.
    '&&& tbody td': { border: 0, height: 'auto' },
    '&&& tbody tr[data-row-id], &&& tbody tr[data-group-row]': {
      display: 'grid',
      gridTemplateAreas: areas,
      gridTemplateColumns: columns,
      rowGap: '0.375rem',
      alignItems: 'center',
      padding: '0.75rem',
    },
    // Without cell padding, a clipping cell would cut off its buttons' focus rings.
    '&&& tbody tr[data-row-id] > td, &&& tbody tr[data-group-row] > td': {
      height: 'auto',
      padding: 0,
      overflow: 'visible',
    },
    '&&& tbody tr[data-row-id] > td[data-selection-cell]': {
      alignSelf: 'start',
      paddingTop: '0.125rem',
      paddingRight: '0.625rem',
    },
    '&&& tbody tr[data-row-id] > td button, &&& tbody tr[data-group-row] > td button': {
      minWidth: '2.75rem',
      minHeight: '2.75rem',
    },
    '&&& tbody tr[data-row-id] > td:empty, &&& tbody tr[data-group-row] > td:empty': { display: 'none' },
    '&&& tbody tr > td[data-phone-hidden]': { display: 'none' },
    '&&& tbody td[data-phone-label]': { display: 'flex', alignItems: 'center', gap: '0.375rem' },
    '&&& tbody td[data-phone-label]::before': {
      flexShrink: 0,
      content: 'attr(data-phone-label)',
      color: 'var(--joy-palette-admin-inkMuted)',
      fontSize: '0.75rem',
    },
    '&&& tbody tr[data-skeleton-row] > td:not(:first-of-type)': { display: 'none' },
  },
});

function nextDirection(current: DataTableSort | undefined, columnId: string): DataTableSort {
  return { columnId, direction: current?.columnId === columnId && current.direction === 'asc' ? 'desc' : 'asc' };
}

export type DataTableRowShortcut = 'a' | 'o';

export function DataTable<Row>({
  rows,
  columns,
  getRowId,
  label,
  loading,
  error,
  onRetry,
  empty,
  selection,
  onSelectionChange,
  selectionDisabled = false,
  isRowSelectable,
  onRowActivate,
  rowShortcuts,
  activeRowId,
  testId = 'admin-data-table',
  rowTestId,
  pageResetKey,
  sort: controlledSort,
  onSortChange,
  pagination: paginationProp,
  groups,
  rowActions,
  alwaysShowRowActions = false,
  rowDetails,
  isRowMuted,
  actionsWidth = ROW_ACTIONS_WIDTH,
  minWidth = '40rem',
  phoneLayout,
  maxHeight = '65vh',
  alwaysShowScrollbar = false,
  framed = true,
  stripe,
}: DataTableProps<Row>) {
  const [localSort, setLocalSort] = useState<DataTableSort>();
  const [localPage, setLocalPage] = useState(0);
  const [pagedResetKey, setPagedResetKey] = useState(pageResetKey);
  if (pagedResetKey !== pageResetKey) {
    setPagedResetKey(pageResetKey);
    setLocalPage(0);
  }
  const [localPageSize, setLocalPageSize] = useState<number>(25);
  // The last row toggled by hand: a Shift-click selects everything between it and the clicked row.
  const rangeAnchor = useRef<string | null>(null);
  const bodyRef = useRef<HTMLTableSectionElement>(null);

  const sortControlled = onSortChange !== undefined;
  // A server page is an incomplete result, so sorting it locally would mislead: only a controlled sort applies.
  const localSortable = !sortControlled && !paginationProp;
  const sort = sortControlled ? controlledSort : localSort;
  const sortedColumn = localSortable ? columns.find(column => column.id === sort?.columnId) : undefined;
  const sorted = sortedColumn?.sortValue
    ? [...rows].sort((left, right) => {
        const leftValue = sortedColumn.sortValue!(left);
        const rightValue = sortedColumn.sortValue!(right);
        const result =
          typeof leftValue === 'number' && typeof rightValue === 'number'
            ? leftValue - rightValue
            : String(leftValue).localeCompare(String(rightValue));
        return sort?.direction === 'desc' ? -result : result;
      })
    : rows;

  const pagination = paginationProp || undefined;
  const pageSize = pagination?.pageSize ?? localPageSize;
  const total = pagination?.total ?? rows.length;
  const foldable = groups?.some(group => group.shownRows !== undefined) ?? false;
  const wholeGroups = foldable && paginationProp === undefined ? groupSections(sorted, getRowId, groups) : undefined;
  const lastPage = Math.max(0, Math.ceil((wholeGroups ? countEntries(wholeGroups) : total) / pageSize) - 1);
  const currentPage = pagination ? Math.min(pagination.page - 1, lastPage) : Math.min(localPage, lastPage);
  const groupPage = wholeGroups && pageOfGroups(wholeGroups, currentPage * pageSize, (currentPage + 1) * pageSize);
  const pageRows =
    pagination || paginationProp === false || groupPage
      ? sorted
      : sorted.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const goToPage = (page: number) => (pagination ? pagination.onPageChange(page + 1) : setLocalPage(page));

  const sections = (groupPage?.sections ?? groupSections(pageRows, getRowId, groups)).map(section => ({
    ...section,
    rows: section.rows.slice(0, section.shownRows),
  }));
  const visibleRows = sections.flatMap(section => section.rows);
  const visibleIds = visibleRows.map(getRowId);
  const selectableVisibleIds = isRowSelectable
    ? visibleRows.filter(row => isRowSelectable(row)).map(getRowId)
    : visibleIds;

  const selectable = selection !== undefined && onSelectionChange !== undefined;
  const isSelected = (id: string) => selection?.mode === 'allMatching' || (selection?.ids.includes(id) ?? false);
  const selectedVisible = selectableVisibleIds.filter(isSelected).length;
  const toggleRows = (ids: readonly string[], checked: boolean) => {
    // Deselecting from all-matching converts the loaded rows to an explicit selection.
    const previousIds = selection?.mode === 'allMatching' ? rows.map(getRowId) : (selection?.ids ?? []);
    const next = new Set(previousIds);
    for (const id of ids) {
      if (checked) next.add(id);
      else next.delete(id);
    }
    onSelectionChange?.({ mode: 'explicit', ids: [...next] });
  };
  const toggleRow = (id: string, checked: boolean, extendRange: boolean) => {
    const anchorIndex = rangeAnchor.current ? visibleIds.indexOf(rangeAnchor.current) : -1;
    const index = visibleIds.indexOf(id);
    rangeAnchor.current = id;
    if (!extendRange || anchorIndex < 0) return toggleRows([id], checked);
    const [from, to] = anchorIndex < index ? [anchorIndex, index] : [index, anchorIndex];
    const range = new Set(visibleIds.slice(from, to + 1));
    toggleRows(
      selectableVisibleIds.filter(rangeId => range.has(rangeId)),
      checked
    );
  };

  const changeSort = (columnId: string) => {
    const next = nextDirection(sort, columnId);
    if (sortControlled) onSortChange(next);
    else setLocalSort(next);
    goToPage(0);
  };
  const isSortable = (column: DataColumn<Row>) =>
    sortControlled ? column.sortable === true : localSortable && !!column.sortValue;

  const focusSiblingRow = (row: HTMLElement, step: 1 | -1) => {
    const all = Array.from(bodyRef.current?.querySelectorAll<HTMLElement>('tr[data-row-id]') ?? []);
    all[all.indexOf(row) + step]?.focus();
  };
  const canSelect = (row: Row) => selectable && !selectionDisabled && (isRowSelectable?.(row) ?? true);
  const onRowKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: Row, id: string) => {
    if (event.target !== event.currentTarget) return;
    const plainKey =
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.repeat && !event.nativeEvent.isComposing;
    const shortcut =
      plainKey && !event.shiftKey ? rowShortcuts?.(row)[event.key.toLowerCase() as DataTableRowShortcut] : undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusSiblingRow(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key.toLowerCase() === 'x' && canSelect(row) && plainKey) {
      event.preventDefault();
      toggleRow(id, !isSelected(id), event.shiftKey);
    } else if (shortcut) {
      event.preventDefault();
      shortcut();
    } else if (onRowActivate && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      onRowActivate(row);
    }
  };
  const rowKeyShortcuts = (row: Row): string | undefined => {
    const keys = [
      ...(canSelect(row) ? ['x'] : []),
      ...Object.entries(rowShortcuts?.(row) ?? {}).flatMap(([key, run]) => (run !== undefined ? [key] : [])),
    ];
    return keys.length ? keys.join(' ') : undefined;
  };
  const onRowClick = (event: MouseEvent<HTMLTableRowElement>, activate: (() => void) | undefined) => {
    const target = event.target as HTMLElement;
    // Portalled cell content (a menu, a popover) bubbles here through React but sits outside the row.
    if (!event.currentTarget.contains(target) || target.closest(CELL_CONTROLS)) return;
    // A disabled checkbox input swallows the click, so it lands on the wrapper, which CELL_CONTROLS does not match.
    if (target.closest('[data-selection-cell]')) return;
    // Drag-selecting cell text to copy it ends in a click; that must not open the row.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
    activate?.();
  };

  const columnCount = columns.length + (selectable ? 1 : 0) + (rowActions ? 1 : 0);
  if (error) {
    const onFirstPage = pagination && pagination.page > 1 ? () => pagination.onPageChange(1) : undefined;
    return <ErrorState message={error} onRetry={onRetry} onFirstPage={onFirstPage} />;
  }
  if (!loading && rows.length === 0) {
    // An empty server page past the last record (e.g. after rows were removed) needs a way back.
    if (pagination && pagination.total > 0 && pagination.page > 1)
      return (
        <EmptyState
          title="No records on this page"
          action={
            <Button
              variant="outlined"
              onClick={() => pagination.onPageChange(1)}
              data-testid="admin-table-first-page-btn"
            >
              Back to the first page
            </Button>
          }
        />
      );
    return (
      empty ?? (
        <EmptyState
          title="No records to show"
          action={
            <Button variant="outlined" onClick={onRetry} data-testid="admin-table-refresh-btn">
              Refresh records
            </Button>
          }
        />
      )
    );
  }

  const firstShown = total === 0 ? 0 : (groupPage?.rowsBefore ?? currentPage * pageSize) + 1;
  // Server-paged tables keep the previous page's rows on screen while the next one loads, so the
  // row count alone would read past the total ("26 to 50 of 38") for a moment.
  const lastShown = pagination
    ? Math.min(currentPage * pageSize + pageRows.length, total)
    : groupPage
      ? groupPage.rowsBefore + countRows(groupPage.sections)
      : Math.min((currentPage + 1) * pageSize, total);
  return (
    <Box
      sx={{
        ...adminSurface,
        ...adminFocusScope,
        ...(framed
          ? { borderWidth: 1, borderStyle: 'solid', borderRadius: 'lg' }
          : {
              border: 0,
              borderRadius: 0,
              // As a card's last child, round with the card or the square corner paints over its border arc.
              '&:last-child': { borderBottomLeftRadius: 'inherit', borderBottomRightRadius: 'inherit' },
            }),
        overflow: 'hidden',
      }}
      data-testid={`${testId}-frame`}
      data-framed={framed}
    >
      <Box
        role="region"
        aria-label={label}
        // Tells the admin skin this table already has its own frame (adminSkin.ts, JoyTable).
        data-admin-table-frame
        tabIndex={0}
        sx={{
          ...adminFocus,
          overflowX: 'auto',
          ...(foldable || rowDetails ? { containerType: 'inline-size' } : {}),
          maxHeight: maxHeight === 'none' ? undefined : phoneLayout ? { xs: 'none', sm: maxHeight } : maxHeight,
          ...adminScrollGutter,
          ...(phoneLayout && { [PHONE]: { scrollbarGutter: 'auto' } }),
          ...(alwaysShowScrollbar ? adminScrollbarVisible : {}),
        }}
      >
        <Table
          stickyHeader
          hoverRow
          stripe={stripe}
          size="sm"
          aria-label={label}
          aria-busy={loading || undefined}
          data-testid={testId}
          sx={{
            minWidth: phoneLayout ? { xs: 0, sm: minWidth } : minWidth,
            '--TableCell-selectedBackground': 'var(--joy-palette-admin-selection-background)',
            '--TableRow-hoverBackground': 'var(--joy-palette-admin-surfaceSubtle)',
            '--TableCell-headBackground': 'var(--joy-palette-admin-surfaceSubtle)',
            '--TableCell-paddingX': '12px',
            '& th, & td': { borderColor: 'admin.border', color: 'admin.ink', verticalAlign: 'middle' },
            // No block padding: a sortable header's 32 px skinned `sm` button would otherwise push the row to 42.
            '& thead th': { height: 38, py: 0, color: 'admin.inkMuted', fontSize: 12, fontWeight: 500 },
            '& tbody tr[data-row-id] td, & tbody tr[data-group-row] td': {
              height: 56,
              minWidth: 0,
              overflow: 'hidden',
            },
            // A text-overflow ellipsis only shows on the box that clips, so a Typography child clips too.
            '& tbody td[data-cell-truncate], & tbody td[data-cell-truncate] > .MuiTypography-root': {
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
            '& tbody td[data-cell-wrap]': { whiteSpace: 'normal', overflowWrap: 'anywhere' },
            // A cut-off number reads as a different number, so a numeric cell never clips: size its column.
            '& tbody tr[data-row-id] td[data-cell-numeric]': { whiteSpace: 'nowrap', overflow: 'visible' },
            '& tbody tr[data-row-id]:focus-visible': {
              outline: '2px solid var(--joy-palette-admin-accent)',
              outlineOffset: -2,
            },
            // Tripled so the open row keeps its fill under the pointer, where the skin paints the hover fill.
            '&&& tbody tr[aria-current="true"] > td': { backgroundColor: 'var(--TableCell-selectedBackground)' },
            '& [data-row-actions]': { opacity: alwaysShowRowActions ? 1 : 0, transition: 'opacity 120ms' },
            '& tr:hover [data-row-actions], & tr:focus-within [data-row-actions]': { opacity: 1 },
            '@media (hover: none)': { '& [data-row-actions]': { opacity: 1 } },
            '& tr[data-row-muted] > td': { color: 'admin.inkMuted' },
            '& tr[data-row-muted] > td *': { color: 'inherit' },
            ...(phoneLayout && phoneRows(phoneLayout)),
          }}
        >
          <thead>
            <tr>
              {selectable && (
                <th style={{ width: '2.75rem' }}>
                  <Checkbox
                    size="sm"
                    aria-label="Select page"
                    data-testid="admin-table-select-page"
                    checked={selectableVisibleIds.length > 0 && selectedVisible === selectableVisibleIds.length}
                    indeterminate={selectedVisible > 0 && selectedVisible < selectableVisibleIds.length}
                    disabled={loading || selectionDisabled || selectableVisibleIds.length === 0}
                    onChange={event => toggleRows(selectableVisibleIds, event.target.checked)}
                  />
                </th>
              )}
              {columns.map(column => (
                <th
                  key={column.id}
                  aria-sort={
                    isSortable(column)
                      ? sort?.columnId === column.id
                        ? sort.direction === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                      : undefined
                  }
                  style={{
                    textAlign: column.numeric ? 'right' : 'left',
                    width: column.width,
                    ...(column.wrapHeader && { whiteSpace: 'normal' }),
                  }}
                >
                  {isSortable(column) ? (
                    <Button
                      size="sm"
                      variant="plain"
                      sx={{
                        ...adminFocus,
                        color: sort?.columnId === column.id ? 'admin.ink' : 'admin.inkMuted',
                        fontSize: 12,
                        fontWeight: 500,
                        minHeight: 0,
                        px: 0.5,
                        mx: -0.5,
                      }}
                      data-testid={`admin-table-sort-${column.id}-btn`}
                      onClick={() => changeSort(column.id)}
                    >
                      {column.label}
                      {sort?.columnId === column.id && (sort.direction === 'asc' ? ' \u2191' : ' \u2193')}
                    </Button>
                  ) : (
                    column.label
                  )}
                  {column.help && (
                    <Box
                      component="span"
                      sx={{
                        display: 'inline-flex',
                        verticalAlign: 'middle',
                        ml: 0.25,
                        my: -1,
                        '& svg': { fontSize: 16 },
                      }}
                    >
                      {column.help}
                    </Box>
                  )}
                </th>
              ))}
              {rowActions && <th style={{ width: actionsWidth }} aria-label="Row actions" />}
            </tr>
          </thead>
          <tbody ref={bodyRef}>
            {loading
              ? Array.from({ length: pagination ? Math.min(pageSize, 8) : 5 }, (_, index) => (
                  <tr key={index} data-skeleton-row data-testid="admin-table-skeleton-row">
                    {Array.from({ length: columnCount }, (_, cell) => (
                      <td key={cell} style={{ height: 56 }}>
                        <Skeleton variant="text" />
                      </td>
                    ))}
                  </tr>
                ))
              : sections.map(section => (
                  <Fragment key={section.id}>
                    {section.groupRow && (
                      <tr
                        data-group-row
                        data-testid={section.groupRow.testId ?? `admin-table-group-row-${section.id}`}
                        onClick={event => onRowClick(event, section.groupRow?.onActivate)}
                        style={{ cursor: section.groupRow.onActivate ? 'pointer' : undefined }}
                      >
                        {selectable && <td style={{ gridArea: 'select' }} />}
                        {columns.map(column => (
                          <td
                            key={column.id}
                            data-cell-wrap={column.wrap ? '' : undefined}
                            data-cell-numeric={column.numeric ? '' : undefined}
                            data-phone-label={phoneLayout?.labels?.[column.id]}
                            data-phone-hidden={phoneLayout?.hidden?.includes(column.id) ? '' : undefined}
                            style={{ gridArea: column.id, textAlign: column.numeric ? 'right' : 'left' }}
                          >
                            {section.groupRow?.cells[column.id]}
                          </td>
                        ))}
                        {rowActions && (
                          <td style={{ gridArea: 'actions', textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {section.groupRow.actions}
                          </td>
                        )}
                      </tr>
                    )}
                    {section.header !== undefined && (
                      <tr data-testid={`admin-table-group-${section.id}`}>
                        <td colSpan={columnCount} style={{ padding: 0 }}>
                          {section.header}
                        </td>
                      </tr>
                    )}
                    {section.rows.map(row => {
                      const id = getRowId(row);
                      const details = rowDetails?.(row);
                      return (
                        <Fragment key={id}>
                          <tr
                            data-row-id={id}
                            data-row-muted={isRowMuted?.(row) ? '' : undefined}
                            tabIndex={onRowActivate || selectable || rowShortcuts ? 0 : undefined}
                            aria-keyshortcuts={rowKeyShortcuts(row)}
                            aria-current={activeRowId === id ? true : undefined}
                            aria-selected={selectable ? isSelected(id) : activeRowId === id}
                            data-testid={rowTestId?.(row) ?? `admin-table-row-${id}`}
                            onClick={event => onRowClick(event, onRowActivate && (() => onRowActivate(row)))}
                            onKeyDown={event => onRowKeyDown(event, row, id)}
                            style={{ cursor: onRowActivate ? 'pointer' : undefined }}
                          >
                            {selectable && (
                              <td data-selection-cell style={{ gridArea: 'select' }}>
                                <Checkbox
                                  size="sm"
                                  aria-label={`Select ${id}`}
                                  data-testid={`admin-table-select-${id}`}
                                  checked={isSelected(id)}
                                  disabled={selectionDisabled || (isRowSelectable ? !isRowSelectable(row) : false)}
                                  onChange={event =>
                                    toggleRow(
                                      id,
                                      event.target.checked,
                                      (event.nativeEvent as globalThis.MouseEvent).shiftKey
                                    )
                                  }
                                />
                              </td>
                            )}
                            {columns.map(column => (
                              <td
                                key={column.id}
                                data-cell-truncate={column.wrap || column.numeric ? undefined : ''}
                                data-cell-wrap={column.wrap && !column.numeric ? '' : undefined}
                                data-cell-numeric={column.numeric ? '' : undefined}
                                onMouseEnter={column.wrap || column.numeric ? undefined : titleClippedText}
                                data-phone-label={phoneLayout?.labels?.[column.id]}
                                data-phone-hidden={phoneLayout?.hidden?.includes(column.id) ? '' : undefined}
                                style={{
                                  gridArea: column.id,
                                  textAlign: column.numeric ? 'right' : 'left',
                                  fontVariantNumeric: column.numeric ? 'tabular-nums' : undefined,
                                }}
                              >
                                {column.render(row)}
                              </td>
                            ))}
                            {rowActions && (
                              <td
                                style={{ gridArea: 'actions', textAlign: 'right', whiteSpace: 'nowrap' }}
                                data-testid="admin-table-row-actions"
                              >
                                <Box data-row-actions sx={{ display: 'inline-flex', gap: 0.5 }}>
                                  {rowActions(row)}
                                </Box>
                              </td>
                            )}
                          </tr>
                          {details && (
                            <tr data-testid={`admin-table-row-details-${id}`}>
                              <td colSpan={columnCount} style={{ padding: 0 }}>
                                <Box sx={{ position: 'sticky', left: 0, width: '100cqw', boxSizing: 'border-box' }}>
                                  {details}
                                </Box>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    {section.footer !== undefined && (
                      <tr data-testid={`admin-table-group-footer-${section.id}`}>
                        <td colSpan={columnCount} style={{ padding: 0 }}>
                          {section.footer}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
          </tbody>
        </Table>
      </Box>
      {paginationProp !== false && (
        <Stack
          direction="row"
          alignItems="center"
          flexWrap="wrap"
          gap={1.5}
          sx={{ px: 1.5, py: 1, borderTop: '1px solid', borderColor: 'admin.border' }}
          data-testid="admin-table-footer"
        >
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted', mr: 'auto' }} data-testid="admin-table-range">
            {firstShown.toLocaleString()} to {lastShown.toLocaleString()} of {total.toLocaleString()}
          </Typography>
          <Typography
            level="body-sm"
            sx={{ color: 'admin.inkMuted' }}
            component="span"
            id={`${testId}-page-size-label`}
          >
            Rows per page
          </Typography>
          <Select
            aria-labelledby={`${testId}-page-size-label`}
            size="sm"
            value={pageSize}
            disabled={loading}
            data-testid="admin-table-page-size"
            onChange={(_, value) => {
              if (value === null) return;
              if (pagination) pagination.onPageSizeChange(value);
              else {
                setLocalPageSize(value);
                setLocalPage(0);
              }
            }}
          >
            {ADMIN_PAGE_SIZES.map(size => (
              <Option key={size} value={size} data-testid={`admin-table-page-size-${size}`}>
                {size}
              </Option>
            ))}
          </Select>
          <Stack direction="row" gap={0.5}>
            <IconButton
              size="sm"
              variant="outlined"
              aria-label="Previous page"
              disabled={loading || currentPage === 0}
              onClick={() => goToPage(currentPage - 1)}
              data-testid="admin-table-previous-btn"
            >
              <ChevronLeftIcon />
            </IconButton>
            <IconButton
              size="sm"
              variant="outlined"
              aria-label="Next page"
              disabled={loading || currentPage === lastPage}
              onClick={() => goToPage(currentPage + 1)}
              data-testid="admin-table-next-btn"
            >
              <ChevronRightIcon />
            </IconButton>
          </Stack>
        </Stack>
      )}
    </Box>
  );
}

const isClipped = (element: Element) => element.scrollWidth > element.clientWidth;

/**
 * Shows a truncated cell's full text as a native tooltip. Set on hover rather than at render, so a
 * cell that fits gets no redundant tooltip; a cell whose content sets its own title keeps it.
 */
function titleClippedText(event: MouseEvent<HTMLTableCellElement>) {
  const cell = event.currentTarget;
  if (cell.querySelector('[title]')) return;
  const clipped = isClipped(cell) || Array.from(cell.querySelectorAll(':scope > .MuiTypography-root')).some(isClipped);
  const text = cell.textContent?.trim();
  if (clipped && text) cell.title = text;
  else cell.removeAttribute('title');
}

type Section<Row> = Pick<DataTableGroup, 'groupRow' | 'shownRows' | 'footer'> & {
  id: string;
  header?: ReactNode;
  rows: Row[];
};

const UNGROUPED = 'ungrouped';

const countRows = (sections: readonly Section<unknown>[]) =>
  sections.reduce((count, section) => count + section.rows.length, 0);

/** Page entries when groups stay whole: one per group, one per row in no group. */
const countEntries = (sections: readonly Section<unknown>[]) =>
  sections.reduce((count, section) => count + (section.id === UNGROUPED ? section.rows.length : 1), 0);

/** The entries from `start` up to `end`, and how many rows come before them. */
function pageOfGroups<Row>(
  sections: readonly Section<Row>[],
  start: number,
  end: number
): { sections: Section<Row>[]; rowsBefore: number } {
  const groups = sections.filter(section => section.id !== UNGROUPED);
  const rest = sections.find(section => section.id === UNGROUPED);
  const restStart = Math.max(0, start - groups.length);
  const restRows = rest?.rows.slice(restStart, Math.max(0, end - groups.length)) ?? [];
  return {
    sections: [...groups.slice(start, end), ...(rest && restRows.length > 0 ? [{ ...rest, rows: restRows }] : [])],
    rowsBefore: countRows(groups.slice(0, start)) + restStart,
  };
}

/**
 * Splits the page into the given groups, in their order, then a headerless section for the rest.
 * Rows keep page order inside a group so a group never overrides the requested sort.
 */
function groupSections<Row>(
  rows: readonly Row[],
  getRowId: (row: Row) => string,
  groups: readonly DataTableGroup[] | undefined
): Section<Row>[] {
  if (!groups) return [{ id: 'all', rows: [...rows] }];
  const placed = new Set<string>();
  const sections: Section<Row>[] = [];
  for (const group of groups) {
    const members = new Set(group.rowIds);
    const groupRows = rows.filter(row => {
      const id = getRowId(row);
      if (!members.has(id) || placed.has(id)) return false;
      placed.add(id);
      return true;
    });
    if (groupRows.length > 0) {
      sections.push({
        id: group.id,
        groupRow: group.groupRow,
        header: typeof group.header === 'function' ? group.header(groupRows.length) : group.header,
        rows: groupRows,
        shownRows: group.shownRows,
        footer: group.footer,
      });
    }
  }
  const rest = rows.filter(row => !placed.has(getRowId(row)));
  if (rest.length > 0) sections.push({ id: UNGROUPED, rows: rest });
  return sections;
}
