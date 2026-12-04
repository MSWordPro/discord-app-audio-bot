'use strict';

// Builds dist/DiscordAppAudioBot.exe: one self-contained file (Node runtime +
// app + production node_modules + the native AudioCapture.exe helper).
//
//   npm run build:exe
//
// Requires native/bin/AudioCapture.exe (see BUILD.md) and `npm install`.
// Only repo files and node_modules go in; never anything from %APPDATA%,
// so no token, server or channel IDs are embedded.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(DIST, 'build');
const OUT = path.join(DIST, 'DiscordAppAudioBot.exe');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const files = []; // [relative path, absolute path]

function addFile(abs) {
  files.push([path.relative(ROOT, abs).split(path.sep).join('/'), abs]);
}

function walk(dir, skip) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (skip(abs, ent)) continue;
    if (ent.isDirectory()) walk(abs, skip);
    else if (ent.isFile()) addFile(abs);
  }
}

// ── app sources ──
walk(path.join(ROOT, 'src'), () => false);
addFile(path.join(ROOT, 'package.json'));
const helper = path.join(ROOT, 'native', 'bin', 'AudioCapture.exe');
if (!fs.existsSync(helper)) throw new Error('native/bin/AudioCapture.exe is missing — build it first (BUILD.md).');
addFile(helper);

// ── production dependencies only ──
const pkgDirs = execSync('npm ls --omit=dev --all --parseable', { cwd: ROOT, encoding: 'utf8' })
  .split(/\r?\n/).map(s => s.trim()).filter(s => s && path.resolve(s) !== ROOT);

const DROP_EXT = /\.(md|markdown|d\.ts|d\.mts|d\.cts|map|ts|cc|cpp|c|h|hpp|gyp|gypi|pdb|ipdb|iobj|lib|exp|ilk|obj)$/i;
function skipDep(abs, ent) {
  const rel = abs.split(path.sep).join('/');
  if (ent.isDirectory()) {
    if (ent.name === 'node_modules') return true;          // nested packages are listed separately
    if (/@discordjs\/opus\/(deps|src)$/.test(rel)) return true;
    if (/\/(test|tests|__tests__|docs|example|examples|\.github)$/i.test(rel)) return true;
    // prebuilds for other platforms
    if (/\/prebuilds\/[^/]+$/.test(rel) && !/\/prebuilds\/win32-x64$/.test(rel)) return true;
    return false;
  }
  if (/LICEN[SC]E/i.test(ent.name)) return false;
  return DROP_EXT.test(ent.name);
}
for (const d of new Set(pkgDirs)) {
  if (!fs.existsSync(d)) continue;
  walk(d, skipDep);
}

// ── archive: brotli([u32 header length][JSON [[path, size], ...]][file bytes...]) ──
const bodies = files.map(([, abs]) => fs.readFileSync(abs));
const head = Buffer.from(JSON.stringify(files.map(([rel], i) => [rel, bodies[i].length])));
const len = Buffer.alloc(4); len.writeUInt32LE(head.length);
const plain = Buffer.concat([len, head, ...bodies]);
console.log(`${files.length} files, ${(plain.length / 1048576).toFixed(1)} MB unpacked — compressing…`);
const packed = zlib.brotliCompressSync(plain, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: plain.length },
});
console.log(`archive ${(packed.length / 1048576).toFixed(1)} MB`);

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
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
fs.copyFileSync(process.execPath, OUT);
const exe = fs.readFileSync(OUT);

(async () => {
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
  console.log(`built ${path.relative(ROOT, OUT)} (${(fs.statSync(OUT).size / 1048576).toFixed(1)} MB, was ${(exe.length / 1048576).toFixed(1)} MB node.exe)`);
})().catch(e => { console.error(e); process.exit(1); });
