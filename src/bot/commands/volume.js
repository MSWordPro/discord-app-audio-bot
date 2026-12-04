'use strict';

const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { setVolume, getVolume } = require('../../audio/volume');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Show or set the stream volume')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption(opt =>
      opt.setName('percent')
        .setDescription('0–200 (100 = the app\'s own level)')
        .setMinValue(0)
        .setMaxValue(200)
        .setRequired(false)
    ),

  async execute(interaction) {
    const percent = interaction.options.getInteger('percent');
    if (percent == null) {
      return interaction.reply({ content: `Stream volume is **${getVolume()}%**.`, flags: MessageFlags.Ephemeral });
    }
    const v = setVolume(percent);
    return interaction.reply({ content: `Stream volume set to **${v}%**.`, flags: MessageFlags.Ephemeral });
  },
};
