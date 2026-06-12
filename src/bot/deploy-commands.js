'use strict';

const { REST, Routes } = require('discord.js');
const path = require('path');
const fs   = require('fs');
const { getToken, loadConfig } = require('../config/config');

async function deploy() {
  const commands = fs
    .readdirSync(path.join(__dirname, 'commands'))
    .filter(f => f.endsWith('.js'))
    .map(f => require(`./commands/${f}`).data.toJSON());

  let token, cfg;
  try {
    token = getToken();
    cfg   = loadConfig();
  } catch (err) {
    console.error('Could not load config:', err.message);
    console.error('Run `npm run setup` first.');
    process.exit(1);
  }

  const rest = new REST({ version: '10' }).setToken(token);

  console.log(`Deploying ${commands.length} slash command(s) to guild ${cfg.guildId}…`);
  try {
    await rest.put(
      Routes.applicationGuildCommands(cfg.applicationId, cfg.guildId),
      { body: commands }
    );
    console.log('Slash commands registered successfully.');
  } catch (err) {
    console.error('Failed to register commands:', err.message);
    process.exit(1);
  }
}

deploy();
