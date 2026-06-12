'use strict';

const { SlashCommandBuilder, ChannelType, MessageFlags } = require('discord.js');
const { joinVoiceChannel, VoiceConnectionStatus } = require('@discordjs/voice');
const { state } = require('../client');
const { CaptureSession } = require('../../audio/capture');
const { waitForReady, attachCaptureToConnection } = require('../../audio/pipeline');
const { loadConfig } = require('../../config/config');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join a voice channel and start streaming audio')
    .addChannelOption(opt =>
      opt.setName('channel')
        .setDescription('Voice channel to join (defaults to config channel)')
        .addChannelTypes(ChannelType.GuildVoice)
        .setRequired(false)
    ),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let channel = interaction.options.getChannel('channel');

    // If no channel argument, follow the caller into their current voice channel
    if (!channel) {
      channel = interaction.member.voice?.channel ?? null;
    }

    // Fall back to the config default if caller isn't in a voice channel
    if (!channel) {
      try {
        const cfg = loadConfig();
        channel = await interaction.guild.channels.fetch(cfg.defaultVoiceChannelId);
      } catch {
        return interaction.editReply(
          'You are not in a voice channel and no default channel is set in config. ' +
          'Join a voice channel first, or use `/join channel:#my-channel`.'
        );
      }
    }

    if (!channel || channel.type !== ChannelType.GuildVoice)
      return interaction.editReply('That is not a voice channel.');

    const perms = channel.permissionsFor(interaction.guild.members.me);
    if (!perms?.has('Connect') || !perms?.has('Speak'))
      return interaction.editReply(
        'I am missing **Connect** or **Speak** permissions in that channel.'
      );

    if (!state.targetPid)
      return interaction.editReply(
        'No audio source selected. Use `/source <app>` first.'
      );

    // Disconnect any existing session
    if (state.connection) {
      state.capture?.stop();
      state.connection.destroy();
      state.connection = null;
      state.player = null;
      state.capture = null;
    }

    const session = new CaptureSession();
    let pcmStream;

    session.on('error', err => {
      if (state.capture !== session) return;
      console.error('[capture]', err.message);
      try {
        interaction.followUp({
          content: `Audio capture error: ${err.message}`,
          flags: MessageFlags.Ephemeral
        });
      } catch (_) {}
      session.stop();
      if (state.connection) {
        state.connection.destroy();
        state.connection = null;
      }
    });

    session.on('status', msg => console.log('[capture]', msg));

    try {
      pcmStream = session.start(state.targetPid);
    } catch (err) {
      state.targetPid = null;
      state.targetName = null;
      return interaction.editReply(`Failed to start capture: ${err.message}`);
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    try {
      await waitForReady(connection);
    } catch (err) {
      session.stop();
      return interaction.editReply(err.message);
    }

    const player = attachCaptureToConnection(connection, pcmStream);

    state.connection = connection;
    state.player = player;
    state.capture = session;

    // FIXED: Only wipe state on *real* disconnects
    connection.on('stateChange', (oldState, newState) => {
      if (
        newState.status === VoiceConnectionStatus.Disconnected &&
        newState.reason === 'websocket_close'
      ) {
        console.log('[voice] Hard disconnect — cleaning up');
        session.stop();
        state.connection = null;
        state.player = null;
        state.capture = null;
      }
    });

    await interaction.editReply(
      `Now streaming **${state.targetName ?? `PID ${state.targetPid}`}** in **${channel.name}**.`
    );
  },
};
