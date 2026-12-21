import { z } from 'zod';

/**
 * The Files place: the account's uploaded files, read from the public `/api/v1/files` endpoints
 * with the desktop bearer token (contracts in @bike4mind/common api-contract/contracts/files.contract.ts).
 * A file's signed download URL never crosses to the renderer: main keeps it and hands back bytes,
 * a `b4m-media:` preview or a path it saved.
 */

export const ACCOUNT_FILES_PAGE_SIZE = 30;

/** Must stay equal to MAX_FILE_IDS_PER_REQUEST in @bike4mind/common (the bulk-delete limit). */
export const MAX_ACCOUNT_FILE_IDS = 100;

/** Uploads one request may queue; the renderer splits a larger pick or drop into batches of this size. */
export const MAX_ACCOUNT_FILE_UPLOADS = 100;

/** Bytes one upload may carry: a source-less drop across IPC, or a file main reads from a path. */
export const MAX_ACCOUNT_FILE_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Server file ids are Mongo ObjectIds today; the bound only keeps a renderer value sane. */
export const accountFileIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const accountFilesListRequestSchema = z
  .object({
    cursor: z.string().min(1).max(512).optional(),
    search: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type AccountFilesListRequest = z.infer<typeof accountFilesListRequestSchema>;

export const accountFileRenameSchema = z
  .object({ id: accountFileIdSchema, fileName: z.string().trim().min(1).max(255) })
  .strict();
export type AccountFileRename = z.infer<typeof accountFileRenameSchema>;

export const accountFileIdsSchema = z.array(accountFileIdSchema).min(1).max(MAX_ACCOUNT_FILE_IDS);

export const accountFileUploadInputSchema = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('path'),
      // Absolute only: a relative path would resolve against the main process's working directory.
      path: z
        .string()
        .min(1)
        .max(4096)
        .regex(/^(\/|[A-Za-z]:[\\/]|\\\\)/),
    })
    .strict(),
  z
    .object({
      source: z.literal('bytes'),
      name: z.string().min(1).max(255),
      mediaType: z.string().max(255).optional(),
      data: z.instanceof(Uint8Array).refine(data => data.byteLength <= MAX_ACCOUNT_FILE_UPLOAD_BYTES),
    })
    .strict(),
]);
export type AccountFileUploadInput = z.infer<typeof accountFileUploadInputSchema>;
export const accountFileUploadInputsSchema = z.array(accountFileUploadInputSchema).min(1).max(MAX_ACCOUNT_FILE_UPLOADS);

export const accountFileUploadIdSchema = z.string().uuid();

export const accountFileRevealPathSchema = z.string().min(1).max(4096);

/** `null` is a file uploaded before scanning existed; it is never downloadable. */
export type AccountFileModeration = 'pending' | 'scanning' | 'clean' | 'blocked' | null;

export interface AccountFile {
  id: string;
  name: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  moderation: AccountFileModeration;
  /** ISO 8601. */
  createdAt: string;
}

export type AccountFilesFailure = 'signed-out' | 'offline' | 'not-found' | 'not-ready' | 'unsupported' | 'failed';

/** Every call answers with a value; nothing here rejects for a server or network failure. */
export type AccountFilesResult<T extends object = object> =
  ({ ok: true } & T) | { ok: false; reason: AccountFilesFailure };

export type AccountFilePreview =
  | { kind: 'media'; url: string; mimeType: string }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'none' };

export type AccountFileUploadRefusal =
  | 'unsupported'
  | 'too-large'
  | 'quota'
  | 'rate-limited'
  | 'blocked'
  | 'offline'
  | 'timeout'
  | 'cancelled'
  | 'failed'
  | 'folder'
  | 'unreadable'
  | 'signed-out';

export type AccountFileUploadState = 'queued' | 'registering' | 'uploading' | 'scanning' | 'done' | 'failed';

export interface AccountFileUploadProgress {
  uploadId: string;
  name: string;
  state: AccountFileUploadState;
  /** Set once the server has the bytes. */
  fileId?: string;
  /** Done, but the safety scan had not finished when the upload stopped waiting. */
  stillChecking?: boolean;
  refusal?: AccountFileUploadRefusal;
}

export interface AccountFilesApi {
  list(
    request: AccountFilesListRequest
  ): Promise<AccountFilesResult<{ files: AccountFile[]; nextCursor: string | null }>>;
  get(id: string): Promise<AccountFilesResult<{ file: AccountFile }>>;
  /** A thumbnail or text excerpt for the details panel. */
  preview(id: string): Promise<AccountFilesResult<{ preview: AccountFilePreview }>>;
  rename(request: AccountFileRename): Promise<AccountFilesResult<{ file: AccountFile }>>;
  delete(id: string): Promise<AccountFilesResult>;
  bulkDelete(
    ids: string[]
  ): Promise<AccountFilesResult<{ deleted: string[]; unshared: string[]; notFound: string[]; failed: string[] }>>;
  /** Save one file where the user picks; `path` is null when the dialog was cancelled. */
  download(id: string): Promise<AccountFilesResult<{ path: string | null }>>;
  /** Save several into a folder the user picks; `folder` is null when the dialog was cancelled. */
  downloadMany(ids: string[]): Promise<AccountFilesResult<{ folder: string | null; saved: number; failed: string[] }>>;
  /** Show a path this app run saved in the OS file manager; false for any other path. */
  reveal(path: string): Promise<boolean>;
  /** Open in the OS default app, only for document, text and media types. */
  open(id: string): Promise<AccountFilesResult>;
  /** Queue uploads (main keeps the queue, so leaving the place does not stop them). */
  upload(
    inputs: AccountFileUploadInput[]
  ): Promise<AccountFilesResult<{ uploads: { uploadId: string; name: string }[] }>>;
  cancelUpload(uploadId: string): Promise<void>;
  onUploadProgress(listener: (progress: AccountFileUploadProgress) => void): () => void;
}
