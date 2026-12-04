'use strict';

// "Start when I sign in to Windows": a value under
// HKCU\Software\Microsoft\Windows\CurrentVersion\Run that runs
// start-hidden.vbs — or, in the single-file build, the exe itself (DAAB_EXE) —
// with --no-window (no console, no window; the bot lives in the tray).
// reg.exe is called with an argument array — never through a shell.

const { execFile } = require('child_process');
const path = require('path');

const KEY   = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE = process.env.DAAB_RUN_VALUE || 'DiscordAppAudioBot'; // override for tests
const TARGET = process.env.DAAB_EXE || path.resolve(__dirname, '../../start-hidden.vbs');

function command() {
  return process.env.DAAB_EXE
    ? `"${TARGET}" --no-window`
    : `wscript.exe "${TARGET}" --no-window`;
}

function reg(args) {
  return new Promise(resolve => {
    execFile('reg.exe', args, { windowsHide: true }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') }));
  });
}

/** { enabled, current } — `current` false if the entry points elsewhere. */
async function getAutostart() {
  const r = await reg(['query', KEY, '/v', VALUE]);
  if (!r.ok) return { enabled: false, current: false };
  return { enabled: true, current: r.stdout.includes(TARGET) };
}

async function setAutostart(enabled) {
  const r = enabled
    ? await reg(['add', KEY, '/v', VALUE, '/t', 'REG_SZ', '/d', command(), '/f'])
    : await reg(['delete', KEY, '/v', VALUE, '/f']);
  if (!r.ok && enabled) throw new Error('Could not add the startup entry.');
  return getAutostart();
}

module.exports = { getAutostart, setAutostart };
