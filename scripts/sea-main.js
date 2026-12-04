'use strict';

// Entry point of the single-file DiscordAppAudioBot.exe (a Node single
// executable application). The app's files are embedded as one brotli asset
// ("app"); this bootstrap unpacks them once per build into
// %LOCALAPPDATA%\DiscordAppAudioBot\app\<hash> and runs src/index.js from there.
//
// The exe is patched to the Windows GUI subsystem, so double-clicking it shows
// no console. The first process only relaunches itself with stdout/stderr going
// to %LOCALAPPDATA%\DiscordAppAudioBot\bot.log and exits.
//
// Nothing personal is embedded: settings and the (DPAPI-encrypted) token live
// in %APPDATA%\DiscordAppAudioBot on each user's own machine.

const sea = require('node:sea');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const exe = process.execPath;
// SEA argv is [exe, exe, ...args] on current Node; older builds give [exe, ...args].
const userArgs = process.argv[1] === exe ? process.argv.slice(2) : process.argv.slice(1);

const BASE = path.join(process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local'), 'DiscordAppAudioBot');
const LOG = path.join(BASE, 'bot.log');
fs.mkdirSync(BASE, { recursive: true });

// --self-test runs in this process (no detached relaunch) so the caller
// gets its exit code; see src/selftest.js.
const selfTest = userArgs.some(a => a === '--self-test' || a.startsWith('--self-test='));

if (!process.env.DAAB_CHILD && !selfTest) {
  try { if (fs.statSync(LOG).size > 2 * 1024 * 1024) fs.renameSync(LOG, LOG + '.old'); } catch {}
  const out = fs.openSync(LOG, 'a');
  fs.writeSync(out, `\n=== ${new Date().toISOString()} start ${userArgs.join(' ')}\n`);
  const child = spawn(exe, userArgs, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, DAAB_CHILD: '1' },
  });
  child.unref();
  process.exit(0);
}

function extract() {
  const raw = Buffer.from(sea.getRawAsset('app'));
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  const root = path.join(BASE, 'app', hash);
  if (fs.existsSync(path.join(root, '.complete'))) return root;

  const data = zlib.brotliDecompressSync(raw);
  const headLen = data.readUInt32LE(0);
  const index = JSON.parse(data.subarray(4, 4 + headLen).toString('utf8'));
  let off = 4 + headLen;

  const tmp = `${root}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [rel, size] of index) {
    const file = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data.subarray(off, off + size));
    off += size;
  }
  fs.writeFileSync(path.join(tmp, '.complete'), hash);
  try {
    fs.renameSync(tmp, root);
  } catch (e) {
    // Another launch finished first — use theirs.
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!fs.existsSync(path.join(root, '.complete'))) throw e;
  }

  // Drop unpacked copies of older builds (skip any that are in use). Not
  // during a self-test: the installed copy may be running from one of them.
  if (!selfTest) for (const name of fs.readdirSync(path.join(BASE, 'app'))) {
    if (name !== hash) try { fs.rmSync(path.join(BASE, 'app', name), { recursive: true, force: true }); } catch {}
  }
  return root;
}

const root = extract();
const entry = path.join(root, 'src', 'index.js');
process.env.DAAB_EXE = exe;
process.env.DAAB_ROOT = root;
process.chdir(root);
process.argv = [exe, entry, ...userArgs];
createRequire(entry)(entry);
