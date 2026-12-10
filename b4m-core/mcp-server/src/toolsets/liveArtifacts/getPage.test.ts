import { describe, expect, it } from 'vitest';
import { connect, fakeDeployment, OLD_SHA, PUBLIC_ID, sha, STORAGE, textOf } from './__tests__/fakeDeployment';
import { SOURCE_MAX_BYTES_PER_FILE, SOURCE_MAX_FILES, utf8Head } from './getPage';

const get = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown> = {}) =>
  (await connect(dep.ctx)).callTool({ name: 'get_live_artifact', arguments: { page: PUBLIC_ID, ...args } });
const resultOf = (r: { structuredContent?: unknown }) =>
  (r.structuredContent as { result: Record<string, unknown> }).result;

describe('get_live_artifact', () => {
  it('returns settings, versions with the current one flagged, files and share-link views without the URL', async () => {
    const dep = fakeDeployment({ 'index.html': '<h1>hi</h1>' }, { accessGate: { kind: 'domain' } });
    dep.overrides.listPublishedPageShareLinks = () => ({
      status: 200,
      headers: {},
      json: {
        data: [
          {
            id: 'l1',
            token_hint: 'a1b2',
            token: 'SECRET-TOKEN',
            share_url: 'https://app.example.com/a/SECRET-TOKEN',
            created_at: null,
            expires_at: null,
            view_count: 9,
            last_viewed_at: '2026-12-05T00:00:00.000Z',
          },
        ],
        next_cursor: 'more',
      },
    });
    const res = await get(dep);
    expect(JSON.stringify(res)).not.toContain('SECRET-TOKEN');
    expect(dep.call).toHaveBeenCalledWith('listPublishedPageShareLinks', {
      params: { public_id: PUBLIC_ID },
      query: { limit: 100 },
    });
    const current = sha('<h1>hi</h1>');
    expect(resultOf(res)).toMatchObject({
      public_id: PUBLIC_ID,
      access_gate_kind: 'domain',
      comment_policy: 'open',
      open_comment_count: 0,
      sha256_index: current,
      versions: [
        { sha256_index: current, is_current: true },
        { sha256_index: OLD_SHA, is_current: false },
      ],
      files: [{ path: 'index.html', size: 11, mime_type: 'text/html' }],
      share_links: [{ id: 'l1', token_hint: 'a1b2', view_count: 9 }],
      share_links_truncated: true,
    });
    expect(resultOf(res).source).toBeUndefined();
    expect(dep.blobs.get).not.toHaveBeenCalled();
    expect(dep.writes).toEqual([]);
  });

  it('include_source returns text files as untrusted_text, cut per file, and skips binaries and the excess', async () => {
    const files: Record<string, string> = {
      'index.html': 'x'.repeat(SOURCE_MAX_BYTES_PER_FILE + 10),
      'logo.png': 'PNG',
    };
    for (let i = 0; i < SOURCE_MAX_FILES; i++) files[`p${i}.css`] = `a{}/*${i}*/`;
    const dep = fakeDeployment(files);
    dep.page()!.files.get('logo.png')!.mime = 'image/png';
    for (const [p, f] of dep.page()!.files) if (p.endsWith('.css')) f.mime = 'text/css';

    const { source } = resultOf(await get(dep, { include_source: true })) as {
      source: { files: { path: string; truncated: boolean; untrusted_text: string }[]; skipped: unknown[] };
    };
    expect(source.files).toHaveLength(SOURCE_MAX_FILES);
    expect(source.files[0]).toMatchObject({ path: 'index.html', truncated: true });
    expect(source.files[0].untrusted_text).toHaveLength(SOURCE_MAX_BYTES_PER_FILE);
    expect(source.files[1]).toEqual({ path: 'p0.css', size: 8, truncated: false, untrusted_text: 'a{}/*0*/' });
    expect(source.skipped).toEqual([
      { path: 'logo.png', reason: 'binary' },
      { path: `p${SOURCE_MAX_FILES - 1}.css`, reason: 'not read' },
    ]);
  });

  it('notes a deployment that cannot read files back instead of failing', async () => {
    const dep = fakeDeployment({ 'index.html': 'a', 'b.css': 'b' });
    dep.overrides.downloadPublishedPageFile = () => ({
      status: 503,
      headers: {},
      json: { errorCode: 'download_unavailable' },
    });
    const res = await get(dep, { include_source: true });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { note: string }).note).toMatch(/cannot read published files back/);
    expect(resultOf(res).source).toEqual({
      files: [],
      skipped: [
        { path: 'index.html', reason: 'not read' },
        { path: 'b.css', reason: 'not read' },
      ],
    });
    expect(dep.call.mock.calls.filter(([op]) => op === 'downloadPublishedPageFile')).toHaveLength(1);
  });

  it('lists a file that fails to download as skipped and reads the rest', async () => {
    const dep = fakeDeployment({ 'index.html': 'a', 'b.css': 'b' });
    dep.overrides.downloadPublishedPageFile = r =>
      r.query?.path === 'index.html'
        ? { status: 404, headers: {}, json: { error: 'not found' } }
        : { status: 303, headers: {}, redirect: `${STORAGE}/pages/${PUBLIC_ID}/b.css?sig=1` };
    const res = await get(dep, { include_source: true });
    expect(res.isError).toBeFalsy();
    const { source } = resultOf(res) as { source: { files: { path: string }[]; skipped: unknown[] } };
    expect(source.files.map(f => f.path)).toEqual(['b.css']);
    expect(source.skipped).toEqual([{ path: 'index.html', reason: 'read failed' }]);
  });

  it('skips a text file over the download cap without downloading it', async () => {
    const dep = fakeDeployment({ 'index.html': 'a', 'big.json': 'x'.repeat(1024 * 1024 + 1) });
    const { source } = resultOf(await get(dep, { include_source: true })) as {
      source: { files: { path: string }[]; skipped: unknown[] };
    };
    expect(source.files.map(f => f.path)).toEqual(['index.html']);
    expect(source.skipped).toEqual([{ path: 'big.json', reason: 'too large' }]);
    const downloads = dep.call.mock.calls.filter(([op]) => op === 'downloadPublishedPageFile');
    expect(downloads.map(([, req]) => req?.query?.path)).toEqual(['index.html']);
  });

  it('fails instead of skipping when the caller aborts mid-read', async () => {
    const dep = fakeDeployment({ 'index.html': 'a', 'b.css': 'b' });
    const controller = new AbortController();
    dep.ctx.signal = controller.signal;
    dep.overrides.downloadPublishedPageFile = () => {
      controller.abort();
      return { status: 404, headers: {}, json: { error: 'not found' } };
    };
    const res = await get(dep, { include_source: true });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/ran out of time\. Call again with include_source: false/);
    expect(textOf(res)).not.toContain('stage_live_artifact_upload');
    expect(dep.call.mock.calls.filter(([op]) => op === 'downloadPublishedPageFile')).toHaveLength(1);
  });

  it('fails when the share links cannot be listed, rather than reporting none', async () => {
    const dep = fakeDeployment({ 'index.html': 'a' });
    dep.overrides.listPublishedPageShareLinks = () => ({ status: 500, headers: {}, json: { error: 'boom' } });
    const res = await get(dep);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/Listing share links/);
  });

  it('refuses a bad page ref before any call, and reports a missing page as not yours', async () => {
    const dep = fakeDeployment();
    expect((await get(dep, { page: '../etc' })).isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
    expect(textOf(await get(dep))).toMatch(/no such page of yours/);
  });

  it('describes its untrusted output', async () => {
    const tools = await (await connect(fakeDeployment().ctx)).listTools();
    const tool = tools.tools.find(t => t.name === 'get_live_artifact')!;
    expect(tool.description).toContain('untrusted_*');
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });
});

describe('utf8Head', () => {
  it('cuts on a character boundary', () => {
    const bytes = new TextEncoder().encode('a\u00e9\u00e9');
    expect(utf8Head(bytes, 2)).toEqual({ text: 'a', truncated: true });
    expect(utf8Head(bytes, 3)).toEqual({ text: 'a\u00e9', truncated: true });
    expect(utf8Head(bytes, 5)).toEqual({ text: 'a\u00e9\u00e9', truncated: false });
  });
});
