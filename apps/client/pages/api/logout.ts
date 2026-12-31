import { baseApi } from '@server/middlewares/baseApi';
import { signOutBrowserSession } from '@server/auth/signOutBrowserSession';
import { clearGateProofCookies } from '@bike4mind/server-utils/services/publish/publishGateToken';
import type { Request, Response } from 'express';

const handler = baseApi().get(async (req, res) => {
  await signOutBrowserSession(req, res);
  return res.status(200).json({ message: 'Logged out' });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

/** Page access ends ahead of the auth chain, so Sign out clears it even when the session is already over (401). */
export default function logout(req: Request, res: Response) {
  clearGateProofCookies(req, res);
  return handler(req, res);
}
