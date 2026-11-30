const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { crc32, deflateRawSync, gzipSync } = require('node:zlib');
const { Arch } = require('electron-builder');
const runtime = require('./node-runtime.cjs');
const { withNodeRuntimeEntitlements, NODE_ENTITLEMENTS } = require('./mac-sign.cjs');

const VERSION = '24.1.2';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Executable headers as the afterPack check reads them. */
function machO(cpu) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(cpu, 4);
  return bytes;
}
function elf(machine) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(0x7f454c46, 0);
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}
function pe(machine) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes.writeUInt32LE(0x00004550, 0x40);
  bytes.writeUInt16LE(machine, 0x44);
  return bytes;
}
const BINARIES = {
  'darwin-arm64': machO(0x0100000c),
  'darwin-x64': machO(0x01000007),
  'linux-x64': elf(62),
  'win32-x64': pe(0x8664),
  'win32-arm64': pe(0xaa64),
};

function tarHeader(name, size, type, prefix = '') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000755\0', 100, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}
function tarEntry(name, data, { type = '0', prefix = '' } = {}) {
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return [tarHeader(name, data.length, type, prefix), data, padding];
}
/** A gzipped tar shaped like nodejs.org's: decoy LICENSE files, a ustar prefix and a pax path. */
function nodeTarball(key, { binary = BINARIES[key], omitBinary = false, extra = [] } = {}) {
  const root = `node-v${VERSION}-${runtime.TARGETS[key].dist}`;
  const pax = Buffer.from(`${`xx path=${root}/bin/node\n`.length} path=${root}/bin/node\n`);
  const parts = [
    ...tarEntry(`${root}/`, Buffer.alloc(0), { type: '5' }),
    ...tarEntry('LICENSE', Buffer.from('npm license'), { prefix: `${root}/lib/node_modules/npm` }),
    ...tarEntry(`${root}/LICENSE`, Buffer.from('Node.js license')),
    ...tarEntry(`${root}/include/node/node.h`, Buffer.from('header')),
    ...(omitBinary ? [] : [...tarEntry('PaxHeader', pax, { type: 'x' }), ...tarEntry('ignored-by-pax', binary)]),
    ...extra,
    Buffer.alloc(1024, 0),
  ];
  return gzipSync(Buffer.concat(parts));
}
/** A zip shaped like nodejs.org's Windows builds, deflated except where `stored` says. */
function nodeZip(key, { binary = BINARIES[key], duplicate = false } = {}) {
  const root = `node-v${VERSION}-${runtime.TARGETS[key].dist}`;
  const files = [
    [`${root}/LICENSE`, Buffer.from('Node.js license'), 0],
    [`${root}/node_modules/npm/LICENSE`, Buffer.from('npm license'), 8],
    [`${root}/node.exe`, binary, 8],
    ...(duplicate ? [[`${root}/node.exe`, Buffer.from('second'), 0]] : []),
  ];
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data, method] of files) {
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function archiveFor(key, options) {
  return runtime.TARGETS[key].archive === 'zip' ? nodeZip(key, options) : nodeTarball(key, options);
}
function pinsFor(archives) {
  const targets = {};
  for (const [key, archive] of Object.entries(archives)) {
    targets[key] = { url: runtime.officialUrl(VERSION, key), sha256: sha256(archive) };
  }
  return runtime.parsePins({ version: VERSION, targets });
}
function scratch() {
  return mkdtempSync(join(tmpdir(), 'b4m-node-runtime-'));
}
/** A cache already holding `archive` under its pin. */
function seedCache(cacheDir, pin, archive) {
  const directory = join(cacheDir, pin.sha256);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, pin.url.split('/').pop()), archive);
}
const noDownload = () => assert.fail('the cache should have been used');

