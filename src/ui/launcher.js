'use strict';

// Opens the UI as a standalone app window and keeps one bot per user.
//
// The running instance writes { pid, port, url } to ui.lock in the config
// dir (per-user, same trust level as the encrypted token). A second launch
// that finds a live instance just reopens its window and exits, instead of
// logging the same bot in twice.

const fs   = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { CONFIG_DIR } = require('../config/config');

const LOCK_FILE = path.join(CONFIG_DIR, 'ui.lock');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * Returns the running instance's UI url, or null. The PID check alone is not
 * enough (a hard-killed bot leaves its lock behind and Windows reuses PIDs),
 * so the instance must also answer on its API with the recorded key.
 */
async function findRunningInstance() {
  let lock;
  try { lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
  if (!lock.pid || lock.pid === process.pid || !lock.url || !pidAlive(lock.pid)) return null;
  try {
    const u = new URL(lock.url);
    const key = u.searchParams.get('key');
    const res = await fetch(`${u.origin}/api/status`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? lock.url : null;
  } catch {
    return null;
  }
}

/** Ask the running instance to restore its window. True if it handled it. */
async function showRunningWindow(url) {
  try {
    const u = new URL(url);
    const res = await fetch(`${u.origin}/api/window/show`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${u.searchParams.get('key')}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok && (await res.json()).shown === true;
  } catch {
    return false;
  }
}

function writeLock(url, port) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port, url }), 'utf8');
  } catch (_) {}
}

function clearLock() {
  try {
    const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (lock.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch (_) {}
}

function findEdge() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA];
  for (const root of roots.filter(Boolean)) {
    const p = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Open `url` as an app window (Edge --app), falling back to the default browser. */
function openWindow(url) {
  const edge = findEdge();
  if (edge) {
    const child = spawn(edge, [`--app=${url}`, '--window-size=1040,780'],
      { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => openInBrowser(url));
    child.unref();
    return;
  }
  openInBrowser(url);
}

function openInBrowser(url) {
  // `start` treats the first quoted argument as a window title, hence "".
  const child = spawn('cmd.exe', ['/c', 'start', '""', url],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: false });
  child.on('error', () => {});
  child.unref();
}

module.exports = { findRunningInstance, showRunningWindow, writeLock, clearLock, openWindow };
