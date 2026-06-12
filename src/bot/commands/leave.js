'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { state } = require('../client');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Stop streaming and leave the voice channel'),

  async execute(interaction) {
    if (!state.connection) {
      return interaction.reply({ content: 'I am not in a voice channel.', flags: MessageFlags.Ephemeral });
    }

    state.capture?.stop();
    state.connection.destroy();

    state.connection = null;
    state.player     = null;
    state.capture    = null;

    await interaction.reply({ content: 'Left the voice channel and stopped capture.', flags: MessageFlags.Ephemeral });
  },
};
