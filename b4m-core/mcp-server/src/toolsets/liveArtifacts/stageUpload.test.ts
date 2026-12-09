import { describe, expect, it } from 'vitest';
import { connect, fakeDeployment, PUBLIC_ID, sha, STORAGE, textOf, USER_ID } from './__tests__/fakeDeployment';

const stage = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
  (await connect(dep.ctx)).callTool({ name: 'stage_live_artifact_upload', arguments: args });

describe('stage_live_artifact_upload', () => {
  it('returns the draft, host-checked URLs, headers and quoted curl lines', async () => {
    const dep = fakeDeployment();
    const res = await stage(dep, { title: "Bob's page", files: [{ path: "it's.html", size: 10 }] });
    expect(res.isError).toBeFalsy();
    const result = (
      res.structuredContent as { result: { staged_upload_id: string; uploads: Record<string, unknown>[] } }
    ).result;
    expect(result.staged_upload_id).toMatch(/^[0-9a-f-]{36}$/);
    const [u] = result.uploads;
    expect(u).toMatchObject({ path: "it's.html", headers: { 'Content-Type': 'text/html' } });
    expect(String(u.url).startsWith(`${STORAGE}/drafts/`)).toBe(true);
    expect(u.curl).toBe(
      `curl -fsS -X PUT -H 'Content-Type: text/html' --data-binary @'it'\\''s.html' '${STORAGE}/drafts/00000000-0000-4000-8000-000000000000/it'\\''s.html?sig=1'`
    );
    expect(dep.ctx.blobs.resolve).toHaveBeenCalledWith(u.url);
    expect(dep.blobs.put).not.toHaveBeenCalled();
    expect(dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body).toMatchObject({
      scope_id: USER_ID,
      visibility: 'private',
    });
  });

  it('carries the self-host upload token header into the curl line', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 201,
      headers: {},
      json: {
        draft_id: '00000001-0000-4000-8000-000000000000',
        upload_urls: [
          {
            path: 'index.html',
            url: '/api/publish/artifact/draft-upload?draftId=d&path=index.html',
            expires_at: 'x',
            headers: { 'x-upload-token': 'tok' },
          },
        ],
      },
    });
    const res = await stage(dep, { title: 'Self host', files: [{ path: 'index.html', size: 1 }] });
    const [u] = (res.structuredContent as { result: { uploads: { url: string; curl: string }[] } }).result.uploads;
    expect(u.url).toBe('https://app.example.com/api/publish/artifact/draft-upload?draftId=d&path=index.html');
    expect(u.curl).toContain(`-H 'x-upload-token: tok'`);
  });

  it('refuses a foreign upload host', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 201,
      headers: {},
      json: {
        draft_id: 'd',
        upload_urls: [{ path: 'index.html', url: 'https://evil.example.org/x', expires_at: 'x' }],
      },
    });
    const res = await stage(dep, { title: 'Example', files: [{ path: 'index.html', size: 1 }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/refused/i);
  });

  it('keeps unlisted files of the current version on a republish', async () => {
    const dep = fakeDeployment({ 'index.html': 'a', 'b.css': 'b' });
    const res = await stage(dep, { page: PUBLIC_ID, files: [{ path: 'index.html', size: 2 }] });
    expect(res.structuredContent).toMatchObject({ result: { kept: ['b.css'] } });
    expect(dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body).toMatchObject({
      keep: [{ path: 'b.css', sha256: sha('b') }],
      base_sha256_index: sha('a'),
    });
  });

  it('maps a missing files:read scope and a 403 scope refusal', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 403,
      headers: {},
      json: { error: 'Forbidden', errorCode: 'file_source_scope_required', required_scopes: ['files:read'] },
    });
    const res = await stage(dep, {
      title: 'Example',
      files: [{ path: 'index.html', file_id: '65c000000000000000000003' }],
    });
    expect(textOf(res)).toMatch(/files:read/);
  });

  it('refuses an invalid page or file id before any transport call', async () => {
    const dep = fakeDeployment();
    const client = await connect(dep.ctx);
    for (const args of [
      { page: '../etc', files: [{ path: 'a', size: 1 }] },
      { title: 'Example', files: [{ path: 'a', file_id: 'nope' }] },
    ]) {
      expect((await client.callTool({ name: 'stage_live_artifact_upload', arguments: args })).isError).toBe(true);
    }
    expect(dep.call).not.toHaveBeenCalled();
  });

  it('needs a size for an uploaded file', async () => {
    const dep = fakeDeployment();
    expect(textOf(await stage(dep, { title: 'Example', files: [{ path: 'a.html' }] }))).toMatch(/size is required/);
  });

  it('says publishing the upload unlinks an artifact page', async () => {
    const dep = fakeDeployment(
      { 'index.html': '<html></html>' },
      { source: { kind: 'bundle', artifact_id: '65b000000000000000000002', artifact_type: 'html' } }
    );
    const res = await (
      await connect(dep.ctx)
    ).callTool({
      name: 'stage_live_artifact_upload',
      arguments: { page: 'pg1', files: [{ path: 'index.html', size: 13 }] },
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      note: expect.stringMatching(/unlinks the page from artifact 65b000000000000000000002/),
    });
  });
});
