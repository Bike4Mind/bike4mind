import type { Response } from 'express';
import { OMITTED_FILE_COUNT_HEADER } from '@bike4mind/common';

export function setOmittedFileCount(res: Response, omittedCount: number) {
  res.setHeader(OMITTED_FILE_COUNT_HEADER, String(omittedCount));
  res.setHeader('Access-Control-Expose-Headers', OMITTED_FILE_COUNT_HEADER);
}
