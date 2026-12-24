import { api } from '@client/app/contexts/ApiContext';
import {
  CreateFabFileRequestInputType,
  FileGeneratePresignedUrlResponseType,
  IFabFileDocument,
  UpdateFabFileRequestInputType,
} from '@bike4mind/common';
import { IShareableDocument } from '@bike4mind/common';
import axios from 'axios';
import { ActualFileObject } from 'filepond';
import type { fabFilesService } from '@bike4mind/services';
import { resizeImageFile, isImageFile } from './imageResizer';
import { uploadFileToUrl } from './uploadFileToUrl';

export const getFabFilesFromServer = async (args?: fabFilesService.SearchFabFilesParameters) => {
  console.log('getFabFilesFromServer', args);
  const response = await api.get<{ data: IFabFileDocument[]; hasMore: boolean }>(`/api/files`, { params: args });
  return response.data;
};

export const getFabFilesFromServerByIds = async (ids: string[]) => {
  const response = await api.get<IFabFileDocument[]>(`/api/files/byIds`, { params: { ids } });
  return response.data;
};

export const chunkFabFileFromServer = async (fabFileId: string, chunkSize: number) => {
  // `unknown` not the api client's default `any`: no caller reads the ack body (useChunkFile's
  // onSuccess ignores it), so keep the return un-narrowed rather than leaking `any` to the mutation.
  const response = await api.post<unknown>(`/api/files/chunk`, {
    fabFileId,
    chunkSize,
  });
  return response.data;
};

export const updateFabFileOnServer = async (
  fabFileId: string,
  updatedFabFileData: UpdateFabFileRequestInputType
): Promise<IFabFileDocument> => {
  const response = await api.put<IFabFileDocument>(`/api/files/${fabFileId}`, {
    ...updatedFabFileData,
  });
  return response.data;
};

export const createFabFileOnServer = async (
  formData: CreateFabFileRequestInputType
): Promise<IFabFileDocument & IShareableDocument> => {
  const response = await api.post<IFabFileDocument & IShareableDocument>('/api/files/createFabFile', formData);
  return response.data;
};

/**
 * Runs the moderation scan for a just-uploaded file now, rather than waiting for the S3 event, so a
 * caller that uses the file immediately gets it already 'clean'. Never throws: 'pending' means the
 * scan did not finish here and the normal S3 path (and the server's own wait) will settle it.
 */
export const moderateFabFileNow = async (fabFileId: string): Promise<'clean' | 'blocked' | 'pending'> => {
  try {
    const response = await api.post<{ moderationStatus: 'clean' | 'blocked' | 'pending' }>(
      `/api/files/${fabFileId}/moderate`
    );
    return response.data.moderationStatus;
  } catch {
    return 'pending';
  }
};

