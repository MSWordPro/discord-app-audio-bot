'use strict';

// Thin adapters between the web UI and the AudioSessionService.
// All lifecycle logic lives in src/core/session.js.

const { state } = require('../bot/client');
const { session } = require('../core/session');
const { loadConfig } = require('../config/config');

// Holds the Discord.js Client instance, set by startUiServer()
let botClient = null;
function setBotClient(c) { botClient = c; }

async function joinChannel() {
  const cfg = loadConfig();
  if (!botClient) throw new Error('Bot client not ready.');

  const guild = botClient.guilds.cache.get(cfg.guildId)
    ?? await botClient.guilds.fetch(cfg.guildId);
  if (!guild) throw new Error('Guild not found.');

  const channelId = cfg.defaultVoiceChannelId;
  const channel = guild.channels.cache.get(channelId)
    ?? await guild.channels.fetch(channelId);
  if (!channel) throw new Error('Default voice channel not found. Re-run setup.');

  await session.join(channel);

  return `Streaming ${state.targetName ?? `PID ${state.targetPid}`} in #${channel.name}`;
}

async function leaveChannel() {
  await session.leave();
  return 'Disconnected from voice channel.';
}

async function setSource(pid, name, title) {
  const displayName = title || name;
  const { swapped } = await session.setTarget(pid, displayName);
  return swapped
    ? `Source hot-swapped to ${displayName}.`
    : `Source set to ${displayName}. Click Join to start streaming.`;
}

module.exports = { setBotClient, joinChannel, leaveChannel, setSource };
