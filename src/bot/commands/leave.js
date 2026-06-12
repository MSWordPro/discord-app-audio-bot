'use strict';

const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { session } = require('../../core/session');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Stop streaming and leave the voice channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      await session.leave();
    } catch (err) {
      return interaction.editReply(err.message);
    }

    await interaction.editReply('Left the voice channel and stopped capture.');
  },
};
