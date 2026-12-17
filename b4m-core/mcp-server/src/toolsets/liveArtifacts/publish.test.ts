import { PUBLISH_LIMITS } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import { MCP_INLINE_CONTENT_MAX_BYTES } from '../../context';
import { createFetchBlobs } from '../../transport/blobs';
import { parseJob } from '../../jobs/registry';
import {
  connect,
  CONFIRMATION_ID,
  fakeDeployment,
  needsConfirmation,
  PUBLIC_ID,
  sha,
  STORAGE,
  textOf,
  USER_ID,
} from './__tests__/fakeDeployment';

const INDEX = '<html><body><h1>Q3</h1><p>Revenue up</p></body></html>';
const THREE = { 'index.html': INDEX, 'app.css': 'h1{color:red}', 'app.js': 'console.log(1)' };
const publish = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
  (await connect(dep.ctx)).callTool({ name: 'publish_live_artifact', arguments: args });

describe('publish_live_artifact: edits', () => {
  it('(AC) a one-line edit uploads only the changed file and keeps the rest by SHA-256', async () => {
    const dep = fakeDeployment(THREE);
    const before = dep.detail();
    const res = await publish(dep, {
      page: PUBLIC_ID,
      edits: [{ old_text: 'Revenue up', new_text: 'Revenue up 12%' }],
    });

    expect(res.isError).toBeFalsy();
    const upload = dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body as Record<
      string,
      unknown
    >;
    expect(upload.files).toEqual([
      {
        path: 'index.html',
        size: new TextEncoder().encode(INDEX.replace('Revenue up', 'Revenue up 12%')).byteLength,
        mime_type: 'text/html',
      },
    ]);
    expect(upload.keep).toEqual([
      { path: 'app.css', sha256: sha(THREE['app.css']) },
      { path: 'app.js', sha256: sha(THREE['app.js']) },
    ]);
    expect(upload.base_sha256_index).toBe(before.sha256_index);
    expect(dep.blobs.put).toHaveBeenCalledTimes(1);
    expect(dep.blobs.puts[0].url).toContain('/index.html');
    expect(dep.text('index.html')).toContain('Revenue up 12%');
    expect(dep.text('app.css')).toBe(THREE['app.css']);
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: {
        public_id: PUBLIC_ID,
        verified: true,
        sha256_index: sha(dep.text('index.html')),
        uploaded: ['index.html'],
        kept: ['app.css', 'app.js'],
      },
    });
  });

  it('(AC) refuses edits on a page rendered from an artifact, naming the artifact, with no write', async () => {
    const dep = fakeDeployment(THREE, {
      source: { kind: 'bundle', artifact_id: '65b000000000000000000002', artifact_type: 'react' },
    });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/artifact_id: 65b000000000000000000002/);
    expect(dep.writes).toEqual([]);
    expect(dep.blobs.put).not.toHaveBeenCalled();
  });

  it('fails a non-unique or missing old_text with the count, before any write', async () => {
    const dep = fakeDeployment({ 'index.html': '<p>a</p><p>a</p>' });
    const twice = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: '<p>a</p>', new_text: 'b' }] });
    expect(textOf(twice)).toMatch(/occurs 2 times in index.html/);
    const none = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'zzz', new_text: 'b' }] });
    expect(textOf(none)).toMatch(/occurs 0 times/);
    expect(dep.writes).toEqual([]);
  });

  it('applies edits in order, each against the previous result', async () => {
    const dep = fakeDeployment({ 'index.html': '<p>one</p>' });
    await publish(dep, {
      page: PUBLIC_ID,
      edits: [
        { old_text: 'one', new_text: 'two' },
        { old_text: 'two', new_text: 'three $& $1' },
      ],
    });
    expect(dep.text('index.html')).toBe('<p>three $& $1</p>');
  });

  it('needs page with edits and refuses an unknown path', async () => {
    const dep = fakeDeployment(THREE);
    expect(textOf(await publish(dep, { edits: [{ old_text: 'a', new_text: 'b' }] }))).toMatch(/pass it as page/);
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ path: 'nope.html', old_text: 'a', new_text: 'b' }] });
    expect(textOf(res)).toMatch(/no file nope.html/);
  });

  it('reports a page that changed since it was read (409) with the fix', async () => {
    const dep = fakeDeployment(THREE);
    dep.overrides.finalizePublishedPage = () => ({
      status: 409,
      headers: {},
      json: { error: 'The page changed', errorCode: 'base_version_mismatch' },
    });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/The page changed[\s\S]*Run the call again/);
  });
});

