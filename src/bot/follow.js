'use strict';

// Follow-me and leave-when-empty.
//
// Follow: when the chosen person (config.followUserId, set with /follow or in
// Settings) joins or moves to a voice channel, the bot goes live there. When
// they leave voice, the bot leaves too, after a grace period so a quick
// reconnect doesn't drop the stream. It only reacts to the person's moves: a
// manual Stop is respected until they change channel again.
//
// Leave when empty (config.autoLeave, default on): when the last listener
// leaves the bot's channel, the bot leaves after EMPTY_LEAVE_MS unless someone
// comes back. Joining an empty channel on purpose doesn't trigger it.

const { PermissionFlagsBits } = require('discord.js');

const FOLLOW_GRACE_MS = 15_000;
const EMPTY_LEAVE_MS  = 60_000;

/**
 * What to do when the followed person's voice channel changes.
 * Returns 'join' | 'no-source' | 'leave-soon' | null.
 */
function followAction({ from, to, botChannel, hasSource }) {
  if (to === from) return null;                 // mute, deafen, stream toggle…
  if (to) {
    if (to === botChannel) return null;         // already there
    return hasSource ? 'join' : 'no-source';
  }
  return botChannel && botChannel === from ? 'leave-soon' : null;
}

/** People (not bots) in a voice channel. */
function listeners(channel) {
  if (!channel?.members) return 0;
  let n = 0;
  for (const m of channel.members.values()) if (!m.user?.bot) n++;
  return n;
}

function createFollower({
  session, state, getConfig,
  graceMs = FOLLOW_GRACE_MS, emptyMs = EMPTY_LEAVE_MS,
  timers = { setTimeout, clearTimeout },
  log = console,
}) {
  let client = null;
  let leaveTimer = null;   // followed person left voice
  let emptyTimer = null;   // the bot's channel emptied
  let warnedNoSource = false;

  const cfg = () => { try { return getConfig() || {}; } catch { return {}; } };
  const botChannelId = () => state.connection?.joinConfig?.channelId ?? null;
  const clear = t => { if (t) timers.clearTimeout(t); return null; };

  /** The followed person's current voice channel (any server the bot shares), or null. */
  function targetChannel(userId) {
    if (!client || !userId) return null;
    for (const guild of client.guilds.cache.values()) {
      const vs = guild.voiceStates.cache.get(userId);
      if (vs?.channelId) return vs.channel ?? client.channels.cache.get(vs.channelId) ?? null;
    }
    return null;
  }

  function join(channel) {
    const me = channel.guild?.members?.me;
    const perms = me && channel.permissionsFor?.(me);
    if (perms && (!perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak))) {
      log.warn(`[follow] Can't follow into #${channel.name}: the bot needs Connect and Speak there.`);
      return Promise.resolve(false);
    }
    leaveTimer = clear(leaveTimer);
    emptyTimer = clear(emptyTimer);
    return session.join(channel).then(
      () => { log.log(`[follow] Followed into #${channel.name}.`); return true; },
      err => { log.warn(`[follow] Couldn't join #${channel.name}: ${err.message}`); return false; });
  }

  function onTargetMoved(from, to, channel) {
    if (to) leaveTimer = clear(leaveTimer);
    const action = followAction({ from, to, botChannel: botChannelId(), hasSource: !!state.targetPid });
    if (action === 'join') { warnedNoSource = false; return join(channel); }
    if (action === 'no-source') {
      if (!warnedNoSource) log.warn('[follow] Pick an app to stream first; then the bot can follow you.');
      warnedNoSource = true;
    }
    if (action === 'leave-soon') {
      leaveTimer = clear(leaveTimer);
      leaveTimer = timers.setTimeout(() => {
        leaveTimer = null;
        const c = cfg();
        if (!c.followUserId || targetChannel(c.followUserId) || botChannelId() !== from) return;
        log.log('[follow] The person the bot follows left voice, so the bot left too.');
        session.leave().catch(() => {});
      }, graceMs);
    }
    return Promise.resolve(false);
  }

  function onListenerLeft(channelId) {
    if (cfg().autoLeave === false || emptyTimer) return;
    const channel = client?.channels.cache.get(channelId);
    if (listeners(channel) > 0) return;
    emptyTimer = timers.setTimeout(() => {
      emptyTimer = null;
      if (botChannelId() !== channelId || cfg().autoLeave === false) return;
      if (listeners(client?.channels.cache.get(channelId)) > 0) return;
      log.log('[follow] Everyone left the voice channel, so the bot left too.');
      session.leave().catch(() => {});
    }, emptyMs);
  }

  function onVoiceStateUpdate(oldState, newState) {
    const id = newState.id ?? oldState.id;
    const from = oldState.channelId ?? null;
    const to = newState.channelId ?? null;
    if (from === to) return;
    if (client && id === client.user?.id) {           // the bot itself moved or left
      emptyTimer = clear(emptyTimer);
      return;
    }
    const bot = botChannelId();
    if (bot && to === bot) emptyTimer = clear(emptyTimer);         // someone came (back)
    const c = cfg();
    if (c.followUserId && id === c.followUserId) onTargetMoved(from, to, newState.channel);
    if (bot && from === bot && botChannelId() === bot) onListenerLeft(bot);
  }

  return {
    attach(c) {
      if (client === c) return;
      this.detach();
      client = c;
      client.on('voiceStateUpdate', onVoiceStateUpdate);
    },
    detach() {
      if (client) client.off('voiceStateUpdate', onVoiceStateUpdate);
      client = null;
      leaveTimer = clear(leaveTimer);
      emptyTimer = clear(emptyTimer);
    },
    /**
     * Go to the followed person now if they're in voice. By default only when
     * the bot is idle (startup, picking a source); `move: true` (an explicit
     * /follow or choosing someone in Settings) also moves it from another channel.
     */
    sync({ move = false } = {}) {
      const c = cfg();
      if (!client || !c.followUserId || !state.targetPid) return Promise.resolve(false);
      const ch = targetChannel(c.followUserId);
      if (!ch || botChannelId() === ch.id) return Promise.resolve(false);
      if (!move && (botChannelId() || session.status !== 'idle')) return Promise.resolve(false);
      return join(ch);
    },
    /** Display name for a user ID, when the bot can see it. */
    nameOf(userId) {
      if (!client || !userId) return null;
      for (const guild of client.guilds.cache.values()) {
        const m = guild.members.cache.get(userId);
        if (m) return m.displayName;
      }
      const u = client.users.cache.get(userId);
      return u ? (u.globalName || u.username) : null;
    },
    /** Everyone (not bots) in a voice channel the bot can see, for the Settings picker. */
    peopleInVoice() {
      if (!client) return [];
      const out = [];
      for (const guild of client.guilds.cache.values()) {
        for (const vs of guild.voiceStates.cache.values()) {
          const m = vs.member;
          if (!vs.channelId || !m || m.user?.bot) continue;
          out.push({ id: m.id, name: m.displayName, where: `#${vs.channel?.name ?? 'voice'} · ${guild.name}` });
        }
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    _onVoiceStateUpdate: onVoiceStateUpdate, // for tests
  };
}

// The app's single follower, wired to the real session and config.
let shared = null;
function follower() {
  if (!shared) {
    const { session } = require('../core/session');
    const { state } = require('./client');
    const { configExists, loadConfig } = require('../config/config');
    shared = createFollower({ session, state, getConfig: () => (configExists() ? loadConfig() : {}) });
  }
  return shared;
}

module.exports = { follower, createFollower, followAction, listeners, FOLLOW_GRACE_MS, EMPTY_LEAVE_MS };
