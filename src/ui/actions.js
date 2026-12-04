'use strict';

// Thin adapters between the web UI and the rest of the bot.
// Streaming lifecycle lives in src/core/session.js; the Discord client's
// lifecycle in src/bot/runtime.js. Nothing here keeps its own copy of state.

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { state }   = require('../bot/client');
const { session } = require('../core/session');
const runtime     = require('../bot/runtime');
const { mixer, readSentKbps } = require('../audio/pipeline');
const volume = require('../audio/volume');
const {
  configExists, loadConfig, updateConfig, saveToken, getToken, hasUsableToken,
} = require('../config/config');
const { fetchAppInfo, fetchVoiceChannels, deployCommands, inviteUrl } = require('../config/discord-api');
const { listProcesses, pickWindow } = require('../audio/capture');
const { rememberPaths } = require('./icons');
const { follower } = require('../bot/follow');

const SNOWFLAKE = /^\d{15,22}$/;

function cfgOrEmpty() {
  try { return configExists() ? loadConfig() : {}; } catch { return {}; }
}

// ── Status ───────────────────────────────────────────────────────────────────

function describeChannel(ch) {
  if (!ch) return null;
  return {
    id:        ch.id,
    name:      ch.name,
    guildId:   ch.guild.id,
    guildName: ch.guild.name,
    members:   [...ch.members.values()]
      .filter(m => m.id !== ch.client.user.id)
      .map(m => m.displayName),
  };
}

function getStatus() {
  const client = runtime.getClient();
  const cfg    = cfgOrEmpty();

  let channel = null;
  let defaultChannel = null;
  if (client) {
    const joinedId = state.connection?.joinConfig?.channelId;
    if (joinedId) channel = describeChannel(client.channels.cache.get(joinedId));
    if (cfg.defaultVoiceChannelId)
      defaultChannel = describeChannel(client.channels.cache.get(cfg.defaultVoiceChannelId));
  }

  return {
    bot:       runtime.getBotState(),
    session:   session.status,           // idle | starting | streaming | swapping | connected | stopping
    source:    state.targetPid || state.targetName
      ? { pid: state.targetPid ?? null, name: state.targetName ?? null, exe: cfg.targetProcessName ?? null }
      : null,
    channel,
    defaultChannel,
    health:    session.getHealth() && { ...session.getHealth(), sentKbps: readSentKbps() },
    waiting:   session.getWaiting(),
    silentMs:  state.player && mixer.lastAudioAt ? Date.now() - mixer.lastAudioAt : null,
    volume:    volume.getVolume(),
    muted:     volume.isMuted(),
    audio:     volume.getAudioOptions(),
  };
}

// ── Guilds + voice channels (live client) ───────────────────────────────────

function listVoiceChannels() {
  const client = runtime.getClient();
  if (!client) throw new Error('The bot is not online yet.');
  const cfg = cfgOrEmpty();

  return [...client.guilds.cache.values()]
    .sort((a, b) => (a.id === cfg.guildId ? -1 : b.id === cfg.guildId ? 1 : a.name.localeCompare(b.name)))
    .map(guild => ({
      id:   guild.id,
      name: guild.name,
      icon: guild.iconURL({ size: 64 }),
      channels: [...guild.channels.cache.values()]
        .filter(c => c.type === ChannelType.GuildVoice)
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map(c => {
          const perms = c.permissionsFor(guild.members.me);
          return {
            ...describeChannel(c),
            canJoin: !!perms?.has(PermissionFlagsBits.Connect) && !!perms?.has(PermissionFlagsBits.Speak),
            isDefault: c.id === cfg.defaultVoiceChannelId,
          };
        }),
    }));
}

// ── Streaming ────────────────────────────────────────────────────────────────

async function joinChannel(channelId) {
  const client = runtime.getClient();
  if (!client) throw new Error('The bot is not online yet.');

  const id = channelId || cfgOrEmpty().defaultVoiceChannelId;
  if (!id || !SNOWFLAKE.test(String(id))) throw new Error('Pick a voice channel first.');

  const channel = client.channels.cache.get(id) ?? await client.channels.fetch(id).catch(() => null);
  if (!channel || channel.type !== ChannelType.GuildVoice)
    throw new Error('That voice channel no longer exists. Pick another one.');

  const perms = channel.permissionsFor(channel.guild.members.me);
  if (!perms?.has(PermissionFlagsBits.Connect) || !perms?.has(PermissionFlagsBits.Speak))
    throw new Error(`The bot needs Connect and Speak permission in #${channel.name}.`);

  if (!state.targetPid) throw new Error('Pick an app to stream first.');

  await session.join(channel);
  return `Live in #${channel.name}.`;
}

async function leaveChannel() {
  await session.leave();
  return 'Stopped streaming and left the channel.';
}

async function setSource(pid, name, title) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid process.');
  const displayName = title || name;
  const { swapped } = await session.setTarget(pid, displayName, { exe: name || null });
  if (name) updateConfig({ targetProcessName: name }); // remembered for next launch
  if (!swapped) follower().sync().catch(() => {});      // follow-me: go to them now
  return swapped ? `Now streaming ${displayName}.` : `Source set to ${displayName}.`;
}

