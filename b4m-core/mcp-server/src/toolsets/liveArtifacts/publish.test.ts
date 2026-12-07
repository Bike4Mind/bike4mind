import { describe, expect, it } from 'vitest';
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
      embed_origins: [],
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

  it('republishes an artifact page, then applies settings in one PATCH', async () => {
    const artifact = '65b000000000000000000002';
    const dep = fakeDeployment(THREE, { source: { kind: 'bundle', artifact_id: artifact, artifact_type: 'html' } });
    dep.overrides.republishArtifact = () => ({ status: 200, headers: {}, json: { public_id: PUBLIC_ID } });
    const res = await publish(dep, { page: PUBLIC_ID, artifact_id: artifact, title: 'Renamed' });
    expect(res.isError).toBeFalsy();
    expect(dep.call.mock.calls.find(([op]) => op === 'updatePublishedPage')![1]!.body).toEqual({ title: 'Renamed' });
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
  it('reads files through the signed URL the download route redirects to', async () => {
    const dep = fakeDeployment(THREE);
    await publish(dep, { page: PUBLIC_ID, edits: [{ old_text: 'Q3', new_text: 'Q4' }] });
    expect(dep.blobs.get).toHaveBeenCalledWith(`${STORAGE}/pages/${PUBLIC_ID}/index.html?sig=1`);
  });
});
