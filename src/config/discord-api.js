'use strict';

// Discord REST helpers used before (or without) a logged-in gateway client:
// the setup wizard, the web UI's setup/settings screens, and deploy-commands.

const fs   = require('fs');
const path = require('path');
const { REST, Routes } = require('discord.js');

const GUILD_VOICE = 2;
// Connect (1<<20) + Speak (1<<21)
const INVITE_PERMISSIONS = 3145728;

function rest(token) {
  return new REST({ version: '10' }).setToken(token);
}

function inviteUrl(appId) {
  return `https://discord.com/oauth2/authorize?client_id=${appId}` +
         `&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}`;
}

/**
 * Validate a token and list the servers the bot is in.
 * Returns { appId, appName, guilds: [{ id, name, icon }], inviteUrl }.
 */
async function fetchAppInfo(token) {
  try {
    const r      = rest(token);
    const app    = await r.get(Routes.currentApplication());
    const guilds = await r.get(Routes.userGuilds());
    return {
      appId:   app.id,
      appName: app.name,
      guilds:  guilds.map(g => ({
        id:   g.id,
        name: g.name,
        icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64` : null,
      })),
      inviteUrl: inviteUrl(app.id),
    };
  } catch (err) {
    if (err.status === 401 || err.code === 0 || err.code === 401)
      throw new Error('Discord rejected that token. Copy it again from Bot → Reset Token.');
    throw new Error(`Discord API error: ${err.message}`);
  }
}

/** Voice channels of a guild, in Discord's display order. */
async function fetchVoiceChannels(token, guildId) {
  const channels = await rest(token).get(Routes.guildChannels(guildId));
  return channels
    .filter(c => c.type === GUILD_VOICE)
    .sort((a, b) => a.position - b.position)
    .map(c => ({ id: c.id, name: c.name }));
}

function commandBodies() {
  const dir = path.join(__dirname, '../bot/commands');
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.js'))
    .map(f => require(path.join(dir, f)).data.toJSON());
}

/** Register the slash commands in one guild. Returns how many. */
async function deployCommands(token, appId, guildId) {
  const body = commandBodies();
  await rest(token).put(Routes.applicationGuildCommands(appId, guildId), { body });
  try { require('./config').updateConfig({ commandsHash: commandsHash() }); } catch (_) {}
  return body.length;
}

/** Fingerprint of the current command definitions (to detect changes). */
function commandsHash() {
  return require('crypto').createHash('sha256').update(JSON.stringify(commandBodies())).digest('hex').slice(0, 16);
}

module.exports = { fetchAppInfo, fetchVoiceChannels, deployCommands, commandsHash, inviteUrl };
