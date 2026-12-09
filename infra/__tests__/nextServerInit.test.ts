/** @vitest-environment node */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { LOAD_SERVER_BUNDLE_IN_INIT } from '../nextServerInit';
import { serverHandlerWrapper } from '../nextServerImageWrapper';
import { balanced, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// SST 4.17.1's warm-ping injection (ssr-site.ts useServerWarmingInjection, streaming off) and the
// server-index.mjs template around it (function.ts buildHandlerWrapper); the last test pins both.
const WARMER_LINES = [
  'if (event.type === "warmer") {',
  '  const p = new Promise((resolve) => {',
  '    setTimeout(() => {',
  '      resolve({ serverId: "server-" + Math.random().toString(36).slice(2, 8) });',
  '    }, event.delay);',
  '  });',
  '  return p;',
  '}',
];
const WRAPPER_TEMPLATE = [
  '...split.outer,',
  '`export const ${newHandlerFunction} = async (event, context) => {`,',
  '...split.inner,',
  '`  const { ${oldHandlerFunction}: rawHandler} = await import("./${oldHandlerFileName}${newHandlerFileExt}");`,',
  '`  return rawHandler(event, context);`,',
  '`};`,',
];
const STREAMING_WRAPPER_TEMPLATE = [
  '...split.outer,',
  '`export const ${newHandlerFunction} = awslambda.streamifyResponse(async (event, responseStream, context) => {`,',
  '...split.inner,',
  '`  const { ${oldHandlerFunction}: rawHandler} = await import("./${oldHandlerFileName}${newHandlerFileExt}");`,',
  '`  return rawHandler(event, responseStream, context);`,',
  '`});`,',
];

/** server-index.mjs for handler `index.handler`, as buildHandlerWrapper writes it. */
function serverIndex(injections: string[]): string {
  const outer = injections.filter(item => item.startsWith('outer:')).map(item => item.substring('outer:'.length));
  const inner = injections.filter(item => !item.startsWith('outer:'));
  return [
    ...outer,
    'export const handler = async (event, context) => {',
    ...inner,
    '  const { handler: rawHandler} = await import("./index.mjs");',
    '  return rawHandler(event, context);',
    '};',
  ].join('\n');
}

// Stands in for SST's own outer injection (the SST_KEY_FILE resource decrypt), which runs first.
const RESOURCE_DATA = 'outer:globalThis.__trace.push("resource data");';
const BUNDLE = [
  'globalThis.__trace.push("bundle loaded");',
  'await new Promise(resolve => setTimeout(resolve, 5));',
  'export const handler = async event => ({ statusCode: 200, body: event.rawPath });',
].join('\n');
const FAILING_BUNDLE = 'throw new Error("bundle failed to load");';

// Lambda's runtime client imports the handler module during INIT, then invokes its handler per event.
const RUNTIME = [
  'globalThis.__trace = [];',
  'const wrapper = await import(process.argv[1]);',
  '__trace.push("init done");',
  'for (const event of JSON.parse(process.argv[2])) {',
  '  const result = await wrapper.handler(event, {});',
  '  __trace.push(result.serverId ? "warm ping answered" : `served ${result.body}`);',
  '}',
  'console.log(JSON.stringify(__trace));',
].join('\n');

const dirs: string[] = [];
afterAll(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

function runFunction(injections: string[], bundle = BUNDLE) {
  const dir = mkdtempSync(path.join(tmpdir(), 'next-server-init-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'index.mjs'), bundle);
  writeFileSync(path.join(dir, 'server-index.mjs'), serverIndex(injections));
  const events = [{ type: 'warmer', delay: 0 }, { rawPath: '/api/a' }, { rawPath: '/api/b' }];
  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      RUNTIME,
      pathToFileURL(path.join(dir, 'server-index.mjs')).href,
      JSON.stringify(events),
    ],
    { encoding: 'utf8' }
  );
  return { status: run.status, stderr: run.stderr, trace: run.status === 0 ? JSON.parse(run.stdout) : undefined };
}

const warmer = WARMER_LINES.join('\n');

describe('Next server bundle load during Lambda init', () => {
  it('loads the bundle once, after SST resource data and before the first warm ping', () => {
    expect(runFunction([warmer, RESOURCE_DATA, LOAD_SERVER_BUNDLE_IN_INIT]).trace).toEqual([
      'resource data',
      'bundle loaded',
      'init done',
      'warm ping answered',
      'served /api/a',
      'served /api/b',
    ]);
  });

  it('without it, a warm ping returns before the bundle loads and the first request pays for it', () => {
    expect(runFunction([warmer, RESOURCE_DATA]).trace).toEqual([
      'resource data',
      'init done',
      'warm ping answered',
      'bundle loaded',
      'served /api/a',
      'served /api/b',
    ]);
  });

  it('fails init when the bundle throws while loading', () => {
    const run = runFunction([warmer, RESOURCE_DATA, LOAD_SERVER_BUNDLE_IN_INIT], FAILING_BUNDLE);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('bundle failed to load');
  });

  it('is appended to the server injections by transform.server outside `sst dev`', () => {
    const web = stripComments(readFileSync(path.join(REPO_ROOT, 'infra/web.ts'), 'utf8')).replace(/\s+/g, ' ');
    const at = web.indexOf('transform: { server: args => {');
    expect(at, 'transform.server not found in infra/web.ts').toBeGreaterThan(-1);
    expect(balanced(web, at + 'transform: { server: args => '.length, '{', '}')).toMatch(
      /if \(!\$dev\) \{ args\.injections = \$output\(args\.injections \?\? \[\]\)\.apply\(injections => \[ ?\.\.\.injections, LOAD_SERVER_BUNDLE_IN_INIT,? ?\]\);? \}/
    );
  });

  it('is reproduced by the container-image wrapper (infra/nextServerImageWrapper.ts)', () => {
    const injections = [warmer, RESOURCE_DATA, LOAD_SERVER_BUNDLE_IN_INIT];
    expect(
      serverHandlerWrapper({ handler: 'index.handler', handlerFileExtension: '.mjs', injections, streaming: false })
        .content
    ).toBe(serverIndex(injections));
    expect(
      serverHandlerWrapper({ handler: 'index.handler', handlerFileExtension: '.mjs', injections, streaming: true })
        .content
    ).toBe(
      [
        'globalThis.__trace.push("resource data");',
        'await import("./index.mjs");',
        'export const handler = awslambda.streamifyResponse(async (event, responseStream, context) => {',
        warmer,
        '  const { handler: rawHandler} = await import("./index.mjs");',
        '  return rawHandler(event, responseStream, context);',
        '});',
      ].join('\n')
    );
  });

  it('matches the wrapper and warmer the pinned SST platform generates', ({ skip }) => {
    const platform = (file: string) => new URL(`../../.sst/platform/src/components/aws/${file}`, import.meta.url);
    const normalize = (text: string) => text.replace(/\s+/g, ' ');
    let fn: string;
    let ssrSite: string;
    let nextjs: string;
    // The platform is generated by SST and is absent in plain open-core CI checkouts.
    try {
      fn = normalize(readFileSync(platform('function.ts'), 'utf8'));
      ssrSite = normalize(readFileSync(platform('ssr-site.ts'), 'utf8'));
      nextjs = readFileSync(platform('nextjs.ts'), 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        skip('SST platform source is not installed');
        return;
      }
      throw error;
    }
    expect(fn).toContain(normalize(`: [ ${WRAPPER_TEMPLATE.join(' ')} ].join("\\n")`));
    expect(fn).toContain(normalize(`? [ ${STREAMING_WRAPPER_TEMPLATE.join(' ')} ].join("\\n")`));
    expect(fn).toContain('if (item.startsWith("outer:")) { acc.outer.push(item.substring("outer:".length));');
    expect(fn).toContain('const newHandlerFileName = "server-index";');
    for (const line of WARMER_LINES) expect(ssrSite).toContain(normalize(`\`${line}\``));
    // The warmer comes first, SST's own injections next, and transform.server sees the list last.
    expect(ssrSite).toContain(
      'injections: [ ...(args.warm ? [useServerWarmingInjection(planServer.streaming)] : []), ...(planServer.injections || []), ],'
    );
    expect(ssrSite).toMatch(/const server = new Function\( \.\.\.transform\( args\.transform\?\.server,/);
    expect(nextjs).toMatch(/`outer:if \(process\.env\.SST_KEY_FILE\) \{`/);
  });
});
