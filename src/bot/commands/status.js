'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { AudioPlayerStatus } = require('@discordjs/voice');
const { state } = require('../client');
const os = require('os');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show bot streaming status')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  async execute(interaction) {
    const inChannel = state.connection != null;
    const playerStatus = state.player?.state?.status ?? 'idle';

    const embed = new EmbedBuilder()
      .setTitle('Audio Bot Status')
      .setColor(inChannel ? 0x57f287 : 0xed4245)
      .addFields(
        {
          name: 'Voice channel',
          value: inChannel
            ? `Connected (${state.connection.joinConfig.channelId})`
            : 'Not connected',
          inline: true,
        },
        {
          name: 'Player',
          value: playerStatus === AudioPlayerStatus.Playing
            ? '▶ Streaming'
            : playerStatus === AudioPlayerStatus.Idle
            ? '⏸ Idle'
            : playerStatus,
          inline: true,
        },
        {
          name: 'Source',
          value: state.targetPid
            ? `${state.targetName ?? 'unknown'} (PID ${state.targetPid})`
            : 'None selected',
          inline: true,
        },
        {
          name: 'System',
          value: `CPU cores: ${os.cpus().length} | Mem free: ${Math.round(os.freemem() / 1024 / 1024)} MB`,
          inline: false,
        },
      )
      .setTimestamp();

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
