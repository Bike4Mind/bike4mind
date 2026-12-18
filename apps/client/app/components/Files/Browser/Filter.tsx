import { isFabFileTypeFilter } from '@bike4mind/common';
import { ISearchFabFilesParams } from '@client/app/hooks/data/fabFiles';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import Search from '@mui/icons-material/Search';
import { Box, Input, Option, Select } from '@mui/joy';
import debounce from 'lodash/debounce';
import { FC, useEffect, useMemo, useRef, useState } from 'react';
import { FILE_TYPE_OPTIONS } from './constants';
import GeneratedFilterToggle, { withGeneratedFilter } from './GeneratedFilterToggle';

interface FileBrowserFilterProps {
  value?: ISearchFabFilesParams;
  onChange?: (params: ISearchFabFilesParams) => void;
  /** Hide the type select, for a browser locked to one type. */
  hideType?: boolean;
  /** Hide the Generated toggle, for a browser locked to one source. */
  hideSource?: boolean;
}

const FileBrowserFilter: FC<FileBrowserFilterProps> = ({ value, onChange, hideType = false, hideSource = false }) => {
  const [search, setSearch] = useState(value?.search || '');
  // Per instance, so cancelling here never drops a commit pending in another mounted filter.
  const debounceFn = useMemo(() => debounce((fn: () => void) => fn(), 500), []);
  const lastEmitted = useRef(value?.search || '');

  // Adopt a search the parent changed (e.g. the empty state's Clear search). Terms this box emitted
  // are skipped so a commit that lags behind further typing cannot overwrite the input. The pending
  // debounce is dropped too, or a keystroke typed just before the change would re-apply the old term.
  useEffect(() => {
    const external = value?.search || '';
    if (external !== lastEmitted.current) {
      debounceFn.cancel();
      lastEmitted.current = external;
      setSearch(external);
    }
  }, [value?.search, debounceFn]);

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearch(e.target.value);
    debounceFn(() => {
      lastEmitted.current = e.target.value;
      onChange?.({ ...value, search: e.target.value });
    });
  };

  const handleFileTypeChange = (val: string) => {
    onChange?.({
      ...value,
      filters: {
        ...(value?.filters || {}),
        type: isFabFileTypeFilter(val) ? val : undefined,
      },
    });
  };

  const handleGeneratedChange = (generated: boolean) => {
    onChange?.(withGeneratedFilter(value, generated));
  };

  return (
    <Box className="file-browser-filter-container" sx={{ display: 'flex', gap: 1, flex: '1', alignItems: 'center' }}>
      <Input
        className="file-browser-filter-search-input"
        data-testid="file-browser-search-input"
        startDecorator={
          <Search
            className="file-browser-filter-search-icon"
            sx={theme => ({
              width: '20px',
              height: '20px',
              color: 'grey',
            })}
          />
        }
        placeholder="Search files..."
        value={search}
        onChange={handleSearchChange}
        sx={theme => ({
          flexGrow: 1,
          width: '70%',
          // Floor for the search box; globals.css sets `min-width: 0` on everything.
          minWidth: '160px',
          minHeight: '32px',
          boxShadow: 'none',
          fontSize: '14px',
          fontWeight: '400',
          lineHeight: '100%',
          borderRadius: '6px',
          color: theme => theme.palette.text.primary,
          background: theme => theme.palette.fileBrowser.surface,
          '& .MuiInput-root': {
            minHeight: '32px',
          },
          '& input': {
            minHeight: '28px',
          },
          '& input::placeholder': {
            fontSize: '14px',
            fontWeight: '400',
            lineHeight: '150%',
            color: theme.palette.searchbar.color,
            opacity: 0.7,
          },
          '&:focus-within .MuiSvgIcon-root': {
            color: theme.palette.mode === 'dark' ? 'white' : 'black',
          },
        })}
      />
      {!hideType && (
        <Select
          className="file-browser-filter-type-select"
          placeholder="File Type"
          value={value?.filters?.type || 'all'}
          onChange={(_, value) => handleFileTypeChange(value as string)}
          indicator={<KeyboardArrowDownIcon sx={{ fontSize: 10 }} />}
          sx={{
            width: '150px',
            // The search input absorbs a narrow row; shrinking this instead cuts the selected type to its arrow.
            flexShrink: 0,
            height: '32px',
            minHeight: '32px',
            paddingTop: 0,
            paddingBottom: 0,
            borderRadius: '6px',
            boxShadow: 'none',
            background: theme => theme.palette.neutral.solidBg,

            // Override MUI defaults
            '& .MuiSelect-root': {
              height: '32px',
              minHeight: '32px',
            },
            // text style
            color: 'text.primary',
            fontSize: '14px',
            fontWeight: '400',
          }}
        >
          {FILE_TYPE_OPTIONS.map(option => (
            <Option key={option.value} className="file-browser-filter-type-option" value={option.value}>
              {option.label}
            </Option>
          ))}
        </Select>
      )}
      {!hideSource && (
        <GeneratedFilterToggle active={value?.filters?.generated === true} onChange={handleGeneratedChange} />
      )}
    </Box>
  );
};

export default FileBrowserFilter;