describe('publish_live_artifact: files', () => {
  it('first publish is private under the caller, with a slug from the title', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, { title: 'Q3 Report!', files: [{ path: 'index.html', content: INDEX }] });
    expect(res.isError).toBeFalsy();
    const body = dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body;
    expect(body).toMatchObject({ tier: 'user', scope_id: USER_ID, slug: 'q3-report', visibility: 'private' });
    expect(body).not.toHaveProperty('keep');
    expect(body).not.toHaveProperty('base_sha256_index');
    expect(dep.blobs.puts[0].headers).toMatchObject({ 'Content-Type': 'text/html' });
    expect(res.structuredContent).toMatchObject({ result: { visibility: 'private', verified: true } });
  });

  it('republish resends every unchanged setting and keeps files it does not resend', async () => {
    const dep = fakeDeployment(THREE, { visibility: 'organization' });
    await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'h1{color:blue}' }] });
    const body = dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body;
    expect(body).toMatchObject({
      tier: 'user',
      scope_id: USER_ID,
      slug: 'report',
      title: 'Report',
      description: 'Quarterly',
      visibility: 'organization',
      tags: ['q3'],
      comment_policy: 'open',
      keep: [
        { path: 'index.html', sha256: sha(INDEX) },
        { path: 'app.js', sha256: sha(THREE['app.js']) },
      ],
    });
    expect(dep.page()!.visibility).toBe('organization');
  });

  it('refuses a slug change on a republish', async () => {
    const dep = fakeDeployment(THREE);
    const res = await publish(dep, { page: PUBLIC_ID, slug: 'other', files: [{ path: 'a.txt', content: 'x' }] });
    expect(textOf(res)).toMatch(/slug cannot change/);
    expect(dep.writes).toEqual([]);
  });

  it('(AC) returns the confirmation job when finalize is above the key ceiling', async () => {
    const dep = fakeDeployment();
    dep.overrides.finalizePublishedPage = () => needsConfirmation();
    const res = await publish(dep, {
      title: 'Open',
      visibility: 'public',
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      confirm_url: 'https://app.example.com/mcp/confirm/x',
    });
    expect(typeof parseJob(String(res.structuredContent!.job))).toBe('object');
  });

  it('refuses a gate on a non-public page without a share link before any upload', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, {
      title: 'Secret',
      access_gate: { kind: 'passphrase', passphrase: 'correct horse' },
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(textOf(res)).toMatch(/needs a public page or a live share link[\s\S]*manage_live_artifact_share_link/);
    expect(dep.writes).toEqual([]);
    expect(dep.blobs.put).not.toHaveBeenCalled();
  });

  it('publishes a gated public page narrow first, then opens it with the gate in one PATCH', async () => {
    const dep = fakeDeployment();
    const gate = { kind: 'passphrase', passphrase: 'correct horse' };
    const res = await publish(dep, {
      title: 'Gated',
      visibility: 'public',
      access_gate: gate,
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.isError).toBeFalsy();
    const upload = dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body;
    expect(upload).toMatchObject({ visibility: 'private' });
    const patch = dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body;
    expect(patch).toEqual({ access_gate: gate, visibility: 'public' });
    expect(res.structuredContent).toMatchObject({
      result: { visibility: 'public', access_gate: { kind: 'passphrase' } },
    });
  });

  it('lists each validator violation with the fix for its errorCode', async () => {
    const dep = fakeDeployment();
    dep.overrides.finalizePublishedPage = () => ({
      status: 422,
      headers: {},
      json: {
        error: 'The page failed validation',
        violations: [{ type: 'script', message: 'inline script blocked', file: 'index.html', line: 3 }],
      },
    });
    const res = await publish(dep, { title: 'Bad', files: [{ path: 'index.html', content: INDEX }] });
    expect(textOf(res)).toMatch(/failed validation[\s\S]*- index.html:3: inline script blocked/);
  });

  it('maps an upload policy refusal to its fix', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 403,
      headers: {},
      json: { error: 'Forbidden', errorCode: 'file_source_scope_required', required_scopes: ['files:read'] },
    });
    const res = await publish(dep, {
      title: 'Example',
      files: [{ path: 'index.html', file_id: '65c000000000000000000003' }],
    });
    expect(textOf(res)).toMatch(/files:read[\s\S]*Send the content inline/);
  });

  it('refuses an upload URL on a foreign host before any PUT', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 201,
      headers: {},
      json: {
        draft_id: '00000009-0000-4000-8000-000000000000',
        upload_urls: [{ path: 'index.html', url: 'https://evil.example.org/x', expires_at: 'x' }],
      },
    });
    const res = await publish(dep, { title: 'Example', files: [{ path: 'index.html', content: INDEX }] });
    expect(textOf(res)).toMatch(/refused/i);
    expect(dep.blobs.put).not.toHaveBeenCalled();
  });

  it('is an error when the served bytes do not match what finalize recorded', async () => {
    const dep = fakeDeployment();
    const res = await (async () => {
      const client = await connect(dep.ctx);
      dep.blobs.get.mockImplementation(async () => ({
        status: 200,
        headers: {},
        bytes: new TextEncoder().encode('x'),
      }));
      return client.callTool({
        name: 'publish_live_artifact',
        arguments: { title: 'Example', files: [{ path: 'index.html', content: INDEX }] },
      });
    })();
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/served index.html hashes to/);
  });

  it('caps inline bytes and points at staging', async () => {
    const dep = fakeDeployment();
    const big = 'x'.repeat(4 * 1024 * 1024 + 1);
    const res = await publish(dep, { title: 'Big', files: [{ path: 'index.html', content: big }] });
    expect(textOf(res)).toMatch(/stage_live_artifact_upload/);
    expect(dep.writes).toEqual([]);
  });

  it('needs exactly one source and one content field per file', async () => {
    const dep = fakeDeployment(THREE);
    expect(textOf(await publish(dep, { title: 'Example' }))).toMatch(/exactly one of files, edits/);
    expect(
      textOf(
        await publish(dep, {
          title: 'Example',
          files: [{ path: 'a', content: 'a', file_id: '65c000000000000000000003' }],
        })
      )
    ).toMatch(/exactly one of content, content_base64 or file_id/);
    expect(
      textOf(
        await publish(dep, {
          files: [{ path: 'a', content: 'a' }],
          artifact_id: '65c000000000000000000003',
        })
      )
    ).toMatch(/exactly one/);
  });

  it('refuses an invalid page reference before any transport call', async () => {
    const dep = fakeDeployment(THREE);
    const res = await publish(dep, { page: 'not a page/../x', files: [{ path: 'a', content: 'a' }] });
    expect(res.isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });
});

