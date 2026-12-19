// The rail's spacing and row geometry; the premium overlays' sidenavs read these too.
export const SIDENAV = {
  railPadX: '10px',
  // With the 6px scrollbar gutter of `autoHideScrollbar.ts` this matches railPadX; phones show no gutter.
  railPadRight: { xs: '10px', sm: '4px' },
  pinnedTop: '10px',
  navTop: '2px',
  rowGap: '2px',
  rowHeight: 32,
  rowPadX: 12,
  tagHeight: 24,
  rowRadius: '8px',
  searchTop: '6px',
  searchDividerGap: '10px',
  searchBottom: '10px',
  listTop: '10px',
  listBottom: '16px',
  groupGap: '10px',
  listRowGap: '2px',
} as const;
