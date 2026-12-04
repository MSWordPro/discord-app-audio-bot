'use strict';

// Builds dist/DiscordAppAudioBot.exe: one self-contained file.
//
//   npm run build:exe
//
// Contents: the Node runtime (a Node single executable application), the app
// bundled and minified by esbuild into one JS file, the window's index.html,
// the three native addons' .node binaries and native/bin/AudioCapture.exe.
// No node_modules folder is shipped.
//
// Only repo files and node_modules go in, never anything from %APPDATA%, so no
// token, server or channel IDs are embedded.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(DIST, 'build');
const OUT = path.join(DIST, 'DiscordAppAudioBot.exe');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const NM = path.join(ROOT, 'node_modules');

const mb = n => (n / 1048576).toFixed(1) + ' MB';

// ── native addons: ship only the win32-x64 .node binaries ────────────────────
function findOpusNode() {
  const dir = path.join(NM, '@discordjs', 'opus', 'prebuild');
  const abi = `node-v${process.versions.modules}-`;
  const hit = fs.readdirSync(dir).find(d => d.startsWith(abi) && d.includes('win32-x64'));
  if (!hit) throw new Error(`No @discordjs/opus prebuild for ${abi} win32-x64 — run npm install with this Node version.`);
  return path.join(dir, hit, 'opus.node');
}
const NATIVE = {
  'opus.node': findOpusNode(),
  'sodium-native.node': path.join(NM, 'sodium-native', 'prebuilds', 'win32-x64', 'sodium-native.node'),
  'davey.node': path.join(NM, '@snazzah', 'davey-win32-x64-msvc', 'davey.win32-x64-msvc.node'),
};
for (const p of Object.values(NATIVE)) if (!fs.existsSync(p)) throw new Error('missing ' + p);

const HELPER = path.join(ROOT, 'native', 'bin', 'AudioCapture.exe');
if (!fs.existsSync(HELPER)) throw new Error('native/bin/AudioCapture.exe is missing — build it first (BUILD.md).');

// Loads a shipped .node from the unpacked app folder (DAAB_ROOT, set by sea-main.js).
const loadNative = file =>
  `module.exports = require(require('path').join(process.env.DAAB_ROOT, 'native', 'node', ${JSON.stringify(file)}));`;

const shims = {
  name: 'daab-shims',
  setup(b) {
    // @discordjs/opus' entry only locates and requires its prebuilt binary.
    b.onResolve({ filter: /^@discordjs\/opus$/ }, () => ({ path: 'opus', namespace: 'shim' }));
    // @snazzah/davey's entry is a NAPI-RS platform loader around one binary.
    b.onResolve({ filter: /^@snazzah\/davey$/ }, () => ({ path: 'davey', namespace: 'shim' }));
    // sodium-native's JS wrapper is bundled; only its binding loader is swapped.
    b.onResolve({ filter: /^\.\/binding(\.js)?$/ }, a =>
      /sodium-native/.test(a.importer) ? { path: 'sodium', namespace: 'shim' } : undefined);
    // The terminal setup wizard needs a console; the exe has none.
    b.onResolve({ filter: /\/wizard\/wizard$/ }, () => ({ path: 'wizard', namespace: 'shim' }));
    // prism-media finds its Opus encoder with require(name) over a list of
    // candidates. A computed require is invisible to the bundler, so in the exe
    // it found nothing ("Cannot find module '@discordjs/opus'") and streaming
    // failed. Replace the loader with literal requires the shims above can see.
    b.onLoad({ filter: /prism-media[\\/]src[\\/]util[\\/]loader\.js$/ }, () => ({
      loader: 'js',
      contents: `
        const bundled = { '@discordjs/opus': () => require('@discordjs/opus') };
        exports.require = function loader(list) {
          const errorLog = [];
          for (const [name, fn] of list) {
            try {
              if (!bundled[name]) throw new Error(name + ' is not bundled');
              const data = fn(bundled[name]());
              data.name = name;
              return data;
            } catch (e) { errorLog.push(e); }
          }
          throw new Error(errorLog.join('\\n'));
        };`,
    }));
    b.onLoad({ filter: /.*/, namespace: 'shim' }, a => ({
      loader: 'js',
      contents: {
        opus: loadNative('opus.node'),
        davey: loadNative('davey.node'),
        sodium: loadNative('sodium-native.node'),
        wizard: `exports.runWizard = async () => { throw new Error('The terminal setup wizard is not part of the exe. Use the app window.'); };`,
      }[a.path],
    }));
  },
};