describe('publish_live_artifact: staged upload and artifact', () => {
  it('finalizes a staged upload and verifies it', async () => {
    const dep = fakeDeployment();
    const client = await connect(dep.ctx);
    const staged = await client.callTool({
      name: 'stage_live_artifact_upload',
      arguments: { title: 'Big', files: [{ path: 'index.html', size: INDEX.length }] },
    });
    const { staged_upload_id, uploads } = (
      staged.structuredContent as { result: { staged_upload_id: string; uploads: { url: string }[] } }
    ).result;
    await dep.ctx.blobs.put(uploads[0].url, { body: new TextEncoder().encode(INDEX) });
    const res = await client.callTool({ name: 'publish_live_artifact', arguments: { staged_upload_id } });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { verified: true, sha256_index: sha(INDEX) },
    });
  });

  it('refuses settings with a staged upload', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, { staged_upload_id: '00000000-0000-4000-8000-000000000000', title: 'Example' });
    expect(textOf(res)).toMatch(/drop title/);
    expect(dep.writes).toEqual([]);
  });

  it('publishes an artifact private by default and verifies the page', async () => {
    const dep = fakeDeployment(THREE, { visibility: 'private' });
    dep.overrides.publishArtifact = () => ({ status: 201, headers: {}, json: { public_id: PUBLIC_ID } });
    const res = await publish(dep, { artifact_id: '65b000000000000000000002' });
    const body = dep.call.mock.calls.find(([op]) => op === 'publishArtifact')![1]!.body;
    expect(body).toEqual({ visibility: 'private' });
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { public_id: PUBLIC_ID, verified: true } });
  });

  it('the stdio alias publish_artifact takes the old artifactId and publishes private by default', async () => {
    const dep = fakeDeployment(THREE, { visibility: 'private' });
    dep.overrides.publishArtifact = () => ({ status: 201, headers: {}, json: { public_id: PUBLIC_ID } });
    const res = await (
      await connect(dep.ctx)
    ).callTool({
      name: 'publish_artifact',
      arguments: { artifactId: 'artifact_html_report_1765000000000_0' },
    });
    expect(res.isError).toBeFalsy();
    const [, request] = dep.call.mock.calls.find(([op]) => op === 'publishArtifact')!;
    expect(request).toMatchObject({ params: { id: 'artifact_html_report_1765000000000_0' } });
    expect(request!.body).toEqual({ visibility: 'private' });
  });

  describe('the publish_artifact alias on an artifact that already has a page', () => {
    const OLD_ID = 'artifact_html_report_1765000000000_0';
    const viaAlias = async (dep: ReturnType<typeof fakeDeployment>, args: Record<string, unknown>) =>
      (await connect(dep.ctx)).callTool({ name: 'publish_artifact', arguments: { artifactId: OLD_ID, ...args } });
    const publishedOnce = () => {
      const dep = fakeDeployment(THREE, { visibility: 'public' });
      let pages = 0;
      dep.overrides.publishArtifact = () =>
        pages++ === 0
          ? { status: 201, headers: {}, json: { public_id: PUBLIC_ID } }
          : { status: 409, headers: {}, json: { error: 'This artifact already has a page.' } };
      dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });
      return dep;
    };

    it('republishes the newest page in place on a second publish, keeping its visibility', async () => {
      const dep = publishedOnce();
      expect((await viaAlias(dep, {})).isError).toBeFalsy();
      const second = await viaAlias(dep, {});

      expect(second.isError).toBeFalsy();
      expect(second.structuredContent).toMatchObject({ status: 'done', result: { public_id: PUBLIC_ID } });
      expect(dep.call.mock.calls.filter(([op]) => op === 'republishArtifact').map(([, req]) => req)).toEqual([
        { params: { id: OLD_ID } },
      ]);
      expect(dep.writes).not.toContain('updatePublishedPage');
    });

    it('applies a passed visibility and title to the republished page', async () => {
      const dep = publishedOnce();
      await viaAlias(dep, {});
      await viaAlias(dep, { visibility: 'private', title: 'Q3' });

      expect(dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body).toEqual({
        title: 'Q3',
        visibility: 'private',
      });
    });

    it('says the address is taken when the 409 was a slug clash, not an existing page', async () => {
      const dep = fakeDeployment(THREE);
      dep.overrides.publishArtifact = () => ({ status: 409, headers: {}, json: { error: 'slug taken' } });
      dep.overrides.republishArtifact = () => ({
        status: 404,
        headers: {},
        json: { error: 'Artifact is not published' },
      });

      expect(textOf(await viaAlias(dep, {}))).toMatch(/already uses this address/);
    });

    it('leaves the canonical tool refusing a second publish', async () => {
      const dep = publishedOnce();
      await publish(dep, { artifact_id: OLD_ID });
      expect(textOf(await publish(dep, { artifact_id: OLD_ID }))).toMatch(/pass that page as page/);
      expect(dep.writes).not.toContain('republishArtifact');
    });
  });

  it('republishes an artifact page, then applies settings in one PATCH', async () => {
    const artifact = '65b000000000000000000002';
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: artifact, artifact_type: 'html' } });
    dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: artifact, title: 'Renamed' });
    expect(res.isError).toBeFalsy();
    expect(dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body).toEqual({ title: 'Renamed' });
  });

  it('refuses tier and scope_id with artifact_id before any call', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, { artifact_id: '65b000000000000000000002', tier: 'project' });
    expect(textOf(res)).toMatch(/drop tier and scope_id/);
    expect(dep.call).not.toHaveBeenCalled();
  });

  it('points at page when the artifact already has one', async () => {
    const dep = fakeDeployment();
    dep.overrides.publishArtifact = () => ({ status: 409, headers: {}, json: { error: 'Already published' } });
    const res = await publish(dep, { artifact_id: '65b000000000000000000002' });
    expect(textOf(res)).toMatch(/pass that page as page/);
  });

  it('(AC) returns the confirmation job when an artifact publish is above the ceiling', async () => {
    const dep = fakeDeployment();
    dep.overrides.publishArtifact = () => needsConfirmation();
    const res = await publish(dep, { artifact_id: '65b000000000000000000002', visibility: 'public' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
    });
  });
});

