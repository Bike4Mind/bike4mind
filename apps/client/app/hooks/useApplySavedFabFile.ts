import type { IFabFileDocument } from '@bike4mind/common';
import { useWorkBenchActions } from '@client/app/contexts/SessionsContext';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import useSessionLayout, { setPendingMessageFiles, setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { useQueryClient } from '@tanstack/react-query';

/** A content save can replace the old link in every source that feeds the open viewer. */
export function useApplySavedFabFile(currentSessionId: string | null) {
  const queryClient = useQueryClient();
  const { setWorkBenchFiles } = useWorkBenchActions();

  return (file: IFabFileDocument) => {
    const swap = (files: IFabFileDocument[]) => files.map(entry => (entry.id === file.id ? file : entry));

    queryClient.setQueryData(fabFileKeys.doc(file.id), file);
    setWorkBenchFiles(currentSessionId ?? '', swap);
    queryClient.setQueryData<IFabFileDocument[]>(
      fabFileKeys.ownBySession(currentSessionId ?? ''),
      files => files && swap(files)
    );
    queryClient.setQueriesData<IFabFileDocument[]>(
      { queryKey: ['system-prompt-files'] },
      files => files && swap(files)
    );
    setPendingMessageFiles(items =>
      items.map(item => (item.fabFile.id === file.id ? { ...item, fabFile: file } : item))
    );
    if (useSessionLayout.getState().previewFile?.id === file.id) {
      setSessionLayout({ previewFile: file });
    }
  };
}
