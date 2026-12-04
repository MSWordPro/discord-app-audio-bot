'use strict';

// Notification-area icon, drawn by the native helper's `tray` subcommand.
// The helper prints "open"/"quit" when used and takes "tip …"/"live 0|1"
// on stdin; closing its stdin (this process exiting) removes the icon.

const { spawn } = require('child_process');
const path = require('path');

const HELPER = path.join(__dirname, '../../native/bin/AudioCapture.exe');

let child = null;
let last = { tip: null, live: null };

function startTray({ onOpen, onQuit }) {
  try {
    child = spawn(HELPER, ['tray'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return; }

  child.on('error', () => { child = null; });          // helper missing — no tray
  child.on('close', () => { child = null; });          // older helper without `tray`
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line === 'open') onOpen?.();
      else if (line === 'quit') onQuit?.();
    }
  });
}

/** Update tooltip + live dot (only sends when something changed). */
function updateTray({ tip, live }) {
  if (!child || !child.stdin.writable) return;
  const t = String(tip).replace(/[\r\n]+/g, ' ').slice(0, 127);
  if (t !== last.tip) { child.stdin.write(`tip ${t}\n`); last.tip = t; }
  if (live !== last.live) { child.stdin.write(`live ${live ? 1 : 0}\n`); last.live = live; }
}

function stopTray() {
  try { child?.stdin.end(); } catch (_) {}
}

module.exports = { startTray, updateTray, stopTray };
