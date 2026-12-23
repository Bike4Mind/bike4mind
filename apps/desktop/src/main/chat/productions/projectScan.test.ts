import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scenePalette } from './localGeneration/sceneStyle';
import {
  cleanText,
  clearProjectScanCache,
  gitignoreMatcher,
  isInsideFolder,
  isScannablePath,
  parseCssTheme,
  parseHtml,
  parseReadme,
  pageHasContent,
  parseTailwindConfig,
  parseThemeModules,
  readmeImages,
  scanProjectFolder,
  scanProjectFolderCached,
} from './projectScan';

const cleanup: string[] = [];
afterEach(async () => {
  clearProjectScanCache();
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

/** A PNG signature and IHDR: enough for the size checks. */
function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function project(files: Record<string, string | Buffer>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-scan-')));
  cleanup.push(root);
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
  return root;
}

const SITE = {
  'package.json': JSON.stringify({ name: '@acme/trailmap', description: 'Plan hikes with friends.' }),
  'README.md':
    '# Trailmap\n\n[![build](https://x/badge.svg)](https://x)\n\nTrailmap plans group hikes and shares the route offline.\n',
  'index.html':
    '<html><head><title>Trailmap</title><meta name="description" content="Hikes, planned together.">' +
    '<link rel="stylesheet" href="/styles.css"><link rel="icon" href="/logo.png"></head>' +
    '<body><h1>Find your next trail</h1><button>Start planning</button><a class="btn" href="/x">See routes</a>' +
    '<a href="/about">About</a></body></html>',
  'public/styles.css': ':root { --brand-primary: #2A7; --bg: #ffffff; --font-body: "Inter", sans-serif; }',
  'public/logo.png': 'png',
};

describe('scan read and skip rules', () => {
  it.each([
    '.env',
    '.env.local',
    'config/.npmrc',
    'certs/server.pem',
    'deploy.key',
    'id_rsa',
    'aws-credentials.json',
    'client_secret.json',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'bun.lockb',
    'dist/index.html',
    'build/styles.css',
    'node_modules/x/package.json',
    '.next/page.html',
    'src/__tests__/App.tsx',
    'tests/index.html',
    'src/App.test.tsx',
    'src/app.spec.ts',
    '../outside/README.md',
    'app.min.css',
  ])('refuses %s', path => {
    expect(isScannablePath(path)).toBe(false);
  });

  it.each(['package.json', 'README.md', 'index.html', 'src/index.css', 'public/logo.png', 'tailwind.config.ts'])(
    'reads %s',
    path => {
      expect(isScannablePath(path)).toBe(true);
    }
  );

  it('treats every gitignored path as unreadable', () => {
    const ignored = gitignoreMatcher('# local\nsecrets/\n*.local.css\n/private.html\n!keep.css\n');
    expect(ignored('secrets/config.css')).toBe(true);
    expect(ignored('src/theme.local.css')).toBe(true);
    expect(ignored('private.html')).toBe(true);
    expect(ignored('src/private.html')).toBe(false);
    expect(ignored('src/index.css')).toBe(false);
    const malformed = gitignoreMatcher('[z-a].css\nsecrets/\n');
    expect(malformed('secrets/key.css')).toBe(true);
    expect(malformed('theme.css')).toBe(false);
    const globbed = gitignoreMatcher('**/index.html\n[Tt]heme.css\n');
    expect(globbed('index.html')).toBe(true);
    expect(globbed('public/index.html')).toBe(true);
    expect(globbed('src/Theme.css')).toBe(true);
    expect(globbed('theme.css')).toBe(true);
    expect(globbed('scheme.css')).toBe(false);
  });

  it('checks containment on real paths', () => {
    expect(isInsideFolder('/a/project', '/a/project/public/logo.png')).toBe(true);
    expect(isInsideFolder('/a/project', '/a/project')).toBe(false);
    expect(isInsideFolder('/a/project', '/a/project-other/logo.png')).toBe(false);
    expect(isInsideFolder('/a/project', '/a/logo.png')).toBe(false);
  });

  it('drops text that looks like a credential or an email address', () => {
    expect(cleanText('api_key = abc')).toBeUndefined();
    expect(cleanText(`token ${'x'.repeat(40)}`)).toBeUndefined();
    expect(cleanText('Write to someone@example.com')).toBeUndefined();
    expect(cleanText('  Plan <b>hikes</b> &amp; trips ')).toBe('Plan hikes & trips');
  });

  it.each([
    'AWS key AKIAIOSFODNN7EXAMPLE here',
    'connect postgres://admin:hunter2@localhost:5432/app',
    'cache at redis://:pw@127.0.0.1:6379',
    'mail jane&#64;example.com',
    'mail jane&#x40;example.com',
    `token ${'x'.repeat(32)}`,
  ])('drops %s', text => {
    expect(cleanText(text)).toBeUndefined();
  });

  it('keeps a run one short of the long-token threshold', () => {
    expect(cleanText(`id ${'x'.repeat(31)}`)).toBe(`id ${'x'.repeat(31)}`);
  });

  it('stays linear on a long unbroken run', () => {
    expect(cleanText('ab.'.repeat(80_000))?.length).toBe(160);
    expect(cleanText('<'.repeat(240_000))?.length).toBe(160);
  });

  it('strips a tag longer than the output', () => {
    expect(cleanText(`<span class="${'px-4 '.repeat(100)}">Find your trail</span>`)).toBe('Find your trail');
  });
});

describe('parsers', () => {
  it('reads the README title and first prose paragraph', () => {
    expect(parseReadme('# Tool\n\n```sh\nnpm i\n```\n\n- a list\n\nA small tool that does one thing well.')).toEqual({
      title: 'Tool',
      summary: 'A small tool that does one thing well.',
    });
  });

  it('reads the page title, headline and calls to action', () => {
    const page = parseHtml(SITE['index.html']);
    expect(page).toMatchObject({
      title: 'Trailmap',
      description: 'Hikes, planned together.',
      headline: 'Find your next trail',
      ctas: ['Start planning', 'See routes'],
      icon: '/logo.png',
      stylesheets: ['/styles.css'],
    });
  });

  it('reads root variables, brand colours first, and the font', () => {
    expect(
      parseCssTheme(
        ':root { --bg: #fff; --text: rgb(17, 17, 17); --color-accent: #FF6600; --font-sans: var(--x), "Geist", sans-serif; }'
      )
    ).toEqual({ colors: ['#ff6600', '#ffffff', '#111111'], fontFamily: 'Geist' });
    expect(
      parseCssTheme(
        ':root { --font-size-base: 16px; --font-weight-bold: 700; --font-mono: "Fira Code"; --font-body: "Inter"; }'
      )
    ).toEqual({ colors: [], fontFamily: 'Inter' });
    expect(parseCssTheme('body { font-family: -apple-system, "Lato", serif; }')).toEqual({
      colors: [],
      fontFamily: 'Lato',
    });
  });

  it.each([
    [':root { --text: #111111; --bg: #ffffff; --accent: #ff6600; }', '#ff6600'],
    [':root { --primary: #18181b; --background: #ffffff; }', '#18181b'],
  ])('keeps a light page light in the scene palette for %s', (css, accent) => {
    const palette = scenePalette(parseCssTheme(css).colors);
    expect(palette.background).toBe('#ffffff');
    expect([palette.accent, palette.ink]).toContain(accent);
  });

  it('stays fast on adversarial page, stylesheet and config text', () => {
    const fill = (unit: string) => unit.repeat(Math.ceil((256 * 1024) / unit.length));
    const started = performance.now();
    for (const unit of ['<meta ', '<link ', '<script ', '<a>x', '<title>', '<h1>']) parseHtml(fill(unit));
    for (const unit of [':root ', ':root{', '/*', 'body{']) parseCssTheme(fill(unit));
    parseCssTheme(`:root{${fill('--a')}}`);
    parseTailwindConfig(fill('a'));
    parseTailwindConfig(fill('fontFamily:{'));
    parseReadme(fill('<!--'));
    for (const unit of ['a', 'const a', 'a:', '{', '/*', 'fontFamily:{', '// ']) parseThemeModules([fill(unit)]);
    for (const unit of ['![', '![a](', '<img ']) readmeImages(fill(unit));
    for (const unit of ['<body', '<!--', '<noscript>']) pageHasContent(fill(unit));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('reads a Tailwind config', () => {
    expect(
      parseTailwindConfig(
        "theme: { extend: { colors: { primary: '#1d4ed8', muted: '#999' }, fontFamily: { sans: ['Poppins', 'sans-serif'] } } }"
      )
    ).toEqual({ colors: ['#1d4ed8', '#999999'], fontFamily: 'Poppins' });
  });
});

describe('scanProjectFolder', () => {
  it('pre-fills the name, summary, copy, colours, font and logo', async () => {
    const root = await project(SITE);
    const scan = await scanProjectFolder(root);
    expect(scan).toMatchObject({
      folder: root,
      name: 'Trailmap',
      tagline: 'Hikes, planned together.',
      summary: 'Plan hikes with friends. Trailmap plans group hikes and shares the route offline.',
      copy: ['Find your next trail', 'Start planning', 'See routes'],
      colors: ['#22aa77', '#ffffff'],
      fontFamily: 'Inter',
      logoPath: join(root, 'public/logo.png'),
      pagePath: join(root, 'index.html'),
    });
  });

  it('never reads secrets, build output or gitignored files', async () => {
    const root = await project({
      'package.json': '{}',
      '.gitignore': 'src/index.css\n',
      '.env': 'API_KEY=leaked',
      'src/index.css': ':root { --brand: #123456; }',
      'dist/index.html': '<title>Built copy</title>',
      'styles.css': ':root { --brand: #abcdef; }',
    });
    const scan = await scanProjectFolder(root);
    expect(scan.colors).toEqual(['#abcdef']);
    expect(scan.pagePath).toBeUndefined();
    expect(JSON.stringify(scan)).not.toMatch(/leaked|123456|Built copy/);
  });

  it('does not follow a symlink out of the folder or onto a refused name', async () => {
    const outside = await project({ 'README.md': '# Outside\n\nThis text lives outside the linked folder.' });
    const root = await project({
      '.env': ':root { --brand: #654321; }',
      '.gitignore': 'private/\n',
      'private/theme.css': ':root { --brand: #13579b; }',
    });
    await symlink(join(outside, 'README.md'), join(root, 'README.md'));
    await symlink(join(root, '.env'), join(root, 'styles.css'));
    await symlink(join(root, 'private/theme.css'), join(root, 'style.css'));
    const scan = await scanProjectFolder(root);
    expect(scan.summary).toBeUndefined();
    expect(scan.name).not.toBe('Outside');
    expect(scan.colors).toEqual([]);
  });

  it('follows only .css stylesheet links from the page', async () => {
    const root = await project({
      'index.html': '<link rel="stylesheet" href="/settings.json"><link rel="stylesheet" href="/theme.css?v=2">',
      'public/settings.json': ':root { --brand: #abcabc; }',
      'public/theme.css': ':root { --brand: #0a0b0c; }',
    });
    expect((await scanProjectFolder(root)).colors).toEqual(['#0a0b0c']);
  });

  it('still scans text and colours with no runnable page', async () => {
    const root = await project({
      'package.json': JSON.stringify({ name: 'cli-tool', description: 'Formats logs quickly.' }),
      'tailwind.config.js': "colors: { brand: '#0f766e' }",
    });
    const scan = await scanProjectFolder(root);
    expect(scan).toMatchObject({ name: 'cli-tool', summary: 'Formats logs quickly.', colors: ['#0f766e'] });
    expect(scan.pagePath).toBeUndefined();
  });

  it('finds a logo and screenshots one level into a monorepo with no root page', async () => {
    const root = await project({
      'package.json': JSON.stringify({ name: 'mono' }),
      'docs-site/static/img/b4m-logo.png': 'logo',
      'docs-site/static/img/architecture.png': 'diagram',
      'apps/web/public/dashboard-screenshot.png': 'shot1',
      'apps/web/public/guide.png': 'not a screen',
      'apps/web/public/screenshots/editor.webp': 'shot2',
      'apps/web/public/screens.gif': 'gif',
      'packages/ui/assets/demo.jpg': 'shot3',
      'apps/web/node_modules/x/screenshot.png': 'dep',
      'docs/empty-preview.png': '',
    });
    const scan = await scanProjectFolder(root);
    expect(scan.pagePath).toBeUndefined();
    expect(scan.logoPath).toBe(join(root, 'docs-site/static/img/b4m-logo.png'));
    expect(scan.screenPaths).toEqual([
      join(root, 'apps/web/public/dashboard-screenshot.png'),
      join(root, 'apps/web/public/screenshots/editor.webp'),
      join(root, 'packages/ui/assets/demo.jpg'),
    ]);
  });

  it("reads a design token package's accent, page, text and font through ramp references", async () => {
    const root = await project({
      'packages/app/src/theme.ts': "export const brand = { 500: '#00ff00' };",
      'packages/design-tokens/src/tokens/primitives.ts':
        "/** ramps */\nexport const brand = {\n  100: '#D1E4F4',\n  800: '#0B6BCB', // main\n};\nexport const gray = { 900: '#0E1214', 10: '#FBFCFE' };\nexport const red = { 500: '#ff0000' };",
      'packages/design-tokens/src/tokens/schemes.ts':
        'export const darkScheme: Scheme = {\n  text: { primary: brand[100] },\n  danger: { main: red[500] },\n  background: { body: gray[900] },\n};\n' +
        'export const lightScheme: Scheme = { background: { body: gray[10] } };',
      'packages/design-tokens/src/tokens/typography.ts':
        'export const typography = { fontFamily: { body: \'"Libre Franklin", -apple-system, sans-serif\' } };',
    });
    const scan = await scanProjectFolder(root);
    expect(scan.colors).toEqual(['#0b6bcb', '#0e1214', '#d1e4f4']);
    expect(scan.fontFamily).toBe('Libre Franklin');
  });

  it('falls back to a package or docs stylesheet that names a brand colour', async () => {
    const root = await project({
      'apps/web/app/globals.css': ':root { --radio-green: #10b981; }',
      'docs-site/src/css/custom.css': ':root { --ifm-color-primary: #0b6bcb; }',
    });
    expect((await scanProjectFolder(root)).colors).toEqual(['#0b6bcb']);
  });

  it('takes app-sized screens, README images first, and leaves diagrams and crops out', async () => {
    const root = await project({
      'README.md': '# App\n\n![The editor](docs/editor.png) ![Flow](docs/architecture.png) ![b](https://x/b.png)',
      'docs/editor.png': png(1440, 900),
      'docs/architecture.png': png(1410, 1416),
      'docs/tooltip-screenshot.png': png(592, 387),
      'docs/chart-screenshot.png': png(1200, 383),
      'docs/app-screenshot.png': png(1280, 800),
    });
    expect((await scanProjectFolder(root)).screenPaths).toEqual([
      join(root, 'docs/editor.png'),
      join(root, 'docs/app-screenshot.png'),
    ]);
  });

  it('does not offer an unbuilt app shell as a page to capture', async () => {
    const shell =
      '<html><head><title>App</title></head><body><!-- app --><div id="root"></div><noscript>Needs JS</noscript><script src="/src/main.tsx"></script></body></html>';
    const root = await project({ 'index.html': shell });
    expect((await scanProjectFolder(root)).pagePath).toBeUndefined();
    expect(pageHasContent(SITE['index.html'])).toBe(true);
    expect(pageHasContent('<body><div id="app"></div><script src="app.js"></script></body>')).toBe(true);
    expect(pageHasContent('<body><div id="app"></div><script type="module" src="app.js"></script></body>')).toBe(false);
  });

  it('falls back to a package favicon for the logo', async () => {
    const root = await project({ 'apps/desktop/src/renderer/favicon.png': 'icon' });
    expect((await scanProjectFolder(root)).logoPath).toBe(join(root, 'apps/desktop/src/renderer/favicon.png'));
  });

  it('does not follow symlinked folders or images, nor gitignored ones', async () => {
    const outside = await project({ 'screenshot.png': 'outside', 'public/demo.png': 'outside' });
    const root = await project({
      '.gitignore': 'apps/secret/\n',
      'apps/secret/public/screenshot.png': 'hidden',
      'apps/web/public/.keep': '',
    });
    await symlink(join(outside, 'screenshot.png'), join(root, 'apps/web/public/screenshot.png'));
    await symlink(join(outside, 'public'), join(root, 'apps/linked'));
    const scan = await scanProjectFolder(root);
    expect(scan.screenPaths).toBeUndefined();
    expect(scan.logoPath).toBeUndefined();
  });

  it('reuses a recent scan for the same folder', async () => {
    const root = await project(SITE);
    const first = scanProjectFolderCached(root, 1000);
    expect(scanProjectFolderCached(root, 2000)).toBe(first);
    expect(scanProjectFolderCached(root, 1000 + 61_000)).not.toBe(first);
  });
});