(async () => {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  // ── bundle ──
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'index.js')],
    bundle: true,
    platform: 'node',
    target: `node${process.versions.node.split('.')[0]}`,
    format: 'cjs',
    minify: true,
    legalComments: 'none', // collected into THIRD_PARTY_LICENSES.txt instead
    write: false,
    metafile: true,
    outfile: 'src/index.js',
    plugins: [shims],
    // Optional dependencies that are not installed; their requires sit in try/catch.
    external: ['ffmpeg-static', 'opusscript', 'node-opus', 'zlib-sync', 'bufferutil', 'utf-8-validate', 'erlpack'],
    logLevel: 'warning',
  });
  const bundle = result.outputFiles[0].contents;

  // ── third-party licenses for everything that went into the bundle ──
  const pkgs = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const m = input.match(/node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/);
    if (m) pkgs.add(m[1].replace(/\\/g, '/'));
  }
  for (const n of ['@discordjs/opus', 'sodium-native', '@snazzah/davey']) pkgs.add(n);
  let licenses = 'Third-party software included in DiscordAppAudioBot.exe\n\n' +
    `Node.js ${process.version} (MIT and others) — https://github.com/nodejs/node/blob/main/LICENSE\n\n`;
  for (const name of [...pkgs].sort()) {
    const dir = path.join(NM, name);
    let pj = {};
    try { pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch {}
    const lic = fs.existsSync(dir) ? fs.readdirSync(dir).find(f => /^LICEN[SC]E/i.test(f)) : null;
    licenses += `${'='.repeat(72)}\n${name}@${pj.version || '?'} (${pj.license || 'see below'})\n\n`;
    if (lic) licenses += fs.readFileSync(path.join(dir, lic), 'utf8').trim() + '\n\n';
  }

  // ── archive: brotli([u32 header length][JSON [[path, size], ...]][file bytes...]) ──
  const files = [
    ['src/index.js', Buffer.from(bundle)],
    ['src/ui/public/index.html', fs.readFileSync(path.join(ROOT, 'src', 'ui', 'public', 'index.html'))],
    ['native/bin/AudioCapture.exe', fs.readFileSync(HELPER)],
    ...Object.entries(NATIVE).map(([n, p]) => [`native/node/${n}`, fs.readFileSync(p)]),
    ['LICENSE', fs.readFileSync(path.join(ROOT, 'LICENSE'))],
    ['THIRD_PARTY_LICENSES.txt', Buffer.from(licenses)],
  ];
  const head = Buffer.from(JSON.stringify(files.map(([rel, b]) => [rel, b.length])));
  const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
  const plain = Buffer.concat([len, head, ...files.map(([, b]) => b)]);
  const packed = zlib.brotliCompressSync(plain, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: plain.length },
  });
  for (const [rel, b] of files) console.log(`  ${rel.padEnd(30)} ${(b.length / 1024).toFixed(0).padStart(6)} KB`);
  console.log(`app ${mb(plain.length)} → ${mb(packed.length)} compressed`);
  fs.writeFileSync(path.join(DIST, 'THIRD_PARTY_LICENSES.txt'), licenses);

  fs.writeFileSync(path.join(WORK, 'app.br'), packed);
  fs.copyFileSync(path.join(__dirname, 'sea-main.js'), path.join(WORK, 'sea-main.js'));
  fs.writeFileSync(path.join(WORK, 'sea-config.json'), JSON.stringify({
    main: 'sea-main.js',
    output: 'sea-prep.blob',
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets: { app: 'app.br' },
  }, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: WORK, stdio: 'inherit' });

  fs.rmSync(OUT, { force: true });
  await brandedNodeExe(OUT);
  const { inject } = require('postject');
  await inject(OUT, 'NODE_SEA_BLOB', fs.readFileSync(path.join(WORK, 'sea-prep.blob')), { sentinelFuse: FUSE });

  // Switch the PE subsystem from console (3) to GUI (2): no console window.
  const fd = fs.openSync(OUT, 'r+');
  const hdr = Buffer.alloc(4096);
  fs.readSync(fd, hdr, 0, hdr.length, 0);
  const pe = hdr.readUInt32LE(0x3c);
  if (hdr.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('not a PE file');
  const subsysOff = pe + 4 + 20 + 68;
  if (hdr.readUInt16LE(subsysOff) !== 3) throw new Error('unexpected subsystem ' + hdr.readUInt16LE(subsysOff));
  const two = Buffer.alloc(2); two.writeUInt16LE(2);
  fs.writeSync(fd, two, 0, 2, subsysOff);
  fs.closeSync(fd);

  fs.rmSync(WORK, { recursive: true, force: true });

  // Run the finished exe's self-test: Opus encoding through the bundled
  // shims, DAVE, encryption, the helper. A build that can't stream never ships.
  const report = path.join(DIST, 'self-test.json');
  fs.rmSync(report, { force: true });
  let code = 0;
  try { execFileSync(OUT, [`--self-test=${report}`], { timeout: 60_000, windowsHide: true }); }
  catch (e) { code = e.status ?? 1; }
  const res = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : { ok: false, results: [] };
  for (const r of res.results) console.log(`  self-test ${r.ok ? 'ok  ' : 'FAIL'} ${r.name.padEnd(17)} ${r.ok ? r.info : r.error}`);
  if (!res.ok || code !== 0) {
    fs.rmSync(OUT, { force: true });
    throw new Error(`self-test failed (exit ${code}); the exe was deleted so it can't be shipped by mistake`);
  }
  fs.rmSync(report, { force: true });

  console.log(`built ${path.relative(ROOT, OUT)} (${mb(fs.statSync(OUT).size)}; the Node runtime alone is ${mb(fs.statSync(process.execPath).size)})`);
})().catch(e => { console.error(e); process.exit(1); });

