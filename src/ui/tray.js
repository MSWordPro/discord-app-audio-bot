'use strict';

// Notification-area icon, drawn by the native helper's `tray` subcommand.
// The same helper process also owns the global mute hotkey and the
// minimise-to-tray behaviour of the app window (see UiCommands.cs).
//
// helper → bot: "open" (no app window to restore — launch one), "quit",
//               "mute" (menu item or hotkey), "hotkey ok|fail"
// bot → helper: "tip …", "live 0|1", "muted 0|1", "hotkey <mods> <vk>|off",
//               "window <title>", "minimize-to-tray 0|1", "show"
// Closing its stdin (this process exiting) removes the icon.

const { spawn } = require('child_process');
const { HELPER } = require('../paths');

let child = null;
let last = { tip: null, live: null, muted: null };
const hotkeyWaiters = [];

function send(line) {
  if (child && child.stdin.writable) child.stdin.write(line.replace(/[\r\n]+/g, ' ') + '\n');
}

function startTray({ onOpen, onQuit, onMute }) {
  try {
    child = spawn(HELPER, ['tray'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return; }

  child.on('error', () => { child = null; });          // helper missing — no tray
  child.on('close', () => {                            // older helper without `tray`
    child = null;
    while (hotkeyWaiters.length) hotkeyWaiters.shift()(false);
  });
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
      else if (line === 'mute') onMute?.();
      else if (line.startsWith('hotkey ')) hotkeyWaiters.shift()?.(line === 'hotkey ok');
    }
  });
}

/** Update tooltip, live dot and the menu's mute label (only sends changes). */
function updateTray({ tip, live, muted }) {
  const t = String(tip).slice(0, 127);
  if (t !== last.tip) { send(`tip ${t}`); last.tip = t; }
  if (live !== last.live) { send(`live ${live ? 1 : 0}`); last.live = live; }
  if (muted !== last.muted) { send(`muted ${muted ? 1 : 0}`); last.muted = muted; }
}

/**
 * Registers the global hotkey ({mods, vk} from hotkey.js, or null for none).
 * Resolves true when Windows accepted it (false: another app owns that combo,
 * or the helper is too old to support hotkeys).
 */
function setHotkey(hk) {
  if (!child) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => { const k = hotkeyWaiters.indexOf(done); if (k >= 0) hotkeyWaiters.splice(k, 1); resolve(false); }, 2000);
    function done(ok) { clearTimeout(timer); resolve(ok); }
    hotkeyWaiters.push(done);
    send(hk ? `hotkey ${hk.mods} ${hk.vk}` : 'hotkey off');
  });
}

/** Tell the helper which window is ours and whether minimising hides it. */
function configureWindow({ title, minimizeToTray }) {
  send(`window ${title}`);
  send(`minimize-to-tray ${minimizeToTray ? 1 : 0}`);
}

/** Restore the app window; the helper answers "open" if there is none. */
function showWindow() {
  if (!child) return false;
  send('show');
  return true;
}

function stopTray() {
  try { child?.stdin.end(); } catch (_) {}
}

module.exports = { startTray, updateTray, setHotkey, configureWindow, showWindow, stopTray };
