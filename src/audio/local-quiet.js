'use strict';

// "Quiet on this PC": while streaming, the source app is turned far down in
// Windows' volume mixer, so the host doesn't hear it twice (once from the app,
// once from Discord). The capture helper multiplies the audio back up in
// float before converting to 16-bit, so the stream loses nothing (measured:
// identical level and SNR at a mixer level of 0.0001 with ×10000 restore).
//
// Muting the app in the mixer is NOT an option: process loopback captures
// after the mixer's mute, so Discord would go silent too.
//
// The helper holds the duck while it runs and restores the app's own level
// when it stops. As insurance against a hard kill, the original level is also
// kept in config (localDuck: { exe: level }) and repaired on the next start.

const { execFile } = require('child_process');
const { HELPER } = require('../paths');
const { configExists, loadConfig, updateConfig } = require('../config/config');

const DUCK_LEVEL = 0.0001;   // −80 dB in the mixer

let enabled = true;
const active = new Map();    // exe (lowercase) → running captures holding the duck

function records() {
  try { return (configExists() && loadConfig().localDuck) || {}; } catch { return {}; }
}

function setEnabled(on) { enabled = !!on; }
function isEnabled() { return enabled; }

/** Extra `capture` arguments for a capture of `exe` (may be null). */
function captureArgs(exe) {
  if (!enabled) return [];
  const args = ['--local-volume', String(DUCK_LEVEL)];
  const known = exe && records()[exe.toLowerCase()];
  if (typeof known === 'number') args.push('--restore-volume', String(known));
  return args;
}

/** The helper reported "LOCAL_DUCK <exe>|<level>": remember until it ends. */
function onDuckStarted(exe, restore) {
  const key = exe.toLowerCase();
  active.set(key, (active.get(key) || 0) + 1);
  const all = records();
  if (all[key] !== restore) updateConfig({ localDuck: { ...all, [key]: restore } });
}

/** That capture ended; the helper has restored the level by now. */
function onDuckEnded(exe) {
  const key = exe.toLowerCase();
  const n = (active.get(key) || 1) - 1;
  if (n > 0) { active.set(key, n); return; }
  active.delete(key);
  const all = records();
  if (key in all) { delete all[key]; updateConfig({ localDuck: all }); }
}

function setVolume(exe, level) {
  return new Promise(resolve => execFile(HELPER, ['session-volume', exe, String(level)],
    { windowsHide: true, timeout: 5000 }, err => resolve(!err)));
}

/** Put back any app a previous run left turned down (crash, hard kill). */
async function recoverAtStartup() {
  const all = records();
  const exes = Object.keys(all);
  if (!exes.length) return;
  for (const exe of exes) {
    if (await setVolume(exe, all[exe])) console.log(`[audio] Restored ${exe}'s volume on this PC (left turned down by an earlier run).`);
  }
  updateConfig({ localDuck: {} });
}

module.exports = { DUCK_LEVEL, setEnabled, isEnabled, captureArgs, onDuckStarted, onDuckEnded, recoverAtStartup };
