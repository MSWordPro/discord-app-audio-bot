'use strict';

const fs      = require('fs');
const cmdsDir = require('path').join(__dirname, 'commands');
const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { loadConfig } = require('../config/config');

// This bot streams audio from arbitrary applications on the host machine, so
// command access is locked down in two layers:
//   1. Every command declares setDefaultMemberPermissions(Administrator), so
//      Discord hides them from regular members by default.
//   2. This runtime check (Discord-side defaults can be loosened per-server
//      under Server Settings → Integrations): if `ownerIds` is set in
//      config.json, ONLY those user IDs may run commands; otherwise any
//      member with the Administrator permission may.
function isAuthorized(interaction, ownerIds) {
  if (ownerIds.length > 0) return ownerIds.includes(interaction.user.id);
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

// Loads all command modules and wires event handlers onto `client`.
function registerEvents(client) {
  const commands = new Map();
  for (const file of fs.readdirSync(cmdsDir).filter(f => f.endsWith('.js'))) {
    const cmd = require(`./commands/${file}`);
    commands.set(cmd.data.name, cmd);
  }

  let ownerIds = [];
  try {
    const cfg = loadConfig();
    if (Array.isArray(cfg.ownerIds)) ownerIds = cfg.ownerIds.map(String);
  } catch (_) { /* config errors are handled at startup */ }

  client.once('clientReady', c => {
    console.log(`Logged in as ${c.user.tag}`);
    console.log(`Serving ${c.guilds.cache.size} guild(s).`);
    if (ownerIds.length > 0)
      console.log(`Commands restricted to ${ownerIds.length} allowlisted user(s).`);
    console.log('Ready. Use /join, /leave, /source, /volume, /status in Discord.');
  });

  client.on('interactionCreate', async interaction => {
    if (interaction.isAutocomplete()) {
      const cmd = commands.get(interaction.commandName);
      // Suggestions reveal running apps, so they get the same gate as commands.
      if (!cmd?.autocomplete || !isAuthorized(interaction, ownerIds))
        return interaction.respond([]).catch(() => {});
      return cmd.autocomplete(interaction).catch(() => interaction.respond([]).catch(() => {}));
    }
    if (!interaction.isChatInputCommand()) return;

    const cmd = commands.get(interaction.commandName);
    if (!cmd) return;

    if (!isAuthorized(interaction, ownerIds)) {
      console.warn(`[auth] Denied /${interaction.commandName} from ${interaction.user.tag} (${interaction.user.id})`);
      return interaction.reply({
        content: 'You are not authorized to control this bot.',
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }

    try {
      await cmd.execute(interaction);
    } catch (err) {
      console.error(`Error in /${interaction.commandName}:`, err);
      const msg = { content: `Command failed: ${err.message}`, flags: MessageFlags.Ephemeral };
      if (interaction.deferred || interaction.replied)
        await interaction.editReply(msg).catch(() => {});
      else
        await interaction.reply(msg).catch(() => {});
    }
  });

  client.on('error', err => console.error('[discord]', err.message));
  client.on('warn',  msg => console.warn('[discord]', msg));
}

module.exports = { registerEvents };
