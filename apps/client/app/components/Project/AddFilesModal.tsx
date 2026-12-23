import { Box, Button, Checkbox, Stack, Typography } from '@mui/joy';
import { FC, useCallback, useMemo, useState, useEffect, useRef } from 'react';
import AddIcon from '@mui/icons-material/Add';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import debounce from 'lodash/debounce';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useGetFabFiles } from '@client/app/hooks/data/fabFiles';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { invalidateFabFileQueries } from '@client/app/hooks/data/invalidateFabFileQueries';
import { useAddFilesToProject } from '@client/app/hooks/data/projects';
import { GetFileIcon } from '@client/app/utils/fabFileUtils';
import { createFabFileOnServerWithUpload } from '@client/app/utils/filesAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { IFabFileDocument, KnowledgeType } from '@bike4mind/common';
import GenericAddItemsModal from './GenericAddItemsModal';
import { useTranslation } from 'react-i18next';

interface ProjectAddFilesModalProps {
  projectId: string;
  onAdd?: (fileIds: string[]) => void;
  value?: string[];
}

const ProjectAddFilesModal: FC<ProjectAddFilesModalProps> = ({ projectId, onAdd, value }) => {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const { data: filesData, fetchNextPage, hasNextPage, isFetchingNextPage } = useGetFabFiles(search, { projectId });
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>(value || []);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
      if (scrollHeight - scrollTop - clientHeight < 50 && hasNextPage && !isFetchingNextPage) {
        fetchNextPage();
      }
    },
    [fetchNextPage, hasNextPage, isFetchingNextPage]
  );

  const { mutate: addFilesToProject, isPending } = useAddFilesToProject({
    onSuccess: () => {
      setSearch('');
      setSelectedFileIds([]);
    },
  });

  useEffect(() => {
    if (value) {
      setSelectedFileIds(value);
    }
  }, [value]);

  const files = filesData?.pages?.map(page => page.data).flat() ?? [];
  const debouncedSearch = useMemo(() => debounce(setSearch, 300), []);

  const handleAddFiles = useCallback(
    (fileIds: string[]) => {
      if (onAdd) {
        onAdd(fileIds);
        setSearch('');
        setSelectedFileIds([]);
      } else {
        addFilesToProject({ projectId, fileIds });
      }
    },
    [addFilesToProject, projectId, onAdd]
  );

  // Uploads from the empty state so a user with no files is not stuck; each uploaded file is
  // pre-selected so one click on Add attaches it. Same upload path as Project/Files.tsx.
  const handleUpload = async (picked: File[]) => {
    setIsUploading(true);
    const uploadedIds: string[] = [];
    for (const file of picked) {
      try {
        const newFile = await createFabFileOnServerWithUpload(
          { type: KnowledgeType.FILE, fileName: file.name, mimeType: file.type, fileSize: file.size },
          file
        );
        uploadedIds.push(newFile.id);
      } catch (error) {
        console.error('Error uploading file %s:', file.name, error);
        toast.error(getErrorMessage(error));
      }
    }
    setIsUploading(false);
    if (uploadedIds.length === 0) return;
    setSelectedFileIds(prev => [...prev, ...uploadedIds.filter(id => !prev.includes(id))]);
    void invalidateFabFileQueries(queryClient);
    await invalidateFabFileQueries(queryClient, fabFileKeys.own);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      handleUpload(Array.from(e.target.files));
      e.target.value = '';
    }
  };

  const renderEmpty = () => (
    <Stack alignItems="center" gap={2} textAlign="center" data-testid="add-files-modal-empty-state">
      <Typography level="body-lg" color="neutral">
        {t('projects.modals.files.no_files_upload_hint')}
      </Typography>
      <Button
        data-testid="add-files-modal-upload-btn"
        variant="outlined"
        startDecorator={<UploadFileIcon />}
        loading={isUploading}
        loadingPosition="start"
        onClick={() => fileInputRef.current?.click()}
      >
        {isUploading ? t('projects.modals.files.uploading') : t('files.upload')}
      </Button>
      <input
        ref={fileInputRef}
        data-testid="add-files-modal-file-input"
        type="file"
        multiple
        onChange={handleFileInputChange}
        style={{ display: 'none' }}
      />
    </Stack>
  );

  const renderFileItem = useCallback((file: IFabFileDocument, isSelected: boolean, onSelect: () => void) => {
    return (
      <Box
        onClick={onSelect}
        className="test-add-files-modal-item"
        sx={theme => ({
          borderRadius: '8px',
          display: 'flex',
          width: '100%',
          border: '1px solid',
          borderColor: 'divider',
          backgroundColor: theme.palette.primary.softBg,
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 15px',
          position: 'relative',
          cursor: 'pointer',
          '&:hover': {
            backgroundColor: theme.palette.primary.softHoverBg,
          },
        })}
      >
        <Box display="flex" gap="10px" alignItems="center" className="test-add-files-modal-item-content">
          <Checkbox
            checked={isSelected}
            className="test-add-files-modal-checkbox"
            slotProps={{ input: { 'aria-label': file.fileName } }}
          />
          <GetFileIcon file={file} size={18} previewSize={48} />
          <Box component="span" fontSize="14px" className="test-add-files-modal-filename">
            {file.fileName}
          </Box>
        </Box>
      </Box>
    );
  }, []);

  return (
    <GenericAddItemsModal
      title={t('projects.modals.files.title')}
      subtitle={t('projects.modals.files.subtitle')}
      buttonLabel={t('projects.modals.files.button_label')}
      buttonIcon={<AddIcon className="test-add-files-modal-button-icon" />}
      items={files}
      selectedIds={selectedFileIds}
      onSelectIds={setSelectedFileIds}
      getItemId={file => file.id}
      onSearch={term => debouncedSearch(term)}
      searchPlaceholder={t('projects.modals.files.search_placeholder')}
      onAdd={handleAddFiles}
      isPending={isPending}
      renderItem={renderFileItem}
      onScroll={handleScroll}
      isLoadingMore={isFetchingNextPage}
      value={value}
      emptyResultMessage={t('projects.modals.files.no_files')}
      renderEmpty={search ? undefined : renderEmpty}
    />
  );
};

export default ProjectAddFilesModal;
