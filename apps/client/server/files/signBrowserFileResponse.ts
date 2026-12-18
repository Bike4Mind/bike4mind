import type { IFabFileDocument } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { generateSignedUrl } from '@bike4mind/services/fabFileService/get';
import { browserFileStorage } from '@bike4mind/server-utils/files/browserFileSigner';

export async function signBrowserFileResponse(file: IFabFileDocument): Promise<IFabFileDocument> {
  const plainFile =
    typeof (file as { toJSON?: unknown }).toJSON === 'function'
      ? (file as unknown as { toJSON: () => IFabFileDocument }).toJSON()
      : file;
  return generateSignedUrl(plainFile, {
    db: { fabFiles: fabFileRepository, users: userRepository, adminSettings: adminSettingsRepository },
    storage: browserFileStorage(),
  });
}
