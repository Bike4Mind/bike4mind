import { isAxiosError } from 'axios';
import { getContentFromFabfile } from './fabFileUtils';
import { getFabFileByIdFromServer } from './filesAPICalls';

/** A save can retire a link even when it is still within its expiry window. */
export async function readFabFileText({
  id,
  fileUrl,
  mimeType,
  bustCache,
}: {
  id: string;
  fileUrl?: string;
  mimeType?: string;
  bustCache?: boolean;
}) {
  try {
    return await getContentFromFabfile({ fileUrl, mimeType, bustCache, strict: true });
  } catch (error) {
    const status = isAxiosError(error) ? error.response?.status : undefined;
    if (status !== 404 && status !== 403) throw error;
    const fresh = await getFabFileByIdFromServer(id);
    if (!fresh.fileUrl || fresh.fileUrl === fileUrl) throw error;
    return getContentFromFabfile({ fileUrl: fresh.fileUrl, mimeType: fresh.mimeType, bustCache, strict: true });
  }
}
