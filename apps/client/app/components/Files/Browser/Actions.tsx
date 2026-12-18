import { IFileTag } from '@bike4mind/common';
import { DataLakeIcon } from '@client/app/components/datalake/dataLakeBranding';
import Add from '@mui/icons-material/Add';
import Close from '@mui/icons-material/Close';
import DeleteOutline from '@mui/icons-material/DeleteOutline';
import LocalOffer from '@mui/icons-material/LocalOffer';
import IosShare from '@mui/icons-material/IosShare';
import CheckBox from '@mui/icons-material/CheckBox';
import ChevronLeft from '@mui/icons-material/ChevronLeft';
import ChevronRight from '@mui/icons-material/ChevronRight';
import { Box, Button, Dropdown, Menu, MenuButton, MenuItem, Typography } from '@mui/joy';
import { FC, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { brand, red, redAlpha } from '@client/app/utils/themes/colors';

interface FileBrowserActionsProps {
  selectedCount: number;
  tags: IFileTag[];
  hasSelectedAll?: boolean;
  onSelectAll: () => void;
  onDelete: () => void;
  onAdd: () => void;
  /** i18n key for the add-button label when files are selected; defaults to the notebook copy. */
  addButtonLabelKey?: string;
  onShare: () => void;
  onTag: (tag: IFileTag) => Promise<void>;
  /** Data lakes the current user can manage (write into) - the only valid "Add to lake" targets. */
  lakes?: { id: string; name: string; datalakeTag: string }[];
  onAddToLake?: (lake: { id: string; name: string; datalakeTag: string }) => Promise<void>;
  className?: string;
  // Pagination props
  currentPage?: number;
  totalPages?: number;
  onPageChange?: (page: number) => void;
  /** True while a page change is in flight; pass the same signal as Browser/List.tsx's `isChangingPage`. */
  isLoadingPage?: boolean;
}

const FileBrowserActions: FC<FileBrowserActionsProps> = ({
  tags = [],
  selectedCount = 0,
  hasSelectedAll = false,
  onSelectAll,
  onDelete,
  onAdd,
  addButtonLabelKey,
  onShare,
  onTag,
  lakes = [],
  onAddToLake,
  currentPage = 1,
  totalPages = 1,
  onPageChange,
  isLoadingPage = false,
}) => {
  const [loading, setLoading] = useState(false);
  const [lakeLoading, setLakeLoading] = useState(false);
  const { t } = useTranslation();
  const addButtonLabel =
    selectedCount > 0
      ? t(addButtonLabelKey ?? 'file_browser.add_files_to_notebook', { count: selectedCount })
      : t('file_browser.add_files');

  async function handleTagging(tag: IFileTag) {
    setLoading(true);
    try {
      await onTag(tag);
    } finally {
      setLoading(false);
    }
  }

  async function handleAddToLake(lake: { id: string; name: string; datalakeTag: string }) {
    if (!onAddToLake) return;
    setLakeLoading(true);
    try {
      await onAddToLake(lake);
    } finally {
      setLakeLoading(false);
    }
  }

  // Below md the text spans are display:none, so each icon-only button carries its label as aria-label.
  const previousLabel = t('file_browser.previous');
  const nextLabel = t('file_browser.next');
  const deleteLabel = t('file_browser.delete_count_file', { count: selectedCount });
  const shareLabel = t('file_browser.share_count_file', { count: selectedCount });
  const tagLabel = loading ? t('file_browser.tagging') : t('file_browser.tag_files');
  const lakeLabel = lakeLoading ? t('file_browser.adding_to_lake') : t('file_browser.add_to_lake');
  const selectAllLabel = selectedCount > 0 ? t('file_browser.unselect_all') : t('file_browser.select_all');

  return (
    <Box
      className="file-browser-actions-container"
      sx={{
        display: 'flex',
        gap: { xs: '8px', md: '16px' },
        flexWrap: 'wrap',
        marginLeft: 'auto',
        justifyContent: 'space-around',
        alignItems: 'center',
      }}
    >
      {/* Pagination Controls */}
      {onPageChange && totalPages > 1 && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Button
            data-testid="file-browser-prev-page-btn"
            aria-label={previousLabel}
            variant="outlined"
            color="neutral"
            disabled={currentPage === 1 || isLoadingPage}
            onClick={() => onPageChange(currentPage - 1)}
            sx={{
              height: '32px',
              minWidth: '32px',
              padding: '0 8px',
              borderRadius: '8px',
              fontSize: '14px',
              fontWeight: '400',
              color: 'text.primary',
              '& .MuiSvgIcon-root': {
                width: '16px',
                height: '16px',
              },
              '&.MuiButton-root': {
                minHeight: '32px !important',
              },
              '&:hover': {
                backgroundColor: theme => theme.palette.notebooklist.hoverBg,
              },
            }}
          >
            <ChevronLeft />
            <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
              {previousLabel}
            </Box>
          </Button>
          <Typography level="body-sm" sx={{ color: 'text.primary', fontSize: '14px', whiteSpace: 'nowrap' }}>
            {t('file_browser.page_of', { current: currentPage, total: totalPages })}
          </Typography>
          <Button
            data-testid="file-browser-next-page-btn"
            aria-label={nextLabel}
            variant="outlined"
            color="neutral"
            disabled={currentPage === totalPages || isLoadingPage}
            onClick={() => onPageChange(currentPage + 1)}
            sx={{
              height: '32px',
              minWidth: '32px',
              padding: '0 8px',
              borderRadius: '8px',
              fontSize: '14px',
              fontWeight: '400',
              color: 'text.primary',
              '& .MuiSvgIcon-root': {
                width: '16px',
                height: '16px',
              },
              '&.MuiButton-root': {
                minHeight: '32px !important',
              },
              '&:hover': {
                backgroundColor: theme => theme.palette.notebooklist.hoverBg,
              },
            }}
          >
            <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
              {nextLabel}
            </Box>
            <ChevronRight />
          </Button>
        </Box>
      )}

      {/* Delete Button */}
      {selectedCount > 0 && (
        <Button
          data-testid="file-browser-delete-btn"
          aria-label={deleteLabel}
          variant="soft"
          onClick={onDelete}
          sx={{
            maxHeight: '32px',
            width: { xs: '32px', md: 'auto' },
            minWidth: { xs: '32px', md: 'auto' },
            padding: { xs: 0, md: '0 12px' },
            borderRadius: '8px',
            // text style
            fontSize: '14px',
            fontWeight: '400',
            color: 'fileBrowser.bottomDelete.textColor',

            border: `1px solid ${red[600]}`,
            bgcolor: redAlpha[600][10],

            '& .MuiSvgIcon-root, & svg': {
              width: '16px',
              height: '16px',
              marginRight: { xs: 0, md: '6px' },
            },

            // Override MUI defaults
            '&.MuiButton-root': {
              minHeight: '32px !important',
            },

            '&:hover': {
              backgroundColor: redAlpha[600][20],
              color: 'fileBrowser.bottomDelete.textColor',
            },
          }}
        >
          <DeleteOutline />
          <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
            {deleteLabel}
          </Box>
        </Button>
      )}

      {/* Share Button */}
      {selectedCount > 0 && (
        <Button
          data-testid="file-browser-share-btn"
          aria-label={shareLabel}
          variant="outlined"
          color="neutral"
          onClick={onShare}
          sx={{
            maxHeight: '32px',
            width: { xs: '32px', md: 'auto' },
            minWidth: { xs: '32px', md: 'auto' },
            padding: { xs: 0, md: '0 12px' },
            borderRadius: '8px',

            // text style
            fontSize: '14px',
            fontWeight: '400',
            color: 'text.primary',

            '& .MuiSvgIcon-root, & svg': {
              width: '16px',
              height: '16px',
              marginRight: { xs: 0, md: '6px' },
              color: 'text.primary',
            },

            // Override MUI defaults
            '&.MuiButton-root': {
              minHeight: '32px !important',
            },
            '&:hover': {
              backgroundColor: theme => theme.palette.notebooklist.hoverBg,
            },
          }}
        >
          <IosShare />
          <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
            {shareLabel}
          </Box>
        </Button>
      )}

      {/* Tag Button */}
      {selectedCount > 0 && tags.length > 0 && (
        <Dropdown>
          <MenuButton
            data-testid="file-browser-tag-menu-btn"
            aria-label={tagLabel}
            variant="outlined"
            color="neutral"
            sx={{
              maxHeight: '32px',
              width: { xs: '32px', md: 'auto' },
              minWidth: { xs: '32px', md: 'auto' },
              padding: { xs: 0, md: '0 12px' },
              borderRadius: '8px',

              // text style
              fontSize: '14px',
              fontWeight: '400',
              color: 'text.primary',

              // Override MUI defaults
              '& .MuiSvgIcon-root, & svg': {
                width: '16px',
                height: '16px',
                marginRight: { xs: 0, md: '6px' },
                color: 'text.primary',
              },
              '&.MuiButton-root': {
                minHeight: '32px !important',
                maxHeight: '32px !important',
                height: '32px !important',
              },
              '&.MuiMenuButton-root': {
                minHeight: '32px !important',
                maxHeight: '32px !important',
                height: '32px !important',
              },
              '&:hover': {
                backgroundColor: theme => theme.palette.notebooklist.hoverBg,
              },
            }}
            disabled={loading}
          >
            <LocalOffer />
            <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
              {tagLabel}
            </Box>
          </MenuButton>
          <Menu
            data-testid="file-browser-tag-menu"
            sx={theme => ({
              zIndex: 1400,
              maxHeight: '300px',
              overflowY: 'scroll',
              p: '8px 4px',
              '& .MuiMenuItem-root + .MuiMenuItem-root': {
                mt: 0.5,
              },
              '&::-webkit-scrollbar-thumb': {
                backgroundColor: theme.palette.background.scrollbar,
                border: `2px solid ${theme.palette.background.scrollbarTrack}`,
                borderRadius: '20px',
              },
              '&::-webkit-scrollbar': {
                width: '8px',
              },
              '&::-webkit-scrollbar-track': {
                backgroundColor: theme.palette.background.scrollbarTrack,
              },
            })}
            placement="top-start"
            modifiers={[
              {
                name: 'flip',
                enabled: false,
              },
              {
                name: 'preventOverflow',
                options: {
                  altAxis: true,
                  tether: false,
                },
              },
            ]}
          >
            {tags.map(tag => (
              <MenuItem
                data-testid="file-browser-tag-menu-item"
                key={tag.name}
                onClick={() => handleTagging(tag)}
                sx={{ display: 'flex', alignItems: 'center', gap: '12px' }}
              >
                <Box
                  sx={{
                    minWidth: '24px',
                    height: '24px',
                    bgcolor: tag.color,
                    fontSize: '14px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: '6px',
                  }}
                >
                  {tag.icon}
                </Box>
                <Box>{tag.name}</Box>
              </MenuItem>
            ))}
          </Menu>
        </Dropdown>
      )}

      {/* Add to Lake Button - attaches already-uploaded files to a data lake without
          re-uploading them through the wizard. Only lakes the caller can manage are
          offered; the same gate the server enforces on the underlying tag toggle. */}
      {selectedCount > 0 && lakes.length > 0 && onAddToLake && (
        <Dropdown>
          <MenuButton
            data-testid="file-browser-lake-menu-btn"
            aria-label={lakeLabel}
            variant="outlined"
            color="neutral"
            sx={{
              maxHeight: '32px',
              width: { xs: '32px', md: 'auto' },
              minWidth: { xs: '32px', md: 'auto' },
              padding: { xs: 0, md: '0 12px' },
              borderRadius: '8px',
              fontSize: '14px',
              fontWeight: '400',
              color: 'text.primary',
              '& .MuiSvgIcon-root, & svg': {
                width: '16px',
                height: '16px',
                marginRight: { xs: 0, md: '6px' },
                color: 'text.primary',
              },
              '&.MuiButton-root': {
                minHeight: '32px !important',
                maxHeight: '32px !important',
                height: '32px !important',
              },
              '&.MuiMenuButton-root': {
                minHeight: '32px !important',
                maxHeight: '32px !important',
                height: '32px !important',
              },
              '&:hover': {
                backgroundColor: theme => theme.palette.notebooklist.hoverBg,
              },
            }}
            disabled={lakeLoading}
          >
            <DataLakeIcon />
            <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
              {lakeLabel}
            </Box>
          </MenuButton>
          <Menu
            data-testid="file-browser-lake-menu"
            sx={theme => ({
              zIndex: 1400,
              maxHeight: '300px',
              overflowY: 'scroll',
              p: '8px 4px',
              '& .MuiMenuItem-root + .MuiMenuItem-root': {
                mt: 0.5,
              },
              '&::-webkit-scrollbar-thumb': {
                backgroundColor: theme.palette.background.scrollbar,
                border: `2px solid ${theme.palette.background.scrollbarTrack}`,
                borderRadius: '20px',
              },
              '&::-webkit-scrollbar': {
                width: '8px',
              },
              '&::-webkit-scrollbar-track': {
                backgroundColor: theme.palette.background.scrollbarTrack,
              },
            })}
            placement="top-start"
            modifiers={[
              { name: 'flip', enabled: false },
              { name: 'preventOverflow', options: { altAxis: true, tether: false } },
            ]}
          >
            {lakes.map(lake => (
              <MenuItem
                data-testid="file-browser-lake-menu-item"
                key={lake.id}
                onClick={() => handleAddToLake(lake)}
                sx={{ display: 'flex', alignItems: 'center', gap: '12px' }}
              >
                <DataLakeIcon sx={{ fontSize: 18 }} />
                <Box>{lake.name}</Box>
              </MenuItem>
            ))}
          </Menu>
        </Dropdown>
      )}

      {/* Select All / Unselect All Button */}
      <Button
        data-testid="file-browser-select-all-btn"
        aria-label={selectAllLabel}
        variant="outlined"
        color="neutral"
        onClick={onSelectAll}
        sx={{
          // text style
          fontSize: '14px',
          fontWeight: '400',
          color: 'text.primary',

          height: '32px',
          width: { xs: '32px', md: 'auto' },
          minWidth: { xs: '32px', md: 'auto' },
          padding: { xs: 0, md: '0 12px' },
          borderRadius: '8px',

          // Override MUI defaults
          '& .MuiSvgIcon-root, & svg': {
            width: '16px',
            height: '16px',
            marginRight: { xs: 0, md: '6px' },
            color: 'inherit',
          },
          '&.MuiButton-root': {
            minHeight: '32px !important',
          },
          '&:hover': {
            backgroundColor: theme => theme.palette.notebooklist.hoverBg,
          },
        }}
      >
        {/* Mobile icons - different based on selection state */}
        <Box component="span" sx={{ display: { xs: 'inline-flex', md: 'none' } }}>
          {selectedCount > 0 ? <Close /> : <CheckBox />}
        </Box>

        {/* Desktop icon - only when selected */}
        {selectedCount > 0 && (
          <Box component="span" sx={{ display: { xs: 'none', md: 'inline-flex' } }}>
            <Close />
          </Box>
        )}

        {/* Desktop text */}
        <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
          {selectAllLabel}
        </Box>
      </Button>

      {/* Add Files Button */}
      <Button
        data-testid="file-browser-add-files-btn"
        aria-label={addButtonLabel}
        onClick={onAdd}
        disabled={selectedCount === 0}
        sx={{
          height: '32px',
          width: { xs: '32px', md: 'auto' },
          minWidth: { xs: '32px', md: 'auto' },
          padding: { xs: 0, md: '0 12px' },
          borderRadius: '8px',

          // text style
          fontSize: '14px',
          lineHeight: '150%',

          // inactive vs active
          fontWeight: selectedCount === 0 ? '500' : '400',
          border: selectedCount === 0 ? '1px solid' : 'none',

          // inactive (light/dark) vs active
          color: selectedCount === 0 ? 'textColorfileBrowser.bottomAddDisabled.color' : 'white',
          bgcolor: selectedCount === 0 ? 'fileBrowser.bottomAddDisabled.backgroundColor' : brand[800],
          borderColor: selectedCount === 0 ? 'fileBrowser.bottomAddDisabled.borderColor' : 'none',

          // Override MUI defaults
          '& .MuiSvgIcon-root, & svg': {
            width: '16px',
            height: '16px',
            marginRight: { xs: 0, md: '6px' },
            color: 'inherit',
          },
          '&.MuiButton-root': {
            minHeight: '32px !important',
          },
          '&.Mui-disabled': {
            color: 'fileBrowser.bottomAddDisabled.color',
            backgroundColor: 'fileBrowser.bottomAddDisabled.backgroundColor',
            borderColor: 'fileBrowser.bottomAddDisabled.borderColor',
          },
        }}
      >
        <Add sx={{ strokeWidth: '2' }} />
        <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
          {addButtonLabel}
        </Box>
      </Button>
    </Box>
  );
};

export default FileBrowserActions;