describe('publish_live_artifact: transfers', () => {
  const unavailable = () => ({
    status: 503,
    headers: {},
    json: { error: 'Downloads unavailable', errorCode: 'download_unavailable' },
  });

  it('reports a published page as unverified when the deployment cannot sign downloads', async () => {
    const dep = fakeDeployment(THREE);
    dep.overrides.downloadPublishedPageFile = unavailable;
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'x' }] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { public_id: PUBLIC_ID, verified: false },
      note: expect.stringContaining('cannot read published files back'),
    });
    expect(dep.text('app.css')).toBe('x');
  });

  it('reports a staged large page as published when the real read-back cap refuses its bytes', async () => {
    const dep = fakeDeployment();
    const client = await connect(dep.ctx);
    const bytes = new TextEncoder().encode('x'.repeat(MCP_INLINE_CONTENT_MAX_BYTES + 1));
    expect(bytes.byteLength).toBeLessThanOrEqual(PUBLISH_LIMITS.maxFileBytes);
    const staged = await client.callTool({
      name: 'stage_live_artifact_upload',
      arguments: { title: 'Large', files: [{ path: 'index.html', size: bytes.byteLength }] },
    });
    const { staged_upload_id, uploads } = (
      staged.structuredContent as { result: { staged_upload_id: string; uploads: { url: string }[] } }
    ).result;
    // Staged bytes are PUT directly by the caller, outside the MCP inline transfer limit.
    await dep.blobs.put(uploads[0].url, { body: bytes });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(bytes));
    const bounded = createFetchBlobs({ baseUrl: dep.ctx.baseUrl, allowedOrigins: [STORAGE], fetch: fetchImpl });
    dep.blobs.get.mockImplementation(bounded.get);
    const res = await client.callTool({ name: 'publish_live_artifact', arguments: { staged_upload_id } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { public_id: PUBLIC_ID, verified: false, sha256_index: sha(bytes) },
      note: expect.stringContaining('The page is published'),
    });
    // Compare by hash: toEqual walks a 4 MiB array element by element and can outrun the test timeout.
    const stored = dep.page()!.files.get('index.html')!.bytes;
    expect(stored.byteLength).toBe(bytes.byteLength);
    expect(sha(stored)).toBe(sha(bytes));
    expect(dep.writes.filter(op => op === 'finalizePublishedPage')).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect((res.content as { text: string }[]).map(item => item.text).join(' ')).not.toMatch(
      /try again|run the call again/i
    );
  });

  it.each([404, 503])('keeps completed publication when the read-back route answers %s', async status => {
    const dep = fakeDeployment();
    dep.overrides.downloadPublishedPageFile = () => ({ status, headers: {}, json: { error: 'Unavailable' } });
    const res = await publish(dep, { title: 'Readback', files: [{ path: 'index.html', content: INDEX }] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { public_id: PUBLIC_ID, verified: false },
      note: expect.stringContaining('The page is published'),
    });
    expect(dep.text('index.html')).toBe(INDEX);
    expect(dep.writes.filter(op => op === 'finalizePublishedPage')).toHaveLength(1);
    expect((res.content as { text: string }[]).map(item => item.text).join(' ')).not.toMatch(
      /try again|run the call again/i
    );
  });

  it('tells edits to send files when the deployment cannot read them back, with no write', async () => {
    const dep = fakeDeployment(THREE);
    dep.overrides.downloadPublishedPageFile = unavailable;
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/Send files instead/);
    expect(dep.writes).toEqual([]);
  });

  it('reads files through the signed URL the download route redirects to', async () => {
    const dep = fakeDeployment(THREE);
    await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(dep.blobs.get).toHaveBeenCalledWith(`${STORAGE}/pages/${PUBLIC_ID}/index.html?sig=1`, undefined);
  });
});

