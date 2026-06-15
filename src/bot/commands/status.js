'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { AudioPlayerStatus } = require('@discordjs/voice');
const { state } = require('../client');
const { session } = require('../../core/session');
const os = require('os');

// Format a millisecond duration as m:ss (or h:mm:ss for long streams).
function formatUptime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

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

    // Live stream health (only meaningful while streaming).
    const health = session.getHealth();
    if (health) {
      embed.addFields({
        name: 'Stream health',
        value:
          `Uptime: **${formatUptime(health.uptimeMs)}** | ` +
          `Buffer: **${health.bufferedMs} ms** | ` +
          `Dropped: **${health.droppedMs} ms**`,
        inline: false,
      });
    }

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
