'use strict';

// App preferences that aren't Discord setup: loudness, mute hotkey,
// minimise-to-tray and the "Listening to …" status. Stored in config.json,
// applied live (no restart needed).

const volume = require('../audio/volume');
const tray = require('./tray');
const presence = require('../bot/presence');
const { parseHotkey, DEFAULT_HOTKEY } = require('./hotkey');
const localQuiet = require('../audio/local-quiet');
const { state } = require('../bot/client');
const { follower } = require('../bot/follow');
const { configExists, loadConfig, updateConfig } = require('../config/config');

// Must equal <title> in public/index.html: the tray helper finds the app
// window by this exact title (to hide it on minimise and restore it).
const WINDOW_TITLE = 'App Audio Bot';

let hotkeyOk = null;     // true registered · false refused (combo taken) · null none
let presenceDeps = null;

function cfg() {
  try { return configExists() ? loadConfig() : {}; } catch { return {}; }
}

function current() {
  const c = cfg();
  return {
    ...volume.getAudioOptions(),
    hotkey: typeof c.hotkey === 'string' ? c.hotkey : DEFAULT_HOTKEY,
    minimizeToTray: c.minimizeToTray !== false,
    nowPlaying: c.nowPlaying !== false,
    quietLocally: c.quietLocally !== false,
    autoLeave: c.autoLeave !== false,
    followUserId: typeof c.followUserId === 'string' && c.followUserId ? c.followUserId : null,
  };
}

function getPrefs() {
  const p = current();
  return { ...p, hotkeyOk, followName: p.followUserId ? follower().nameOf(p.followUserId) : null,
           bitrate: volume.getBitrate(), bitrates: volume.BITRATES };
}

async function applyHotkey(text) {
  let hk = null;
  try { hk = parseHotkey(text); } catch (_) { hk = null; }
  hotkeyOk = hk ? await tray.setHotkey(hk) : null;
  if (hk && !hotkeyOk) console.warn(`[ui] Couldn't register ${hk.text} — another app may already use it.`);
  return hotkeyOk;
}

/** Apply everything from config. Call once the tray is running. */
async function initPrefs(deps) {
  presenceDeps = deps;
  const p = current();
  tray.configureWindow({ title: WINDOW_TITLE, minimizeToTray: p.minimizeToTray });
  presence.setNowPlaying(p.nowPlaying);
  localQuiet.setEnabled(p.quietLocally);
  presence.startPresence(deps);
  await applyHotkey(p.hotkey);
}

/** Validates and applies a partial update. Returns the new prefs. */
async function savePrefs(body = {}) {
  const patch = {};
  const audio = {};
  for (const k of ['limiter', 'autoLevel', 'minimizeToTray', 'nowPlaying', 'quietLocally', 'autoLeave']) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'boolean') throw new Error(`${k} must be true or false.`);
    if (k === 'limiter' || k === 'autoLevel') audio[k] = body[k]; else patch[k] = body[k];
  }
  if (body.hotkey !== undefined) {
    const hk = parseHotkey(body.hotkey); // throws a readable message
    patch.hotkey = hk ? hk.text : '';
  }

  if (body.followUserId !== undefined) {
    const id = body.followUserId == null ? '' : String(body.followUserId).trim();
    if (id && !/^\d{15,22}$/.test(id)) throw new Error('That is not a Discord user ID.');
    patch.followUserId = id || null;
  }

  if (body.bitrate !== undefined) volume.setBitrate(body.bitrate); // throws on a bad value

  if (Object.keys(audio).length) volume.setAudioOptions(audio);
  if (Object.keys(patch).length) updateConfig(patch);

  if (patch.minimizeToTray !== undefined)
    tray.configureWindow({ title: WINDOW_TITLE, minimizeToTray: patch.minimizeToTray });
  if (patch.followUserId) await follower().sync({ move: true }).catch(() => {});
  if (patch.nowPlaying !== undefined) presence.setNowPlaying(patch.nowPlaying, presenceDeps);
  if (patch.quietLocally !== undefined && patch.quietLocally !== localQuiet.isEnabled()) {
    localQuiet.setEnabled(patch.quietLocally);
    // Takes effect on a fresh capture: restart it now if one is running.
    const { session } = require('../core/session');
    if (state.targetPid && state.capture)
      await session.setTarget(state.targetPid, state.targetName, { exe: state.targetExe }).catch(() => {});
  }
  if (patch.hotkey !== undefined) {
    const ok = await applyHotkey(patch.hotkey);
    if (patch.hotkey && !ok) throw new Error(`Saved, but Windows refused ${patch.hotkey} — another app is using it. Try a different combination.`);
  }
  return getPrefs();
}

module.exports = { WINDOW_TITLE, getPrefs, savePrefs, initPrefs };
