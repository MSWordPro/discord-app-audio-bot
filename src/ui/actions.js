'use strict';

const { joinVoiceChannel, VoiceConnectionStatus } = require('@discordjs/voice');
const { state } = require('../bot/client');
const { CaptureSession } = require('../audio/capture');
const { waitForReady, attachCaptureToConnection } = require('../audio/pipeline');
const { loadConfig } = require('../config/config');

// Holds the Discord.js Client instance, set by startUiServer()
let botClient = null;
function setBotClient(c) { botClient = c; }

async function joinChannel() {
  if (!state.targetPid)
    throw new Error('No audio source selected. Use "Select Source" first.');

  const cfg = loadConfig();
  if (!botClient) throw new Error('Bot client not ready.');

  const guild = botClient.guilds.cache.get(cfg.guildId)
    ?? await botClient.guilds.fetch(cfg.guildId);
  if (!guild) throw new Error('Guild not found.');

  const channelId = cfg.defaultVoiceChannelId;
  const channel = guild.channels.cache.get(channelId)
    ?? await guild.channels.fetch(channelId);
  if (!channel) throw new Error('Default voice channel not found. Re-run setup.');

  if (state.connection) {
    state.capture?.stop();
    state.connection.destroy();
    state.connection = null;
    state.player     = null;
    state.capture    = null;
  }

  const session = new CaptureSession();
  session.on('status', msg => console.log('[capture]', msg));
  session.on('error', err => {
    if (state.capture !== session) return;
    console.error('[capture]', err.message);
    session.stop();
    if (state.connection) {
      state.connection.destroy();
      state.connection = null;
    }
  });

  let pcmStream;
  try {
    pcmStream = session.start(state.targetPid);
  } catch (err) {
    state.targetPid  = null;
    state.targetName = null;
    throw err;
  }

  const connection = joinVoiceChannel({
    channelId:      channel.id,
    guildId:        guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf:       false,
    selfMute:       false,
  });

  try {
    await waitForReady(connection);
  } catch (err) {
    session.stop();
    throw err;
  }

  const player = attachCaptureToConnection(connection, pcmStream);
  state.connection = connection;
  state.player     = player;
  state.capture    = session;

  connection.on('stateChange', (_, next) => {
    if (
      next.status === VoiceConnectionStatus.Disconnected &&
      next.reason === 'websocket_close'
    ) {
      console.log('[voice] Hard disconnect — cleaning up');
      session.stop();
      state.connection = null;
      state.player     = null;
      state.capture    = null;
    }
  });

  return `Streaming ${state.targetName ?? `PID ${state.targetPid}`} in #${channel.name}`;
}

function leaveChannel() {
  if (!state.connection) throw new Error('Not connected to any channel.');
  state.capture?.stop();
  state.connection.destroy();
  state.connection = null;
  state.player     = null;
  state.capture    = null;
  return 'Disconnected from voice channel.';
}

async function setSource(pid, name, title) {
  state.targetPid  = pid;
  state.targetName = title || name;

  if (!state.connection) {
    console.log(`[ui] Source set to ${state.targetName} (PID ${pid}) — not yet streaming`);
    return `Source set to ${state.targetName}. Click Join to start streaming.`;
  }

  // Hot-swap while streaming — mirrors source.js logic
  console.log(`[ui] Hot-swapping source to ${state.targetName} (PID ${pid})`);

  state.player?.stop();

  if (state.capture) {
    const old = state.capture;
    old.stop();
    await new Promise(resolve => old.once('close', resolve));
  }

  await new Promise(r => setTimeout(r, 100));

  const newSession = new CaptureSession();
  newSession.on('status', msg => console.log('[capture swap]', msg));

  let newStream;
  try {
    newStream = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        newSession.stop();
        reject(new Error('Capture start timed out after 5 s'));
      }, 5000);

      let settled = false;
      const settle = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };

      newSession.on('status', msg => {
        if (msg.includes('Capture started')) settle(resolve, newSession.stream);
      });
      newSession.once('error', err => settle(reject, err));
      newSession.start(pid);
    });
  } catch (err) {
    console.error('[ui] Hot-swap failed:', err.message);
    throw err;
  }

  newSession.on('error', err => console.error('[capture swap]', err.message));

  const newPlayer = attachCaptureToConnection(state.connection, newStream);
  state.capture = newSession;
  state.player  = newPlayer;

  console.log(`[ui] Hot-swap complete: ${state.targetName}`);
  return `Source hot-swapped to ${state.targetName}.`;
}

module.exports = { setBotClient, joinChannel, leaveChannel, setSource };
