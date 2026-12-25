import { Tooltip } from '@mui/joy';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import type { IFabFileDocument } from '@bike4mind/common';
import { VectorRepairIcon } from '@client/app/components/Files/VectorRepairStatus';
import { useUser } from '@client/app/contexts/UserContext';
import { getVectorRepairState, type VectorRepairFile } from '@client/app/utils/vectorRepairState';

/**
 * Status glyph on a lake file row when the file failed processing. A file short of vectors shows its
 * repair state; any other failure (chunking, a refusal) shows the stored reason, which is written
 * user-safe at the point of failure.
 */
export default function FileIndexingAlert({
  file,
}: {
  file: Pick<IFabFileDocument, 'id' | 'userId'> & VectorRepairFile;
}) {
  const { currentUser } = useUser();
  const repairState = getVectorRepairState(file);
  if (repairState) {
    const isSharedToMe = currentUser != null && file.userId !== currentUser.id;
    return <VectorRepairIcon fileId={file.id} state={repairState} isSharedToMe={isSharedToMe} />;
  }
  // A fully searchable file can still hold an old error; it is not a failure to report.
  if (!file.error || file.vectorized) return null;
  return (
    <Tooltip title={file.error} size="sm" sx={{ maxWidth: 360 }}>
      <ErrorOutlineIcon
        data-testid={`datalake-file-error-${file.id}`}
        sx={{ fontSize: 16, color: 'danger.500', flexShrink: 0 }}
      />
    </Tooltip>
  );
}
