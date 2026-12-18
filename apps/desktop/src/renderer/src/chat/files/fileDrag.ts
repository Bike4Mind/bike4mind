import { z } from 'zod';

/**
 * A type of our own for a Files pane row, so it is never taken for an OS file drag (useFileDrop
 * reacts only to 'Files') or a session row (sessionDrag.ts).
 */
export const FILE_DRAG_TYPE = 'application/x-b4m-file';

/** Drag data comes from outside React (any page or app can start a drag), so the id is checked, not trusted. */
const draggedIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\s]+$/);

export function carriesFile(types: readonly string[]): boolean {
  return types.includes(FILE_DRAG_TYPE);
}

/** The dragged account file id, readable on drop only (browsers hide drag data until then); undefined when invalid. */
export function draggedFileId(data: Pick<DataTransfer, 'getData' | 'types'>): string | undefined {
  if (!carriesFile(data.types)) return undefined;
  const parsed = draggedIdSchema.safeParse(data.getData(FILE_DRAG_TYPE));
  return parsed.success ? parsed.data : undefined;
}