const GATE = { kind: 'passphrase', passphrase: 'correct horse' };
const ARTIFACT = '65b000000000000000000002';
const oneLink = () => ({
  status: 200,
  headers: {},
  json: { data: [{ id: 'l1', token_hint: 'abcd' }], next_cursor: null },
});
const uploadBody = (dep: ReturnType<typeof fakeDeployment>) =>
  dep.call.mock.calls.find(([op]) => op === 'createPublishedPageUpload')![1]!.body as Record<string, unknown>;

describe('publish_live_artifact: artifact pages and edits', () => {
  it('(AC) refuses edits on a page with an artifact id but no stored type, with no write', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: null } });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(res)).toMatch(new RegExp(`artifact_id: ${ARTIFACT}`));
    expect(dep.writes).toEqual([]);
  });

  it('says a files republish unlinks the page from its artifact', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: 'html' } });
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'x' }] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ status: 'done', note: expect.stringContaining(ARTIFACT) });
    expect(textOf({ content: (res.content as unknown[]).slice(1) })).toMatch(/no longer linked to artifact/);
  });

  it('refuses old_text whose matches overlap', async () => {
    const dep = fakeDeployment({ 'index.html': 'aaa' });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'aa', new_text: 'b' }] });
    expect(textOf(res)).toMatch(/occurs 2 times/);
    expect(dep.writes).toEqual([]);
  });

  it('keeps a leading BOM through an edit', async () => {
    const dep = fakeDeployment({ 'index.html': '\uFEFF<p>one</p>' });
    await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'one', new_text: 'two' }] });
    const bytes = dep.page()!.files.get('index.html')!.bytes;
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)).toBe('\uFEFF<p>two</p>');
  });

  it('reports a failed download as such, and only real decode failures as not UTF-8', async () => {
    const dep = fakeDeployment(THREE);
    dep.blobs.get.mockRejectedValueOnce(new Error('The file is over the 4194304-byte limit for one transfer.'));
    const big = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(big)).toMatch(/Downloading index.html failed: The file is over/);
    expect(textOf(big)).not.toMatch(/UTF-8/);

    dep.blobs.get.mockResolvedValueOnce({ status: 200, headers: {}, bytes: new Uint8Array([0xff, 0xfe, 0x00]) });
    const binary = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(binary)).toMatch(/is not UTF-8 text/);
    expect(dep.writes).toEqual([]);
  });

  it('turns a download that outlives the call budget into a tool error', async () => {
    const dep = fakeDeployment(THREE);
    dep.ctx.signal = AbortSignal.timeout(20);
    dep.blobs.get.mockImplementation(
      (_url, signal) =>
        new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))
    );
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/Downloading index.html ran out of time/);
    expect(dep.writes).toEqual([]);
  });

  it('turns an upload that outlives the call budget into a tool error', async () => {
    const dep = fakeDeployment(THREE);
    dep.ctx.signal = AbortSignal.timeout(20);
    dep.blobs.put.mockImplementation(
      (_url, _init, signal) =>
        new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))
    );
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'x' }] });
    expect(textOf(res)).toMatch(/Uploading app.css ran out of time/);
    expect(dep.writes).not.toContain('finalizePublishedPage');
  });
});

