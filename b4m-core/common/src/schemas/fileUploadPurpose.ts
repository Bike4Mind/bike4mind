import { z } from 'zod';

/**
 * Why a file is uploaded, for the upload doors that admit a type only for one purpose. A Studio
 * deliverable is a finished video cut or still: with it, `video/mp4` is admitted (stored, never
 * indexed); without it, mp4 is refused as it always was. Stills (png, jpeg) are admitted either way.
 * Zod only, so the public contract can import it.
 */
export const FILE_UPLOAD_PURPOSES = ['studio_deliverable'] as const;
export const FileUploadPurposeSchema = z.enum(FILE_UPLOAD_PURPOSES);
export type FileUploadPurpose = z.infer<typeof FileUploadPurposeSchema>;
