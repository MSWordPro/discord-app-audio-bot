'use strict';

// Owns the Discord client's lifecycle so the web UI can start the bot after
// first-time setup and restart it after the token changes, without the
// process exiting. Everything else asks getClient() for the live client.

const { createClient, state } = require('./client');
const { registerEvents }      = require('./events');
const { session, chooseCandidate } = require('../core/session');
const { getToken, loadConfig, configExists } = require('../config/config');
const { deployCommands, commandsHash } = require('../config/discord-api');
const { listProcesses }       = require('../audio/capture');
const { follower }            = require('./follow');

let client = null;
let starting = null;

// phase: 'setup' (no usable config) | 'connecting' | 'online' | 'error'
const bot = { phase: 'setup', error: null, tag: null };

function getClient() {
  return bot.phase === 'online' ? client : null;
}

function getBotState() {
  return { ...bot };
}

async function start() {
  if (starting) return starting;
  starting = (async () => {
    bot.phase = 'connecting';
    bot.error = null;

    let token;
    try {
      token = getToken();
    } catch (err) {
      bot.phase = 'setup';
      bot.error = err.message;
      throw err;
    }

    const c = createClient();
    registerEvents(c);
    try {
      await c.login(token);
      // login() resolves before the gateway is ready; wait for it so guild
      // and channel caches are populated when the UI asks.
      if (!c.isReady()) await new Promise(r => c.once('clientReady', r));
    } catch (err) {
      try { c.destroy(); } catch (_) {}
      bot.phase = 'error';
      bot.error = err.code === 'TokenInvalid' || /token/i.test(err.message)
        ? 'Discord rejected the saved bot token. Enter a new one in Settings.'
        : `Could not log in: ${err.message}`;
      console.error('[bot]', bot.error);
      throw new Error(bot.error);
    }

    client = c;
    bot.phase = 'online';
    bot.tag = c.user.tag;
    follower().attach(c);
    resolveSavedSource().catch(() => {}).then(() => follower().sync());
    syncCommands(token).catch(err => console.warn('[bot] Could not update slash commands:', err.message));
    return c;
  })();

  try {
    return await starting;
  } finally {
    starting = null;
  }
}

async function stop() {
  follower().detach();
  await session.destroy();
  if (client) {
    try { client.destroy(); } catch (_) {}
  }
  client = null;
  bot.tag = null;
}

async function restart() {
  await stop();
  return start();
}

// Re-register slash commands when their definitions changed since the last
// registration (e.g. after an update added /volume), so nobody has to.
async function syncCommands(token) {
  const cfg = loadConfig();
  if (!cfg.applicationId || !cfg.guildId) return;
  if (cfg.commandsHash === commandsHash()) return;
  const n = await deployCommands(token, cfg.applicationId, cfg.guildId);
  console.log(`[bot] Slash commands updated (${n} registered).`);
}

// Resolve the saved process name to a live PID. Non-fatal: the user can
// always pick the source again.
async function resolveSavedSource() {
  if (!configExists()) return;
  const cfg = loadConfig();
  if (!cfg.targetProcessName || state.targetPid) return;

  state.targetName = cfg.targetProcessName;
  const procs   = await listProcesses();
  const name    = cfg.targetProcessName.toLowerCase();
  const matches = procs.filter(p => p.name.toLowerCase() === name);

  if (matches.length > 0) {
    // Several processes can share the name (Chrome has many). chooseCandidate
    // prefers the one playing audio, then the windowed one, and refuses to
    // guess among several anonymous background processes.
    const match = chooseCandidate(matches);
    if (match) {
      await session.setTarget(match.pid, match.title || match.name, { exe: match.name });
      console.log(`Auto-resolved source: ${state.targetName} (PID ${state.targetPid})`);
    } else {
      console.warn(`${matches.length} processes named "${cfg.targetProcessName}" are running — pick one in the app window or with /source.`);
    }
  } else {
    console.warn(`Saved source "${cfg.targetProcessName}" is not running. Open it, then pick it as the source.`);
  }
}

module.exports = { start, stop, restart, getClient, getBotState };