describe('publish_live_artifact: first publish address', () => {
  it('refuses a title whose slug is an existing page of the caller, with no write', async () => {
    const dep = fakeDeployment(THREE, { visibility: 'public' });
    const res = await publish(dep, { title: 'Report', files: [{ path: 'index.html', content: INDEX }] });
    expect(textOf(res)).toMatch(/already has that address[\s\S]*Choose another slug/);
    expect(dep.blobs.put).not.toHaveBeenCalled();
    expect(dep.writes).not.toContain('finalizePublishedPage');
    expect(dep.page()!.files.size).toBe(3);
    expect(dep.page()!.visibility).toBe('public');
  });

  it('refuses an org address a colleague owns, which the caller cannot list, with no write', async () => {
    const dep = fakeDeployment();
    dep.occupied.add('organization/org1/q3-report');
    const res = await publish(dep, {
      title: 'Q3 Report',
      tier: 'organization',
      scope_id: 'org1',
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/already has that address/);
    expect(uploadBody(dep)).toMatchObject({ create_only: true, tier: 'organization', scope_id: 'org1' });
    expect(dep.blobs.put).not.toHaveBeenCalled();
    expect(dep.writes).toEqual(['createPublishedPageUpload']);
    expect(dep.page()).toBeNull();
  });

  it('refuses the same for a staged upload', async () => {
    const dep = fakeDeployment(THREE);
    const res = await (
      await connect(dep.ctx)
    ).callTool({
      name: 'stage_live_artifact_upload',
      arguments: { title: 'Report', files: [{ path: 'index.html', size: 3 }] },
    });
    expect(textOf(res)).toMatch(/already has that address/);
    expect(dep.writes).toEqual(['createPublishedPageUpload']);
  });

  it('needs no page scan, so an explicit unused slug publishes however many pages the caller has', async () => {
    const dep = fakeDeployment();
    dep.overrides.listPublishedPages = () => ({ status: 200, headers: {}, json: { data: [], next_cursor: 'more' } });
    const res = await publish(dep, {
      title: 'Fresh',
      slug: 'brand-new-xyz',
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.isError).toBeFalsy();
    expect(dep.call.mock.calls.map(([op]) => op)).not.toContain('listPublishedPages');
    expect(uploadBody(dep)).toMatchObject({ slug: 'brand-new-xyz', create_only: true });
  });

  it('never sends create_only on a republish', async () => {
    const dep = fakeDeployment(THREE);
    await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'x' }] });
    expect(uploadBody(dep)).not.toHaveProperty('create_only');
  });
});

describe('publish_live_artifact: gates, embed origins and partial success', () => {
  it('republishes a gated public page with embed origins without resending them', async () => {
    const dep = fakeDeployment(THREE, {
      visibility: 'public',
      accessGate: { kind: 'passphrase' },
      embedOrigins: ['https://example.com'],
    });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(res.isError).toBeFalsy();
    expect(uploadBody(dep)).not.toHaveProperty('embed_origins');
    expect(dep.page()!.embedOrigins).toEqual(['https://example.com']);
  });

  it('names the gate a confirmed finalize will not apply, and how to apply it', async () => {
    const dep = fakeDeployment(THREE, { visibility: 'organization' });
    dep.overrides.listPublishedPageShareLinks = oneLink;
    dep.overrides.finalizePublishedPage = () => needsConfirmation();
    const res = await publish(dep, { page: PUBLIC_ID, access_gate: GATE, files: [{ path: 'app.css', content: 'x' }] });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      note: expect.stringMatching(
        /without the access gate[\s\S]*update_live_artifact with page pg1, the access_gate from this call and visibility organization/
      ),
    });
    expect(dep.writes).not.toContain('updatePublishedPage');
  });

  it('says the content is live when the gate PATCH after finalize fails', async () => {
    const dep = fakeDeployment();
    dep.overrides.updatePublishedPage = () => ({
      status: 422,
      headers: {},
      json: { error: 'That email domain is not allowed', errorCode: 'invalid_domain' },
    });
    const res = await publish(dep, {
      title: 'Gated',
      visibility: 'public',
      access_gate: GATE,
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.isError).toBe(true);
    const text = (res.content as { text: string }[]).map(c => c.text).join('\n');
    expect(text).toMatch(/email domain is not allowed/);
    expect(text).toMatch(
      /already live at pg1 \(visibility private\)[\s\S]*Not applied: access_gate and visibility public/
    );
  });

  it('refuses a gate on a republish of a private page without a share link, before any write', async () => {
    const dep = fakeDeployment(THREE);
    const res = await publish(dep, { page: PUBLIC_ID, access_gate: GATE, files: [{ path: 'app.css', content: 'x' }] });
    expect(textOf(res)).toMatch(/needs a public page or a live share link/);
    expect(dep.writes).toEqual([]);
    expect(dep.blobs.put).not.toHaveBeenCalled();
  });

  it('gates a republish of a private page that has a share link', async () => {
    const dep = fakeDeployment(THREE);
    dep.overrides.listPublishedPageShareLinks = oneLink;
    const res = await publish(dep, { page: PUBLIC_ID, access_gate: GATE, files: [{ path: 'app.css', content: 'x' }] });
    expect(res.isError).toBeFalsy();
    expect(dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body).toEqual({
      access_gate: GATE,
      visibility: 'private',
    });
    expect(dep.page()!.accessGate).toEqual({ kind: 'passphrase' });
    expect(dep.page()!.visibility).toBe('private');
  });
});