async function processes() {
  const list = await listProcesses();
  rememberPaths(list);
  // Exe paths stay server-side (icons.js maps names → paths).
  return list.map(p => ({ pid: p.pid, name: p.name, title: p.title || '', audio: !!p.audio }));
}

// The helper waits for the next left-click anywhere and reports that window.
let picking = null;
async function pickByClick() {
  if (picking) return picking;
  picking = pickWindow(20000).finally(() => { picking = null; });
  return picking;
}

// ── Volume (shared with /volume) ─────────────────────────────────────────────
const { setVolume, initVolumeFromConfig, setMuted } = volume;

// ── Setup + settings ─────────────────────────────────────────────────────────
// The token entered during setup stays server-side between steps; the
// browser never receives a token back.

let pendingToken = null;

async function checkToken(token) {
  const t = String(token ?? '').trim();
  if (t.length < 50) throw new Error('That does not look like a bot token — it should be about 70 characters.');
  const info = await fetchAppInfo(t);
  pendingToken = t;
  return info;
}

function tokenForLookup() {
  if (pendingToken) return pendingToken;
  return getToken();
}

async function setupChannels(guildId) {
  if (!SNOWFLAKE.test(String(guildId))) throw new Error('Invalid server.');
  return fetchVoiceChannels(tokenForLookup(), guildId);
}

async function refreshGuilds() {
  return fetchAppInfo(tokenForLookup());
}

/**
 * Save setup or settings. Fields are optional except where noted:
 *   token      (required at first setup) — validated, DPAPI-encrypted
 *   guildId, channelId
 *   ownerIds   array of user IDs or empty
 * Restarts the bot when the token changed or it was not running.
 */
async function saveSettings({ guildId, channelId, ownerIds } = {}) {
  const cfg = cfgOrEmpty();
  const tokenChanged = pendingToken != null;

  if (!tokenChanged && !hasUsableToken()) throw new Error('Enter your bot token first.');

  const token = tokenForLookup();
  const info  = await fetchAppInfo(token);

  const patch = { applicationId: info.appId };
  if (guildId !== undefined) {
    if (!info.guilds.some(g => g.id === guildId)) throw new Error('The bot is not in that server yet.');
    patch.guildId = guildId;
  }
  if (channelId !== undefined) {
    const gid = patch.guildId ?? cfg.guildId;
    const channels = await fetchVoiceChannels(token, gid);
    if (!channels.some(c => c.id === channelId)) throw new Error('That voice channel is not in the chosen server.');
    patch.defaultVoiceChannelId = channelId;
  }
  if (ownerIds !== undefined) {
    const ids = (Array.isArray(ownerIds) ? ownerIds : [])
      .map(s => String(s).trim()).filter(Boolean);
    const bad = ids.find(id => !SNOWFLAKE.test(id));
    if (bad) throw new Error(`"${bad}" is not a Discord user ID (right-click a user → Copy User ID).`);
    patch.ownerIds = ids;
  }

  if (tokenChanged) saveToken(token);
  const saved = updateConfig(patch);
  pendingToken = null;

  const notes = [];
  const guildChanged = patch.guildId && patch.guildId !== cfg.guildId;
  if (tokenChanged || guildChanged || !cfg.applicationId) {
    try {
      const n = await deployCommands(token, saved.applicationId, saved.guildId);
      notes.push(`${n} slash commands registered.`);
    } catch (err) {
      notes.push(`Slash commands not registered: ${err.message}`);
    }
  }

  const ownersChanged = patch.ownerIds &&
    JSON.stringify(patch.ownerIds) !== JSON.stringify(cfg.ownerIds ?? []);
  const phase = runtime.getBotState().phase;
  if (tokenChanged || ownersChanged || phase !== 'online') {
    runtime.restart().catch(() => {}); // progress shows up in status
    notes.push(tokenChanged || phase !== 'online' ? 'Starting the bot…' : 'Restarting the bot…');
  }

  return { ok: true, message: ['Saved.', ...notes].join(' ') };
}

function getSettings() {
  const cfg = cfgOrEmpty();
  return {
    hasToken:  hasUsableToken(),
    appId:     cfg.applicationId ?? null,
    inviteUrl: cfg.applicationId ? inviteUrl(cfg.applicationId) : null,
    guildId:   cfg.guildId ?? null,
    channelId: cfg.defaultVoiceChannelId ?? null,
    ownerIds:  cfg.ownerIds ?? [],
  };
}

async function redeployCommands() {
  const cfg = cfgOrEmpty();
  if (!cfg.applicationId || !cfg.guildId) throw new Error('Finish setup first.');
  const n = await deployCommands(getToken(), cfg.applicationId, cfg.guildId);
  return `${n} slash commands registered.`;
}

function cancelPendingToken() { pendingToken = null; }

module.exports = {
  getStatus, listVoiceChannels, joinChannel, leaveChannel, setSource, processes,
  pickByClick, setVolume, setMuted, initVolumeFromConfig, checkToken, setupChannels,
  refreshGuilds, saveSettings, getSettings, redeployCommands, cancelPendingToken,
};