export const createFabFileOnServerWithUpload = async (
  formData: CreateFabFileRequestInputType,
  file: ActualFileObject | File,
  abortSignal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void
): Promise<IFabFileDocument & IShareableDocument> => {
  let fileToUpload = file;

  // Resize image if it's too large (client-side optimization)
  if (file instanceof File && isImageFile(file)) {
    const originalSize = file.size / (1024 * 1024);
    console.log(`[Upload] Image file detected: ${originalSize.toFixed(2)}MB`);

    // Resize if larger than 3MB to ensure compatibility with Anthropic (3.5MB limit)
    if (originalSize > 3) {
      console.log(`[Upload] Image exceeds 3MB, resizing on client...`);
      fileToUpload = await resizeImageFile(file, {
        maxSizeMB: 3,
        maxWidthOrHeight: 2048,
        quality: 0.9,
      });
      const newSize = fileToUpload.size / (1024 * 1024);
      console.log(`[Upload] Image resized from ${originalSize.toFixed(2)}MB to ${newSize.toFixed(2)}MB`);

      // Update formData with the resized file's type. This posts to /api/files/createFabFile; its
      // presigned PUT is not ContentType-bound, but the declared mimeType is stored on the file
      // record and drives type-based handling, so it must match the bytes uploadFileToUrl actually
      // sends (fileToUpload.type), which resizing can change (e.g. webp -> jpeg).
      formData = { ...formData, mimeType: fileToUpload.type };
    }
  }

  // The presigned PUT is bound to the declared byte length, so it is always the size of the bytes
  // uploaded below, whatever the caller passed.
  const newFabFile = await createFabFileOnServer({ ...formData, fileSize: fileToUpload.size });

  try {
    // Check if already aborted before starting upload
    if (abortSignal?.aborted) {
      throw new DOMException('Upload cancelled', 'AbortError');
    }

    // If the a file has a presigned URL, upload the file to the bucket
    if (newFabFile.presignedUrl) {
      // Shared helper routes the self-host proxy path through the authed `api` client and the
      // hosted S3 presign through raw axios, so this call-site can't drift from the others.
      await uploadFileToUrl(newFabFile.presignedUrl, fileToUpload, fileToUpload.type, {
        signal: abortSignal,
        onUploadProgress: onProgress
          ? (progressEvent: { total?: number; loaded: number }) => {
              const total = progressEvent.total || fileToUpload.size;
              const loaded = progressEvent.loaded;
              onProgress(loaded, total);
            }
          : undefined,
      });

      // Check abort before presigned URL generation
      if (abortSignal?.aborted) {
        throw new DOMException('Upload cancelled', 'AbortError');
      }

      // After successful upload, generate a signed URL for viewing the file
      if (newFabFile.filePath) {
        const presignedUrlResponse = await api.get('/api/files/presigned-url', {
          params: {
            filePaths: [newFabFile.filePath],
            expiresIn: 3600,
          },
          signal: abortSignal,
        });

        if (
          presignedUrlResponse.data.urls &&
          presignedUrlResponse.data.urls.length > 0 &&
          presignedUrlResponse.data.urls[0]
        ) {
          // Update the FabFile with the viewing URL
          const updatedFabFile = {
            ...newFabFile,
            fileUrl: presignedUrlResponse.data.urls[0],
            fileUrlExpireAt: new Date(Date.now() + 3600 * 1000), // 1 hour from now
          };
          return updatedFabFile;
        }
      }
    }
    return newFabFile;
  } catch (err) {
    // Clean up partial file if upload was aborted
    // Check for both DOMException and axios cancel errors
    const isAborted =
      (err instanceof DOMException && err.name === 'AbortError') ||
      axios.isCancel(err) ||
      (err as any)?.code === 'ERR_CANCELED';

    if (isAborted) {
      // Silently clean up the created FabFile record
      try {
        await api.delete(`/api/files/${newFabFile.id}`);
      } catch (cleanupError) {
        console.warn('Failed to clean up aborted upload:', cleanupError);
      }
      throw new DOMException('Upload cancelled', 'AbortError'); // Always throw DOMException for consistency
    }
    // A raw string body is an S3 XML error or a gateway HTML page; callers toast getErrorMessage(err),
    // which would show it verbatim.
    if (axios.isAxiosError(err) && typeof err.response?.data === 'string') {
      throw new Error('Failed to upload fab file', { cause: err });
    }
    throw err;
  }
};