describe('publish_live_artifact: upload and verify guards', () => {
  it('fails when the page index.html after finalize is not the one this call sent', async () => {
    const dep = fakeDeployment(THREE);
    const real = dep.call.getMockImplementation()!;
    let reads = 0;
    dep.call.mockImplementation(async (op, req) => {
      const res = await real(op, req);
      if (op === 'getPublishedPage' && ++reads === 2)
        return { ...res, json: { ...(res.json as object), sha256_index: 'f'.repeat(64) } };
      return res;
    });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(res)).toMatch(/Published, but the page's index.html is f{64}, not the/);
  });

  it('fails a PUT that answers non-2xx, before finalize', async () => {
    const dep = fakeDeployment(THREE);
    dep.blobs.put.mockResolvedValueOnce({ status: 403 });
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.css', content: 'x' }] });
    expect(textOf(res)).toMatch(/Uploading app.css failed with HTTP 403/);
    expect(dep.writes).not.toContain('finalizePublishedPage');
  });

  it('fails when the server asks for a path this call did not send, before any PUT', async () => {
    const dep = fakeDeployment();
    dep.overrides.createPublishedPageUpload = () => ({
      status: 201,
      headers: {},
      json: {
        draft_id: '00000009-0000-4000-8000-000000000000',
        upload_urls: [{ path: 'other.html', url: `${STORAGE}/drafts/x/other.html`, expires_at: 'x' }],
      },
    });
    const res = await publish(dep, { title: 'Example', files: [{ path: 'index.html', content: INDEX }] });
    expect(textOf(res)).toMatch(/asked for other.html, which this call did not send/);
    expect(dep.blobs.put).not.toHaveBeenCalled();
  });

  it('refuses a republish of a page with no current version, before any write', async () => {
    const dep = fakeDeployment({ 'app.css': 'x' });
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'app.js', content: 'y' }] });
    expect(textOf(res)).toMatch(/no current version to build on/);
    expect(dep.writes).toEqual([]);
  });

  it('refuses more files than a page holds, counting kept ones, before any write', async () => {
    const files = Object.fromEntries(
      Array.from({ length: PUBLISH_LIMITS.maxFiles }, (_, i) => [i ? `f${i}.txt` : 'index.html', String(i)])
    );
    const dep = fakeDeployment(files);
    const res = await publish(dep, { page: PUBLIC_ID, files: [{ path: 'new.txt', content: 'n' }] });
    expect(textOf(res)).toMatch(new RegExp(`at most ${PUBLISH_LIMITS.maxFiles} files`));
    expect(dep.writes).toEqual([]);
  });

  it('rejects content_base64 that is not base64, before any call', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, { title: 'Bin', files: [{ path: 'a.png', content_base64: 'not base64!' }] });
    expect(res.isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });
});

describe('publish_live_artifact: artifact source guards', () => {
  it('refuses an artifact id the page was not published from, with no write', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: 'html' } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: '65b000000000000000000009' });
    expect(textOf(res)).toMatch(/not published from this artifact/);
    expect(dep.writes).toEqual([]);
  });

  it('sends a changed visibility in the PATCH after an artifact republish', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: 'html' } });
    dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });
    await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, visibility: 'organization' });
    expect(dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body).toEqual({
      visibility: 'organization',
    });
  });

  it('refuses a gate on a private, linkless artifact page before republishing', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: 'html' } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, access_gate: GATE });
    expect(textOf(res)).toMatch(/needs a public page or a live share link/);
    expect(dep.writes).toEqual([]);
  });

  it('names the settings a confirmed artifact republish will not apply', async () => {
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: ARTIFACT, artifact_type: 'html' } });
    dep.overrides.republishArtifact = () => needsConfirmation();
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, title: 'Renamed' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      note: expect.stringMatching(/Not applied: title[\s\S]*update_live_artifact with page pg1/),
    });
    expect(dep.writes).not.toContain('updatePublishedPage');
  });
});