test('the pinned runtimes cover the release matrix, each at its official nodejs.org URL', () => {
  const pins = runtime.loadPins();
  assert.match(pins.version, /^24\.[0-9]+\.[0-9]+$/);
  assert.deepEqual(Object.keys(pins.targets).sort(), ['darwin-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
});

test('pins that point elsewhere, carry no hash or predate Node 24 are refused', () => {
  const url = runtime.officialUrl(VERSION, 'linux-x64');
  const good = { url, sha256: 'a'.repeat(64) };
  const cases = [
    [{ version: VERSION, targets: { 'linux-x64': { ...good, url: url.replace('nodejs.org', 'example.com') } } }, /url must be/],
    [{ version: VERSION, targets: { 'linux-x64': { ...good, sha256: 'A'.repeat(64) } } }, /not a hex SHA-256/],
    [{ version: '22.1.0', targets: { 'linux-x64': { ...good, url: runtime.officialUrl('22.1.0', 'linux-x64') } } }, /older than Node 24/],
    [{ version: VERSION, targets: { 'linux-ia32': good } }, /unknown target/],
    [{ version: VERSION, targets: {} }, /no targets/],
  ];
  for (const [raw, message] of cases) assert.throws(() => runtime.parsePins(raw), message);
});

test('packaging a platform/arch with no pin fails before anything is fetched', async () => {
  const pins = pinsFor({ 'darwin-arm64': nodeTarball('darwin-arm64') });
  const context = { electronPlatformName: 'darwin', arch: Arch.x64 };
  await assert.rejects(
    runtime.prepareNodeRuntime(context, { pins, cacheDir: scratch(), download: noDownload }),
    /No Node runtime is pinned for darwin-x64 .*\(pinned: darwin-arm64\)/
  );
  const windowsArm = { electronPlatformName: 'win32', arch: Arch.arm64 };
  await assert.rejects(
    runtime.prepareNodeRuntime(windowsArm, { pins: pinsFor({ 'win32-x64': nodeZip('win32-x64') }), download: noDownload }),
    /No Node runtime is pinned for win32-arm64/
  );
});

test('a download that does not match its pin fails and leaves nothing in the cache', async () => {
  const archive = nodeTarball('linux-x64');
  const server = createServer((_request, response) => response.end(archive));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cacheDir = scratch();
  const served = `http://127.0.0.1:${server.address().port}/node.tar.gz`;
  try {
    const wrong = { url: served, sha256: sha256(Buffer.from('something else')) };
    await assert.rejects(runtime.loadArchive(wrong, { cacheDir }), /has SHA-256 .* but node-runtime\.json pins/);
    assert.deepEqual(readdirSync(join(cacheDir, wrong.sha256)), []);

    const right = { url: served, sha256: sha256(archive) };
    const first = await runtime.loadArchive(right, { cacheDir });
    assert.equal(first.downloaded, true);
    assert.deepEqual(first.archive, archive);
    const second = await runtime.loadArchive(right, { cacheDir, download: noDownload });
    assert.equal(second.downloaded, false);
  } finally {
    server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('a cached archive is checked on every use, so a corrupted cache fails packaging', async () => {
  const archive = nodeTarball('linux-x64');
  const pins = pinsFor({ 'linux-x64': archive });
  const pin = pins.targets['linux-x64'];
  const cacheDir = scratch();
  try {
    seedCache(cacheDir, pin, archive.subarray(0, archive.length - 10));
    await assert.rejects(
      runtime.loadArchive(pin, { cacheDir, download: noDownload }),
      /has SHA-256 .* but node-runtime\.json pins .*delete it to download again/
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('extraction writes only the binary and LICENSE, from tarballs and zips alike', () => {
  for (const key of ['darwin-arm64', 'linux-x64', 'win32-x64', 'win32-arm64']) {
    const root = scratch();
    try {
      const outDir = join(root, 'out');
      mkdirSync(outDir);
      writeFileSync(join(outDir, 'stale'), 'from a previous build');
      runtime.extractRuntime(archiveFor(key), { version: VERSION, key, outDir });
      const binary = key.startsWith('win32-') ? 'node.exe' : 'node';
      assert.deepEqual(readdirSync(outDir).sort(), ['LICENSE', binary], key);
      assert.deepEqual(readFileSync(join(outDir, binary)), BINARIES[key], key);
      assert.equal(readFileSync(join(outDir, 'LICENSE'), 'utf8'), 'Node.js license', key);
      if (process.platform !== 'win32' && binary === 'node') {
        assert.equal(statSync(join(outDir, binary)).mode & 0o777, 0o755, key);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('an archive without the binary, or with an ambiguous one, is refused', () => {
  const root = scratch();
  const outDir = join(root, 'out');
  const prefix = `node-v${VERSION}-linux-x64`;
  try {
    const cases = [
      [nodeTarball('linux-x64', { omitBinary: true }), 'linux-x64', /bin\/node is missing/],
      [
        nodeTarball('linux-x64', { omitBinary: true, extra: tarEntry(`${prefix}/bin/node`, Buffer.alloc(0), { type: '2' }) }),
        'linux-x64',
        /is not a regular file/,
      ],
      [nodeTarball('linux-x64', { extra: tarEntry(`${prefix}/bin/node`, Buffer.from('second')) }), 'linux-x64', /appears twice/],
      [nodeZip('win32-x64', { duplicate: true }), 'win32-x64', /appears twice/],
    ];
    for (const [archive, key, message] of cases) {
      assert.throws(() => runtime.extractRuntime(archive, { version: VERSION, key, outDir }), message);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A packed app's layout around `runtimeFiles`, plus the extracted runtime it was packed from. */
function packedApp(key, runtimeFiles, manifestNode) {
  const root = scratch();
  const electronPlatformName = key.split('-')[0];
  const appOutDir = join(root, 'app');
  const resources =
    electronPlatformName === 'darwin' ? join(appOutDir, 'Bike4Mind.app', 'Contents', 'Resources') : join(appOutDir, 'resources');
  mkdirSync(join(resources, 'node-runtime'), { recursive: true });
  mkdirSync(join(resources, 'host'), { recursive: true });
  for (const [name, data] of Object.entries(runtimeFiles)) writeFileSync(join(resources, 'node-runtime', name), data);
  writeFileSync(join(resources, 'host', 'manifest.json'), JSON.stringify({ schema: 1, node: manifestNode }));
  const context = { electronPlatformName, appOutDir, packager: { appInfo: { productFilename: 'Bike4Mind' } } };
  return { root, context, outputRoot: join(root, 'node-runtime') };
}

test('afterPack accepts an app holding its own arch\'s runtime and refuses one with another arch\'s', () => {
  const archives = { 'win32-x64': nodeZip('win32-x64'), 'win32-arm64': nodeZip('win32-arm64'), 'darwin-arm64': nodeTarball('darwin-arm64') };
  const pins = pinsFor(archives);
  const entry = key => ({ version: VERSION, sha256: pins.targets[key].sha256, platform: key });
  const check = (key, runtimeFiles, manifestNode = entry(key)) => {
    const archName = key.split('-')[1];
    const { root, context, outputRoot } = packedApp(key, runtimeFiles, manifestNode);
    const { outDir } = runtime.packTarget(context, archName, outputRoot);
    try {
      runtime.extractRuntime(archives[key], { version: VERSION, key, outDir });
      runtime.verifyPackedNodeRuntime(context, { pins, archName, outputRoot });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const license = Buffer.from('Node.js license');

  check('win32-x64', { 'node.exe': BINARIES['win32-x64'], LICENSE: license });
  check('win32-arm64', { 'node.exe': BINARIES['win32-arm64'], LICENSE: license });
  check('darwin-arm64', { node: BINARIES['darwin-arm64'], LICENSE: license });

  assert.throws(() => check('win32-arm64', { 'node.exe': BINARIES['win32-x64'], LICENSE: license }), /is not a win32-arm64 executable/);
  assert.throws(() => check('win32-arm64', {}), /must hold exactly LICENSE and node\.exe, found \[\]/);
  assert.throws(
    () => check('darwin-arm64', { node: BINARIES['darwin-arm64'], LICENSE: license, npm: license }),
    /must hold exactly LICENSE and node/
  );
  assert.throws(
    () => check('win32-arm64', { 'node.exe': BINARIES['win32-arm64'], LICENSE: license }, entry('win32-x64')),
    /does not name the win32-arm64 runtime/
  );
});

test('macOS signing gives the Node runtime its own entitlements and leaves every other file alone', () => {
  const app = '/build/mac-arm64/Bike4Mind.app';
  const inherited = { entitlements: '/build/entitlements.mac.plist', hardenedRuntime: true, timestamp: 'http://ts' };
  const signed = withNodeRuntimeEntitlements({ app, identity: '-', optionsForFile: () => inherited });
  assert.deepEqual(signed.optionsForFile(join(app, 'Contents', 'Resources', 'node-runtime', 'node')), { ...inherited, entitlements: NODE_ENTITLEMENTS });
  assert.deepEqual(signed.optionsForFile(join(app, 'Contents', 'Frameworks', 'Bike4Mind Helper.app')), inherited);
  assert.deepEqual(signed.optionsForFile(app), inherited);
  assert.equal(signed.identity, '-');
  assert.ok(existsSync(NODE_ENTITLEMENTS));
  assert.match(readFileSync(NODE_ENTITLEMENTS, 'utf8'), /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>\s*<\/dict>/);
  assert.equal(readFileSync(NODE_ENTITLEMENTS, 'utf8').match(/<key>/g).length, 1);
});