export const createAppFileOnServerWithUpload = async (
  formData: CreateFabFileRequestInputType,
  file: ActualFileObject | File,
  abortSignal?: AbortSignal
): Promise<string> => {
  let fileToUpload = file;

  // Resize image if it's too large (client-side optimization)
  if (file instanceof File && isImageFile(file)) {
    const originalSize = file.size / (1024 * 1024);
    console.log(`[Upload] App file image detected: ${originalSize.toFixed(2)}MB`);

    // Resize if larger than 3MB to ensure compatibility with Anthropic (3.5MB limit)
    if (originalSize > 3) {
      console.log(`[Upload] Image exceeds 3MB, resizing on client...`);
      fileToUpload = await resizeImageFile(file, {
        maxSizeMB: 3,
        maxWidthOrHeight: 2048,
        quality: 0.9,
      });
      const newSize = fileToUpload.size / (1024 * 1024);
      console.log(`[Upload] Image resized from ${originalSize.toFixed(2)}MB to ${newSize.toFixed(2)}MB`);

      // Update formData with the resized file's size AND type. The app-files presign binds
      // ContentType into the signature, so the declared mimeType must match the Content-Type
      // header uploadFileToUrl sends (fileToUpload.type), which resizing can change (e.g.
      // webp -> jpeg); keeping them in sync also stores the accurate type on the file record.
      formData = {
        ...formData,
        fileSize: fileToUpload.size,
        mimeType: fileToUpload.type,
      };
    }
  }

  const response = await api.post<FileGeneratePresignedUrlResponseType>(
    '/api/app-files/generate-presigned-url',
    formData
  );

  const { url: uploadUrl, fileId } = response.data;

  try {
    // Check if already aborted before starting upload
    if (abortSignal?.aborted) {
      throw new DOMException('Upload cancelled', 'AbortError');
    }

    // Shared helper routes the self-host proxy path through the authed `api` client and the
    // hosted S3 presign through raw axios, so this call-site can't drift from the others.
    // Upload the (possibly resized) `fileToUpload`, which is what formData's fileSize describes.
    await uploadFileToUrl(uploadUrl, fileToUpload, fileToUpload.type, { signal: abortSignal });

    return fileId;
  } catch (err) {
    // Clean up partial file if upload was aborted
    // Check for both DOMException and axios cancel errors
    const isAborted =
      (err instanceof DOMException && err.name === 'AbortError') ||
      axios.isCancel(err) ||
      (err as any)?.code === 'ERR_CANCELED';

    if (isAborted) {
      // The record was created by the presign call, so drop it rather than leave a Pending row behind.
      await api.delete('/api/app-files/delete', { data: { id: fileId } }).catch(() => undefined);
      throw new DOMException('Upload cancelled', 'AbortError'); // Always throw DOMException for consistency
    }
    throw err;
  }
};

export const createFabFileOnServerURL = async (data: {
  url: string;
}): Promise<IFabFileDocument | IShareableDocument> => {
  const response = await api.post<IFabFileDocument | IShareableDocument>('/api/files/createFabFileURL', data);
  return response.data;
};

export const deleteFileUtility = async (fileId: string): Promise<boolean> => {
  // Skip API call for temp IDs that were never persisted to the server
  if (fileId.startsWith('temp-')) {
    return true;
  }

  try {
    await api.delete(`/api/files/${fileId}`);
    console.log('File deleted successfully');
    return true;
  } catch (err) {
    console.error('Failed to delete the file:', err);
    return false; // Return false if an error occurred during the deletion process
  }
};

export const chunkFileUtility = async (fabFileId: string, chunkSize: number) => {
  // Do not swallow: a rejected request (e.g. a 404 when the workbench still holds a file
  // deleted server-side, or the route's positive-integer 400) must reject the mutation so
  // useChunkFile's onError fires instead of onSuccess running on a request that never landed.
  return await chunkFabFileFromServer(fabFileId, chunkSize);
};

export const getFabFileByIdFromServer = async (
  fabFileId: string,
  signal?: AbortSignal
): Promise<IFabFileDocument> => {
  const response = await api.get<IFabFileDocument>(`/api/files/${fabFileId}`, { signal });

  if (response.status === 200 && response.data) {
    return response.data;
  } else {
    throw new Error(`Failed to fetch FabFile with ID ${fabFileId}`);
  }
};

export const getFabFileNameByIdFromServer = async (fabFileId: string): Promise<string> => {
  const response = await api.get<{ name: string }>(`/api/files/getFabFileNameById`, {
    params: { fabFileId },
  });
  return response.data.name;
};

export const updateFileUtility = async (fabFileId: string, updatedFabFileData: UpdateFabFileRequestInputType) => {
  try {
    const response = await updateFabFileOnServer(fabFileId, updatedFabFileData);
    console.log('Update response from server:', response);
    return response;
  } catch (err: any) {
    console.error('Failed to update Fab file:', err);
    throw err; // Re-throw the error to be handled by the caller
  }
};

export const getContentFromFabfile = async (file: IFabFileDocument): Promise<Response> => {
  if (!file.fileUrl) throw new Error('File URL is undefined');
  const response = await fetch(file.fileUrl as string);
  return response;
};

/** `created` is false when the caller already had a copy of the image, which is then the file returned. */
export type CopiedGeneratedImage = IFabFileDocument & IShareableDocument & { created?: boolean };

export const copyGeneratedImageToFabFile = async (
  imageS3Key: string,
  fileName?: string
): Promise<CopiedGeneratedImage> => {
  const response = await api.post<CopiedGeneratedImage>('/api/files/copy-generated-image', {
    imageS3Key,
    fileName,
  });
  return response.data;
};
