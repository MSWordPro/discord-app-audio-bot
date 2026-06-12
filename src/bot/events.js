'use strict';

const fs      = require('fs');
const cmdsDir = require('path').join(__dirname, 'commands');
const { MessageFlags } = require('discord.js');

// Loads all command modules and wires event handlers onto `client`.
function registerEvents(client) {
  const commands = new Map();
  for (const file of fs.readdirSync(cmdsDir).filter(f => f.endsWith('.js'))) {
    const cmd = require(`./commands/${file}`);
    commands.set(cmd.data.name, cmd);
  }

  client.once('clientReady', c => {
    console.log(`Logged in as ${c.user.tag}`);
    console.log(`Serving ${c.guilds.cache.size} guild(s).`);
    console.log('Ready. Use /join, /leave, /source, /status in Discord.');
  });

  client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    const cmd = commands.get(interaction.commandName);
    if (!cmd) return;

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
