import { createHash } from 'node:crypto';
import {
  AI_EDIT_VERSION_RETENTION_DEFAULT,
  IFabFile,
  IFabFileVersion,
  isPasswordProtectedPdfError,
  PasswordProtectedFileError,
  SupportedFabFileMimeTypes,
} from '@bike4mind/common';
import axios from 'axios';
import JSZip from 'jszip';
import { BadRequestError, CorruptedFileError } from './errors';
import { Logger } from '@bike4mind/observability';
import { BaseStorage, extractPptxSlideTexts } from '@bike4mind/fab-pipeline';

export const getFileContent = async (
  fabFile: Pick<IFabFile, 'mimeType' | 'fileName' | 'filePath'>,
  {
    storage,
    logger,
  }: {
    storage: BaseStorage;
    logger: Logger;
  }
): Promise<string> => {
  let content: string = '';

  // Only check status if it has the property to support legacy files
  /*
  if (fabFile.status && fabFile.status !== 'complete') {
    throw new BadRequestError('File is still being uploaded. Please try again later.');
  }
  */

  // Check for a valid file path
  if (!fabFile.filePath) {
    throw new BadRequestError('File path not found, please delete and re-upload the file.');
  }

  // Get the signed URL from fileStorage for both PDF and TXT files
  const signedUrl = await storage.getSignedUrl(fabFile.filePath);
  const { data } = await axios.get(signedUrl, {
    responseType: [
      SupportedFabFileMimeTypes.PDF,
      SupportedFabFileMimeTypes.DOCX,
      SupportedFabFileMimeTypes.XLS,
      SupportedFabFileMimeTypes.XLSX,
      SupportedFabFileMimeTypes.PPTX,
    ].includes(fabFile.mimeType as SupportedFabFileMimeTypes)
      ? 'arraybuffer'
      : 'text',
  });

  logger.log(fabFile.fileName, '*** The MIME type is: ', fabFile.mimeType);

  switch (fabFile.mimeType) {
    case SupportedFabFileMimeTypes.PDF:
      try {
        const { getDocumentProxy, extractText } = await import('unpdf');
        // axios returns a Buffer in Node; `new Uint8Array(buffer)` copies it into a standalone
        // ArrayBuffer. Never pass `buffer.buffer`: a small Buffer is a view into Node's shared,
        // untransferable allocation pool, so pdf.js threw DataCloneError for any PDF under half the
        // pool size (and was handed the whole pool, not just this file's bytes).
        const pdf = await getDocumentProxy(new Uint8Array(data));
        // mergePages would collapse all whitespace, erasing the line breaks pdf.js reports.
        const { text } = await extractText(pdf);
        content = text.join('\n\n');
      } catch (error) {
        if (isPasswordProtectedPdfError(error)) {
          throw new PasswordProtectedFileError();
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (
          (error && typeof error === 'object' && 'errorType' in error && error.errorType === 'InvalidPDFException') ||
          errorMessage.includes('PDF file is empty') ||
          errorMessage.includes('size is zero bytes')
        ) {
          throw new CorruptedFileError(fabFile.fileName, 'PDF', errorMessage);
        }
        throw error;
      }
      break;
    case SupportedFabFileMimeTypes.DOCX: {
      try {
        const mammoth = await import('mammoth');
        const buffer = Buffer.from(data, 'binary');
        const result = await mammoth.extractRawText({ buffer });
        content = result.value;
        const messages = result.messages;
        if (messages.length > 0) {
          logger.warn('Mammoth message: ', messages);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (
          errorMessage.includes('End of data reached') ||
          errorMessage.includes('Corrupted zip') ||
          errorMessage.includes('Invalid signature') ||
          errorMessage.includes('End of central directory')
        ) {
          throw new CorruptedFileError(fabFile.fileName, 'DOCX', errorMessage);
        }
        throw error;
      }
      break;
    }
    case SupportedFabFileMimeTypes.XLS:
    case SupportedFabFileMimeTypes.XLSX:
      try {
        const XLSX = await import('xlsx');
        const buffer = Buffer.from(data, 'binary');
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        // Convert all sheets to text
        const allText = workbook.SheetNames.map(name => {
          const sheet = workbook.Sheets[name];
          return `Sheet: ${name}\n${XLSX.utils.sheet_to_txt(sheet)}`;
        }).join('\n\n');
        content = allText;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const fileType = fabFile.mimeType === SupportedFabFileMimeTypes.XLS ? 'XLS' : 'XLSX';
        if (
          errorMessage.includes('Invalid file format') ||
          errorMessage.includes('End of central directory') ||
          errorMessage.includes('Zip file is corrupted') ||
          errorMessage.includes('Invalid signature') ||
          errorMessage.includes('Corrupted zip') ||
          errorMessage.includes('bad central directory')
        ) {
          throw new CorruptedFileError(fabFile.fileName, fileType, errorMessage);
        }
        throw error;
      }
      break;
    case SupportedFabFileMimeTypes.PPTX: {
      try {
        const zip = await JSZip.loadAsync(Buffer.from(data, 'binary'));
        content = (await extractPptxSlideTexts(zip, logger)).join('\n\n');
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new CorruptedFileError(fabFile.fileName, 'PPTX', errorMessage);
      }
      break;
    }
    case SupportedFabFileMimeTypes.TXT_PLAIN:
    case SupportedFabFileMimeTypes.TXT_MARKDOWN:
    case SupportedFabFileMimeTypes.TXT_MD_LEGACY:
    case SupportedFabFileMimeTypes.JSON:
    case SupportedFabFileMimeTypes.HTML:
    case SupportedFabFileMimeTypes.CSV:
    // Programming languages
    case SupportedFabFileMimeTypes.JS:
    case SupportedFabFileMimeTypes.JSX:
    case SupportedFabFileMimeTypes.TS:
    case SupportedFabFileMimeTypes.TSX:
    case SupportedFabFileMimeTypes.PY:
    case SupportedFabFileMimeTypes.JAVA:
    case SupportedFabFileMimeTypes.CPP:
    case SupportedFabFileMimeTypes.CS:
    case SupportedFabFileMimeTypes.PHP:
    case SupportedFabFileMimeTypes.RUBY:
    case SupportedFabFileMimeTypes.GO:
    case SupportedFabFileMimeTypes.SWIFT:
    case SupportedFabFileMimeTypes.KOTLIN:
    case SupportedFabFileMimeTypes.RUST:
    // Web technologies
    case SupportedFabFileMimeTypes.CSS:
    case SupportedFabFileMimeTypes.LESS:
    case SupportedFabFileMimeTypes.SASS:
    case SupportedFabFileMimeTypes.SCSS:
    // Data serialization
    case SupportedFabFileMimeTypes.YAML:
    case SupportedFabFileMimeTypes.TOML:
    // Shell scripts
    case SupportedFabFileMimeTypes.SH:
    case SupportedFabFileMimeTypes.BASH:
      content = data as string; // All text-based files can be handled as strings
      break;
    // Image formats - no text content to extract, stored for display only
    case SupportedFabFileMimeTypes.PNG:
    case SupportedFabFileMimeTypes.JPG:
    case SupportedFabFileMimeTypes.WEBP:
    case SupportedFabFileMimeTypes.GIF:
    case SupportedFabFileMimeTypes.SVG:
      // Images don't have extractable text content
      break;
    default:
      throw new BadRequestError(`Unsupported file type: ${fabFile.mimeType}`);
  }

  return content;
};

/**
 * Content hash for per-lake FabFile dedup (`findByContentHashesInDataLake`). Shared by every
 * ingest path that needs to hash bytes before creating a FabFile - the Slack attachment path
 * (raw downloaded buffer) and the URL/link path (`fetchAndParseURL`'s extracted `textContent`) -
 * so at least the HASHING ITSELF cannot drift between two copies of the same algorithm.
 *
 * This does NOT make `contentHash` one hash domain: the two callers feed it different inputs
 * (raw bytes vs. extracted text), so the same document added once as an attachment and once as a
 * link produces two different hashes and is not caught as a duplicate by this field.
 */
export const computeContentHash = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex');

/** The next 1-based version number given the existing (possibly absent) version history. */
export const nextVersionNumber = (versions?: Pick<IFabFileVersion, 'version'>[]): number => {
  if (!versions || versions.length === 0) return 1;
  return Math.max(...versions.map(v => v.version)) + 1;
};

/**
 * A new, non-colliding S3 key for a file version's bytes. Versioned keys live under a
 * per-file prefix so a prior version is never overwritten, keep the original file name
 * (extension included) so downloads stay valid, and include a per-attempt `nonce` so two
 * concurrent edits that compute the same version number still write to distinct keys (the
 * losing edit is rejected by the conditional DB write and its object is simply orphaned,
 * never overwriting the winner's bytes). A text rewrite uses the same shape without a history entry.
 */
export const versionedFileKey = (params: {
  userId: string;
  fabFileId: string;
  fileName: string;
  version: number;
  nonce: string;
}): string => {
  const { userId, fabFileId, fileName, version, nonce } = params;
  // S3 caps a key at 1024 bytes. Cut by code point (max 4 bytes each), from the front to keep the extension.
  // `%` breaks readers that URL-decode the key twice; a slash would add path segments.
  const safeName = [...fileName.replace(/[%/\\]/g, '_')].slice(-150).join('');
  return `files/${userId}/${fabFileId}/v${version}_${nonce}_${safeName}`;
};

/**
 * Cap a version history at the original (v1, always kept) plus the last `maxEditedVersions`
 * edited entries. `droppedVersions` are the trimmed entries whose storage key no retained entry
 * still holds, so the caller can delete those objects once the trimmed history is persisted.
 */
export const trimVersionHistory = (
  history: IFabFileVersion[],
  maxEditedVersions: number
): { versions: IFabFileVersion[]; droppedVersions: IFabFileVersion[] } => {
  const keep = Math.max(1, Math.floor(maxEditedVersions));
  if (history.length <= keep + 1) return { versions: history, droppedVersions: [] };
  const versions = [history[0], ...history.slice(-keep)];
  const retainedKeys = new Set(versions.map(v => v.filePath));
  const droppedVersions = history
    .slice(1, history.length - keep)
    .filter(v => typeof v.filePath === 'string' && v.filePath.length > 0 && !retainedKeys.has(v.filePath));
  return { versions, droppedVersions };
};

/**
 * Build the version history for a non-destructive AI edit. On the first edit the current
 * (pre-edit) bytes are seeded as v1 so history is complete, then the edited version is
 * appended and the history is capped via `trimVersionHistory`. Returns the S3 key the edited
 * bytes should be written to, the versions array to persist, and the dropped entries; the caller
 * uploads the bytes, repoints `filePath` at `newFilePath`, and only after that write succeeds
 * deletes the dropped entries' objects.
 */
export const appendEditedVersion = (params: {
  userId: string;
  fabFileId: string;
  fileName: string;
  currentFilePath: string;
  currentFileSize: number;
  mimeType: string;
  existingVersions?: IFabFileVersion[];
  newFileSize: number;
  now: Date;
  nonce: string;
  /** Defaults to AI_EDIT_VERSION_RETENTION_DEFAULT; the edit routes pass the admin setting. */
  maxEditedVersions?: number;
}): { newFilePath: string; versions: IFabFileVersion[]; droppedVersions: IFabFileVersion[] } => {
  const history: IFabFileVersion[] = params.existingVersions?.length
    ? [...params.existingVersions]
    : [
        {
          version: 1,
          filePath: params.currentFilePath,
          fileSize: params.currentFileSize,
          mimeType: params.mimeType,
          createdAt: params.now,
        },
      ];
  const newVersion = nextVersionNumber(history);
  const newFilePath = versionedFileKey({
    userId: params.userId,
    fabFileId: params.fabFileId,
    fileName: params.fileName,
    version: newVersion,
    nonce: params.nonce,
  });
  history.push({
    version: newVersion,
    filePath: newFilePath,
    fileSize: params.newFileSize,
    mimeType: params.mimeType,
    createdAt: params.now,
  });
  return { newFilePath, ...trimVersionHistory(history, params.maxEditedVersions ?? AI_EDIT_VERSION_RETENTION_DEFAULT) };
};