// Copy node.exe to `out` with the app's icon and version info (shown in
// Explorer, Task Manager and file Properties) in place of Node's. Runs before
// postject, which then adds the app blob as one more resource.
//
// postject (LIEF) then prints "Relocation corrupted: BlockSize is out of bound":
// resedit shrinks .rsrc (Node's big icons go) and moves .reloc up, a layout
// LIEF misreads. It is harmless: the relocation table stays byte-identical to
// node.exe's (checked: all 526 blocks in range) and the exe loads under ASLR.
async function brandedNodeExe(out) {
  const ResEdit = await import('resedit');
  const ico = path.join(ROOT, 'assets', 'icon.ico');
  if (!fs.existsSync(ico)) execFileSync(process.execPath, [path.join(__dirname, 'make-icon.js')], { stdio: 'inherit' });

  const exe = ResEdit.NtExecutable.from(fs.readFileSync(process.execPath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const icons = ResEdit.Data.IconFile.from(fs.readFileSync(ico)).icons.map(i => i.data);
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  if (!groups.length) throw new Error('node.exe has no icon to replace');
  for (const g of groups) ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, icons);

  const pkg = require(path.join(ROOT, 'package.json'));
  const [maj, min, pat] = pkg.version.split('.').map(Number);
  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  const strings = {
    ProductName: 'Discord App Audio Bot',
    FileDescription: 'Discord App Audio Bot',
    CompanyName: pkg.author || '',
    LegalCopyright: `MIT License. Includes Node.js ${process.version} (MIT).`,
    OriginalFilename: path.basename(out),
    InternalName: 'DiscordAppAudioBot',
    FileVersion: pkg.version,
    ProductVersion: pkg.version,
  };
  for (const lang of vi.getAllLanguagesForStringValues()) {
    for (const k of Object.keys(vi.getStringValues(lang))) vi.removeStringValue(lang, k);
    vi.setStringValues(lang, strings);
  }
  vi.setFileVersion(maj, min, pat, 0);
  vi.setProductVersion(maj, min, pat, 0);
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  fs.writeFileSync(out, Buffer.from(exe.generate()));
}