describe('publish_live_artifact: artifact republish targets the page passed', () => {
  const linked = { source: { kind: 'bundle' as const, artifact_id: ARTIFACT, artifact_type: 'html' } };

  it('asks the republish route for exactly the page passed', async () => {
    const dep = fakeDeployment(THREE, linked);
    dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT });
    expect(res.isError).toBeFalsy();
    expect(dep.call.mock.calls.find(([op]) => op === 'republishArtifact')![1]).toEqual({
      params: { id: ARTIFACT },
      query: { public_id: PUBLIC_ID },
    });
  });

  it('patches nothing and reports no success when another page was republished', async () => {
    const dep = fakeDeployment(THREE, linked);
    dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: 'pg2' } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, visibility: 'private', title: 'X' });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/republished page pg2, not pg1/);
    expect(res.structuredContent).toBeUndefined();
    expect(dep.writes).not.toContain('updatePublishedPage');
  });

  it('refuses an artifact republish of a page that is not user-tier, before any write', async () => {
    const dep = fakeDeployment(THREE, { ...linked, tier: 'organization' });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT });
    expect(textOf(res)).toMatch(/organization page[\s\S]*Republish it with files/);
    expect(dep.writes).toEqual([]);
  });

  it('points org-tier artifact pages at files only when edits are refused', async () => {
    const dep = fakeDeployment(THREE, { ...linked, tier: 'organization' });
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(res)).toMatch(/cannot be edited\. Replace the page files with files\.$/);
    expect(textOf(res)).not.toMatch(/artifact_id/);
    expect(dep.writes).toEqual([]);
  });

  it('names both artifact_id and files for a user-tier artifact page', async () => {
    const dep = fakeDeployment(THREE, linked);
    const res = await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(textOf(res)).toMatch(new RegExp(`artifact_id: ${ARTIFACT}, or replace the page files with files`));
  });
});

describe('publish_live_artifact: notes on partial success', () => {
  const linked = { source: { kind: 'bundle' as const, artifact_id: ARTIFACT, artifact_type: 'html' } };
  const republished = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });

  it('names the settings a confirmed first artifact publish will not apply', async () => {
    const dep = fakeDeployment();
    dep.overrides.publishArtifact = () => needsConfirmation();
    const res = await publish(dep, { artifact_id: ARTIFACT, visibility: 'public', title: 'Launch' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION_ID}`,
      note: expect.stringMatching(/publishes the page only\. Not applied: title[\s\S]*update_live_artifact/),
    });
  });

  it('says what is live when the settings PATCH after an artifact republish is rejected', async () => {
    const dep = fakeDeployment(THREE, linked);
    dep.overrides.republishArtifact = republished;
    dep.overrides.updatePublishedPage = () => ({ status: 422, headers: {}, json: { error: 'Bad title' } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, title: 'Renamed' });
    expect(res.isError).toBe(true);
    const text = (res.content as { text: string }[]).map(c => c.text).join('\n');
    expect(text).toMatch(/Bad title[\s\S]*already live at pg1\. Not applied: title\. Fix the cause/);
  });

  it('says approving applies the settings when the PATCH after an artifact republish needs confirmation', async () => {
    const dep = fakeDeployment(THREE, linked);
    dep.overrides.republishArtifact = republished;
    dep.overrides.updatePublishedPage = () => needsConfirmation();
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: ARTIFACT, title: 'Renamed' });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      note: expect.stringMatching(/already live at pg1\. Approving applies: title\.$/),
    });
  });

  it('says approving applies the gate when the gate PATCH needs confirmation', async () => {
    const dep = fakeDeployment();
    dep.overrides.updatePublishedPage = () => needsConfirmation();
    const res = await publish(dep, {
      title: 'Gated',
      visibility: 'public',
      access_gate: GATE,
      files: [{ path: 'index.html', content: INDEX }],
    });
    expect(res.structuredContent).toMatchObject({
      status: 'needs_confirmation',
      note: expect.stringMatching(
        /without the access gate from this call\. Approving applies the gate and the visibility\./
      ),
    });
  });

  it('refuses scope_id alone with artifact_id before any call', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, { artifact_id: ARTIFACT, scope_id: 'org1' });
    expect(textOf(res)).toMatch(/drop tier and scope_id/);
    expect(dep.call).not.toHaveBeenCalled();
  });
});

describe('publish_live_artifact: content_base64', () => {
  it('accepts about 4.5M characters without overflowing, and publishes them', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, {
      title: 'Big',
      files: [
        { path: 'index.html', content: INDEX },
        { path: 'hero.png', content_base64: 'A'.repeat(4_500_000) },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(dep.page()!.files.get('hero.png')!.bytes.byteLength).toBe(3_375_000);
  });

  it('accepts unpadded and line-wrapped base64, as Buffer.from does', async () => {
    const dep = fakeDeployment();
    const res = await publish(dep, {
      title: 'Small',
      files: [
        { path: 'index.html', content: INDEX },
        { path: 'a.txt', content_base64: 'aGk' },
        { path: 'b.txt', content_base64: 'aGVs\nbG8=\n' },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(dep.text('a.txt')).toBe('hi');
    expect(dep.text('b.txt')).toBe('hello');
  });

  it.each(['aGk*', 'a', 'aG=k', 'aGk===', 'aGk='.repeat(2)])('refuses %j before any call', async value => {
    const dep = fakeDeployment();
    const res = await publish(dep, { title: 'Bin', files: [{ path: 'a.bin', content_base64: value }] });
    expect(res.isError).toBe(true);
    expect(dep.call).not.toHaveBeenCalled();
  });
});
