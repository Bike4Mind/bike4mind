import { describe, expect, it } from 'vitest';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import * as c from './publishedPages.contract';
import { PUBLISH_LIMITS } from '../../schemas/publishedArtifact';
import {
  CreatePublishedPageUploadRequestSchema,
  CreatedPublishedPageShareLinkSchema,
  ListPublishedPageCommentInboxQuerySchema,
  ListPublishedPageShareLinksResponseSchema,
  PublishedPageShareLinkSchema,
} from '../../schemas/publishedPagePublic';

const contracts = Object.values(c);

describe('published pages contracts', () => {
  it('declares 16 operations under /api/v1/published-pages, each needing artifacts:publish', () => {
    expect(contracts).toHaveLength(16);
    for (const contract of contracts) {
      expect(contract.path.startsWith('/api/v1/published-pages')).toBe(true);
      expect(contract.scopes).toEqual([ApiKeyScope.ARTIFACTS_PUBLISH]);
    }
    expect(new Set(contracts.map(x => x.operationId)).size).toBe(16);
  });

  it('maps the share-link and download operations to the expected method and path', () => {
    expect([c.listPublishedPageShareLinksContract.method, c.listPublishedPageShareLinksContract.path]).toEqual([
      'get',
      '/api/v1/published-pages/{public_id}/share-links',
    ]);
    expect([c.revokePublishedPageShareLinkContract.method, c.revokePublishedPageShareLinkContract.path]).toEqual([
      'delete',
      '/api/v1/published-pages/{public_id}/share-links/{link_id}',
    ]);
    expect(c.downloadPublishedPageFileContract.responses[303]).toBeDefined();
  });

  it('serves the comment inbox as a static sibling of {public_id}, open comments by default', () => {
    expect([c.listPublishedPageCommentInboxContract.method, c.listPublishedPageCommentInboxContract.path]).toEqual([
      'get',
      '/api/v1/published-pages/comments',
    ]);
    expect(ListPublishedPageCommentInboxQuerySchema.parse({})).toEqual({ limit: 25, status: 'open' });
    expect(ListPublishedPageCommentInboxQuerySchema.safeParse({ status: 'resolved' }).success).toBe(false);
    expect(ListPublishedPageCommentInboxQuerySchema.safeParse({ since: 'yesterday' }).success).toBe(false);
  });

  it('never returns a token or URL in the share-link list', () => {
    expect(Object.keys(PublishedPageShareLinkSchema.shape)).not.toContain('token');
    expect(Object.keys(PublishedPageShareLinkSchema.shape)).not.toContain('share_url');
    const parsed = ListPublishedPageShareLinksResponseSchema.parse({
      data: [
        {
          id: 'l1',
          token_hint: 'abcd',
          created_at: null,
          expires_at: null,
          view_count: 0,
          last_viewed_at: null,
          token: 'secret-token',
          share_url: 'https://example.com/a/secret-token',
        },
      ],
      next_cursor: null,
    });
    expect(JSON.stringify(parsed)).not.toContain('secret-token');
  });

  it('documents file_source_scope_required on the upload and finalize 403', () => {
    const body = {
      error: 'Copying a stored file needs files:read',
      errorCode: 'file_source_scope_required',
      required_scopes: ['files:read'],
    };
    for (const contract of [c.createPublishedPageUploadContract, c.finalizePublishedPageContract]) {
      const forbidden = contract.responses[403] as { schema: { safeParse: (b: unknown) => { success: boolean } } };
      expect(forbidden.schema.safeParse(body).success).toBe(true);
    }
  });

  it('requires share_url on the create response', () => {
    expect(CreatedPublishedPageShareLinkSchema.safeParse({ id: 'l1', expires_at: null }).success).toBe(false);
  });

  describe('upload request', () => {
    const SHA = 'a'.repeat(64);
    const base = { tier: 'user', scope_id: 'u1', slug: 'q3-report', title: 'Q3' };
    const upload = { path: 'index.html', size: 10, mime_type: 'text/html' };
    const ok = (body: Record<string, unknown>) =>
      CreatePublishedPageUploadRequestSchema.safeParse({ ...base, ...body }).success;

    it('accepts a republish of one changed file that keeps the rest', () => {
      expect(
        ok({
          files: [{ path: 'app.js', size: 3, mime_type: 'text/javascript' }],
          keep: [{ path: 'index.html', sha256: SHA }],
          base_sha256_index: SHA,
        })
      ).toBe(true);
    });

    it('accepts a file_id source', () => {
      expect(ok({ files: [upload, { path: 'logo.png', file_id: '0123456789abcdef01234567' }] })).toBe(true);
    });

    it('rejects keep without base_sha256_index', () => {
      expect(ok({ files: [], keep: [{ path: 'index.html', sha256: SHA }] })).toBe(false);
    });

    it('rejects a path listed twice across files and keep', () => {
      expect(ok({ files: [upload], keep: [{ path: 'index.html', sha256: SHA }], base_sha256_index: SHA })).toBe(false);
    });

    it('rejects files plus keep over the file limit', () => {
      const n = PUBLISH_LIMITS.maxFiles;
      const files = Array.from({ length: n }, (_, i) => ({ path: `f${i}.css`, size: 1, mime_type: 'text/css' }));
      expect(ok({ files, keep: [{ path: 'index.html', sha256: SHA }], base_sha256_index: SHA })).toBe(false);
    });

    it('rejects an empty bundle', () => {
      expect(ok({ files: [] })).toBe(false);
    });

    it('rejects an entry that mixes file_id with size', () => {
      expect(ok({ files: [{ ...upload, file_id: '0123456789abcdef01234567' }] })).toBe(false);
    });
  });
});
