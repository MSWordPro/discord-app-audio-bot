'use strict';

const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { state } = require('../client');
const { follower } = require('../follow');
const { updateConfig, loadConfig } = require('../../config/config');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('follow')
    .setDescription('Make the bot follow you into voice channels (or stop)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(opt =>
      opt.setName('mode')
        .setDescription('Follow you, or stop following')
        .addChoices({ name: 'me', value: 'me' }, { name: 'off', value: 'off' })
        .setRequired(false)
    ),

  async execute(interaction) {
    const mode = interaction.options.getString('mode') ?? 'me';
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    if (mode === 'off') {
      const was = loadConfig().followUserId;
      updateConfig({ followUserId: null });
      return reply(was ? 'Stopped following. The bot stays where it is.' : 'The bot wasn’t following anyone.');
    }

    updateConfig({ followUserId: interaction.user.id });
    const inVoice = interaction.member?.voice?.channel;
    if (!inVoice) return reply('Following you. The bot will go live in whichever voice channel you join.');
    if (!state.targetPid) return reply('Following you, but no app is picked to stream yet. Use `/source` first.');

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await follower().sync({ move: true });
    const here = state.connection?.joinConfig?.channelId === inVoice.id;
    return interaction.editReply(here
      ? `Following you. Live in **${inVoice.name}**; the bot moves when you do.`
      : `Following you, but the bot couldn't join **${inVoice.name}** (check the Activity log in the app window).`);
  },
};
