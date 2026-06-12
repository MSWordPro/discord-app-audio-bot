'use strict';

const { SlashCommandBuilder, ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { state } = require('../client');
const { session } = require('../../core/session');
const { loadConfig } = require('../../config/config');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join a voice channel and start streaming audio')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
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

    try {
      await session.join(channel, {
        notify: err => interaction.followUp({
          content: `Audio capture error: ${err.message} — stopped streaming and left the channel.`,
          flags: MessageFlags.Ephemeral,
        }).catch(() => {}),
      });
    } catch (err) {
      return interaction.editReply(`Could not start streaming: ${err.message}`);
    }

    await interaction.editReply(
      `Now streaming **${state.targetName ?? `PID ${state.targetPid}`}** in **${channel.name}**.`
    );
  },
};
