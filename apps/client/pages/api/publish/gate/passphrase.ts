import type { PublishedAs } from '@bike4mind/common';
import { createHash } from 'node:crypto';
import { getTrustedHeaderClientIp } from '@bike4mind/server-utils/utils/trustedClientIpHeaders';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { PublishedArtifact, shareTokenFilter } from '@bike4mind/database';
import { parsePublishPath, segmentsFromViewerPathname } from '@server/services/publish/parsePublishPath';
import { setGateProofCookie } from '@bike4mind/server-utils/services/publish/publishGateToken';
import { checkLock, recordFailure, clear } from '@server/services/publish/passphraseLockout';
import { loadLivePublisher } from '@server/services/publish/loadLiveOwner';

/**
 * POST /api/publish/gate/passphrase - verify a passphrase for a gated published
 * artifact (issue #383) and mint the HttpOnly proof cookie the serve route's
 * visibility gate accepts. Called by the static prompt shell
 * (renderPassphraseShell) with the viewer pathname + entered passphrase.
 *
 * Anonymous by design (the whole point is viewers without accounts). Brute force
 * is bounded on two axes: the per-IP rate limit below throttles one client
 * across ALL gated artifacts (429), and the per-artifact/viewer lockout (passphraseLockout)
 * locks that viewer after too many wrong attempts (423). Responses are
 * deliberately terse (404 unknown/ungated, 403 wrong passphrase, 423 locked) so
 * the endpoint confirms nothing an anonymous caller couldn't learn from the URL.
 */

const BodySchema = z.object({
  /** Browser location.pathname of the viewer page: /p/..., /uc/..., or /a/<token>. */
  path: z.string().min(3).max(512),
  passphrase: z.string().min(1).max(128),
});

type GatedLean = {
  publicId: string;
  ownerId: string;
  scopeId: string;
  publishedAs: PublishedAs | null | undefined;
  accessGate?: { kind: 'passphrase' | 'domain'; passphraseHash?: string | null } | null;
} | null;

const handler = baseApi({ auth: false })
  // 10 attempts / 5 min / IP across ALL gated artifacts (stable bucket - the
  // route is static so pathname keying is already stable, but be explicit).
  .use(rateLimit({ limit: 10, windowMs: 5 * 60_000, bucket: 'publish-gate-passphrase' }))
  .post(async (req, res) => {
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) {
      // Issue paths and codes only, never the zod `input`, so a rejected passphrase is not echoed back.
      return res.status(400).json({
        error: 'Invalid request',
        details: parsed.error.issues.map(({ code, path, message }) => ({ code, path, message })),
      });
    }
    const segments = segmentsFromViewerPathname(parsed.data.path);
    const resolved = segments ? parsePublishPath(segments) : null;
    if (!resolved) {
      return res.status(404).json({ error: 'Not found' });
    }

    // The passphrase hash is select:false on the schema; opt in explicitly here
    // (the ONLY read path that ever loads it).
    const query =
      resolved.kind === 'bundle'
        ? { tier: resolved.tier, scopeId: resolved.scopeId, slug: resolved.slug, deletedAt: null }
        : resolved.kind === 'share'
          ? { ...shareTokenFilter(resolved.shareToken), deletedAt: null }
          : { publicId: resolved.publicId, 'source.kind': resolved.kind, deletedAt: null };
    // Project LEAF sub-paths only, never the parent `accessGate` together with a
    // child - MongoDB rejects `{ accessGate: 1, 'accessGate.passphraseHash': 1 }`
    // with a path-collision error (500 on every call, so no passphrase gate could
    // ever be unlocked). passphraseHash is select:false, hence the leading `+`.
    const artifact = await PublishedArtifact.findOne({ ...query, ownerOnly: { $ne: true } })
      .select('publicId ownerId scopeId publishedAs accessGate.kind +accessGate.passphraseHash')
      .lean<GatedLean>();

    if (!artifact || artifact.accessGate?.kind !== 'passphrase' || !artifact.accessGate.passphraseHash) {
      return res.status(404).json({ error: 'Not found' });
    }
    // The serve route 404s a page whose owner is deleted, banned or suspended; answer the same here
    // so the gate cannot confirm such a page exists.
    if (!(await loadLivePublisher(artifact))) {
      return res.status(404).json({ error: 'Not found' });
    }

    // Locked viewers reject BEFORE bcrypt so they stay locked even
    // for a correct passphrase until the window closes.
    const viewerIp =
      getTrustedHeaderClientIp(name => {
        const value = req.headers[name];
        return typeof value === 'string' ? value : undefined;
      }) ??
      req.socket?.remoteAddress ??
      req.ip ??
      'unknown';
    const viewerId = createHash('sha256').update(viewerIp).digest('hex');
    const lock = await checkLock(artifact.publicId, viewerId);
    if (lock.locked) {
      res.setHeader('Retry-After', Math.ceil(lock.retryAfterMs / 1000));
      return res.status(423).json({ error: 'Too many attempts' });
    }

    const ok = await bcrypt.compare(parsed.data.passphrase, artifact.accessGate.passphraseHash);
    if (!ok) {
      const failed = await recordFailure(artifact.publicId, viewerId);
      if (failed.locked) {
        res.setHeader('Retry-After', Math.ceil(failed.retryAfterMs / 1000));
        return res.status(423).json({ error: 'Too many attempts' });
      }
      return res.status(403).json({ error: 'Incorrect passphrase' });
    }
    await clear(artifact.publicId, viewerId);
    if (!setGateProofCookie(res, artifact.publicId)) {
      // publicId failed the cookie-name safety check - treat as unservable.
      return res.status(500).json({ error: 'Unable to grant access' });
    }
    return res.status(204).end();
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
