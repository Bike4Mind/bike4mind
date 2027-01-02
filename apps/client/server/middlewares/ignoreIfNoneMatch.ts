import type { Request, Response } from 'express';

/**
 * For the self-host upload proxies. The browser sends `If-None-Match: *` because a hosted presign
 * requires it (see uploadFileToUrl), and Next answers 304 to ANY response of a request carrying that
 * header, errors included. So drop it before the route runs - wrapping baseApi rather than inside it,
 * so auth refusals keep their status too.
 */
export const ignoreIfNoneMatch =
  <T>(route: (req: Request, res: Response) => T) =>
  (req: Request, res: Response): T => {
    delete req.headers['if-none-match'];
    return route(req, res);
  };
