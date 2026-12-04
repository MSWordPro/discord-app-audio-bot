'use strict';

// "Listening to …" on the bot's Discord profile while it streams. The text
// follows the source's window title (a browser tab or Spotify shows the
// current song there), checked every 10 s through the helper's cheap
// `window-title` command. Discord rate-limits presence updates (about 5 per
// 20 s), so it only sends when the text actually changes.

const { execFile } = require('child_process');
const { ActivityType } = require('discord.js');
const { HELPER } = require('../paths');
const { state } = require('./client');

const POLL_MS = 10_000;

let enabled = true;
let timer = null;
let lastText = null;
let lastClient = null;

// "Song | YouTube Music - Google Chrome" → "Song | YouTube Music"
const BROWSER_SUFFIX = /\s+[-–—]\s+(Google Chrome|Microsoft\u200b? Edge|Mozilla Firefox|Firefox|Brave|Opera|Vivaldi|Arc)$/i;

function cleanTitle(title) {
  return String(title ?? '').replace(BROWSER_SUFFIX, '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function windowTitle(pid) {
  return new Promise(resolve => {
    execFile(HELPER, ['window-title', String(pid)], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err) return resolve('');
      try { resolve(JSON.parse(stdout).title || ''); } catch { resolve(''); }
    });
  });
}

async function tick(getClient, getSessionStatus) {
  const client = getClient();
  if (!client?.isReady?.()) { lastText = null; lastClient = null; return; }
  if (client !== lastClient) { lastClient = client; lastText = null; }

  let text = '';
  if (enabled && getSessionStatus() === 'streaming' && state.targetPid) {
    text = cleanTitle(await windowTitle(state.targetPid)) || cleanTitle(state.targetName) || state.targetExe || '';
  }
  if (text === lastText) return;
  lastText = text;
  try {
    client.user.setPresence(text
      ? { activities: [{ name: text, type: ActivityType.Listening }], status: 'online' }
      : { activities: [], status: 'online' });
  } catch (_) { /* gateway reconnecting — next tick retries */ lastText = null; }
}

function startPresence({ getClient, getSessionStatus }) {
  if (timer) return;
  const run = () => tick(getClient, getSessionStatus).catch(() => {});
  timer = setInterval(run, POLL_MS);
  timer.unref();
  run();
}

/** Turn the status on/off; takes effect on the next check (forced now). */
function setNowPlaying(on, deps) {
  enabled = !!on;
  lastText = null;
  if (deps) tick(deps.getClient, deps.getSessionStatus).catch(() => {});
}

module.exports = { startPresence, setNowPlaying, cleanTitle };
